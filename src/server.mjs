#!/usr/bin/env node
/**
 * Proxy público de tasas P2P para CambiaYa.
 *
 * - No maneja claves: los libros de Binance/Bybit son públicos.
 * - Solo expone GET /binance y GET /bybit con el contrato que ya consume el APK.
 * - Cachea 30 s en memoria y deduplica consultas concurrentes.
 * - Rate limit por IP para no amplificar tráfico contra los exchanges.
 */

import http from "node:http";
import { fetchP2p, UpstreamError } from "./sources.mjs";

const VERSION = "1.0.0";
const PORT = Number.parseInt(process.env.PORT ?? "8080", 10);
const HOST = process.env.HOST ?? "0.0.0.0";
const CACHE_TTL_MS = Number.parseInt(process.env.CACHE_TTL_MS ?? "30000", 10);
const RATE_LIMIT_PER_MINUTE = Number.parseInt(process.env.RATE_LIMIT_PER_MINUTE ?? "60", 10);
const AGGREGATOR_FALLBACK = (process.env.AGGREGATOR_FALLBACK ?? "true").toLowerCase() !== "false";
const TRUST_PROXY = (process.env.TRUST_PROXY ?? "false").toLowerCase() === "true";
const REQUEST_TIMEOUT_MS = Number.parseInt(process.env.REQUEST_TIMEOUT_MS ?? "6000", 10);

const cache = new Map();
const inflight = new Map();
const rateBuckets = new Map();

function clientKey(request) {
  if (TRUST_PROXY) {
    const forwarded = request.headers["x-forwarded-for"];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(",")[0];
    if (first?.trim()) return first.trim();
  }
  return request.socket.remoteAddress ?? "unknown";
}

function rateLimited(key) {
  if (RATE_LIMIT_PER_MINUTE <= 0) return false;
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.start >= 60_000) {
    rateBuckets.set(key, { start: now, count: 1 });
    if (rateBuckets.size > 2_000) {
      for (const [k, v] of rateBuckets) if (now - v.start >= 120_000) rateBuckets.delete(k);
    }
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT_PER_MINUTE;
}

async function cachedQuote(exchange) {
  const now = Date.now();
  const hit = cache.get(exchange);
  if (hit && hit.expiresAt > now) return hit.value;
  const pending = inflight.get(exchange);
  if (pending) return pending;
  const load = fetchP2p(exchange, {
    timeoutMs: REQUEST_TIMEOUT_MS,
    aggregatorFallback: AGGREGATOR_FALLBACK,
  })
    .then((value) => {
      cache.set(exchange, { value, expiresAt: Date.now() + CACHE_TTL_MS });
      return value;
    })
    .finally(() => inflight.delete(exchange));
  inflight.set(exchange, load);
  return load;
}

function sendJson(response, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": status === 200 ? "public, max-age=30" : "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, OPTIONS",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  response.end(payload);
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

const server = http.createServer(async (request, response) => {
  const started = Date.now();
  let status = 500;
  try {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "OPTIONS") {
      response.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-max-age": "86400",
      });
      response.end();
      status = 204;
      return;
    }
    if (request.method !== "GET") {
      status = 405;
      sendJson(response, status, { error: "method_not_allowed" }, { allow: "GET, OPTIONS" });
      return;
    }
    if (url.pathname === "/healthz") {
      status = 200;
      sendJson(response, status, {
        ok: true,
        service: "cambiaya-p2p-proxy",
        version: VERSION,
        uptimeSeconds: Math.round(process.uptime()),
        cacheTtlSeconds: Math.round(CACHE_TTL_MS / 1000),
        aggregatorFallback: AGGREGATOR_FALLBACK,
      });
      return;
    }
    if (url.pathname === "/") {
      status = 200;
      sendJson(response, status, {
        service: "cambiaya-p2p-proxy",
        version: VERSION,
        endpoints: ["/binance", "/bybit", "/healthz"],
        contract: {
          price: "VES por 1 USDT (compra)",
          bid: "mejor compra opcional",
          ask: "mejor venta opcional",
          observedAt: "ISO 8601 de la observación",
        },
        secrets: "ninguno",
      });
      return;
    }

    const exchange = routeFor(url.pathname);
    if (!exchange) {
      status = 404;
      sendJson(response, status, { error: "not_found" });
      return;
    }
    if (rateLimited(clientKey(request))) {
      status = 429;
      sendJson(response, status, { error: "rate_limited" }, { "retry-after": "60" });
      return;
    }

    const quote = await cachedQuote(exchange);
    status = 200;
    sendJson(response, status, quote, {
      "x-observed-at": quote.observedAt,
      "x-via": quote.via ?? "direct",
    });
  } catch (error) {
    if (error instanceof UpstreamError) {
      status = error.status >= 400 && error.status < 600 ? error.status : 502;
      sendJson(response, status, { error: error.code, message: error.message });
    } else if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      status = 504;
      sendJson(response, status, { error: "upstream_timeout" });
    } else {
      status = 500;
      sendJson(response, status, { error: "internal_error" });
    }
  } finally {
    // Sin IPs en el log: solo método, ruta, estado y duración.
    console.log(`${request.method} ${(request.url ?? "/").split("?")[0]} ${status} ${Date.now() - started}ms`);
  }
});

server.requestTimeout = 15_000;
server.headersTimeout = 10_000;

server.listen(PORT, HOST, () => {
  console.log(`cambiaya-p2p-proxy ${VERSION} escuchando en http://${HOST}:${PORT}`);
  console.log(`cache ${CACHE_TTL_MS}ms · rate limit ${RATE_LIMIT_PER_MINUTE}/min · fallback agregado ${AGGREGATOR_FALLBACK}`);
});

function shutdown(signal) {
  console.log(`${signal}: cerrando`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
