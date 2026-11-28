import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.mjs";

const BINANCE_ROOT = {
  code: "000000",
  data: [
    { adv: { price: "1090.4", surplusAmount: "500" }, advertiser: { nickName: "a" } },
    { adv: { price: "1090.8", surplusAmount: "300" }, advertiser: { nickName: "b" } },
    { adv: { price: "1091.2", surplusAmount: "200" }, advertiser: { nickName: "c" } },
    { adv: { price: "1091.6", surplusAmount: "100" }, advertiser: { nickName: "d" } },
    { adv: { price: "1092.0", surplusAmount: "50" }, advertiser: { nickName: "e" } },
  ],
};

const AGGREGATOR_ROOT = {
  success: true,
  data: {
    binance: { buyRate: 1091.2, sellRate: 1088.1 },
    bybit: { buyRate: 1092.5, sellRate: 1086.25 },
    capturedAt: "2026-11-27T22:30:00.000Z",
  },
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function installFetcher({ bybitStatus = 200 } = {}) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    calls.push({ url, method: init.method ?? "GET" });
    if (url.includes("p2p.binance.com")) return json(BINANCE_ROOT);
    if (url.includes("api.bybit.com")) {
      return bybitStatus === 200
        ? json({ result: { items: [{ price: "1092.5", quantity: "100" }] } })
        : json({ error: "blocked" }, bybitStatus);
    }
    if (url.includes("usdt.com.ve")) return json(AGGREGATOR_ROOT);
    throw new Error(`URL inesperada: ${url}`);
  };
  return calls;
}

function installCache() {
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(request) {
        const hit = store.get(request.url);
        return hit ? hit.clone() : undefined;
      },
      async put(request, response) {
        store.set(request.url, response.clone());
      },
    },
  };
  return store;
}

async function call(path, init = {}, env = { AGGREGATOR_FALLBACK: "true" }) {
  const pending = [];
  const response = await worker.fetch(
    new Request(`https://p2p.test${path}`, init),
    env,
    { waitUntil(promise) { pending.push(promise); } },
  );
  await Promise.allSettled(pending);
  return response;
}

test("healthz responde sin datos de mercado", async () => {
  installFetcher();
  installCache();
  const response = await call("/healthz");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.runtime, "cloudflare-workers");
  assert.equal(body.secrets, undefined);
});

test("binance directo y cache de borde", async () => {
  const calls = installFetcher();
  installCache();
  const first = await call("/binance");
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-via"), "direct");
  assert.equal(first.headers.get("x-proxy-cache"), "miss");
  const body = await first.json();
  assert.equal(body.price, 1091.2);
  assert.equal(body.via, "direct");
  assert.equal(calls.filter((c) => c.url.includes("p2p.binance.com")).length, 2);

  const second = await call("/binance");
  assert.equal(second.status, 200);
  assert.equal(second.headers.get("x-proxy-cache"), "hit");
  assert.equal(calls.filter((c) => c.url.includes("p2p.binance.com")).length, 2);
});

test("bybit cae al agregado y conserva la hora de captura", async () => {
  installFetcher({ bybitStatus: 403 });
  installCache();
  const response = await call("/bybit");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.via, "usdt.com.ve");
  assert.equal(body.price, 1092.5);
  assert.equal(body.observedAt, "2026-11-27T22:30:00.000Z");
  assert.match(body.attribution, /usdt\.com\.ve/);
});

test("rutas y metodos no permitidos", async () => {
  installFetcher();
  installCache();
  assert.equal((await call("/nope")).status, 404);
  assert.equal((await call("/binance", { method: "POST" })).status, 405);
  const options = await call("/binance", { method: "OPTIONS" });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("access-control-allow-origin"), "*");
});
