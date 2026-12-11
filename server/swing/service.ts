// PR 3d — Unified Swing Engine service: settings, per-symbol evaluation with a
// closed-1H cache, scans, chart bars, decision log, and the hourly auto-recompute.
// Only reachable when ENABLE_UNIFIED_SWING_ENGINE is on (or the ?unified=1 QA override).
import { and, desc, eq, gte, lt } from "drizzle-orm";
import { z } from "zod";
import { db, storage } from "../storage";
import { isUSMarketOpenCT } from "../marketHours";
import { getEffectiveRegime } from "../regimeService";
import { addPollSymbols, setVendorPerfHook } from "../priceService";
import { mapLimit, recordSpan, timed } from "./perf";
import { mtfWebhookEvents, swingDecisionLog, swingSettings } from "@shared/schema";
import {
  DEFAULT_SWING_SETTINGS, STATUS_PRIORITY, SETUP_STATUSES, USER_MODES, SIGNAL_MODES, levelsInvalidOf,
  type ScanSelection, type SetupHistoryEntry, type SetupStatus, type SwingDecision, type SwingSettings, type WatchItem,
} from "@shared/swingDecision";
import { dataRulesV2, evaluate, type EvalResult, type ReferenceQuote } from "./lifecycle";
import { buildOverlay, type HistoryScope } from "./markers";
import { fetch1H, fetchDaily, fetchIntraday, fetchQuote, secondVendorReference } from "./feed";
import { aggregate4H, aggregateWeekly, chicago, chicagoTs, dailyClosed, tag1H } from "./bars";
import { scoreSetup, type SetupScore } from "@shared/setupScore";
import type { SwingBar } from "./candleMath";
import { normalizeList, riskNote, selectUniverse } from "./universe";
import { isSetupScoreEnabled, isUnifiedSwingEnabled } from "../featureFlags";
import { planChangeOf, targetDefaultError } from "@shared/practicePlan";
import type { LivePermission } from "@shared/readyAlerts";
import { ProxyAgent, fetch as undiciFetch } from "undici";

const nowSec = () => Math.floor(Date.now() / 1000);

// ─── 5-Day Earnings Shield (Finnhub Calendar Cache — Refreshed Once/Day in RAM) ─
const ETF_SKIP_EARNINGS = new Set(["SPY", "QQQ", "SMH", "XLE", "XLV", "XLI", "XLF", "IWM", "DIA"]);
const EARNINGS_PROXY_URL = process.env.HTTPS_PROXY || process.env.https_proxy || "";
const earningsProxyDispatcher = EARNINGS_PROXY_URL ? new ProxyAgent({ uri: EARNINGS_PROXY_URL }) : null;
const earningsShieldCache = new Map<string, { checkedAt: number; within5Days: boolean; within48h: boolean; daysToEarnings: number | null; hoursToEarnings: number | null; nextEarningsDate: string | null }>();
const earningsOverrideSet = new Set<string>();
const EARNINGS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export function setEarningsOverride(symbol: string, override: boolean): void {
  const sym = symbol.toUpperCase();
  if (override) earningsOverrideSet.add(sym);
  else earningsOverrideSet.delete(sym);
}

export function isEarningsOverridden(symbol: string): boolean {
  return earningsOverrideSet.has(symbol.toUpperCase());
}

function tradingDaysUntil(nowMs: number, targetMs: number): number {
  if (targetMs <= nowMs) return 0;
  let days = 0;
  const cursor = new Date(nowMs);
  cursor.setUTCHours(0, 0, 0, 0);
  const end = new Date(targetMs);
  end.setUTCHours(0, 0, 0, 0);
  while (cursor < end) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const dow = cursor.getUTCDay();
    if (dow >= 1 && dow <= 5) days += 1;
  }
  return days;
}

async function checkEarningsShield(symbol: string): Promise<{ within5Days: boolean; within48h: boolean; daysToEarnings: number | null; hoursToEarnings: number | null; nextEarningsDate: string | null }> {
  const sym = symbol.toUpperCase();
  if (ETF_SKIP_EARNINGS.has(sym)) {
    return { within5Days: false, within48h: false, daysToEarnings: null, hoursToEarnings: null, nextEarningsDate: null };
  }
  const cached = earningsShieldCache.get(sym);
  if (cached && Date.now() - cached.checkedAt < EARNINGS_CACHE_TTL_MS) {
    return { within5Days: cached.within5Days, within48h: cached.within48h, daysToEarnings: cached.daysToEarnings, hoursToEarnings: cached.hoursToEarnings, nextEarningsDate: cached.nextEarningsDate };
  }
  try {
    const start = new Date();
    const end = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
    const from = start.toISOString().slice(0, 10);
    const to = end.toISOString().slice(0, 10);
    const tokenParam = !EARNINGS_PROXY_URL && process.env.FINNHUB_API_KEY
      ? `&token=${encodeURIComponent(process.env.FINNHUB_API_KEY)}`
      : "";
    const url = `https://finnhub.io/api/v1/calendar/earnings?from=${from}&to=${to}&symbol=${encodeURIComponent(sym)}${tokenParam}`;
    const res = earningsProxyDispatcher
      ? await undiciFetch(url, { headers: { Accept: "application/json" }, dispatcher: earningsProxyDispatcher })
      : await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) {
      const empty = { checkedAt: Date.now(), within5Days: false, within48h: false, daysToEarnings: null, hoursToEarnings: null, nextEarningsDate: null };
      earningsShieldCache.set(sym, empty);
      return empty;
    }
    const j: any = await res.json();
    const list: any[] = Array.isArray(j?.earningsCalendar) ? j.earningsCalendar : [];
    const nowMs = Date.now();
    let bestHours: number | null = null;
    let bestDays: number | null = null;
    let bestDate: string | null = null;
    for (const item of list) {
      if (!item?.date) continue;
      // Default to 16:00 ET (21:00 UTC) unless BMO ("bmo" -> 08:30 ET / 13:30 UTC)
      const hourPart = String(item.hour || "").toLowerCase() === "bmo" ? "13:30:00Z" : "21:00:00Z";
      const ts = Date.parse(`${item.date}T${hourPart}`);
      if (!Number.isFinite(ts)) continue;
      const hrs = (ts - nowMs) / 3_600_000;
      const tradingDays = tradingDaysUntil(nowMs, ts);
      if (hrs >= -6 && tradingDays <= 5 && (bestHours === null || hrs < bestHours)) {
        bestHours = Math.max(0, Math.round(hrs));
        bestDays = Math.max(0, tradingDays);
        bestDate = String(item.date);
      }
    }
    const result = {
      checkedAt: Date.now(),
      within5Days: bestDays !== null && bestDays <= 5,
      within48h: bestHours !== null && bestHours <= 48,
      daysToEarnings: bestDays,
      hoursToEarnings: bestHours,
      nextEarningsDate: bestDate,
    };
    earningsShieldCache.set(sym, result);
    return result;
  } catch {
    const empty = { checkedAt: Date.now(), within5Days: false, within48h: false, daysToEarnings: null, hoursToEarnings: null, nextEarningsDate: null };
    earningsShieldCache.set(sym, empty);
    return empty;
  }
}

// ─── Settings ────────────────────────────────────────────────────────────────
export const settingsPatchSchema = z.object({
  userMode: z.enum(USER_MODES).optional(),
  signalMode: z.enum(SIGNAL_MODES).optional(),
  practiceMode: z.boolean().optional(),
  showFormingCards: z.boolean().optional(), showWatchCards: z.boolean().optional(), showLowQualityForming: z.boolean().optional(),
  allowCountertrend: z.boolean().optional(), requireVolume: z.boolean().optional(),
  requireWeeklyAlignment: z.boolean().optional(), requireDailyAlignment: z.boolean().optional(),
  allowEarlyTrigger: z.boolean().optional(), allowFirstPullback: z.boolean().optional(),
  minRrT1: z.number().min(0.5).max(10).optional(),
  linkRiskToProfile: z.boolean().optional(),
  expiryBars4h: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  maxDollarRisk: z.number().min(1).max(100000).optional(),
  maxExtensionPct: z.number().min(0.25).max(5).optional(),
  maxExtensionAtr: z.number().min(0.25).max(5).optional(),
  reconfirmAfter4hBars: z.number().int().min(0).max(20).optional(),
  extensionAtrAnchor: z.enum(["TRIGGER", "DAILY_SMA20"]).optional(),
  retestZoneAtr: z.number().min(0).max(3).optional(),
  retestBelowAtr: z.number().min(0).max(2).optional(),
  a2SetupScope: z.enum(["ALL", "SPEC_LIST"]).optional(),
  intradayLearningMode: z.boolean().optional(),
  maxCustomTickers: z.number().int().min(1).max(50).optional(),
  entryBufferPct: z.number().min(0).max(1).optional(),
  stopBufferAtr: z.number().min(0).max(2).optional(),
  autoRefresh1H: z.boolean().optional(),
  targetDefault: z.object({ method: z.enum(["FIXED_R", "ENGINE", "STRUCTURE"]), t1R: z.number().positive().max(20), t2R: z.number().positive().max(20) })
    .refine((t) => !targetDefaultError(t), (t) => ({ message: targetDefaultError(t) ?? "Invalid target default" })).optional(),
  planAutoRefreshMin: z.union([z.literal(0), z.literal(15), z.literal(30), z.literal(60)]).optional(),
  scoreTimeframe: z.enum(["Daily", "4H", "1H"]).optional(),
  scoreStrict: z.boolean().optional(),
  funding: z.object({
    equityMode: z.enum(["RISK_PROFILE", "MANUAL"]),
    manualEquity: z.number().positive().max(1e9).nullable(), equityUpdatedAt: z.string().datetime().nullable(),
    cash: z.number().min(0).max(1e9).nullable(), cashUpdatedAt: z.string().datetime().nullable(),
    riskPct: z.number().positive().max(100).nullable(),
    reservedOpen: z.number().min(0).max(1e9), reservedPending: z.number().min(0).max(1e9), cashIncludesReservations: z.boolean(),
    feePerTrade: z.number().min(0).max(1e6), bufferPct: z.number().min(0).max(25),
  }).optional(),
}).strict();

let settingsCache: { v: SwingSettings; at: number } | null = null;
export async function loadSettings(): Promise<SwingSettings> {
  if (settingsCache) return settingsCache.v;
  let data: Partial<SwingSettings> = {};
  try { const row = (await db.select().from(swingSettings).where(eq(swingSettings.id, 1)).limit(1))[0]; data = (row?.data as any) ?? {}; } catch { /* table missing → defaults */ }
  const v: SwingSettings = { ...DEFAULT_SWING_SETTINGS, ...data, rthOnly: true, timezone: "America/Chicago" };
  // Part 2: every universe + custom ticker gets polled quotes (fixes STALE on XLE/XLV between 1H closes).
  if (isUnifiedSwingEnabled() && v.watchlist?.length) addPollSymbols(v.watchlist.map((w) => w.symbol));
  v.riskLinkInfo = null;
  if (v.linkRiskToProfile !== false) {
    // Risk link: one source of truth — Settings → Risk Profile drives the swing engine.
    try {
      const main: any = await storage.getSettings();
      const code = String(getEffectiveRegime().code || main?.regime || "yellow").toLowerCase();
      const pct = Number(code === "green" ? main.riskPctGreen : code === "red" ? main.riskPctRed : main.riskPctYellow);
      const equity = Number(main.equity);
      if (equity > 0 && pct > 0) {
        const dollars = Math.max(1, Math.round(equity * pct) / 100);
        v.maxDollarRisk = dollars;
        const minRR = Number(main.minRR);
        if (minRR > 0) v.minRrT1 = minRR;
        v.riskLinkInfo = { equity, regime: code.toUpperCase(), riskPct: pct, dollars, minRR: v.minRrT1 };
      }
    } catch { /* fall back to stored swing values */ }
  }
  v.watchlist = normalizeList(v.watchlist);
  v.universe = v.watchlist.filter((x) => !x.hidden).map((x) => `${x.exchange}:${x.symbol}`);
  settingsCache = { v, at: Date.now() };
  return v;
}
/** Clear cached swing settings + evaluations (called when Risk Profile or regime changes). */
export function invalidateSwingCaches() { settingsCache = null; for (const c of evalCache.values()) c.reeval = true; }

export async function saveSettings(patch: Partial<SwingSettings>): Promise<SwingSettings> {
  const cur = await loadSettings();
  // Keep the user's own stored $ risk / R:R — linked values are derived at read time, never persisted.
  let stored: Partial<SwingSettings> = {};
  try { const row = (await db.select().from(swingSettings).where(eq(swingSettings.id, 1)).limit(1))[0]; stored = (row?.data as any) ?? {}; } catch { /* defaults */ }
  const next: any = { ...cur, maxDollarRisk: stored.maxDollarRisk ?? DEFAULT_SWING_SETTINGS.maxDollarRisk, minRrT1: stored.minRrT1 ?? DEFAULT_SWING_SETTINGS.minRrT1, ...patch };
  delete next.riskLinkInfo;
  next.watchlist = normalizeList(next.watchlist);
  next.universe = next.watchlist.filter((x: WatchItem) => !x.hidden).map((x: WatchItem) => `${x.exchange}:${x.symbol}`);
  await db.insert(swingSettings).values({ id: 1, data: next as any, updatedAt: new Date() })
    .onConflictDoUpdate({ target: swingSettings.id, set: { data: next as any, updatedAt: new Date() } });
  settingsCache = null; for (const c of evalCache.values()) c.reeval = true;
  return loadSettings();
}

// ─── Evaluation (cached per closed RTH hour) ─────────────────────────────────
interface Cached {
  key: string; res: EvalResult; bars1h: SwingBar[]; daily: SwingBar[]; at: number;
  exchange: string; source: string | null; reference: ReferenceQuote | null;
  /** Settings/regime changed — re-run the rules on the cached bars (no network). */
  reeval?: boolean;
}
const evalCache = new Map<string, Cached>();
/** One network refresh per symbol at a time — concurrent callers share it. */
const inflight = new Map<string, Promise<Cached>>();
const hourPart = (key: string) => key.split("|")[1]?.split(":").slice(0, 2).join(":") ?? "";
/** Cache key changes when a new 1H bar closes (or every 10 min outside that, so quotes stay fresh). */
export function barKey(now: number): string {
  const c = chicago(now);
  const hourSlot = c.minutes >= 510 ? Math.floor((c.minutes - 510) / 60) : -1;
  return `${c.ymd}:${hourSlot}:${Math.floor(now / 600)}`;
}

async function tvReference(sym: string, now: number): Promise<ReferenceQuote | null> {
  try {
    const rows = await db.select().from(mtfWebhookEvents)
      .where(and(eq(mtfWebhookEvents.symbol, sym), eq(mtfWebhookEvents.interval, "60"), eq(mtfWebhookEvents.accepted, true), gte(mtfWebhookEvents.barCloseTime, new Date((now - 2 * 3600) * 1000))))
      .orderBy(desc(mtfWebhookEvents.barCloseTime)).limit(1);
    const r = rows[0];
    if (!r || !(r.close > 0)) return null;
    return { symbol: sym, close: r.close, barEnd: Math.floor(new Date(r.barCloseTime as any).getTime() / 1000), source: "tradingview", session: "RTH" };
  } catch { return null; }
}

function runRules(sym: string, exchange: string, h1: SwingBar[], d1: SwingBar[], q: { price: number; ts: number } | null,
  reference: ReferenceQuote | null, s: SwingSettings, now: number, source: string | null): EvalResult {
  const res = evaluate({ symbol: sym, exchange, bars1h: h1, daily: d1, quote: q, reference, settings: s, now, dataSource: source });
  if (!h1.length || !d1.length) {
    res.decision.dataStatus = "ERROR";
    res.decision.whyNotReady = [`Data unavailable for ${sym} (${!h1.length ? "1H bars" : "daily bars"}) — the card stays visible and re-checks on the next closed 1H bar.`, ...res.decision.whyNotReady];
  }
  res.decision.chart = buildOverlay(res, { scope: "ALL" });
  const d = res.decision;
  d.levelsInvalid = levelsInvalidOf(d, { entry: d.entryPrice, stop: d.structuralStop, t1: d.target1 });
  if (isSetupScoreEnabled()) d.setupScore = setupScoreFor(h1, d1, s, now);
  return res;
}

/** Setup Board score on CLOSED bars (same math as chizzle_setup_board.py). Never touches the decision's status/levels. */
export function setupScoreFor(h1: SwingBar[], d1: SwingBar[], s: SwingSettings, now: number): SetupScore | null {
  try {
    const tf = s.scoreTimeframe ?? "Daily";
    const daily = d1.slice().sort((a, z) => a.t - z.t).filter((b) => dailyClosed(b, now));
    const bars = tf === "4H" ? aggregate4H(h1, now).filter((b) => b.closed) : tf === "1H" ? tag1H(h1, now, true).filter((b) => b.closed) : daily;
    return scoreSetup(daily, bars, tf, !!s.scoreStrict);
  } catch { return null; }
}

// ─── Data recovery (v2): bounded-backoff retries + an in-memory event log (no schema change) ─
export interface DataEvent { at: string; symbol: string; kind: "FETCH_FAILED" | "STATUS_CHANGE" | "RETRY_SCHEDULED" | "RECOVERED"; detail: string }
const dataEvents: DataEvent[] = [];
function logDataEvent(symbol: string, kind: DataEvent["kind"], detail: string) {
  dataEvents.unshift({ at: new Date().toISOString(), symbol, kind, detail });
  if (dataEvents.length > 300) dataEvents.length = 300;
  if (kind !== "RETRY_SCHEDULED") console.warn(`[swing-data] ${symbol} ${kind}: ${detail}`);
}
export const readDataEvents = (symbol?: string | null, limit = 100) =>
  dataEvents.filter((e) => !symbol || e.symbol === symbol.toUpperCase()).slice(0, Math.min(300, limit));
const RETRY_BASE_MS = 15_000, RETRY_MAX_MS = 5 * 60_000, RETRY_MAX_ATTEMPTS = 4; // 15s → 30s → 60s → 120s, then wait for the normal refresh (protects vendor credits)
const retries = new Map<string, { attempt: number; timer: NodeJS.Timeout | null; last: number }>();
function scheduleRetry(sym: string, exchange: string, why: string) {
  let r = retries.get(sym) ?? { attempt: 0, timer: null, last: 0 };
  if (!r.timer && Date.now() - r.last > 30 * 60_000) r = { attempt: 0, timer: null, last: 0 }; // new episode
  r.last = Date.now();
  if (r.timer || r.attempt >= RETRY_MAX_ATTEMPTS) return; // one pending retry per symbol; bounded
  const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** r.attempt);
  r.attempt += 1;
  logDataEvent(sym, "RETRY_SCHEDULED", `attempt ${r.attempt}/${RETRY_MAX_ATTEMPTS} in ${Math.round(delay / 1000)}s — ${why}`);
  r.timer = setTimeout(async () => {
    r.timer = null;
    try { const s = await loadSettings(); await refreshSymbol(sym, exchange, s, `${sym}|${barKey(nowSec())}`); } catch { /* next attempt is scheduled by refreshSymbol */ }
  }, delay);
  r.timer.unref?.();
  retries.set(sym, r);
}
function afterRefresh(sym: string, exchange: string, prevStatus: string | undefined, out: Cached, failed: string[]) {
  const st = out.res.decision.dataStatus;
  if (failed.length) logDataEvent(sym, "FETCH_FAILED", `${failed.join(", ")} request(s) failed${out.bars1h.length ? " — kept the last good bars" : ""}`);
  if (prevStatus && prevStatus !== st) logDataEvent(sym, st === "LIVE" ? "RECOVERED" : "STATUS_CHANGE", `${prevStatus} → ${st}: ${out.res.decision.dataHealth?.reason ?? ""}`);
  if (!dataRulesV2()) return;
  if (failed.length || st === "STALE" || st === "ERROR") scheduleRetry(sym, exchange, failed.length ? `${failed.join(", ")} failed` : `data ${st}`);
  else if (st === "LIVE") { const r = retries.get(sym); if (r?.timer) clearTimeout(r.timer); retries.delete(sym); }
}

// ─── Ready-now hook (notifications) + live-risk permission ───────────────────
type ReadyHook = (d: SwingDecision, qualifyingBar: string | null) => void;
let readyHook: ReadyHook | null = null;
export function onReadyDecision(fn: ReadyHook) { readyHook = fn; }
/** Live-risk permission from the market regime — separate from the engine's practice readiness. */
export function livePermission(): LivePermission {
  const r = getEffectiveRegime();
  const allowed = r.code !== "red";
  return { allowed, regime: r.code, source: r.source, reason: allowed ? "" : "Capital Protection is active (red regime) — no new live risk." };
}
/** The closed 1H bar that confirmed the primary setup (falls back to the last closed 1H bar). */
function qualifyingBarOf(res: EvalResult): string | null {
  const d = res.decision;
  const c = res.candidates.find((x) => x.decision === d) ?? res.candidates.find((x) => x.decision.setupType === d.setupType && x.decision.setupTimestamp === d.setupTimestamp);
  const end = c?.events?.reconfirm1h?.end ?? c?.events?.confirm1h?.end; // a re-confirmation is a new qualifying bar
  return end ? new Date(end * 1000).toISOString() : d.lastCompletedBar1H;
}

async function refreshSymbol(sym: string, exchange: string, s: SwingSettings, key: string): Promise<Cached> {
  const running = inflight.get(sym);
  if (running) return running;
  const p = (async () => {
    const now = nowSec(), t0 = Date.now();
    const [h1, d1, q, earningsGuard] = await Promise.all([
      timed("vendor", "bars:1h", sym, () => fetch1H(sym), (r) => `${r.source ?? "none"} ${r.bars.length} bars`),
      timed("vendor", "bars:daily", sym, () => fetchDaily(sym), (r) => `${r.source ?? "none"} ${r.bars.length} bars`),
      timed("vendor", "quote", sym, () => fetchQuote(sym), (r) => r?.source ?? "none"),
      checkEarningsShield(sym),
    ]);
    const lastClosed = tag1H(h1.bars, now, true).filter((b) => b.closed).pop() ?? null;
    const reference = await timed("vendor", "reference", sym, async () => (await tvReference(sym, now)) ?? (h1.source ? await secondVendorReference(sym, h1.source, now, lastClosed?.end ?? null) : null), (r) => r?.source ?? "none");
    const prev = evalCache.get(sym);
    // A failed vendor call keeps the last good bars instead of blanking the chart.
    const bars1h = h1.bars.length ? h1.bars : prev?.bars1h ?? [];
    const daily = d1.bars.length ? d1.bars : prev?.daily ?? [];
    const source = h1.bars.length ? h1.source : prev?.source ?? null;
    const tr = Date.now();
    const res = runRules(sym, exchange, bars1h, daily, q ? { price: q.price, ts: q.ts } : null, reference, s, now, source);
    if (earningsGuard.within5Days) {
      res.decision.earningsShield = true;
      res.decision.daysToEarnings = earningsGuard.daysToEarnings;
      (res.decision as any).earningsWithin48h = earningsGuard.within48h;
      (res.decision as any).hoursToEarnings = earningsGuard.hoursToEarnings;
      (res.decision as any).nextEarningsDate = earningsGuard.nextEarningsDate;
      if (res.decision.setupStatus === "READY_TO_TRADE" && !isEarningsOverridden(sym)) {
        res.decision.setupStatus = "SETUP_CONFIRMED";
        res.decision.riskLabel = `EARNINGS IN ${earningsGuard.daysToEarnings ?? 5} DAYS — SHIELD ACTIVE`;
        res.decision.whyNotReady = [
          `Earnings in ${earningsGuard.daysToEarnings ?? 5} trading day(s) (${earningsGuard.nextEarningsDate ?? "upcoming"}) — auto-promotion blocked unless overridden.`,
          ...(res.decision.whyNotReady || []),
        ];
      }
    }
    recordSpan({ at: new Date(tr).toISOString(), symbol: sym, kind: "rules", label: "rules", ms: Date.now() - tr, ok: true });
    const failed = [!h1.bars.length && "1H bars", !d1.bars.length && "daily bars", !q && "quote"].filter(Boolean) as string[];
    recordSpan({ at: new Date(t0).toISOString(), symbol: sym, kind: "eval", label: "eval:total", ms: Date.now() - t0, ok: !failed.length, note: `${source ?? "none"} · ${res.decision.setupStatus} · ${res.decision.dataStatus}${failed.length ? ` · failed: ${failed.join(", ")}` : ""}` });
    console.log(`[swing-perf] ${sym} eval ${Date.now() - t0}ms (${source ?? "none"}, ${res.decision.dataStatus}${failed.length ? `, failed ${failed.join("/")}` : ""})`);
    // Plan analysis is "successful" only when fresh bars arrived; a quote alone never refreshes (or confirms) the plan.
    res.decision.planRefresh = planChangeOf(prev?.res.decision, res.decision, new Date(now * 1000).toISOString(), !!h1.bars.length && !!d1.bars.length, failed);
    const out: Cached = { key, res, bars1h, daily, at: Date.now(), exchange, source, reference };
    const cur = evalCache.get(sym);
    if (!cur || cur.at <= out.at) evalCache.set(sym, out); // an older response never overwrites a newer snapshot
    afterRefresh(sym, exchange, prev?.res.decision.dataStatus, out, failed);
    // Ready notifications come only from a fresh, newest snapshot of a watchlist symbol —
    // never from a quote-only refresh, stale data, an older response, or a UI render.
    const dd = res.decision;
    if (readyHook && dd.setupStatus === "READY_TO_TRADE" && dd.planRefresh?.ok && dd.dataStatus !== "STALE" && dd.dataStatus !== "ERROR"
      && evalCache.get(sym) === out && s.watchlist?.some((w) => w.symbol === sym && !w.hidden)) {
      try { readyHook(dd, qualifyingBarOf(res)); } catch { /* notifications never block the engine */ }
    }
    void writeLog(res).catch(() => {});
    return out;
  })().finally(() => inflight.delete(sym));
  inflight.set(sym, p);
  return p;
}

export async function evaluateSymbol(item: Pick<WatchItem, "symbol" | "exchange">, opts: { force?: boolean; settings?: SwingSettings; allowStale?: boolean } = {}): Promise<{ res: EvalResult; bars1h: SwingBar[]; daily: SwingBar[] }> {
  const s = opts.settings ?? await loadSettings();
  const now = nowSec(), sym = item.symbol.toUpperCase();
  const key = `${sym}|${barKey(now)}`;
  const hit = evalCache.get(sym);
  if (!opts.force && hit) {
    const sameHour = hourPart(hit.key) === hourPart(key);
    if (hit.reeval && (sameHour || opts.allowStale)) {
      // Settings or regime changed: re-apply rules to cached bars instantly.
      const q = await fetchQuote(sym).catch(() => null);
      const before = hit.res.decision;
      hit.res = runRules(sym, hit.exchange, hit.bars1h, hit.daily, q ? { price: q.price, ts: q.ts } : null, hit.reference, s, now, hit.source);
      // Settings changed (e.g. target default): same bars, so the analysis time stays the bars' analysis time.
      const pi = planChangeOf(before, hit.res.decision, new Date(now * 1000).toISOString(), true, []);
      hit.res.decision.planRefresh = { ...pi, analysisAt: before.planRefresh?.analysisAt ?? pi.analysisAt };
      hit.reeval = false;
    }
    if (hit.key === key) return hit;
    // Same closed hour, only the 10-min quote slot moved (or chart view): serve now, refresh in background.
    if (sameHour || opts.allowStale) { void refreshSymbol(sym, item.exchange, s, key).catch(() => {}); return hit; }
  }
  return refreshSymbol(sym, item.exchange, s, key);
}

/** Bars the swing engine already fetched (no network) — lets legacy charts skip slow vendor chains. */
export function cachedSwingBars(symbol: string): { daily: SwingBar[]; bars1h: SwingBar[] } | null {
  const c = evalCache.get(symbol.toUpperCase());
  return c && (c.daily.length || c.bars1h.length) ? { daily: c.daily, bars1h: c.bars1h } : null;
}

/** Decision with its chart overlay filtered to the requested history scope, plus older setups from the log. */
export async function decisionFor(symbol: string, exchange: string, scope: HistoryScope = "LAST5", force = false): Promise<SwingDecision> {
  const { res } = await evaluateSymbol({ symbol, exchange }, { force });
  const d: SwingDecision = { ...withEarly(res.decision), chart: buildOverlay(res, { scope }) };
  if (scope !== "CURRENT") {
    const older = await historyFromLog(symbol, d.chart!.history.map((h) => h.id));
    d.chart!.history.push(...(scope === "LAST5" ? older.slice(0, Math.max(0, 5 - d.chart!.history.length)) : older));
  }
  return d;
}

// ─── Decision log (RAM-only capped Map — avoids Postgres writes on background ticks) ─
const ramDecisionLogs = new Map<string, any>();
async function writeLog(res: EvalResult) {
  const d = res.decision;
  if (!d.lastCompletedBar1H) return;
  const key = `${d.symbol}:1H:${d.lastCompletedBar1H}`;
  if (ramDecisionLogs.has(key)) return;
  ramDecisionLogs.set(key, { symbol: d.symbol, status: d.setupStatus, at: Date.now() });
  if (ramDecisionLogs.size > 250) {
    const firstKey = ramDecisionLogs.keys().next().value;
    if (firstKey) ramDecisionLogs.delete(firstKey);
  }
}

async function historyFromLog(symbol: string, have: string[]): Promise<SetupHistoryEntry[]> {
  try {
    const rows = await db.select({ decision: swingDecisionLog.decision }).from(swingDecisionLog)
      .where(and(eq(swingDecisionLog.symbol, symbol.toUpperCase()), gte(swingDecisionLog.evaluatedAt, new Date(Date.now() - 30 * 86400_000))))
      .orderBy(desc(swingDecisionLog.barTime)).limit(200);
    const seen = new Set(have), out: SetupHistoryEntry[] = [];
    for (const r of rows) for (const h of ((r.decision as any)?.chart?.history ?? []) as SetupHistoryEntry[]) {
      if (seen.has(h.id)) continue; seen.add(h.id); out.push({ ...h, current: false });
    }
    return out;
  } catch { return []; }
}

export async function readLog(symbol: string | null, limit = 50) {
  const q = db.select().from(swingDecisionLog);
  const rows = await (symbol ? q.where(eq(swingDecisionLog.symbol, symbol.toUpperCase())) : q).orderBy(desc(swingDecisionLog.barTime)).limit(Math.min(500, limit));
  return rows.map(({ decision, ...r }) => r);
}

// ─── Scan (§Q2) — every selected ticker gets an outcome, never an empty list ─
export interface ScanRow { item: WatchItem; riskNote: string; decision: SwingDecision; pending?: boolean; snapshot?: { from: "decision-log" | "cache"; analysisAt: string | null; ageMin: number | null } }
/** Part 3: symbols are evaluated with a small concurrency cap (the vendor queues still space the calls), in priority
 *  order — symbols with armed/active practice trades first, then the focused symbol, then watchlist order. */
export const SCAN_CONCURRENCY = 3;
let priorityHook: (() => Promise<string[]>) | null = null;
/** Part 4 registers armed/active trade symbols here so they load first. */
export function onScanPriority(fn: () => Promise<string[]>) { priorityHook = fn; }
let focusSymbolHint: string | null = null;
export function setFocusHint(sym: string | null) { focusSymbolHint = sym ? sym.toUpperCase() : null; }
async function orderItems(items: WatchItem[]): Promise<WatchItem[]> {
  const first = new Set<string>();
  try { for (const x of (await priorityHook?.()) ?? []) first.add(x.toUpperCase()); } catch { /* best-effort */ }
  const rank = (w: WatchItem) => (first.has(w.symbol.toUpperCase()) ? 0 : w.symbol.toUpperCase() === focusSymbolHint ? 1 : 2);
  return items.slice().sort((a, z) => rank(a) - rank(z) || a.order - z.order);
}
const rowOf = (item: WatchItem, res: EvalResult): ScanRow => ({ item, riskNote: riskNote(item.assetType), decision: { ...withEarly(res.decision), chart: buildOverlay(res, { scope: "CURRENT" }) } });
const finishScan = (sel: ScanSelection, items: WatchItem[], rows: ScanRow[], statusFilter: SetupStatus[], pending: string[]) => {
  rows.sort((a, z) => STATUS_PRIORITY[a.decision.setupStatus] - STATUS_PRIORITY[z.decision.setupStatus] || a.item.order - z.item.order);
  const shown = statusFilter.length ? rows.filter((r) => r.pending || statusFilter.includes(r.decision.setupStatus)) : rows;
  const emptyReason = !items.length ? `No tickers match “${sel}”. Add tickers or reset to the default learning universe.`
    : !shown.length ? `${rows.length} ticker(s) scanned; none match the status filter (${statusFilter.join(", ")}). Clear the filter to see all outcomes.` : null;
  return { selection: sel, scanned: rows.length, rows: shown, emptyReason, evaluatedAt: new Date().toISOString(), livePermission: livePermission(), pending };
};
export async function scan(sel: ScanSelection, symbols: string[] = [], statusFilter: SetupStatus[] = [], force = false) {
  const t0 = Date.now();
  const s = await loadSettings();
  const items = await orderItems(selectUniverse(s.watchlist!, sel, symbols));
  const rows = await mapLimit(items, SCAN_CONCURRENCY, async (item) => {
    try { const { res } = await evaluateSymbol(item, { settings: s, force }); return rowOf(item, res); }
    catch (e: any) { return { item, riskNote: riskNote(item.assetType), decision: errorDecision(item, s, e?.message || "Data unavailable") } as ScanRow; }
  });
  recordSpan({ at: new Date(t0).toISOString(), symbol: null, kind: "scan", label: `scan:${sel}`, ms: Date.now() - t0, ok: true, note: `${items.length} symbols${force ? " (forced)" : ""}` });
  return finishScan(sel, items, rows, statusFilter, []);
}
/** Non-blocking scan (Part 3): return what is already known for every symbol right now — a cached evaluation, or the
 *  last decision persisted in the decision log (labeled with its age) — and start the missing evaluations in the
 *  background. `pending` lists symbols still being evaluated so the UI can show each one as it finishes. */
export async function scanNow(sel: ScanSelection, symbols: string[] = [], statusFilter: SetupStatus[] = []) {
  const s = await loadSettings();
  const items = await orderItems(selectUniverse(s.watchlist!, sel, symbols));
  const pending: string[] = [];
  // Settings changed since the cached evaluation (reeval flag): re-apply rules to the cached bars first — no new
  // bar fetch — so a settings change (score mode, target default…) shows on the very next scan.
  await Promise.all(items.map((item) => { const h = evalCache.get(item.symbol.toUpperCase());
    return h?.reeval ? evaluateSymbol(item, { settings: s, allowStale: true }).catch(() => null) : null; }));
  const rows = items.map((item) => {
    const sym = item.symbol.toUpperCase(), hit = evalCache.get(sym);
    const now = nowSec(), fresh = hit && hourPart(hit.key) === hourPart(`${sym}|${barKey(now)}`);
    if (hit && !fresh) void evaluateSymbol(item, { settings: s, allowStale: true }).catch(() => {}); // same hour passed → refresh behind the scenes
    if (hit) return rowOf(item, hit.res);
    pending.push(sym);
    if (!inflight.has(sym)) void evaluateSymbol(item, { settings: s }).catch(() => {});
    const snap = bootSnapshots.get(sym);
    if (snap) {
      const at = snap.planRefresh?.analysisAt ?? snap.lastCompletedBar1H ?? null;
      const snapshot = { from: "decision-log" as const, analysisAt: at, ageMin: at ? Math.max(0, Math.round((Date.now() - new Date(at).getTime()) / 60000)) : null };
      return { item, riskNote: riskNote(item.assetType), decision: { ...withEarly(snap), evalPending: snapshot }, pending: true, snapshot } as ScanRow;
    }
    return { item, riskNote: riskNote(item.assetType), decision: { ...pendingDecision(item, s), evalPending: { from: "none", analysisAt: null, ageMin: null } }, pending: true } as ScanRow;
  });
  return finishScan(sel, items, rows, statusFilter, pending);
}
function pendingDecision(item: WatchItem, s: SwingSettings): SwingDecision {
  const d = errorDecision(item, s, "evaluation in progress");
  d.whyNotReady = [`Evaluating ${item.symbol} — fetching bars and running the rules. This row updates by itself.`];
  d.nextAction = "Evaluating…";
  return d;
}

// ─── Boot snapshots (Part 3): last persisted decision per symbol from swing_decision_log — no schema change.
// Shown instantly on boot, labeled with age, and replaced as soon as the live evaluation lands.
const bootSnapshots = new Map<string, SwingDecision>();
export async function loadBootSnapshots(symbols: string[]): Promise<number> {
  const t0 = Date.now();
  try {
    const rows = await db.select({ symbol: swingDecisionLog.symbol, decision: swingDecisionLog.decision, evaluatedAt: swingDecisionLog.evaluatedAt }).from(swingDecisionLog)
      .where(gte(swingDecisionLog.evaluatedAt, new Date(Date.now() - 7 * 86400_000))).orderBy(desc(swingDecisionLog.evaluatedAt)).limit(400);
    const want = new Set(symbols.map((x) => x.toUpperCase()));
    for (const r of rows) {
      const sym = r.symbol.toUpperCase();
      if (!want.has(sym) || bootSnapshots.has(sym)) continue;
      const d = r.decision as SwingDecision;
      if (!d || !d.symbol) continue;
      bootSnapshots.set(sym, { ...d, chart: { markers: [], levels: [], zones: [], ...(d.chart ?? {}), history: d.chart?.history ?? [] } as any });
    }
    recordSpan({ at: new Date(t0).toISOString(), symbol: null, kind: "boot", label: "boot:snapshots", ms: Date.now() - t0, ok: true, note: `${bootSnapshots.size}/${want.size} symbols from decision log` });
    return bootSnapshots.size;
  } catch (e: any) {
    recordSpan({ at: new Date(t0).toISOString(), symbol: null, kind: "boot", label: "boot:snapshots", ms: Date.now() - t0, ok: false, note: e?.message });
    return 0;
  }
}
export const _bootSnapshots = bootSnapshots;

function errorDecision(item: WatchItem, s: SwingSettings, why: string): SwingDecision {
  const res = evaluate({ symbol: item.symbol, exchange: item.exchange, bars1h: [], daily: [], settings: s, now: nowSec(), dataSource: null });
  res.decision.dataStatus = "ERROR";
  res.decision.whyNotReady = [`Data unavailable for ${item.symbol}: ${why}`, ...res.decision.whyNotReady];
  return res.decision;
}

// ─── Chart bars (§Q3) ────────────────────────────────────────────────────────
export const CHART_TFS = ["15m", "30m", "1H", "4H", "D", "W"] as const;
export type ChartTf = typeof CHART_TFS[number];
export const CHART_RANGES = ["5D", "1M", "3M", "6M", "YTD", "1Y", "ALL"] as const;
export type ChartRange = typeof CHART_RANGES[number];

export function rangeStart(r: ChartRange, now: number): number {
  const day = 86400;
  switch (r) {
    case "5D": return now - 7 * day; case "1M": return now - 31 * day; case "3M": return now - 92 * day;
    case "6M": return now - 183 * day; case "1Y": return now - 366 * day; case "ALL": return 0;
    case "YTD": return chicagoTs(`${chicago(now).ymd.slice(0, 4)}-01-01`, 0);
  }
}

export async function chartBars(symbol: string, exchange: string, tf: ChartTf, range: ChartRange, extended = false) {
  const now = nowSec(), sym = symbol.toUpperCase();
  const s = await loadSettings();
  let bars: (SwingBar & { closed?: boolean })[] = [], source: string | null = null, error: string | undefined;
  const signalTf = tf === "1H" || tf === "4H" || tf === "D" || tf === "W" || !!s.intradayLearningMode;
  if (tf === "15m" || tf === "30m") {
    const r = await fetchIntraday(sym, tf); source = r.source; error = r.error;
    bars = extended ? r.bars : r.bars.filter((b) => { const m = chicago(b.t).minutes; return m >= 510 && m < 900; });
  } else if (tf === "1H" || tf === "4H") {
    // Part 3: bars first. Cached bars are served instantly; otherwise fetch just the bars and let the full
    // evaluation (quote + reference + rules) finish in the background instead of blocking the chart.
    const t0 = Date.now(), hit = evalCache.get(sym);
    let r: { bars: SwingBar[]; source: string | null };
    if (hit?.bars1h.length) { r = { bars: hit.bars1h, source: hit.res.decision.dataSource ?? hit.source }; void evaluateSymbol({ symbol: sym, exchange }, { settings: s, allowStale: true }).catch(() => {}); }
    else { r = await timed("vendor", "bars:1h", sym, () => fetch1H(sym, { priority: true }), (x) => `${x.source ?? "none"} ${x.bars.length} bars (chart-first)`); void evaluateSymbol({ symbol: sym, exchange }, { settings: s, allowStale: true }).catch(() => {}); }
    recordSpan({ at: new Date(t0).toISOString(), symbol: sym, kind: "chart", label: `chart:${tf}`, ms: Date.now() - t0, ok: !!r.bars.length, note: hit?.bars1h.length ? "from cache" : "cold" });
    source = r.source;
    bars = tf === "1H" ? tag1H(r.bars, now, !extended).map((b) => ({ ...b })) : aggregate4H(r.bars, now).map((b) => ({ ...b }));
  } else {
    const t0 = Date.now(), hit = evalCache.get(sym);
    let daily: SwingBar[];
    if (hit?.daily.length) { daily = hit.daily; void evaluateSymbol({ symbol: sym, exchange }, { settings: s, allowStale: true }).catch(() => {}); }
    else { daily = (await timed("vendor", "bars:daily", sym, () => fetchDaily(sym, { priority: true }), (x) => `${x.source ?? "none"} ${x.bars.length} bars (chart-first)`)).bars; void evaluateSymbol({ symbol: sym, exchange }, { settings: s, allowStale: true }).catch(() => {}); }
    recordSpan({ at: new Date(t0).toISOString(), symbol: sym, kind: "chart", label: `chart:${tf}`, ms: Date.now() - t0, ok: !!daily.length, note: hit?.daily.length ? "from cache" : "cold" });
    source = "yahoo";
    bars = tf === "D" ? daily : aggregateWeekly(daily, now).map((b) => ({ ...b }));
  }
  const from = rangeStart(range, now);
  const out = bars.filter((b) => b.t >= from).map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? 0, closed: b.closed ?? true }));
  const lastClosed = [...out].reverse().find((b) => b.closed) ?? null;
  const dec = evalCache.get(sym)?.res.decision;

  // Calculate continuous SMAs across the entire available history (at least 200 previous periods)
  // so the visible range has fully warmed-up, continuous SMA 20, 50, and 200 values.
  const allCloses = bars.map((b) => b.c);
  const computeFullSma = (period) => {
    const res = [];
    let sum = 0;
    for (let i = 0; i < allCloses.length; i++) {
      sum += allCloses[i];
      if (i >= period) sum -= allCloses[i - period];
      res.push(i >= period - 1 ? Number((sum / period).toFixed(4)) : null);
    }
    return res;
  };
  const allSma20 = computeFullSma(20);
  const allSma50 = computeFullSma(50);
  const allSma200 = computeFullSma(200);

  // Map each visible bar in out to its corresponding precalculated SMA value
  const timeToIdx = new Map();
  bars.forEach((b, i) => timeToIdx.set(b.t, i));

  const sma20 = out.map((b) => {
    const idx = timeToIdx.get(b.t);
    return idx != null ? allSma20[idx] : null;
  });
  const sma50 = out.map((b) => {
    const idx = timeToIdx.get(b.t);
    return idx != null ? allSma50[idx] : null;
  });
  const sma200 = out.map((b) => {
    const idx = timeToIdx.get(b.t);
    return idx != null ? allSma200[idx] : null;
  });

  // Up to 200 warmup bars before from for client-side local calculations
  const firstVisibleIdx = bars.findIndex((b) => b.t >= from);
  const warmupStart = Math.max(0, (firstVisibleIdx === -1 ? bars.length : firstVisibleIdx) - 200);
  const warmupBars = (firstVisibleIdx > 0 ? bars.slice(warmupStart, firstVisibleIdx) : []).map((b) => ({
    t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? 0, closed: b.closed ?? true,
  }));

  return {
    symbol: sym, exchange, timeframe: tf, range, session: extended ? "EXTENDED" : "RTH", source, error: out.length ? undefined : (error ?? "Data unavailable"),
    visualOnly: !signalTf, visualOnlyNote: !signalTf ? "15m / 30m are visual only — they never confirm a setup unless Intraday Learning Mode is on." : null,
    quoteTimestamp: dec?.quoteTimestamp ?? null, dataStatus: dec?.dataStatus ?? (out.length ? "DELAYED" : "ERROR"),
    lastCompletedBar: lastClosed ? new Date(lastClosed.t * 1000).toISOString() : null,
    bars: out,
    smas: { sma20, sma50, sma200 },
    warmupBars,
  };
}

// ─── Plan analysis runs: one lock shared by manual, hourly and opt-in interval refreshes ─
// Part 2 — ONE scheduler. Triggers: each closed RTH 1H bar (2–7 min after), the after-close pass
// (15:00 CT close) and one pre-market pass (08:00 CT). "INTERVAL" is kept only so old log rows still type-check;
// the 15/30/60-min interval timer was removed (it conflicted with "next sync after the 1H close").
export type RefreshTrigger = "MANUAL" | "HOURLY_CLOSE" | "AFTER_CLOSE" | "PRE_MARKET" | "INTERVAL";
export const PRE_MARKET_MIN = 8 * 60; // 08:00 CT
/** Per-symbol sync detail shown under the one "Last sync / Next sync" line. */
export interface SymbolSync { symbol: string; source: string | null; quoteAt: string | null; dataStatus: string; analysisAt: string | null; lastBar1H: string | null }
interface RefreshState { running: Promise<RefreshStatus> | null; trigger: RefreshTrigger | null; startedAt: string | null; lastRunAt: number; lastOkAt: string | null; lastAttemptAt: string | null; lastError: string | null; lastTrigger: RefreshTrigger | null; failedSymbols: string[]; runs: number }
const rs: RefreshState = { running: null, trigger: null, startedAt: null, lastRunAt: 0, lastOkAt: null, lastAttemptAt: null, lastError: null, lastTrigger: null, failedSymbols: [], runs: 0 };
export interface RefreshStatus {
  running: boolean; trigger: RefreshTrigger | null; lastTrigger: RefreshTrigger | null;
  lastOkAt: string | null; lastAttemptAt: string | null; lastError: string | null; failedSymbols: string[];
  intervalMin: 0 | 15 | 30 | 60; hourly: boolean; nextAt: string | null; nextKind: RefreshTrigger | null; marketOpen: boolean; runs: number;
  /** Part 2: one sync line everywhere. lastSyncAt = newest successful analysis of any symbol. */
  lastSyncAt: string | null; symbols: SymbolSync[]; schedule: string;
}
const RUN_TIMEOUT_MS = 150_000;
const RTH_OPEN = 510, RTH_CLOSE = 900; // CT minutes (08:30–15:00)
const inSession = (t: number) => { const c = chicago(t); return c.weekday >= 1 && c.weekday <= 5 && c.minutes >= RTH_OPEN + 2 && c.minutes <= RTH_CLOSE + 5; };
/** Next scheduled run (interval during regular hours, or the 1H-close recompute), scanning forward by minute. */
function nextScheduled(s: SwingSettings, nowS: number): { at: number; kind: RefreshTrigger } | null {
  if (s.autoRefresh1H === false) return null; // manual only
  const start = Math.ceil(nowS / 60) * 60;
  for (let t = start; t < start + 5 * 86400; t += 60) {
    const c = chicago(t);
    if (!(c.weekday >= 1 && c.weekday <= 5)) continue;
    if (c.minutes === PRE_MARKET_MIN) return { at: t, kind: "PRE_MARKET" };
    const b = closeBoundaryNear(c.minutes);
    if (b != null && c.minutes - b === 2) return { at: t, kind: b === RTH_CLOSE ? "AFTER_CLOSE" : "HOURLY_CLOSE" };
  }
  return null;
}
export const SCHEDULE_TEXT = "Hourly: 2–7 min after each closed 1H bar (9:30 AM – 3:00 PM CT), plus after the close and a pre-market pass at 8:00 AM CT.";
function symbolSyncs(s: SwingSettings): SymbolSync[] {
  return (s.watchlist ?? []).filter((w) => !w.hidden).map((w) => {
    const c = evalCache.get(w.symbol.toUpperCase()), d = c?.res.decision;
    return { symbol: w.symbol.toUpperCase(), source: c?.source ?? d?.dataSource ?? null, quoteAt: d?.quoteTimestamp ?? null, dataStatus: d?.dataStatus ?? "PENDING",
      analysisAt: d?.planRefresh?.analysisAt ?? (c ? new Date(c.at).toISOString() : null), lastBar1H: d?.lastCompletedBar1H ?? null };
  });
}
export async function refreshStatus(): Promise<RefreshStatus> {
  const s = await loadSettings(); const now = nowSec(); const n = nextScheduled(s, now);
  return {
    running: !!rs.running, trigger: rs.trigger, lastTrigger: rs.lastTrigger,
    // Latest successful analysis from any path (scheduled, manual, or a closed-bar refresh on read).
    lastOkAt: [rs.lastOkAt, ...[...evalCache.values()].map((c) => c.res.decision.planRefresh?.analysisAt ?? null)].filter(Boolean).sort().pop() ?? null, lastAttemptAt: rs.lastAttemptAt, lastError: rs.lastError,
    failedSymbols: rs.failedSymbols, intervalMin: 0 /* interval timer removed in Part 2 */, hourly: s.autoRefresh1H !== false,
    nextAt: n ? new Date(n.at * 1000).toISOString() : null, nextKind: n?.kind ?? null, marketOpen: inSession(now), runs: rs.runs,
    lastSyncAt: [rs.lastOkAt, ...[...evalCache.values()].map((c) => c.res.decision.planRefresh?.analysisAt ?? null)].filter(Boolean).sort().pop() ?? null,
    symbols: symbolSyncs(s), schedule: SCHEDULE_TEXT,
  };
}
/** Full plan recalculation for the watchlist. Overlapping callers join the run already in progress (no duplicate requests). */
export function runPlanAnalysis(trigger: RefreshTrigger): Promise<RefreshStatus> {
  if (rs.running) return rs.running;
  // Provider-friendly: a manual click within 30s of the last run just reports that run.
  if (trigger === "MANUAL" && nowSec() - rs.lastRunAt < 30) return refreshStatus();
  rs.trigger = trigger; rs.startedAt = new Date().toISOString(); rs.lastRunAt = nowSec();
  rs.running = (async () => {
    try {
      // Bounded: a slow / rate-limited vendor can't hold the lock forever. Per-symbol fetches already de-duplicate,
      // so a timed-out run's requests finish in the background and simply land in the cache.
      let to: NodeJS.Timeout | undefined;
      const out = await Promise.race([
        scan("DEFAULT_PLUS_CUSTOM", [], [], true),
        new Promise<never>((_, rej) => { to = setTimeout(() => rej(new Error(`Analysis timed out after ${RUN_TIMEOUT_MS / 1000}s (data provider slow or rate-limited) — showing the last successful snapshot.`)), RUN_TIMEOUT_MS); }),
      ]).finally(() => clearTimeout(to));
      const bad = out.rows.filter((r) => r.decision.planRefresh ? !r.decision.planRefresh.ok : r.decision.dataStatus === "ERROR").map((r) => r.item.symbol);
      rs.failedSymbols = bad; rs.lastAttemptAt = new Date().toISOString(); rs.lastTrigger = trigger; rs.runs += 1;
      if (bad.length < out.rows.length) rs.lastOkAt = rs.lastAttemptAt;
      rs.lastError = bad.length ? `Analysis failed for ${bad.join(", ")} — showing the last successful snapshot.` : null;
    } catch (e: any) {
      rs.lastAttemptAt = new Date().toISOString(); rs.lastTrigger = trigger; rs.lastError = e?.message || "Analysis failed"; rs.runs += 1;
      console.warn(`[swing] ${trigger} plan analysis failed:`, rs.lastError);
    }
  })().then(() => { rs.running = null; rs.trigger = null; return refreshStatus(); });
  return rs.running;
}

// ─── Quote-only status check between bar closes ─────────────────────────────
// Re-applies the rules to the CACHED closed bars with a fresh quote so status (e.g. Ready → Watch Extended)
// tracks price between 1H closes. Never fetches bars, never changes entry / stop / targets (guarded), never
// sends a Ready notification (those need a fresh-bar analysis), and skips a symbol once a new 1H bar has
// closed (the full analysis owns that). Runs inside the existing scheduler — no extra timer.
export const QUOTE_STATUS_EVERY_SEC = 300;
let lastQuoteCheck = 0;
const levelSig = (d: SwingDecision) => [d.setupType, d.setupTimeframe, d.setupTimestamp, d.originalTrigger, d.entryPrice, d.structuralStop, d.target1, d.target2].join("|");
/** Every candidate setup's levels (the primary card may switch setup when one becomes extended — that is a
 *  selection change, not a level change). A quote check is accepted only when no setup's levels moved. */
const levelsSig = (r: EvalResult) => r.candidates.map((c) => levelSig(c.decision)).sort().join("\n");
export async function quoteStatusRefresh(s: SwingSettings, now = nowSec()): Promise<{ checked: string[]; changed: string[]; skipped: string[] }> {
  const checked: string[] = [], changed: string[] = [], skipped: string[] = [];
  for (const w of (s.watchlist ?? []).filter((x) => !x.hidden)) {
    const sym = w.symbol.toUpperCase(), hit = evalCache.get(sym);
    if (!hit || inflight.has(sym) || hourPart(hit.key) !== hourPart(`${sym}|${barKey(now)}`)) { skipped.push(sym); continue; }
    const q = await fetchQuote(sym).catch(() => null);
    if (!q) { skipped.push(sym); continue; }
    const before = hit.res.decision;
    const res = runRules(sym, hit.exchange, hit.bars1h, hit.daily, { price: q.price, ts: q.ts }, hit.reference, s, now, hit.source);
    if (levelsSig(res) !== levelsSig(hit.res)) { skipped.push(sym); continue; } // levels only move on a closed bar
    if (evalCache.get(sym) !== hit) { skipped.push(sym); continue; }                    // a newer full analysis landed
    res.decision.planRefresh = before.planRefresh ? { ...before.planRefresh, quoteCheckAt: new Date(now * 1000).toISOString() } : null;
    hit.res = res; checked.push(sym);
    if (res.decision.setupStatus !== before.setupStatus) { changed.push(sym); void writeLog(res).catch(() => {}); }
  }
  return { checked, changed, skipped };
}

// ─── 30-minute heads-up (mid-hour) ──────────────────────────────────────────
// 1H bars run :30→:30 CT, so the first 30m half closes at :00. For a CONFIRMED setup that is still waiting
// for its closed 1H, a closed 30m above the trigger is shown as an in-app heads-up. It never changes the
// status, the levels, or Ready (the 1H close still decides). Yahoo 30m bars (free); inside the same scheduler.
type EarlyHook = (d: SwingDecision, e: NonNullable<SwingDecision["earlyLook"]>) => void;
let earlyHook: EarlyHook | null = null;
export function onEarlyLook(fn: EarlyHook) { earlyHook = fn; }
const earlyBy = new Map<string, NonNullable<SwingDecision["earlyLook"]> & { setup: string }>();
const setupIdOf = (d: SwingDecision) => `${d.setupType}|${d.setupTimeframe}|${d.setupTimestamp}`;
/** Attach a still-pending heads-up to the decision (dropped once its 1H bar has closed or the setup changed). */
export function withEarly(d: SwingDecision): SwingDecision {
  const e = earlyBy.get(d.symbol);
  if (!e || e.setup !== setupIdOf(d) || d.setupStatus !== "SETUP_CONFIRMED") return d;
  if (d.lastCompletedBar1H && d.lastCompletedBar1H >= e.oneHourCloseAt) return d;
  const { setup, ...early } = e; return { ...d, earlyLook: early };
}
/** Mid-hour boundary (CT minutes) if `min` is 2–7 minutes after one (9:00 … 14:00). */
export function midHourNear(min: number): number | null {
  for (let b = 540; b <= 840; b += 60) if (min - b >= 2 && min - b <= 7) return b;
  return null;
}
export async function earlyLook30m(s: SwingSettings, now = nowSec(), fetch30 = (sym: string) => fetchIntraday(sym, "30m")) {
  const c = chicago(now), b = midHourNear(c.minutes), found: string[] = [];
  if (b == null) return found;
  const barStart = chicagoTs(c.ymd, b - 30), barEnd = chicagoTs(c.ymd, b), oneH = chicagoTs(c.ymd, b + 30);
  for (const w of (s.watchlist ?? []).filter((x) => !x.hidden)) {
    const sym = w.symbol.toUpperCase(), d = evalCache.get(sym)?.res.decision;
    if (!d || d.setupStatus !== "SETUP_CONFIRMED" || d.originalTrigger == null) continue;
    const r = await fetch30(sym).catch(() => null);
    const bar = r?.bars.find((x) => x.t === barStart);
    if (!bar || !(bar.c > d.originalTrigger)) continue;
    const e = { tf: "30m" as const, barStart: new Date(barStart * 1000).toISOString(), barEnd: new Date(barEnd * 1000).toISOString(), close: Math.round(bar.c * 100) / 100,
      trigger: d.originalTrigger, oneHourCloseAt: new Date(oneH * 1000).toISOString() };
    earlyBy.set(sym, { ...e, setup: setupIdOf(d) }); found.push(sym);
    try { earlyHook?.(d, e); } catch { /* never blocks the engine */ }
  }
  return found;
}
let lastEarlySlot = "";

// ─── Auto-recompute on each closed RTH hour (approved) + opt-in interval — one timer ─
let timer: NodeJS.Timeout | null = null, lastSlot = "";
export function startSwingScheduler() {
  if (timer) return;
  // Part 3: vendor queue profiling + boot snapshots (instant, labeled with age), then warm the cache.
  setVendorPerfHook((ev) => {
    const sym = ev.label.split(":")[2] ?? null;
    recordSpan({ at: new Date(Date.now() - ev.queueWaitMs - ev.callMs).toISOString(), symbol: sym, kind: "queue", label: "yahoo:queue-wait", ms: ev.queueWaitMs, ok: true });
  });
  setTimeout(async () => {
    if (!isUnifiedSwingEnabled()) return;
    try { const s = await loadSettings(); await loadBootSnapshots((s.watchlist ?? []).map((w) => w.symbol)); } catch { /* best-effort */ }
    void scan("DEFAULT_PLUS_CUSTOM", [], [], false).catch(() => {});
  }, 1500);
  timer = setInterval(async () => {
    if (!isUnifiedSwingEnabled() || !isUSMarketOpenCT()) return;
    const now = nowSec(), c = chicago(now);
    if (!(c.weekday >= 1 && c.weekday <= 5)) return;
    try {
      const s = await loadSettings();
      // Fire 2–7 min after each closed RTH 1H bar (09:30 … 14:30 CT); the 15:00 close is the after-close pass.
      const b = closeBoundaryNear(c.minutes);
      if (b != null && `${c.ymd}:${b}` !== lastSlot) {
        lastSlot = `${c.ymd}:${b}`;
        if (s.autoRefresh1H !== false) { await runPlanAnalysis(b === RTH_CLOSE ? "AFTER_CLOSE" : "HOURLY_CLOSE"); return; }
      }
      // Pre-market pass (08:00–08:05 CT): bring every symbol current before the open.
      if (c.minutes >= PRE_MARKET_MIN && c.minutes <= PRE_MARKET_MIN + 5 && `${c.ymd}:pre` !== lastSlot) {
        lastSlot = `${c.ymd}:pre`;
        if (s.autoRefresh1H !== false) { await runPlanAnalysis("PRE_MARKET"); return; }
      }
      // Mid-hour (:00 CT): 30-minute heads-up for confirmed setups waiting on their 1H close.
      const mb = midHourNear(c.minutes);
      if (mb != null && `${c.ymd}:${mb}` !== lastEarlySlot) { lastEarlySlot = `${c.ymd}:${mb}`; await earlyLook30m(s, now); }
      // Between bar closes: quote-only status check every 5 min (levels unchanged).
      if (inSession(now) && !rs.running && now - lastQuoteCheck >= QUOTE_STATUS_EVERY_SEC) { lastQuoteCheck = now; await quoteStatusRefresh(s, now); }
    } catch (e: any) { console.warn("[swing] auto-recompute failed:", e?.message || e); }
  }, 60_000);
  timer.unref?.();
}

/** 1H close boundaries (CT minutes). Returns the boundary if `min` is 2–7 minutes after one. */
export function closeBoundaryNear(min: number): number | null {
  for (let b = 570; b <= 900; b += (b === 870 ? 30 : 60)) if (min - b >= 2 && min - b <= 7) return b;
  return null;
}

export const _test = { evalCache, barKey, rs, nextScheduled, inSession, earlyBy, inflight };
export { SETUP_STATUSES };

// ─── Chart Ecosystem Part 1 — read-only accessors for the shared market context (no behavior change) ──
/** The cached engine snapshot (bars + rules result) for a symbol, or null. Never triggers a fetch. */
export function cachedEvalFor(symbol: string): { res: EvalResult; bars1h: SwingBar[]; daily: SwingBar[]; at: number; source: string | null } | null {
  const c = evalCache.get(symbol.toUpperCase());
  return c ? { res: c.res, bars1h: c.bars1h, daily: c.daily, at: c.at, source: c.source } : null;
}
/** The exact decision object the scan rows serve for this result (same as rowOf). */
export function scanDecisionOf(res: EvalResult): SwingDecision {
  return { ...withEarly(res.decision), chart: buildOverlay(res, { scope: "CURRENT" }) };
}
/** Last persisted decision from the boot snapshot (shown while the live evaluation runs). */
export function bootSnapshotOf(symbol: string): SwingDecision | null {
  const s = bootSnapshots.get(symbol.toUpperCase());
  return s ? withEarly(s) : null;
}
