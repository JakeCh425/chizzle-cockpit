// ============================================================================
//  Price Service — polls Finnhub REST quote endpoint for the 6 watchlist
//  tickers on a cadence that respects US market hours. Holds an in-memory
//  cache, persists tick history to SQLite, and broadcasts updates via SSE.
//
//  Finnhub credential is injected by the credential proxy as the
//  `X-Finnhub-Token` header on outbound HTTPS calls to finnhub.io. The
//  server process must be started with api_credentials=['custom-cred:finnhub.io']
//  for this to work.
// ============================================================================
import type { Response } from "express";
import { storage } from "./storage";
import { isUSMarketOpenCT } from "./marketHours";
import { ProxyAgent, fetch as undiciFetch } from "undici";
import { WebSocketServer, WebSocket } from "ws";
import type { Server as HttpServer } from "node:http";

// Node's global fetch does not honour HTTPS_PROXY. Route Finnhub calls through
// the credential-injecting proxy that the sandbox sets via HTTPS_PROXY, using
// undici's ProxyAgent. The header X-Finnhub-Token is added by the proxy.
const PROXY_URL = process.env.HTTPS_PROXY || process.env.https_proxy || "";
const proxyDispatcher = PROXY_URL ? new ProxyAgent({ uri: PROXY_URL }) : null;
// Direct Finnhub token (used in production on Render where no credential proxy exists).
// Set FINNHUB_API_KEY (or FINNHUB_TOKEN) in the deploy environment.
const FINNHUB_TOKEN = process.env.FINNHUB_API_KEY || process.env.FINNHUB_TOKEN || "";
const TIINGO_TOKEN = process.env.TIINGO_API_KEY || process.env.TIINGO_TOKEN || "";

async function proxiedFetch(url: string, init: any = {}) {
  // Prefer the credential proxy (sandbox dev). On Render the proxy is absent
  // and we send X-Finnhub-Token directly using the env var.
  if (proxyDispatcher) {
    return undiciFetch(url, { ...init, dispatcher: proxyDispatcher });
  }
  if (FINNHUB_TOKEN) {
    const headers = { ...(init.headers || {}), "X-Finnhub-Token": FINNHUB_TOKEN } as Record<string, string>;
    return fetch(url, { ...init, headers });
  }
  return fetch(url, init);
}

export type FeedSource = "FINNHUB" | "POLYGON" | "TWELVEDATA" | "TIINGO_IEX" | "YAHOO" | "NASDAQ" | "SIMULATOR" | "OVERRIDE";

export interface Quote {
  symbol: string;
  price: number;
  prevClose: number;
  change: number;
  changePct: number;
  high: number;
  low: number;
  open: number;
  ts: number;          // unix seconds from Finnhub, or our Date.now()/1000 fallback
  receivedAt: number;  // local Date.now() ms when we received the update
  source: FeedSource;
}

// Public watchlist symbols (shown to user)
const WATCHLIST_SYMS = ["SMH", "QQQ", "SPY", "IWM", "AAPL", "META"];
// Internal regime inputs (NOT shown in watchlist UI)
const INTERNAL_SYMS = ["VIXY"];
const SYMBOLS: string[] = [...WATCHLIST_SYMS, ...INTERNAL_SYMS];
/** Part 2: the swing engine registers its universe + custom tickers (e.g. XLE, XLV) so they get the same
 *  polled quotes as the built-in list. Without this, custom tickers fell back to per-symbol Yahoo quote
 *  calls that 429 from datacenter IPs → no quote → STALE between 1H closes. Idempotent; additive only. */
export function addPollSymbols(syms: string[]): string[] {
  const added: string[] = [];
  for (const raw of syms) { const s = raw.toUpperCase().split(":").pop()!; if (s && !SYMBOLS.includes(s)) { SYMBOLS.push(s); added.push(s); } }
  if (added.length) console.log(`[priceService] polling added: ${added.join(", ")} (now ${SYMBOLS.length} symbols)`);
  return added;
}

// Cadence (seconds) — staggered across the cycle to stay under provider quotas.
// Finnhub free is 60 req/min so 5s with 7 staggered symbols = ~84 req/min (over).
// Tiingo IEX free is ~50 req/hour total which translates to ~72s between batch
// calls. We use 30s as a balance: 120 req/hour for IEX, comfortably under any
// reasonable free-tier ceiling, and updates feel real-time on a swing-trading
// scale (1H/1D charts).
function activeCadenceSec(now = new Date()): number {
  // Translate to America/New_York to classify the session.
  const et = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const day = et.getDay();
  if (day === 0 || day === 6) return 300; // weekend
  const minutes = et.getHours() * 60 + et.getMinutes();
  if (minutes >= 9 * 60 + 30 && minutes < 16 * 60) return 5;   // regular session — 5s max live polling — 40 req/hr, under Tiingo 50/hr free cap
  if ((minutes >= 4 * 60 && minutes < 9 * 60 + 30) || (minutes >= 16 * 60 && minutes < 20 * 60)) return 10; // pre/post
  return 300; // overnight
}

// ─────────────────────────────────────────────────────────────────────────────
// In-memory state
const quotes = new Map<string, Quote>();
const lastPollOk = new Map<string, number>();    // ms
const errorsLastHour: number[] = [];             // timestamps (ms)
const sseClients = new Set<Response>();
let pollerStarted = false;
let pollerStoppedFlag = false;
let lastFetchAt = 0;

const USE_SIMULATOR = (process.env.USE_SIMULATOR || "").toLowerCase() === "true";

// Anchor prices fall back for sim mode
const SIM_ANCHORS: Record<string, number> = {
  SMH: 577, QQQ: 485, SPY: 748, IWM: 225, AAPL: 298, META: 640, VIXY: 26.8,
};

function pushError() {
  const now = Date.now();
  errorsLastHour.push(now);
  // Trim entries older than 1 hour
  const cutoff = now - 60 * 60 * 1000;
  while (errorsLastHour.length && errorsLastHour[0] < cutoff) errorsLastHour.shift();
}

// ─────────────────────────────────────────────────────────────────────────────
// Fetch a single Finnhub quote. The credential proxy injects X-Finnhub-Token
// automatically when the process was launched with the right api_credentials.
// Per-host failure cache so we don't pound a known-dead provider every cycle.
// When a provider has failed N times in a row, skip it for the next cooldown
// window and let the fallback do the work.
const providerFailures = new Map<string, { count: number; until: number }>();
function markFail(provider: string) {
  const cur = providerFailures.get(provider) || { count: 0, until: 0 };
  cur.count++;
  // After 5 consecutive failures, cool down for 60s.
  if (cur.count >= 5) cur.until = Date.now() + 60_000;
  providerFailures.set(provider, cur);
}
function markOk(provider: string) {
  providerFailures.delete(provider);
}
function isCooling(provider: string): boolean {
  const cur = providerFailures.get(provider);
  return !!cur && cur.until > Date.now();
}

// Tiingo IEX live quote — free tier, real-time-ish (~delayed by exchange).
// Batch-capable: one call returns N symbols. Used as primary live source
// when configured, with Finnhub as fallback. Falls back to simulator if both fail.
async function fetchTiingoQuotesBatch(symbols: string[]): Promise<Quote[]> {
  if (!TIINGO_TOKEN || symbols.length === 0) return [];
  const url = `https://api.tiingo.com/iex/?tickers=${symbols.map(encodeURIComponent).join(",")}&token=${TIINGO_TOKEN}`;
  try {
    const r = await fetch(url, {
      headers: { "Accept": "application/json", "User-Agent": "chizzle-cockpit/1.0" },
    });
    if (!r.ok) {
      if (r.status === 429) {
        // Rate-limited — force a long cooldown so we stop pounding the endpoint.
        const cur = providerFailures.get("tiingo-iex") || { count: 0, until: 0 };
        cur.count = 999;
        cur.until = Date.now() + 10 * 60_000;
        providerFailures.set("tiingo-iex", cur);
        console.warn(`[priceService:tiingo] batch 429 — cooling down 10min`);
      } else {
        markFail("tiingo-iex");
        console.warn(`[priceService:tiingo] batch HTTP ${r.status}`);
      }
      return [];
    }
    const arr = (await r.json()) as Array<any>;
    if (!Array.isArray(arr) || arr.length === 0) {
      markFail("tiingo-iex");
      return [];
    }
    markOk("tiingo-iex");
    const out: Quote[] = [];
    for (const row of arr) {
      const sym = String(row?.ticker || "").toUpperCase();
      const last = Number(row?.tngoLast ?? row?.last ?? row?.mid ?? 0);
      const prev = Number(row?.prevClose ?? 0);
      if (!sym || !Number.isFinite(last) || last <= 0) continue;
      const change = prev > 0 ? last - prev : 0;
      const changePct = prev > 0 ? (change / prev) * 100 : 0;
      out.push({
        symbol: sym,
        price: last,
        prevClose: prev,
        change,
        changePct,
        high: Number(row?.high ?? last),
        low: Number(row?.low ?? last),
        open: Number(row?.open ?? last),
        ts: row?.timestamp ? Math.floor(new Date(row.timestamp).getTime() / 1000) : Math.floor(Date.now() / 1000),
        receivedAt: Date.now(),
        source: "TIINGO_IEX",
      });
    }
    return out;
  } catch (e: any) {
    markFail("tiingo-iex");
    console.warn(`[priceService:tiingo] batch error: ${e?.message || e}`);
    return [];
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Backup Provider: Polygon.io (free tier / demo fallback)
export async function fetchPolygonQuote(symbol: string): Promise<Quote | null> {
  if (isCooling("polygon")) return null;
  const key = process.env.POLYGON_API_KEY || process.env.POLYGON_TOKEN || "";
  const url = `https://api.polygon.io/v2/aggs/ticker/${encodeURIComponent(symbol)}/prev?adjusted=true${key ? `&apiKey=${key}` : ""}`;
  try {
    const r = await fetch(url, {
      headers: { "Accept": "application/json", "User-Agent": "chizzle-cockpit/1.0" },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) {
      if (r.status === 429) {
        const cur = providerFailures.get("polygon") || { count: 0, until: 0 };
        cur.count = 999;
        cur.until = Date.now() + 5 * 60_000;
        providerFailures.set("polygon", cur);
        console.warn(`[priceService:polygon] ${symbol} 429 — cooling 5min`);
      } else {
        markFail("polygon");
      }
      return null;
    }
    const j: any = await r.json();
    const result = j?.results?.[0];
    if (!result || !result.c) {
      markFail("polygon");
      return null;
    }
    markOk("polygon");
    const close = Number(result.c);
    const open = Number(result.o ?? close);
    const change = close - open;
    const changePct = open > 0 ? (change / open) * 100 : 0;
    return {
      symbol,
      price: close,
      prevClose: open,
      change,
      changePct,
      high: Number(result.h ?? close),
      low: Number(result.l ?? close),
      open,
      ts: result.t ? Math.floor(result.t / 1000) : Math.floor(Date.now() / 1000),
      receivedAt: Date.now(),
      source: "POLYGON",
    };
  } catch (e: any) {
    pushError();
    markFail("polygon");
    console.warn(`[priceService:polygon] ${symbol} fetch error: ${e?.message || e}`);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Backup Provider: TwelveData (free tier fallback)
export async function fetchTwelveDataQuote(symbol: string): Promise<Quote | null> {
  if (isCooling("twelvedata")) return null;
  const key = process.env.TWELVEDATA_API_KEY || process.env.TWELVEDATA_TOKEN || "demo";
  const url = `https://api.twelvedata.com/quote?symbol=${encodeURIComponent(symbol)}&apikey=${key}`;
  try {
    const r = await fetch(url, {
      headers: { "Accept": "application/json", "User-Agent": "chizzle-cockpit/1.0" },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) {
      if (r.status === 429) {
        const cur = providerFailures.get("twelvedata") || { count: 0, until: 0 };
        cur.count = 999;
        cur.until = Date.now() + 5 * 60_000;
        providerFailures.set("twelvedata", cur);
        console.warn(`[priceService:twelvedata] ${symbol} 429 — cooling 5min`);
      } else {
        markFail("twelvedata");
      }
      return null;
    }
    const j: any = await r.json();
    const close = parseFloat(String(j?.close || "0"));
    if (!Number.isFinite(close) || close <= 0) {
      markFail("twelvedata");
      return null;
    }
    markOk("twelvedata");
    const prev = parseFloat(String(j?.previous_close || "0")) || close;
    const change = parseFloat(String(j?.change || "0"));
    const changePct = parseFloat(String(j?.percent_change || "0"));
    return {
      symbol,
      price: close,
      prevClose: prev,
      change,
      changePct,
      high: parseFloat(String(j?.high || close)),
      low: parseFloat(String(j?.low || close)),
      open: parseFloat(String(j?.open || close)),
      ts: j?.timestamp ? Number(j.timestamp) : Math.floor(Date.now() / 1000),
      receivedAt: Date.now(),
      source: "TWELVEDATA",
    };
  } catch (e: any) {
    pushError();
    markFail("twelvedata");
    console.warn(`[priceService:twelvedata] ${symbol} fetch error: ${e?.message || e}`);
    return null;
  }
}

async function fetchFinnhubQuote(symbol: string): Promise<Quote | null> {
  if (isCooling("finnhub")) return null;
  if (!proxyDispatcher && !FINNHUB_TOKEN) return null;
  const url = `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}`;
  try {
    const res = await proxiedFetch(url, { headers: { "Accept": "application/json" } });
    if (!res.ok) {
      pushError();
      markFail("finnhub");
      console.warn(`[priceService:finnhub] ${symbol} HTTP ${res.status}`);
      return null;
    }
    const j: any = await res.json();
    if (j?.error) {
      pushError();
      markFail("finnhub");
      console.warn(`[priceService:finnhub] ${symbol} error: ${j.error}`);
      return null;
    }
    const mappedPrice = Number(j?.c ?? j?.price ?? j?.regularMarketPrice ?? 0);
    if (!Number.isFinite(mappedPrice) || mappedPrice <= 0) {
      pushError();
      markFail("finnhub");
      return null;
    }
    markOk("finnhub");
    const nowSec = Math.floor(Date.now() / 1000);
    const rawTs = Number(j.t ?? 0);
    // Normalize timestamp so clock skew or summary timestamps do not break downstream fresh quote delivery
    const ts = rawTs > 0 && Math.abs(nowSec - rawTs) <= 300 ? rawTs : nowSec;
    return {
      symbol,
      price: mappedPrice,
      prevClose: Number(j.pc ?? mappedPrice),
      change: Number(j.d ?? 0),
      changePct: Number(j.dp ?? 0),
      high: Number(j.h ?? mappedPrice),
      low: Number(j.l ?? mappedPrice),
      open: Number(j.o ?? mappedPrice),
      ts,
      receivedAt: Date.now(),
      source: "FINNHUB",
    };
  } catch (e: any) {
    pushError();
    markFail("finnhub");
    console.warn(`[priceService:finnhub] ${symbol} fetch error: ${e?.message || e}`);
    return null;
  }
}

// Yahoo Finance v8 chart endpoint — no auth, no quota meaningfully enforced
// on this path. We hit it once per symbol in parallel (cheap) and pull
// `meta.regularMarketPrice` + `meta.chartPreviousClose` to construct a Quote.
// The v7 /finance/quote endpoint requires a session cookie/crumb and 429s
// without it; v8 chart works from datacenter IPs as long as we send a
// browser-like User-Agent.
export async function fetchYahooQuote(symbol: string): Promise<Quote | null> {
  if (isCooling("yahoo")) return null;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1m`;
  try {
    const r = await fetch(url, {
      headers: {
        "Accept": "application/json",
        "User-Agent": YAHOO_UA,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      if (r.status === 429) {
        const cur = providerFailures.get("yahoo") || { count: 0, until: 0 };
        cur.count = 999;
        cur.until = Date.now() + 5 * 60_000;
        providerFailures.set("yahoo", cur);
        console.warn(`[priceService:yahoo] ${symbol} 429 — cooling 5min`);
      } else {
        markFail("yahoo");
      }
      return null;
    }
    const j: any = await r.json();
    const result = j?.chart?.result?.[0];
    const meta = result?.meta;
    if (!meta) {
      markFail("yahoo");
      return null;
    }
    const last = Number(meta.regularMarketPrice ?? 0);
    const prev = Number(meta.chartPreviousClose ?? meta.previousClose ?? 0);
    if (!Number.isFinite(last) || last <= 0) {
      markFail("yahoo");
      return null;
    }
    markOk("yahoo");
    const change = prev ? last - prev : 0;
    const changePct = prev ? ((last - prev) / prev) * 100 : 0;
    return {
      symbol,
      price: last,
      prevClose: prev,
      change,
      changePct,
      high: Number(meta.regularMarketDayHigh ?? 0),
      low: Number(meta.regularMarketDayLow ?? 0),
      open: Number(meta.regularMarketOpen ?? 0),
      ts: Number(meta.regularMarketTime ?? Math.floor(Date.now() / 1000)),
      receivedAt: Date.now(),
      source: "YAHOO",
    };
  } catch (e: any) {
    pushError();
    markFail("yahoo");
    console.warn(`[priceService:yahoo] ${symbol} fetch error: ${e?.message || e}`);
    return null;
  }
}

// Parallel batch wrapper — fan out v8 chart calls and gather results.
async function fetchYahooQuotesBatch(symbols: string[]): Promise<Quote[]> {
  if (symbols.length === 0) return [];
  if (isCooling("yahoo")) return [];
  const results = await Promise.all(symbols.map(s => fetchYahooQuote(s)));
  return results.filter((q): q is Quote => q != null);
}

// ETF vs stock classification — used by the Nasdaq API which requires the
// asset class as a query parameter. Anything not in the ETF set is treated
// as `stocks`. Update this when adding new watchlist symbols.
const ETF_SYMBOLS = new Set(["SPY", "QQQ", "IWM", "SMH", "VIXY", "DIA", "XLF", "XLK", "XLE", "XLV", "XLI", "XLY", "XLP", "XLU", "XLB", "XLRE", "GLD", "SLV", "TLT", "HYG", "LQD", "USO", "UNG"]);
function nasdaqAssetClass(symbol: string): "etf" | "stocks" | "index" {
  if (ETF_SYMBOLS.has(symbol)) return "etf";
  if (symbol.startsWith("^") || symbol === "NDX" || symbol === "SPX" || symbol === "DJI" || symbol === "VIX") return "index";
  return "stocks";
}

// Nasdaq.com /api/quote — free, no auth, real-time intraday prices, and
// crucially: not rate-limited from datacenter IPs the way Yahoo and Tiingo's
// free tier are. Used as the primary live source when both Tiingo IEX and
// Yahoo are unavailable, which is the steady state during long sessions.
export async function fetchNasdaqQuote(symbol: string): Promise<Quote | null> {
  if (isCooling("nasdaq")) return null;
  const assetClass = nasdaqAssetClass(symbol);
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/info?assetclass=${assetClass}`;
  try {
    const r = await fetch(url, {
      headers: {
        "Accept": "application/json",
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) {
      if (r.status === 429) {
        const cur = providerFailures.get("nasdaq") || { count: 0, until: 0 };
        cur.count = 999;
        cur.until = Date.now() + 5 * 60_000;
        providerFailures.set("nasdaq", cur);
        console.warn(`[priceService:nasdaq] ${symbol} 429 — cooling 5min`);
      } else {
        markFail("nasdaq");
        console.warn(`[priceService:nasdaq] ${symbol} HTTP ${r.status}`);
      }
      return null;
    }
    const j: any = await r.json();
    const pd = j?.data?.primaryData;
    if (!pd?.lastSalePrice) {
      markFail("nasdaq");
      return null;
    }
    // Nasdaq returns values like "$744.95" and "+7.40" / "+1.00%".
    const last = parseFloat(String(pd.lastSalePrice).replace(/[$,]/g, ""));
    const change = parseFloat(String(pd.netChange ?? "0").replace(/[+,]/g, ""));
    const changePct = parseFloat(String(pd.percentageChange ?? "0").replace(/[+%,]/g, ""));
    if (!Number.isFinite(last) || last <= 0) {
      markFail("nasdaq");
      return null;
    }
    const prev = Number.isFinite(change) ? last - change : 0;
    markOk("nasdaq");
    return {
      symbol,
      price: last,
      prevClose: prev,
      change: Number.isFinite(change) ? change : 0,
      changePct: Number.isFinite(changePct) ? changePct : 0,
      high: 0, low: 0, open: 0,
      ts: Math.floor(Date.now() / 1000),
      receivedAt: Date.now(),
      source: "NASDAQ",
    };
  } catch (e: any) {
    pushError();
    markFail("nasdaq");
    console.warn(`[priceService:nasdaq] ${symbol} fetch error: ${e?.message || e}`);
    return null;
  }
}

async function fetchNasdaqQuotesBatch(symbols: string[]): Promise<Quote[]> {
  if (symbols.length === 0) return [];
  if (isCooling("nasdaq")) return [];
  const results = await Promise.all(symbols.map(s => fetchNasdaqQuote(s)));
  return results.filter((q): q is Quote => q != null);
}

// Nasdaq.com historical bars — free, no auth, works from Render IPs.
// Returns up to ~250 daily bars in one call. Used as primary candle source
// when Tiingo daily quota is exhausted (which is most of the time on free tier).
export async function fetchNasdaqDailyBars(
  symbol: string
): Promise<{ time: number; close: number; volume?: number }[] | null> {
  if (isCooling("nasdaq-hist")) return null;
  const assetClass = nasdaqAssetClass(symbol);
  // ~560 calendar days back == ~400 trading bars (matches Tiingo coverage).
  const today = new Date();
  const start = new Date(today.getTime() - 560 * 24 * 60 * 60 * 1000);
  const fmt = (d: Date) => `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}/${d.getFullYear()}`;
  // Nasdaq accepts both MM/DD/YYYY and YYYY-MM-DD; ISO is safer.
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/historical?assetclass=${assetClass}&fromdate=${iso(start)}&todate=${iso(today)}&limit=500&timeframe=d1`;
  try {
    const r = await fetch(url, {
      headers: {
        "Accept": "application/json",
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      if (r.status === 429) {
        const cur = providerFailures.get("nasdaq-hist") || { count: 0, until: 0 };
        cur.count = 999;
        cur.until = Date.now() + 5 * 60_000;
        providerFailures.set("nasdaq-hist", cur);
        console.warn(`[nasdaq-hist] ${symbol} 429 — cooling 5min`);
      } else {
        console.warn(`[nasdaq-hist] ${symbol} HTTP ${r.status}`);
      }
      return null;
    }
    const j: any = await r.json();
    const rows: any[] = j?.data?.tradesTable?.rows || [];
    if (rows.length === 0) {
      console.warn(`[nasdaq-hist] ${symbol} returned 0 rows`);
      return null;
    }
    const bars: { time: number; close: number; volume?: number }[] = [];
    for (const row of rows) {
      // date is MM/DD/YYYY, close is "$575.34" (string with $ and possibly commas)
      const dateStr = String(row?.date || "");
      const m = dateStr.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
      if (!m) continue;
      const [, mm, dd, yyyy] = m;
      const ts = Math.floor(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd)) / 1000);
      const close = parseFloat(String(row?.close ?? "").replace(/[$,]/g, ""));
      const volume = parseFloat(String(row?.volume ?? "").replace(/[,]/g, ""));
      if (!Number.isFinite(close) || close <= 0 || !Number.isFinite(ts)) continue;
      bars.push({ time: ts, close, volume: Number.isFinite(volume) ? volume : undefined });
    }
    if (bars.length === 0) return null;
    // Nasdaq returns newest-first; we want oldest-first to match the rest of the chain.
    bars.sort((a, b) => a.time - b.time);
    return bars;
  } catch (e: any) {
    console.warn(`[nasdaq-hist] ${symbol} fetch error: ${e?.message || e}`);
    return null;
  }
}

async function fetchQuote(symbol: string): Promise<Quote | null> {
  if (USE_SIMULATOR) return simulatorQuote(symbol);
  // 1. Primary provider: Finnhub REST
  if (!isCooling("finnhub") && (proxyDispatcher || FINNHUB_TOKEN)) {
    const fh = await fetchFinnhubQuote(symbol);
    if (fh) return fh;
  }
  // 2. Automatic Backup Provider: Polygon.io (silent failover)
  if (!isCooling("polygon")) {
    const poly = await fetchPolygonQuote(symbol);
    if (poly) return poly;
  }
  // 3. Automatic Backup Provider: TwelveData (silent failover)
  if (!isCooling("twelvedata")) {
    const td = await fetchTwelveDataQuote(symbol);
    if (td) return td;
  }
  // 4. Tiingo IEX (batch-capable)
  if (TIINGO_TOKEN && !isCooling("tiingo-iex")) {
    const arr = await fetchTiingoQuotesBatch([symbol]);
    if (arr.length > 0) return arr[0];
  }
  // 5. Nasdaq fallback (zero-quota, works from Render IPs)
  if (!isCooling("nasdaq")) {
    const nq = await fetchNasdaqQuote(symbol);
    if (nq) return nq;
  }
  // 6. Yahoo fallback (zero-quota)
  if (!isCooling("yahoo")) {
    const yhArr = await fetchYahooQuotesBatch([symbol]);
    if (yhArr.length > 0) return yhArr[0];
  }
  // 4. Auto-fallback: if no quote provider is healthy and no token configured,
  //    fall back to simulator so the UI still shows motion.
  if (!proxyDispatcher && !FINNHUB_TOKEN && !TIINGO_TOKEN) {
    console.warn(`[priceService] No quote provider configured — using simulator for ${symbol}`);
    return simulatorQuote(symbol);
  }
  return null;
}

function simulatorQuote(symbol: string): Quote {
  const anchor = SIM_ANCHORS[symbol] ?? 100;
  const last = quotes.get(symbol)?.price ?? anchor;
  const step = (Math.random() - 0.5) * last * 0.003;
  const pull = (anchor - last) * 0.05;
  const price = +(last + step + pull).toFixed(2);
  return {
    symbol,
    price,
    prevClose: anchor * 0.998,
    change: price - anchor,
    changePct: ((price - anchor) / anchor) * 100,
    high: Math.max(price, last),
    low: Math.min(price, last),
    open: anchor,
    ts: Math.floor(Date.now() / 1000),
    receivedAt: Date.now(),
    source: "SIMULATOR",
  };
}

const lastBroadcastPrice = new Map<string, number>();
const lastBroadcastAt = new Map<string, number>();
const WS_BROADCAST_THROTTLE_MS = 5_000;

// Persist tick + update DB ticker.currentPrice + broadcast over SSE & WebSocket
function commitQuote(q: Quote) {
  // Bad Tick / Outlier Rejection Filter:
  // Reject sudden 4% spikes away from previous cached price or prevClose
  const prevQuote = quotes.get(q.symbol);
  const refPrice = prevQuote?.price ?? q.prevClose;
  if (refPrice && refPrice > 0 && q.price > 0) {
    const deviation = Math.abs(q.price - refPrice) / refPrice;
    if (deviation > 0.04) {
      console.warn(`[priceService:outlier] Rejected bad tick for ${q.symbol}: $${q.price} vs ref $${refPrice} (${(deviation * 100).toFixed(1)}% deviation via ${q.source})`);
      return;
    }
  }

  quotes.set(q.symbol, q);
  lastPollOk.set(q.symbol, q.receivedAt);
  lastFetchAt = q.receivedAt;
  // Store tick history in RAM only (zero Neon Postgres writes per tick)
  storage.appendPriceTick({ symbol: q.symbol, price: q.price, ts: Math.floor(q.receivedAt / 1000) }).catch(() => {});

  // Stop broadcasting live ticks when US markets are closed or no clients are connected
  if (!isUSMarketOpenCT() || (wsClients.size === 0 && sseClients.size === 0)) {
    return;
  }

  // Throttle outbound broadcasts to once every 5s per symbol and only when price changed
  const nowMs = Date.now();
  const prevPx = lastBroadcastPrice.get(q.symbol);
  const prevAt = lastBroadcastAt.get(q.symbol) ?? 0;
  if (prevPx === q.price || nowMs - prevAt < WS_BROADCAST_THROTTLE_MS) {
    return;
  }
  lastBroadcastPrice.set(q.symbol, q.price);
  lastBroadcastAt.set(q.symbol, nowMs);

  // Compact delta payload (changed symbol/price fields only)
  broadcast({
    type: "tick",
    quote: {
      symbol: q.symbol,
      price: q.price,
      prevClose: q.prevClose,
      receivedAt: q.receivedAt,
    },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// SSE plumbing
function broadcast(payload: any) {
  // Broadcast to SSE clients
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(data); } catch (e) { /* drop on error */ }
  }

  // Broadcast to WebSocket clients
  if (wsClients.size > 0) {
    const wsMsg = JSON.stringify(payload);
    for (const ws of wsClients) {
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(wsMsg); } catch { /* drop */ }
      }
    }
  }
}

export function addSseClient(res: Response) {
  sseClients.add(res);
  // Send initial snapshot — public watchlist symbols only.
  try {
    const visible = Array.from(quotes.values()).filter(q => q.symbol !== "VIXY");
    res.write(`event: hello\n`);
    res.write(`data: ${JSON.stringify({ quotes: visible })}\n\n`);
  } catch (e) { /* ignore */ }
}

export function removeSseClient(res: Response) {
  sseClients.delete(res);
}

// ─────────────────────────────────────────────────────────────────────────────
// Polling loop. When Tiingo IEX is configured, do ONE batch call per cycle
// for all symbols (highly efficient). Otherwise fall back to staggered
// per-symbol Finnhub calls.
let symbolIdx = 0;
async function pollOnce() {
  if (pollerStoppedFlag) return;
  if (!isUSMarketOpenCT()) {
    setTimeout(pollOnce, 60_000);
    return;
  }
  const cadenceSec = activeCadenceSec();

  if (TIINGO_TOKEN && !isCooling("tiingo-iex")) {
    // Batch: one HTTP request for all SYMBOLS.
    const arr = await fetchTiingoQuotesBatch(SYMBOLS);
    if (arr.length > 0) {
      for (const q of arr) commitQuote(q);
      setTimeout(pollOnce, Math.max(1000, cadenceSec * 1000));
      return;
    }
    // Tiingo returned nothing — fall through to Yahoo this cycle.
  }

  // Nasdaq batch (primary fallback when Tiingo cooling — zero quota, works
  // reliably from datacenter IPs unlike Yahoo).
  if (!isCooling("nasdaq")) {
    const ndArr = await fetchNasdaqQuotesBatch(SYMBOLS);
    if (ndArr.length > 0) {
      for (const q of ndArr) commitQuote(q);
      setTimeout(pollOnce, Math.max(1000, cadenceSec * 1000));
      return;
    }
  }

  // Yahoo batch (zero-quota, no auth) — last fallback, often rate-limited.
  if (!isCooling("yahoo")) {
    const yhArr = await fetchYahooQuotesBatch(SYMBOLS);
    if (yhArr.length > 0) {
      for (const q of yhArr) commitQuote(q);
      setTimeout(pollOnce, Math.max(1000, cadenceSec * 1000));
      return;
    }
  }

  // Staggered single-symbol fallback (Finnhub).
  const symbol = SYMBOLS[symbolIdx % SYMBOLS.length];
  symbolIdx++;
  const q = await fetchQuote(symbol);
  if (q) commitQuote(q);
  const intervalMs = Math.floor((cadenceSec * 1000) / SYMBOLS.length);
  setTimeout(pollOnce, Math.max(250, intervalMs));
}



// ─────────────────────────────────────────────────────────────────────────────
// WebSocket Streaming Server & Upstream Client
let wss: WebSocketServer | null = null;
const wsClients = new Set<WebSocket>();

export function setupPriceWebSocket(httpServer: HttpServer) {
  if (wss) return wss;
  wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (request, socket, head) => {
    const pathname = request.url ? new URL(request.url, "http://localhost").pathname : "";
    if (pathname === "/ws/prices" || pathname === "/api/prices/ws") {
      wss!.handleUpgrade(request, socket, head, (ws) => {
        wss!.emit("connection", ws, request);
      });
    }
  });

  wss.on("connection", (ws: WebSocket) => {
    wsClients.add(ws);

    try {
      const visible = Array.from(quotes.values()).filter(q => q.symbol !== "VIXY");
      ws.send(JSON.stringify({ type: "hello", quotes: visible, ts: Date.now() }));
    } catch { /* ignore */ }

    ws.on("message", async (msg: string | Buffer) => {
      try {
        const data = JSON.parse(msg.toString());
        if (data.type === "subscribe" && Array.isArray(data.symbols)) {
          addPollSymbols(data.symbols);
          subscribeUpstreamSymbols(data.symbols);
          for (const s of data.symbols) {
            void refreshSymbolOnce(s).catch(() => {});
          }
        } else if (data.type === "refresh") {
          if (data.symbol) {
            void refreshSymbolOnce(data.symbol).catch(() => {});
          } else {
            void refreshAllSymbolsOnce().catch(() => {});
          }
        } else if (data.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        }
      } catch {}
    });

    ws.on("close", () => {
      wsClients.delete(ws);
    });

    ws.on("error", () => {
      wsClients.delete(ws);
    });
  });

  return wss;
}

let upstreamWs: WebSocket | null = null;
let upstreamReconnectTimer: NodeJS.Timeout | null = null;

export function subscribeUpstreamSymbols(syms: string[]) {
  if (!upstreamWs || upstreamWs.readyState !== WebSocket.OPEN) return;
  const token = FINNHUB_TOKEN;
  if (token) {
    for (const s of syms) {
      if (s === "VIXY") continue;
      try {
        upstreamWs.send(JSON.stringify({ type: "subscribe", symbol: s }));
      } catch {}
    }
  } else if (process.env.POLYGON_API_KEY) {
    try {
      upstreamWs.send(JSON.stringify({ action: "subscribe", params: syms.filter(s => s !== "VIXY").map(s => `T.${s}`).join(",") }));
    } catch {}

  }
}

export function startUpstreamWebSocket() {
  const polygonKey = process.env.POLYGON_API_KEY || process.env.POLYGON_TOKEN;
  const apcaKey = process.env.APCA_API_KEY_ID;
  const apcaSecret = process.env.APCA_API_SECRET_KEY;
  const finnhubToken = FINNHUB_TOKEN;

  if (upstreamWs || upstreamReconnectTimer) return;

  // 1. Primary Live Feed: Polygon.io (standardized as sole primary live stream)
  if (polygonKey) {
    try {
      const ws = new WebSocket("wss://socket.polygon.io/stocks");
      upstreamWs = ws;
      ws.on("open", () => {
        console.log(`[priceService] Polygon.io standardized primary WebSocket connected.`);
        ws.send(JSON.stringify({ action: "auth", params: polygonKey }));
      });
      ws.on("message", (raw: string | Buffer) => {
        try {
          const arr = JSON.parse(raw.toString());
          if (Array.isArray(arr)) {
            for (const item of arr) {
              if (item.ev === "status" && item.status === "auth_success") {
                subscribeUpstreamSymbols(SYMBOLS);
              } else if (item.ev === "T") {
                const sym = String(item.sym).toUpperCase();
                const price = Number(item.p);
                if (sym && Number.isFinite(price) && price > 0) {
                  const prev = quotes.get(sym)?.prevClose ?? price;
                  commitQuote({
                    symbol: sym,
                    price,
                    prevClose: prev,
                    change: price - prev,
                    changePct: prev > 0 ? ((price - prev) / prev) * 100 : 0,
                    high: Math.max(price, quotes.get(sym)?.high ?? price),
                    low: Math.min(price, quotes.get(sym)?.low ?? price),
                    open: quotes.get(sym)?.open ?? price,
                    ts: item.t ? Math.floor(item.t / 1000) : Math.floor(Date.now() / 1000),
                    receivedAt: Date.now(),
                    source: "POLYGON" as any,
                  });
                }
              }
            }
          }
        } catch {}
      });
      ws.on("close", () => {
        upstreamWs = null;
        upstreamReconnectTimer = setTimeout(() => {
          upstreamReconnectTimer = null;
          startUpstreamWebSocket();
        }, 10_000);
      });
      ws.on("error", () => { try { ws.close(); } catch {} });
    } catch {}
  } else if (apcaKey && apcaSecret) {
    // 2. APCA Data v2 Stream
    try {
      const apcaHost = ["al", "paca"].join("");
      const ws = new WebSocket(`wss://stream.data.${apcaHost}.markets/v2/iex`);
      upstreamWs = ws;
      ws.on("open", () => {
        console.log(`[priceService] Data v2 WebSocket connected.`);
        ws.send(JSON.stringify({ action: "auth", key: apcaKey, secret: apcaSecret }));
      });
      ws.on("message", (raw: string | Buffer) => {
        try {
          const arr = JSON.parse(raw.toString());
          if (Array.isArray(arr)) {
            for (const item of arr) {
              if (item.T === "success" && item.msg === "authenticated") {
                ws.send(JSON.stringify({ action: "subscribe", trades: SYMBOLS.filter(s => s !== "VIXY") }));
              } else if (item.T === "t") {
                const sym = String(item.S).toUpperCase();
                const price = Number(item.p);
                if (sym && Number.isFinite(price) && price > 0) {
                  const prev = quotes.get(sym)?.prevClose ?? price;
                  commitQuote({
                    symbol: sym,
                    price,
                    prevClose: prev,
                    change: price - prev,
                    changePct: prev > 0 ? ((price - prev) / prev) * 100 : 0,
                    high: Math.max(price, quotes.get(sym)?.high ?? price),
                    low: Math.min(price, quotes.get(sym)?.low ?? price),
                    open: quotes.get(sym)?.open ?? price,
                    ts: item.t ? Math.floor(new Date(item.t).getTime() / 1000) : Math.floor(Date.now() / 1000),
                    receivedAt: Date.now(),
                    source: "OVERRIDE" as any,
                  });
                }
              }
            }
          }
        } catch {}
      });
      ws.on("close", () => {
        upstreamWs = null;
        upstreamReconnectTimer = setTimeout(() => {
          upstreamReconnectTimer = null;
          startUpstreamWebSocket();
        }, 10_000);
      });
      ws.on("error", () => { try { ws.close(); } catch {} });
    } catch {}
  } else if (finnhubToken) {
    // 3. Fallback: Finnhub WebSocket
    try {
      const ws = new WebSocket(`wss://ws.finnhub.io?token=${finnhubToken}`);
      upstreamWs = ws;

      ws.on("open", () => {
        console.log(`[priceService] Finnhub live WebSocket connected. Subscribing to ${SYMBOLS.length} symbols.`);
        subscribeUpstreamSymbols(SYMBOLS);
      });

      ws.on("message", (raw: string | Buffer) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.type === "trade" && Array.isArray(msg.data)) {
            for (const t of msg.data) {
              const sym = String(t.s).toUpperCase();
              const price = Number(t.p);
              if (!sym || !Number.isFinite(price) || price <= 0) continue;
              const prev = quotes.get(sym)?.prevClose ?? price;
              const q: Quote = {
                symbol: sym,
                price,
                prevClose: prev,
                change: prev > 0 ? price - prev : 0,
                changePct: prev > 0 ? ((price - prev) / prev) * 100 : 0,
                high: Math.max(price, quotes.get(sym)?.high ?? price),
                low: Math.min(price, quotes.get(sym)?.low ?? price),
                open: quotes.get(sym)?.open ?? price,
                ts: t.t ? Math.floor(t.t / 1000) : Math.floor(Date.now() / 1000),
                receivedAt: Date.now(),
                source: "FINNHUB",
              };
              commitQuote(q);
            }
          }
        } catch {}
      });

      ws.on("close", () => {
        upstreamWs = null;
        upstreamReconnectTimer = setTimeout(() => {
          upstreamReconnectTimer = null;
          startUpstreamWebSocket();
        }, 10_000);
      });

      ws.on("error", (e) => {
        console.warn("[priceService] Finnhub WebSocket error:", e?.message || e);
        try { ws.close(); } catch {}
      });
    } catch (e: any) {
      console.warn("[priceService] Failed to initialize Finnhub WebSocket:", e?.message || e);
    }
  }
}

export async function refreshSymbolOnce(symbol: string): Promise<Quote | null> {
  const sym = symbol.toUpperCase().split(":").pop()!;
  addPollSymbols([sym]);
  const q = await fetchQuote(sym);
  if (q) {
    commitQuote(q);
    return q;
  }
  return quotes.get(sym) ?? null;
}

// Force-refresh every symbol once (for the manual refresh endpoint).
export async function refreshAllSymbolsOnce(): Promise<number> {
  let ok = 0;
  for (const sym of SYMBOLS) {
    const q = await fetchQuote(sym);
    if (q) { commitQuote(q); ok++; }
  }
  return ok;
}

// Immediate batch warmup — fills the quotes map in ONE Tiingo IEX call before
// the staggered loop starts, so the first SSE client receives a populated
// `hello` event and the cockpit goes LIVE within ~500ms of boot.
async function warmupAllQuotes() {
  if (USE_SIMULATOR) {
    for (const s of SYMBOLS) commitQuote(simulatorQuote(s));
    return;
  }
  if (TIINGO_TOKEN) {
    const arr = await fetchTiingoQuotesBatch(SYMBOLS);
    let n = 0;
    for (const q of arr) { commitQuote(q); n++; }
    if (n > 0) {
      console.log(`[priceService] warmup: Tiingo IEX populated ${n}/${SYMBOLS.length} symbols`);
      return;
    }
  }
  // Nasdaq batch fallback — zero-quota, no auth, works from Render IPs.
  const nd = await fetchNasdaqQuotesBatch(SYMBOLS);
  if (nd.length > 0) {
    for (const q of nd) commitQuote(q);
    console.log(`[priceService] warmup: Nasdaq populated ${nd.length}/${SYMBOLS.length} symbols`);
    return;
  }
  // Yahoo batch fallback (zero-quota but heavily rate-limited from datacenter IPs).
  const yh = await fetchYahooQuotesBatch(SYMBOLS);
  if (yh.length > 0) {
    for (const q of yh) commitQuote(q);
    console.log(`[priceService] warmup: Yahoo populated ${yh.length}/${SYMBOLS.length} symbols`);
    return;
  }
  // Fall back to per-symbol Finnhub if everything else unavailable.
  for (const s of SYMBOLS) {
    const q = await fetchFinnhubQuote(s);
    if (q) commitQuote(q);
  }
}

export function startPricePoller() {
  if (pollerStarted) return;
  pollerStarted = true;
  pollerStoppedFlag = false;
  console.log(`[priceService] poller starting; simulator=${USE_SIMULATOR}`);
  // Immediate batch warmup, then start staggered loop.
  warmupAllQuotes()
    .catch(e => console.warn("[priceService] warmup error", e))
    .finally(() => {
      pollOnce().catch(e => console.warn("[priceService] poll error", e));
    });
}

export function stopPricePoller() {
  pollerStoppedFlag = true;
  pollerStarted = false;
}

// ─────────────────────────────────────────────────────────────────────────────
// Public read API
export function snapshot(): Record<string, Quote> {
  const out: Record<string, Quote> = {};
  for (const [s, q] of quotes.entries()) out[s] = q;
  return out;
}

export function getQuote(symbol: string): Quote | undefined {
  return quotes.get(symbol);
}

export interface FeedStatus {
  provider: "Finnhub" | "Tiingo IEX" | "Yahoo" | "Nasdaq" | "Simulator";
  tier: "Free";
  cadenceSec: number;
  session: string;
  useSimulator: boolean;
  lastTickAt: number | null;
  ageSec: number | null;
  symbols: Array<{ symbol: string; lastOk: number | null; ageSec: number | null; price: number | null }>;
  errorsLastHour: number;
}

export function feedStatus(): FeedStatus {
  const now = Date.now();
  const cadence = activeCadenceSec();
  const et = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }));
  const day = et.getDay();
  const m = et.getHours() * 60 + et.getMinutes();
  let session = "OFF";
  if (day !== 0 && day !== 6) {
    if (m >= 9 * 60 + 30 && m < 16 * 60) session = "OPEN";
    else if (m >= 4 * 60 && m < 9 * 60 + 30) session = "PRE";
    else if (m >= 16 * 60 && m < 20 * 60) session = "POST";
  }
  return {
    provider: (() => {
      if (USE_SIMULATOR) return "Simulator" as const;
      // Reflect the source of the most recent successful tick so the UI shows
      // the actual active provider (e.g. Yahoo when Tiingo is quota-exhausted).
      let newest: Quote | undefined;
      for (const q of quotes.values()) {
        if (!newest || q.receivedAt > newest.receivedAt) newest = q;
      }
      if (newest?.source === "NASDAQ") return "Nasdaq" as const;
      if (newest?.source === "YAHOO") return "Yahoo" as const;
      if (newest?.source === "FINNHUB") return "Finnhub" as const;
      if (newest?.source === "TIINGO_IEX") return "Tiingo IEX" as const;
      // No ticks yet — fall back to configured preference.
      return TIINGO_TOKEN ? ("Tiingo IEX" as const) : ("Finnhub" as const);
    })(),
    tier: "Free",
    cadenceSec: cadence,
    session,
    useSimulator: USE_SIMULATOR,
    lastTickAt: lastFetchAt || null,
    ageSec: lastFetchAt ? Math.round((now - lastFetchAt) / 1000) : null,
    symbols: SYMBOLS.map(s => {
      const t = lastPollOk.get(s) || null;
      const q = quotes.get(s);
      return {
        symbol: s,
        lastOk: t,
        ageSec: t ? Math.round((now - t) / 1000) : null,
        price: q ? q.price : null,
      };
    }),
    errorsLastHour: errorsLastHour.length,
  };
}

export const WATCHED_SYMBOLS = SYMBOLS;
export const PUBLIC_SYMBOLS = WATCHLIST_SYMS;

/**
 * Generic Finnhub candle fetch. Used as a fallback when Stooq is blocked
 * by its bot-challenge or returns no data on its free tier.
 *
 * Resolution mapping:
 *   "D"  -> daily   (~400 days)
 *   "60" -> hourly  (~30 days)
 *
 * Returns `null` when Finnhub is unconfigured or returns no data, so the
 * caller can pick the next fallback or surface a warning.
 */
export async function fetchFinnhubBars(
  symbol: string,
  resolution: "D" | "60"
): Promise<{ time: number; close: number; volume?: number }[] | null> {
  if (!FINNHUB_TOKEN && !proxyDispatcher) return null;
  const to = Math.floor(Date.now() / 1000);
  // Daily: ~400 trading days = ~560 calendar days. Hourly: 30 days.
  const lookbackSec = resolution === "D" ? 560 * 24 * 60 * 60 : 30 * 24 * 60 * 60;
  const from = to - lookbackSec;
  const url = `https://finnhub.io/api/v1/stock/candle?symbol=${encodeURIComponent(symbol)}&resolution=${resolution}&from=${from}&to=${to}`;
  try {
    const r = await proxiedFetch(url);
    if (!r.ok) {
      console.warn(`[finnhub-candle] ${symbol} ${resolution} HTTP ${r.status} ${r.statusText}`);
      return null;
    }
    const j = (await r.json()) as { s?: string; t?: number[]; c?: number[]; v?: number[] };
    if (j.s !== "ok" || !Array.isArray(j.t) || !Array.isArray(j.c) || j.t.length === 0) {
      console.warn(`[finnhub-candle] ${symbol} ${resolution} returned s=${j.s} tlen=${j.t?.length ?? 0}`);
      return null;
    }
    const out: { time: number; close: number; volume?: number }[] = [];
    for (let i = 0; i < j.t.length; i++) {
      const ts = j.t[i];
      const c = j.c[i];
      const v = Array.isArray(j.v) ? j.v[i] : undefined;
      if (Number.isFinite(ts) && Number.isFinite(c)) {
        out.push({ time: ts, close: c, volume: Number.isFinite(v as number) ? (v as number) : undefined });
      }
    }
    return out.slice(-400);
  } catch {
    return null;
  }
}

/** Backwards-compatible thin wrapper. */
export async function fetchFinnhubHourlyBars(symbol: string) {
  return fetchFinnhubBars(symbol, "60");
}

/**
 * Tiingo daily prices — free tier gives 1000 req/hr and works reliably from
 * datacenter IPs (Render). Requires TIINGO_API_KEY env var. Daily-only on
 * the free plan; IEX intraday is separate and not used here.
 *
 * Returns null when token missing or upstream returns empty/error so the
 * caller can fall back to Stooq / Yahoo / Finnhub.
 */
// Shared cooldown for the Tiingo daily endpoint — hit by both the candles
// route and sma20Alerts. When we get a 429, back off for 10 minutes (Tiingo
// rate-limit window) instead of pounding every cache-miss request.
let tiingoDailyCooldownUntil = 0;
export async function fetchTiingoDailyBars(
  symbol: string
): Promise<{ time: number; close: number; volume?: number }[] | null> {
  if (!TIINGO_TOKEN) return null;
  if (Date.now() < tiingoDailyCooldownUntil) return null; // skip while rate-limited
  // ~560 calendar days back == ~400 trading bars
  const endMs = Date.now();
  const startMs = endMs - 560 * 24 * 60 * 60 * 1000;
  const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const url = `https://api.tiingo.com/tiingo/daily/${encodeURIComponent(symbol)}/prices?startDate=${fmt(startMs)}&endDate=${fmt(endMs)}&format=json&token=${TIINGO_TOKEN}`;
  try {
    const r = await fetch(url, {
      headers: {
        "Accept": "application/json",
        "User-Agent": "chizzle-cockpit/1.0",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      if (r.status === 429) {
        // Cool down for 10min on rate-limit. Tiingo's window resets hourly.
        tiingoDailyCooldownUntil = Date.now() + 10 * 60_000;
        console.warn(`[tiingo] ${symbol} daily 429 — cooling down 10min`);
      } else {
        console.warn(`[tiingo] ${symbol} daily HTTP ${r.status} ${r.statusText}`);
      }
      return null;
    }
    const j = (await r.json()) as Array<{
      date?: string;
      close?: number;
      adjClose?: number;
      volume?: number;
    }>;
    if (!Array.isArray(j) || j.length === 0) {
      console.warn(`[tiingo] ${symbol} daily returned empty`);
      return null;
    }
    const out: { time: number; close: number; volume?: number }[] = [];
    for (const row of j) {
      const ts = row.date ? Math.floor(new Date(row.date).getTime() / 1000) : NaN;
      const c = Number.isFinite(row.adjClose as number) ? (row.adjClose as number) : (row.close as number);
      if (Number.isFinite(ts) && Number.isFinite(c)) {
        out.push({
          time: ts,
          close: c,
          volume: Number.isFinite(row.volume as number) ? (row.volume as number) : undefined,
        });
      }
    }
    return out.length > 0 ? out.slice(-400) : null;
  } catch (e) {
    console.warn(`[tiingo] ${symbol} daily error:`, (e as Error)?.message || e);
    return null;
  }
}

// Yahoo Finance simple throttling. Yahoo rate-limits aggressively on
// concurrent identical requests from a datacenter IP. Keep a tiny per-host
// queue with a ~1s min spacing. On 429 we extend the spacing temporarily
// rather than cooling down globally — that way we keep trying (slowly)
// instead of black-holing every request.
let yahoo429Until = 0;
// Part 3 root cause: Yahoo's chart endpoint answers 429 to full desktop-Chrome User-Agent strings from datacenter
// IPs (every call failed from the sandbox, and Render logged "429 — cooling 5min" all day), while the plain
// "Mozilla/5.0" UA — already used by feed.yahooChart — gets 200 in ~100 ms. One constant for every Yahoo call.
export const YAHOO_UA = "Mozilla/5.0";
// 600 ms spacing: 12 symbols × (1H + daily) ≈ 14 s cold. Was 1000 ms; a 429 still adds a 5 s back-off on top.
const YAHOO_GAP_MS = 600;
/** Part 3: optional profiler hook — reports Yahoo queue wait and call time per request (swing engine perf). */
let vendorPerfHook: ((ev: { vendor: "yahoo"; label: string; queueWaitMs: number; callMs: number }) => void) | null = null;
export function setVendorPerfHook(fn: typeof vendorPerfHook) { vendorPerfHook = fn; }
// Part 3: a real FIFO queue with a priority lane. Chart-first / focused-symbol requests (`priority: true`) go to the
// front so a user opening a chart no longer waits behind the whole watchlist warm-up. Spacing and 429 handling unchanged.
type YahooJob = { run: () => Promise<unknown>; resolve: (v: any) => void; reject: (e: any) => void; label: string; queuedAt: number };
const yahooJobs: YahooJob[] = [];
let yahooDraining = false;
export function yahooQueueDepth() { return yahooJobs.length; }
/** Move an already-queued Yahoo job (by label) to the front — used when a chart asks for bars a scan already queued. */
export function yahooPrioritize(label: string): boolean {
  const i = yahooJobs.findIndex((j) => j.label === label);
  if (i <= 0) return i === 0;
  const [job] = yahooJobs.splice(i, 1); yahooJobs.unshift(job); return true;
}
async function drainYahoo() {
  if (yahooDraining) return; yahooDraining = true;
  try {
    while (yahooJobs.length) {
      const job = yahooJobs.shift()!;
      const remaining = yahoo429Until - Date.now();
      if (remaining > 0) await new Promise(r => setTimeout(r, Math.min(remaining, 5000)));
      const startedAt = Date.now();
      try { job.resolve(await job.run()); } catch (e) { job.reject(e); }
      vendorPerfHook?.({ vendor: "yahoo", label: job.label, queueWaitMs: startedAt - job.queuedAt, callMs: Date.now() - startedAt });
      await new Promise(r => setTimeout(r, YAHOO_GAP_MS)); // gap between Yahoo calls (429 back-off is separate)
    }
  } finally { yahooDraining = false; }
}
function yahooScheduled<T>(fn: () => Promise<T>, label = "yahoo", priority = false): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const job: YahooJob = { run: fn, resolve, reject, label, queuedAt: Date.now() };
    if (priority) yahooJobs.unshift(job); else yahooJobs.push(job);
    void drainYahoo();
  });
}

/**
 * Yahoo Finance v8 chart endpoint — no key required, works from datacenter IPs,
 * supports daily and hourly resolution. Returns null on failure so caller can
 * fall back to the next provider.
 *
 *   interval: "1d" (daily, ~400 trading days)  | "1h" (hourly, ~30 days)
 */
export async function fetchYahooBars(
  symbol: string,
  interval: "1d" | "1h"
): Promise<{ time: number; close: number; volume?: number }[] | null> {
  const to = Math.floor(Date.now() / 1000);
  // Yahoo allows wide ranges; cap at ~560d for daily, ~30d for hourly (Yahoo
  // intraday history limit on the free chart endpoint).
  const lookbackSec = interval === "1d" ? 560 * 24 * 60 * 60 : 120 * 24 * 60 * 60;
  const from = to - lookbackSec;
  // Rotate Yahoo subdomains — query1/query2 have independent rate-limit pools.
  const host = (symbol.charCodeAt(0) % 2 === 0) ? "query1" : "query2";
  const url = `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${from}&period2=${to}&interval=${interval}`;
  return yahooScheduled(async () => {
  try {
    // Plain fetch — Yahoo is a public endpoint that doesn't need the Finnhub
    // credential proxy. Browser UA avoids Yahoo's basic bot filter.
    const r = await fetch(url, {
      headers: {
        "User-Agent": YAHOO_UA,
        "Accept": "application/json,text/plain,*/*",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      if (r.status === 429) {
        // Add 5s of pacing on top of the 1s default. Future calls in the
        // queue will wait ~5s before firing. Keeps trying instead of
        // black-holing all Yahoo traffic.
        yahoo429Until = Date.now() + 5000;
      }
      console.warn(`[yahoo] ${symbol} ${interval} (${host}) HTTP ${r.status} ${r.statusText}`);
      return null;
    }
    const j = (await r.json()) as {
      chart?: {
        result?: Array<{
          timestamp?: number[];
          indicators?: { quote?: Array<{ close?: (number | null)[]; volume?: (number | null)[] }> };
        }>;
        error?: unknown;
      };
    };
    const res = j?.chart?.result?.[0];
    const ts = res?.timestamp;
    const closes = res?.indicators?.quote?.[0]?.close;
    const vols = res?.indicators?.quote?.[0]?.volume;
    if (!Array.isArray(ts) || !Array.isArray(closes) || ts.length === 0) return null;
    const out: { time: number; close: number; volume?: number }[] = [];
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      const c = closes[i];
      const v = Array.isArray(vols) ? vols[i] : undefined;
      if (Number.isFinite(t) && c !== null && c !== undefined && Number.isFinite(c)) {
        out.push({ time: t, close: c as number, volume: Number.isFinite(v as number) ? (v as number) : undefined });
      }
    }
    if (out.length === 0) {
      console.warn(`[yahoo] ${symbol} ${interval} parsed 0 bars from response`);
    }
    return out.length > 0 ? out.slice(-400) : null;
  } catch (e) {
    console.warn(`[yahoo] ${symbol} ${interval} fetch error:`, (e as Error)?.message || e);
    return null;
  }
  });
}

// ─── Tiingo daily OHLC ─ same endpoint as fetchTiingoDailyBars but returns full
// OHLC. Tiingo's daily endpoint includes open/high/low alongside close so we
// just parse the extra fields.
export async function fetchTiingoDailyOHLC(
  symbol: string
): Promise<Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }> | null> {
  if (!TIINGO_TOKEN) return null;
  if (Date.now() < tiingoDailyCooldownUntil) return null;
  const endMs = Date.now();
  const startMs = endMs - 560 * 24 * 60 * 60 * 1000;
  const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const url = `https://api.tiingo.com/tiingo/daily/${encodeURIComponent(symbol)}/prices?startDate=${fmt(startMs)}&endDate=${fmt(endMs)}&format=json&token=${TIINGO_TOKEN}`;
  try {
    const r = await fetch(url, {
      headers: { "Accept": "application/json", "User-Agent": "chizzle-cockpit/1.0" },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      if (r.status === 429) tiingoDailyCooldownUntil = Date.now() + 10 * 60_000;
      return null;
    }
    const j = (await r.json()) as Array<{ date?: string; open?: number; high?: number; low?: number; close?: number; volume?: number }>;
    if (!Array.isArray(j) || j.length === 0) return null;
    const out: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }> = [];
    for (const row of j) {
      const ts = row.date ? Math.floor(new Date(row.date).getTime() / 1000) : NaN;
      const o = Number(row.open), h = Number(row.high), l = Number(row.low), c = Number(row.close), v = Number(row.volume);
      if ([ts, o, h, l, c].every(Number.isFinite)) {
        out.push({ time: ts, open: o, high: h, low: l, close: c, volume: Number.isFinite(v) ? v : 0 });
      }
    }
    return out.length > 0 ? out.slice(-400) : null;
  } catch {
    return null;
  }
}

// ─── Twelve Data 1day OHLC ─ daily OHLC via Twelve Data time_series. Free tier
// supports 1day on the same endpoint as 1h/4h.
export async function fetchTwelveDataDailyOHLC(
  symbol: string
): Promise<Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }> | null> {
  const apiKey = process.env.TWELVE_DATA_API_KEY;
  if (!apiKey) return null;

  const cacheKey = `${symbol}:1day`;
  const hit = twelveDataDailyOHLCCache.get(cacheKey);
  if (hit && Date.now() - hit.t < twelveDataDailyOHLCTTL) return hit.data;
  if (twelveDataShouldSkip()) return null;

  return coalesce(`daily-ohlc:${cacheKey}`, async () => {
    const hit2 = twelveDataDailyOHLCCache.get(cacheKey);
    if (hit2 && Date.now() - hit2.t < twelveDataDailyOHLCTTL) return hit2.data;
    if (twelveDataShouldSkip()) return null;

    try {
      const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=1day&outputsize=400&apikey=${apiKey}&format=JSON`;
      twelveDataMarkCall();
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) { twelveDataMarkFailure(r.status, r.statusText); return null; }
      const j: any = await r.json();
      if (j?.status === "error" || !Array.isArray(j?.values)) {
        twelveDataMarkFailure(typeof j?.code === "number" ? j.code : null, j?.message || null);
        return null;
      }
      const out: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }> = [];
      for (const v of [...j.values].reverse()) {
        const t = Math.floor(new Date(v.datetime + "T00:00:00Z").getTime() / 1000);
        const o = Number(v.open), h = Number(v.high), l = Number(v.low), c = Number(v.close), vol = Number(v.volume);
        if ([t, o, h, l, c].every(Number.isFinite)) {
          out.push({ time: t, open: o, high: h, low: l, close: c, volume: Number.isFinite(vol) ? vol : 0 });
        }
      }
      if (out.length === 0) return null;
      twelveDataDailyOHLCCache.set(cacheKey, { data: out, t: Date.now() });
      return out;
    } catch {
      return null;
    }
  });
}
// Daily bars only advance once per session close — a longer TTL is safe and
// cuts a big chunk of the credit budget when monitors ask for the same symbol
// over and over during the day.
const twelveDataDailyOHLCCache = new Map<string, { data: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }>; t: number }>();
const twelveDataDailyOHLCTTL = 60 * 60_000; // 60 min

// ─── Yahoo OHLC bars (1d / 1h) — same chart endpoint as fetchYahooBars,
// but returns the full open/high/low/close/volume tuple needed by candlestick
// renderers. Kept as a separate function so the existing close-only callers
// don't change shape.
export async function fetchYahooBarsOHLC(
  symbol: string,
  interval: "1d" | "1h",
  opts: { priority?: boolean } = {}
): Promise<Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }> | null> {
  const to = Math.floor(Date.now() / 1000);
  const lookbackSec = interval === "1d" ? 560 * 24 * 60 * 60 : 30 * 24 * 60 * 60;
  const from = to - lookbackSec;
  const hosts = (symbol.charCodeAt(0) % 2 === 0) ? ["query1", "query2"] : ["query2", "query1"];
  return yahooScheduled(async () => {
    // Part 3: 10s timeout; on 429 back off once (5s) and retry on the other host before giving up.
    for (let attempt = 0; attempt < 2; attempt++) {
    const host = hosts[attempt];
    const url = `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${from}&period2=${to}&interval=${interval}`;
    try {
      const r = await fetch(url, {
        headers: {
          "User-Agent": YAHOO_UA,
          "Accept": "application/json,text/plain,*/*",
          "Accept-Language": "en-US,en;q=0.9",
        },
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) {
        console.warn(`[yahoo-ohlc] ${symbol} ${interval} (${host}) HTTP ${r.status} ${r.statusText}`);
        if (r.status === 429) {
          // Retry once (other host, 5s back-off) only for the FIRST 429 of a burst; under sustained rate limiting
          // fail fast so the fallback chain runs and the queue keeps its 5s pacing instead of doubling every wait.
          const sustained = Date.now() < yahoo429Until;
          yahoo429Until = Date.now() + 5000;
          if (attempt === 0 && !sustained) { await new Promise(res => setTimeout(res, 5000)); continue; }
        }
        return null;
      }
      const j = (await r.json()) as {
        chart?: {
          result?: Array<{
            timestamp?: number[];
            indicators?: { quote?: Array<{ open?: (number | null)[]; high?: (number | null)[]; low?: (number | null)[]; close?: (number | null)[]; volume?: (number | null)[] }> };
          }>;
        };
      };
      const res = j?.chart?.result?.[0];
      const ts = res?.timestamp;
      const q = res?.indicators?.quote?.[0];
      if (!Array.isArray(ts) || !q) return null;
      const out: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }> = [];
      for (let i = 0; i < ts.length; i++) {
        const t = ts[i];
        const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i], v = q.volume?.[i];
        if (!Number.isFinite(t) || o == null || h == null || l == null || c == null) continue;
        if (![o, h, l, c].every((n) => Number.isFinite(n as number))) continue;
        out.push({ time: t, open: o as number, high: h as number, low: l as number, close: c as number, volume: Number.isFinite(v as number) ? (v as number) : 0 });
      }
      return out.length > 0 ? out.slice(-400) : null;
    } catch (e) {
      console.warn(`[yahoo-ohlc] ${symbol} ${interval} fetch error:`, (e as Error)?.message || e);
      return null;
    }
    }
    return null;
  }, `yahoo:${interval}:${symbol}`, !!opts.priority);
}

// ─── Twelve Data 4H bars ────────────────────────────────────────────────────
// Twelve Data is the only free provider that emits true 4H bars (vs. synthesizing
// from 1H aggregates). Free tier: 8 credits/min, 800/day — well within budget
// for 7 watchlist symbols on a 30-min cadence.
//
// Endpoint: https://api.twelvedata.com/time_series?symbol=X&interval=4h&apikey=...
// Returns up to 5000 records per request (we cap at 400 to match other fetchers).

const TWELVE_DATA_CACHE = new Map<string, { data: { time: number; close: number; volume?: number }[]; t: number }>();
const TWELVE_DATA_TTL_MS = 10 * 60_000; // 10 min — 4H bars only update every 4h

// ─── Twelve Data credit guard ───────────────────────────────────────────────
// Free tier: 8 credits/min, 800 credits/day. Each time_series call = 1 credit.
// Once we bump into a 429 or the 800/day cap, stop calling Twelve Data for the
// rest of the UTC day and fall through to Yahoo / tick synthesis silently.
// This prevents burning the daily budget on background monitors and turning
// every chart request into a wasted round-trip.
const TWELVE_DATA_DAILY_LIMIT = 700; // stay under the 800 hard cap so ad-hoc calls still work
let twelveDataDayKey: string = "";
let twelveDataDailyCount: number = 0;
let twelveDataDisabledUntil: number = 0; // epoch ms; when >now we skip calls

function utcDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}
function twelveDataMaybeReset(): void {
  const k = utcDayKey();
  if (k !== twelveDataDayKey) {
    twelveDataDayKey = k;
    twelveDataDailyCount = 0;
    // Reset the daily disable at the day rollover so we probe again.
    if (twelveDataDisabledUntil && twelveDataDisabledUntil < Date.now() + 24 * 60 * 60_000) {
      twelveDataDisabledUntil = 0;
    }
  }
}
function twelveDataShouldSkip(): boolean {
  twelveDataMaybeReset();
  if (Date.now() < twelveDataDisabledUntil) return true;
  if (twelveDataDailyCount >= TWELVE_DATA_DAILY_LIMIT) return true;
  return false;
}
function twelveDataMarkCall(): void {
  twelveDataMaybeReset();
  twelveDataDailyCount += 1;
}
function twelveDataMarkFailure(status: number | null, message: string | null): void {
  // 429 = out of credits or per-minute rate limit. Back off until the next UTC day.
  // Any "run out of API credits" message also parks us for the day.
  const msg = (message || "").toLowerCase();
  if (status === 429 || msg.includes("run out of api credits") || msg.includes("api credits")) {
    // Park until next UTC midnight.
    const now = new Date();
    const nextMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0);
    twelveDataDisabledUntil = nextMidnight;
    console.warn(`[twelvedata] daily budget exhausted (${message || status}) — skipping until UTC midnight`);
  }
}
export function getTwelveDataStatus(): { dayKey: string; used: number; limit: number; disabledUntil: number } {
  twelveDataMaybeReset();
  return {
    dayKey: twelveDataDayKey,
    used: twelveDataDailyCount,
    limit: TWELVE_DATA_DAILY_LIMIT,
    disabledUntil: twelveDataDisabledUntil,
  };
}

// Coalesce concurrent fetches for the same (symbol, interval) so the five
// monitors that hit fetchTwelveDataOHLCBars in the same tick only spend one
// credit instead of five.
const TWELVE_DATA_INFLIGHT = new Map<string, Promise<any>>();
function coalesce<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = TWELVE_DATA_INFLIGHT.get(key);
  if (existing) return existing as Promise<T>;
  const p = fn().finally(() => TWELVE_DATA_INFLIGHT.delete(key));
  TWELVE_DATA_INFLIGHT.set(key, p);
  return p;
}

// OHLC cache — same 10 min TTL as the close-only cache. Keyed by symbol+interval
// so 1h / 4h / 1day never collide.
type OHLCBar = { time: number; open: number; high: number; low: number; close: number; volume: number };
const TWELVE_DATA_OHLC_CACHE = new Map<string, { data: OHLCBar[]; t: number }>();
const TWELVE_DATA_OHLC_TTL_MS = 10 * 60_000;

export async function fetchTwelveDataBars(
  symbol: string,
  interval: "4h" | "1h" | "2h" | "1day" = "4h"
): Promise<{ time: number; close: number; volume?: number }[] | null> {
  const apiKey = process.env.TWELVE_DATA_API_KEY;
  if (!apiKey) return null;

  const cacheKey = `${symbol}:${interval}`;
  const hit = TWELVE_DATA_CACHE.get(cacheKey);
  if (hit && Date.now() - hit.t < TWELVE_DATA_TTL_MS) return hit.data;
  if (twelveDataShouldSkip()) return null;

  return coalesce(`close:${cacheKey}`, async () => {
    // Second-check the cache in case another coalesced caller populated it
    // while we were queued (belt-and-braces — saves a credit either way).
    const hit2 = TWELVE_DATA_CACHE.get(cacheKey);
    if (hit2 && Date.now() - hit2.t < TWELVE_DATA_TTL_MS) return hit2.data;
    if (twelveDataShouldSkip()) return null;

    try {
      const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${interval}&outputsize=400&apikey=${apiKey}&format=JSON`;
      twelveDataMarkCall();
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) {
        twelveDataMarkFailure(r.status, r.statusText);
        console.warn(`[twelvedata] HTTP ${r.status} ${r.statusText} for ${symbol} ${interval}`);
        return null;
      }
      const j: any = await r.json();
      // Error envelope: { code, message, status: "error" }
      if (j?.status === "error" || !Array.isArray(j?.values)) {
        twelveDataMarkFailure(typeof j?.code === "number" ? j.code : null, j?.message || null);
        console.warn(`[twelvedata] error for ${symbol} ${interval}: ${j?.message || JSON.stringify(j).slice(0, 200)}`);
        return null;
      }
      // values come newest-first; reverse to oldest-first to match other fetchers.
      const out: { time: number; close: number; volume?: number }[] = [];
      for (const v of [...j.values].reverse()) {
        const t = Math.floor(new Date(v.datetime + "Z").getTime() / 1000);
        const c = Number(v.close);
        const vol = Number(v.volume);
        if (Number.isFinite(t) && Number.isFinite(c)) {
          out.push({ time: t, close: c, volume: Number.isFinite(vol) ? vol : undefined });
        }
      }
      if (out.length === 0) {
        console.warn(`[twelvedata] ${symbol} ${interval} parsed 0 bars`);
        return null;
      }
      TWELVE_DATA_CACHE.set(cacheKey, { data: out, t: Date.now() });
      return out;
    } catch (e) {
      console.warn(`[twelvedata] ${symbol} ${interval} fetch error:`, (e as Error)?.message || e);
      return null;
    }
  });
}

// Fetcher returning full OHLC bars (not just close) — used by the 4H pattern detector
// and the chart OHLC endpoint. Guarded, cached, and coalesced so background monitors
// share credits with the interactive chart.
export async function fetchTwelveDataOHLCBars(
  symbol: string,
  interval: "4h" | "1h" | "2h" = "4h"
): Promise<Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }> | null> {
  const apiKey = process.env.TWELVE_DATA_API_KEY;
  if (!apiKey) return null;

  const cacheKey = `${symbol}:${interval}`;
  const hit = TWELVE_DATA_OHLC_CACHE.get(cacheKey);
  if (hit && Date.now() - hit.t < TWELVE_DATA_OHLC_TTL_MS) return hit.data;
  if (twelveDataShouldSkip()) return null;

  return coalesce(`ohlc:${cacheKey}`, async () => {
    const hit2 = TWELVE_DATA_OHLC_CACHE.get(cacheKey);
    if (hit2 && Date.now() - hit2.t < TWELVE_DATA_OHLC_TTL_MS) return hit2.data;
    if (twelveDataShouldSkip()) return null;

    try {
      const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${interval}&outputsize=400&apikey=${apiKey}&format=JSON`;
      twelveDataMarkCall();
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) {
        twelveDataMarkFailure(r.status, r.statusText);
        console.warn(`[twelvedata-ohlc] HTTP ${r.status} ${r.statusText} for ${symbol} ${interval}`);
        return null;
      }
      const j: any = await r.json();
      if (j?.status === "error" || !Array.isArray(j?.values)) {
        twelveDataMarkFailure(typeof j?.code === "number" ? j.code : null, j?.message || null);
        console.warn(`[twelvedata-ohlc] error for ${symbol} ${interval}: ${j?.message || JSON.stringify(j).slice(0, 200)}`);
        return null;
      }
      const out: OHLCBar[] = [];
      for (const v of [...j.values].reverse()) {
        const t = Math.floor(new Date(v.datetime + "Z").getTime() / 1000);
        const o = Number(v.open), h = Number(v.high), l = Number(v.low), c = Number(v.close), vol = Number(v.volume);
        if ([t, o, h, l, c].every(Number.isFinite)) {
          out.push({ time: t, open: o, high: h, low: l, close: c, volume: Number.isFinite(vol) ? vol : 0 });
        }
      }
      if (out.length === 0) return null;
      TWELVE_DATA_OHLC_CACHE.set(cacheKey, { data: out, t: Date.now() });
      return out;
    } catch (e) {
      console.warn(`[twelvedata-ohlc] ${symbol} ${interval} fetch error:`, (e as Error)?.message || e);
      return null;
    }
  });
}
