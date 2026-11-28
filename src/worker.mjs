/**
 * Entrada para Cloudflare Workers.
 *
 * Reutiliza `sources.mjs` (los mismos parsers y la misma mediana que el
 * servicio Node) y añade el enrutado, CORS y el caché de borde. No hay claves:
 * los libros P2P son públicos y el Worker no recibe cuentas ni montos.
 */

import { fetchP2p, UpstreamError } from "./sources.mjs";

const VERSION = "1.0.0";
const CACHE_TTL_SECONDS = 30;
const REQUEST_TIMEOUT_MS = 6_000;
const RATE_LIMIT_PER_MINUTE = 120;

const buckets = new Map();

function corsHeaders() {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    "x-content-type-options": "nosniff",
  };
}

function jsonResponse(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": status === 200 ? `public, max-age=${CACHE_TTL_SECONDS}` : "no-store",
      ...corsHeaders(),
      ...extra,
    },
  });
}

function routeFor(pathname) {
  switch (pathname) {
    case "/binance":
    case "/p2p/binance":
      return "binance";
    case "/bybit":
    case "/p2p/bybit":
      return "bybit";
    default:
      return null;
  }
}

function clientKey(request) {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}

function rateLimited(key) {
  if (RATE_LIMIT_PER_MINUTE <= 0) return false;
  const now = Date.now();
  const current = buckets.get(key);
  if (!current || now - current.start >= 60_000) {
    buckets.set(key, { start: now, count: 1 });
    if (buckets.size > 2_000) {
      for (const [k, v] of buckets) if (now - v.start >= 120_000) buckets.delete(k);
    }
    return false;
  }
  current.count += 1;
  return current.count > RATE_LIMIT_PER_MINUTE;
}

async function cachedQuote(exchange, request, env, ctx) {
  const cache = caches.default;
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = `/__cache/${exchange}`;
  cacheUrl.search = "";
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

  const hit = await cache.match(cacheKey);
  if (hit) {
    const body = await hit.text();
    return { body, cached: true };
  }

  const quote = await fetchP2p(exchange, {
    timeoutMs: REQUEST_TIMEOUT_MS,
    aggregatorFallback: (env?.AGGREGATOR_FALLBACK ?? "true") !== "false",
  });
  const body = JSON.stringify(quote);
  const cacheResponse = new Response(body, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${CACHE_TTL_SECONDS}`,
    },
  });
  ctx.waitUntil(cache.put(cacheKey, cacheResponse));
  return { body, cached: false };
}

export default {
  async fetch(request, env = {}, ctx = { waitUntil() {} }) {
    const started = Date.now();
    let status = 500;
    try {
      const url = new URL(request.url);

      if (request.method === "OPTIONS") {
        status = 204;
        return new Response(null, { status, headers: corsHeaders() });
      }
      if (request.method !== "GET") {
        status = 405;
        return jsonResponse(status, { error: "method_not_allowed" }, { allow: "GET, OPTIONS" });
      }
      if (url.pathname === "/healthz") {
        status = 200;
        return jsonResponse(status, {
          ok: true,
          service: "cambiaya-p2p-proxy",
          runtime: "cloudflare-workers",
          version: VERSION,
          cacheTtlSeconds: CACHE_TTL_SECONDS,
          aggregatorFallback: (env?.AGGREGATOR_FALLBACK ?? "true") !== "false",
        });
      }
      if (url.pathname === "/") {
        status = 200;
        return jsonResponse(status, {
          service: "cambiaya-p2p-proxy",
          runtime: "cloudflare-workers",
          version: VERSION,
          endpoints: ["/binance", "/bybit", "/healthz"],
          contract: {
            price: "VES por 1 USDT (compra)",
            bid: "mejor compra opcional",
            ask: "mejor venta opcional",
            observedAt: "ISO 8601 de la observación",
            via: "direct | usdt.com.ve",
          },
          secrets: "ninguno",
        });
      }

      const exchange = routeFor(url.pathname);
      if (!exchange) {
        status = 404;
        return jsonResponse(status, { error: "not_found" });
      }
      if (rateLimited(clientKey(request))) {
        status = 429;
        return jsonResponse(status, { error: "rate_limited" }, { "retry-after": "60" });
      }

      const { body, cached } = await cachedQuote(exchange, request, env, ctx);
      const quote = JSON.parse(body);
      status = 200;
      return new Response(body, {
        status,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-observed-at": quote.observedAt ?? "",
          "x-via": quote.via ?? "direct",
          "x-proxy-cache": cached ? "hit" : "miss",
          ...corsHeaders(),
        },
      });
    } catch (error) {
      if (error instanceof UpstreamError) {
        status = error.status >= 400 && error.status < 600 ? error.status : 502;
        return jsonResponse(status, { error: error.code, message: error.message });
      }
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        status = 504;
        return jsonResponse(status, { error: "upstream_timeout" });
      }
      status = 500;
      return jsonResponse(status, { error: "internal_error" });
    } finally {
      console.log(`${request.method} ${new URL(request.url).pathname} ${status} ${Date.now() - started}ms`);
    }
  },
};
