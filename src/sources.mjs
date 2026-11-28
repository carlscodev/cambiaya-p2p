/**
 * Fuentes del proxy P2P de CambiaYa.
 *
 * No hay claves ni secretos: Binance y Bybit exponen sus libros P2P de forma
 * pública y el proxy solo los consulta desde el servidor. El APK nunca habla
 * con los exchanges ni guarda credenciales.
 */

const BINANCE_URL = "https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search";
const BYBIT_URL = "https://api.bybit.com/v5/p2p/item/online";
const AGGREGATOR_URL = "https://www.usdt.com.ve/api/rates";

const USER_AGENT = "CambiaYaP2PProxy/1.0 (+https://github.com/carlscodev/CambiaYa)";
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_SAMPLE_SIZE = 5;
const DEFAULT_MIN_SURPLUS_USDT = 10;

export class UpstreamError extends Error {
  constructor(message, { status = 502, code = "upstream_unavailable" } = {}) {
    super(message);
    this.name = "UpstreamError";
    this.status = status;
    this.code = code;
  }
}

function numberFrom(value) {
  const parsed = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function positive(value) {
  return value !== null && value > 0;
}

function round(value) {
  return Math.round(value * 10_000) / 10_000;
}

export function median(values) {
  const clean = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const middle = Math.floor(clean.length / 2);
  return clean.length % 2 === 0
    ? (clean[middle - 1] + clean[middle]) / 2
    : clean[middle];
}

async function fetchJson(url, init = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const response = await fetch(url, {
    ...init,
    headers: {
      accept: "application/json",
      "user-agent": USER_AGENT,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new UpstreamError(`HTTP ${response.status} de ${new URL(url).host}`, {
      code: response.status === 429 ? "rate_limited" : "upstream_http",
    });
  }
  if (text.length > 512_000) {
    throw new UpstreamError("Respuesta del upstream demasiado grande", { code: "upstream_too_large" });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new UpstreamError("El upstream no devolvió JSON", { code: "upstream_parse" });
  }
}

/* ------------------------------- Binance -------------------------------- */

export function parseBinanceAds(root) {
  if (!root || root.code !== "000000" || !Array.isArray(root.data)) {
    throw new UpstreamError("Binance no devolvió el libro esperado", { code: "binance_shape" });
  }
  return root.data
    .map((row) => {
      const adv = row?.adv ?? {};
      const price = numberFrom(adv.price);
      const surplus = numberFrom(adv.surplusAmount);
      const max = numberFrom(adv.maxSingleTransAmount);
      const min = numberFrom(adv.minSingleTransAmount);
      return {
        price,
        surplus,
        min,
        max,
        merchant: row?.advertiser?.nickName ?? null,
        finishRate: numberFrom(row?.advertiser?.monthFinishRate),
      };
    })
    .filter((ad) => positive(ad.price));
}

export function usableAds(ads, { minSurplus, sampleSize, descending }) {
  const filtered = ads
    .filter((ad) => ad.surplus === null || ad.surplus >= minSurplus)
    .sort((a, b) => (descending ? b.price - a.price : a.price - b.price))
    .slice(0, sampleSize);
  return filtered;
}

async function binanceSide(tradeType, options) {
  const root = await fetchJson(
    BINANCE_URL,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        asset: "USDT",
        fiat: "VES",
        tradeType,
        page: 1,
        rows: 10,
        payTypes: [],
        publisherType: null,
      }),
    },
    options.timeoutMs,
  );
  return parseBinanceAds(root);
}

export async function fetchBinance(options = {}) {
  const settings = {
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    sampleSize: options.sampleSize ?? DEFAULT_SAMPLE_SIZE,
    minSurplus: options.minSurplus ?? DEFAULT_MIN_SURPLUS_USDT,
  };
  const [asks, bids] = await Promise.all([
    binanceSide("BUY", settings),
    binanceSide("SELL", settings),
  ]);
  const bestAsks = usableAds(asks, { ...settings, descending: false });
  const bestBids = usableAds(bids, { ...settings, descending: true });
  const ask = median(bestAsks.map((ad) => ad.price));
  const bid = median(bestBids.map((ad) => ad.price));
  if (!positive(ask)) {
    throw new UpstreamError("Binance no tiene ofertas de venta utilizables", { code: "binance_empty" });
  }
  return {
    price: round(ask),
    bid: positive(bid) ? round(bid) : undefined,
    ask: round(ask),
    observedAt: new Date().toISOString(),
    source: "binance",
    via: "direct",
    method: `median-${bestAsks.length}`,
    samples: { ask: bestAsks.length, bid: bestBids.length },
    fetchedAt: new Date().toISOString(),
  };
}

/* -------------------------------- Bybit --------------------------------- */

export function parseBybitItems(root) {
  const items = root?.result?.items;
  if (!Array.isArray(items)) {
    throw new UpstreamError("Bybit no devolvió el libro esperado", { code: "bybit_shape" });
  }
  return items
    .map((item) => {
      const price = numberFrom(item?.price ?? item?.priceStr);
      const quantity = numberFrom(item?.quantity ?? item?.lastQuantity);
      return { price, quantity };
    })
    .filter((item) => positive(item.price));
}

async function bybitSide(side, options) {
  const root = await fetchJson(
    BYBIT_URL,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tokenId: "USDT",
        currencyId: "VES",
        payment: [],
        side,
        size: "10",
        page: "1",
      }),
    },
    options.timeoutMs,
  );
  return parseBybitItems(root);
}

export async function fetchBybit(options = {}) {
  const settings = {
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    sampleSize: options.sampleSize ?? DEFAULT_SAMPLE_SIZE,
    minSurplus: options.minSurplus ?? DEFAULT_MIN_SURPLUS_USDT,
  };
  // Bybit: side "1" son anuncios de venta (lo que paga el comprador).
  const [asks, bids] = await Promise.all([
    bybitSide("1", settings),
    bybitSide("0", settings),
  ]);
  const bestAsks = usableAds(asks, { ...settings, descending: false });
  const bestBids = usableAds(bids, { ...settings, descending: true });
  const ask = median(bestAsks.map((ad) => ad.price));
  if (!positive(ask)) {
    throw new UpstreamError("Bybit no tiene ofertas de venta utilizables", { code: "bybit_empty" });
  }
  const bid = median(bestBids.map((ad) => ad.price));
  return {
    price: round(ask),
    bid: positive(bid) ? round(bid) : undefined,
    ask: round(ask),
    observedAt: new Date().toISOString(),
    source: "bybit",
    via: "direct",
    method: `median-${bestAsks.length}`,
    samples: { ask: bestAsks.length, bid: bestBids.length },
    fetchedAt: new Date().toISOString(),
  };
}

/* ------------------------- Respaldo agregado ---------------------------- */

/**
 * Algunos países (por ejemplo Estados Unidos) reciben un 403 de CloudFront en
 * los dominios de Bybit. Cuando el acceso directo falla, el proxy usa el
 * agregado público de usdt.com.ve, que publica la mediana del libro de Bybit y
 * Binance cada pocos minutos (CC-BY-4.0). Se devuelve la hora de captura real
 * del agregado para que la app no la presente como recién consultada.
 */
export async function fetchAggregator(exchange, options = {}) {
  if (exchange !== "binance" && exchange !== "bybit") {
    throw new UpstreamError("Exchange no soportado", { status: 400, code: "bad_exchange" });
  }
  const root = await fetchJson(AGGREGATOR_URL, {}, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (!root?.success || !root?.data?.[exchange]) {
    throw new UpstreamError("El agregado no devolvió la tasa pedida", { code: "aggregator_shape" });
  }
  const entry = root.data[exchange];
  const ask = numberFrom(entry.buyRate);
  const bid = numberFrom(entry.sellRate);
  if (!positive(ask)) {
    throw new UpstreamError("El agregado no devolvió un precio positivo", { code: "aggregator_empty" });
  }
  const observed = entry.capturedAt ?? root.data.capturedAt ?? root.timestamp;
  const observedAt = observed && !Number.isNaN(Date.parse(observed))
    ? new Date(observed).toISOString()
    : new Date().toISOString();
  return {
    price: round(ask),
    bid: positive(bid) ? round(bid) : undefined,
    ask: round(ask),
    observedAt,
    source: exchange,
    via: "usdt.com.ve",
    method: "aggregator",
    fetchedAt: new Date().toISOString(),
    attribution: "Tasa P2P agregada por usdt.com.ve (CC-BY-4.0)",
  };
}

/* ------------------------------- Fachada -------------------------------- */

export async function fetchP2p(exchange, options = {}) {
  const direct = exchange === "binance" ? fetchBinance : fetchBybit;
  try {
    return await direct(options);
  } catch (error) {
    const fallbackEnabled = options.aggregatorFallback ?? true;
    if (!fallbackEnabled || error?.name === "AbortError") {
      throw error;
    }
    const fallback = await fetchAggregator(exchange, options);
    return {
      ...fallback,
      directError: error?.code ?? error?.name ?? "upstream_unavailable",
    };
  }
}
