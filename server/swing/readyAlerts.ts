// Ready-now notifications. Source of truth = the server-side decision from refreshSymbol():
// a fresh (bars fetched, data not stale) READY_TO_TRADE decision for a watchlist symbol whose
// idempotency key has no event yet creates ONE event in swing_alert_events (existing table,
// no schema change), then delivers in-app / Telegram / browser per the existing alert prefs.
// Telegram failures are recorded and retried with limited backoff; they never block the engine.
import { and, desc, eq, gte } from "drizzle-orm";
import { db } from "../storage";
import { swingAlertEvents } from "@shared/schema";
import type { SwingDecision } from "@shared/swingDecision";
import { activeVersion, effectivePlan } from "@shared/practicePlan";
import { EARLY_EVENT_TYPE, READY_EVENT_TYPE, TELEGRAM_KIND_LABEL, classifyEmail, classifyTelegram, earlyKey, earlyMessage, nextRetryAt, readyKey, readyMessage, type TelegramKind } from "@shared/readyAlerts";
import { sendEmailResend } from "../alert-dispatcher";
import { channelAllowed } from "@shared/priceAlerts";
import { SETUP_NAME } from "./lifecycle";
import { livePermission, onEarlyLook, onReadyDecision } from "./service";
import { alertsEnabled, contactForChannel, loadPrefs } from "./alerts";
import { selectedVersions } from "./plans";
import { getVerifiedTelegramChatId } from "../telegramDispatcher";

const LIVE_URL = "https://chizzle-cockpit-duyn.onrender.com";

// ─── Telegram (plain text, timeout, checked response; the token never leaves the server) ──
export interface TelegramResult { ok: boolean; kind: TelegramKind; httpStatus: number | null; error: string | null; retryAfter: number | null }
export async function telegramSend(chatId: string | null | undefined, text: string): Promise<TelegramResult> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return { ok: false, kind: "CONFIG_MISSING", httpStatus: null, error: "TELEGRAM_BOT_TOKEN is not set on the server", retryAfter: null };
  const verifiedChatId = getVerifiedTelegramChatId(chatId);
  if (!verifiedChatId) {
    console.error("CRITICAL: Invalid or missing numeric TELEGRAM_TARGET_CHAT_ID.");
    return { ok: false, kind: "CONFIG_MISSING", httpStatus: null, error: "CRITICAL: Invalid or missing numeric TELEGRAM_TARGET_CHAT_ID.", retryAfter: null };
  }
  const scrub = (s: string) => s.split(token).join("[token]").slice(0, 200);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: verifiedChatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    });
    const data: any = await res.json().catch(() => ({}));
    if (res.ok && data?.ok) return { ok: true, kind: "SENT", httpStatus: res.status, error: null, retryAfter: null };
    const desc = scrub(String(data?.description ?? res.statusText ?? "unknown"));
    const status = res.ok ? 400 : res.status;
    return { ok: false, kind: classifyTelegram(status, desc), httpStatus: status, error: `Telegram ${status}: ${desc}`, retryAfter: data?.parameters?.retry_after ?? null };
  } catch (e: any) {
    return { ok: false, kind: classifyTelegram(null, "", e?.name), httpStatus: null, error: scrub(`Telegram request failed: ${e?.name === "TimeoutError" ? "timed out after 10s" : e?.message ?? String(e)}`), retryAfter: null };
  }
}

export async function sendTestTelegram() {
  const c = await contactForChannel("telegram");
  const r = await telegramSend(c?.destination, "Chizzle Cockpit — test message. Telegram delivery works.\nPRACTICE ONLY — ANALYSIS, NOT FINANCIAL ADVICE");
  console.log(`[ready-alerts] test telegram: ${r.kind}${r.httpStatus ? ` (${r.httpStatus})` : ""}`);
  return { ok: r.ok, kind: r.kind, label: TELEGRAM_KIND_LABEL[r.kind], httpStatus: r.httpStatus, error: r.error, chat: c ? `chat …${c.destination.slice(-4)}` : null };
}

// ─── Dependencies (injectable for tests; production uses the real DB / prefs / Telegram) ──
const store = {
  findByKey: async (key: string, type: string = READY_EVENT_TYPE) => (await db.select({ id: swingAlertEvents.id }).from(swingAlertEvents)
    .where(and(eq(swingAlertEvents.type, type), eq(swingAlertEvents.condition, key))).limit(1))[0] ?? null,
  insert: async (v: typeof swingAlertEvents.$inferInsert) => (await db.insert(swingAlertEvents).values(v).returning())[0],
  setDelivery: async (id: number, delivery: any) => { await db.update(swingAlertEvents).set({ delivery }).where(eq(swingAlertEvents.id, id)); },
  recent: async (sinceMs: number) => db.select().from(swingAlertEvents)
    .where(and(eq(swingAlertEvents.type, READY_EVENT_TYPE), gte(swingAlertEvents.firedAt, new Date(sinceMs)))).orderBy(desc(swingAlertEvents.id)).limit(50),
};
const deps = {
  store, loadPrefs, contact: () => contactForChannel("telegram"), emailContact: () => contactForChannel("email"), selectedVersions: () => selectedVersions(), livePermission,
  send: (chat: string | null | undefined, text: string) => telegramSend(chat, text),
  sendEmail: (to: string, subject: string, html: string) => sendEmailResend(to, subject, html), enabled: alertsEnabled,
};

// ─── Ready event creation ────────────────────────────────────────────────────
const seen = new Set<string>();               // keys already recorded (memory fast-path; the DB is authoritative)
const pending = new Map<string, Promise<void>>();
export const dailySessionAlertMap = new Map<string, { sent: boolean; timestamp: number }>();

async function deliverTelegram(text: string, attempts: number) {
  const prefs = await deps.loadPrefs();
  const c = await deps.contact();
  const allowed = channelAllowed("telegram", prefs, c ? { id: c.id, enabled: c.enabled } : null);
  if (!allowed.ok) return { status: "skipped", error: allowed.why, attempts, attemptedAt: null as string | null };
  const r = await deps.send(c!.destination, text);
  const at = Date.now();
  const n = attempts + 1;
  if (!r.ok) console.warn(`[ready-alerts] telegram ${r.kind}${r.httpStatus ? ` ${r.httpStatus}` : ""} (attempt ${n})`);
  return r.ok
    ? { status: "sent", kind: r.kind, httpStatus: r.httpStatus, attempts: n, attemptedAt: new Date(at).toISOString() }
    : { status: "failed", kind: r.kind, label: TELEGRAM_KIND_LABEL[r.kind], httpStatus: r.httpStatus, error: r.error, attempts: n, attemptedAt: new Date(at).toISOString(), nextAt: nextRetryAt(r.kind, n, at, r.retryAfter) };
}

const escHtml = (x: string) => x.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]!));
async function deliverEmail(subject: string, lines: string[], attempts: number) {
  const prefs = await deps.loadPrefs();
  if (!prefs.channels.email) return { status: "skipped", error: "Email alerts are switched off", attempts, attemptedAt: null as string | null };
  const c = await deps.emailContact();
  const allowed = channelAllowed("email", prefs, c ? { id: c.id, enabled: c.enabled } : null);
  if (!allowed.ok) return { status: "skipped", error: allowed.why, attempts, attemptedAt: null as string | null };
  const html = lines.map((l) => /^https?:\/\//.test(l) ? `<p><a href="${escHtml(l)}">Open Chizzle Cockpit</a></p>` : `<p style="margin:0 0 6px">${escHtml(l)}</p>`).join("");
  const r = await deps.sendEmail(c!.destination, subject, html);
  const at = Date.now(), n = attempts + 1, kind = classifyEmail(r.ok ? undefined : r.error);
  if (!r.ok) console.warn(`[ready-alerts] email ${kind} (attempt ${n})`);
  return r.ok
    ? { status: "sent", kind: "SENT", attempts: n, attemptedAt: new Date(at).toISOString() }
    : { status: "failed", kind, label: TELEGRAM_KIND_LABEL[kind], error: String(r.error ?? "").slice(0, 200), attempts: n, attemptedAt: new Date(at).toISOString(), nextAt: nextRetryAt(kind, n, at, null) };
}

export async function recordReady(d: SwingDecision, qualifyingBar: string | null): Promise<void> {
  const setup: any = d;
  if (!deps.enabled() || setup.setupStatus !== "READY_TO_TRADE" || setup.hasHardBlock) return;
  const todayKey = new Date().toISOString().slice(0, 10);
  const sessionKey = `${d.symbol.toUpperCase()}-${todayKey}`;
  if (dailySessionAlertMap.get(sessionKey)?.sent) return;
  const key = readyKey(d, qualifyingBar);
  if (seen.has(key)) return;
  const run = pending.get(key);
  if (run) return run;
  const p = (async () => {
    if (await deps.store.findByKey(key)) {
      seen.add(key);
      dailySessionAlertMap.set(sessionKey, { sent: true, timestamp: Date.now() });
      return;
    }
    const prefs = await deps.loadPrefs();
    const sel = await deps.selectedVersions().catch(() => null);
    const v = sel ? activeVersion(d, sel) : null;
    const plan = effectivePlan(d, v);
    const live = deps.livePermission();
    const msg = readyMessage({
      symbol: d.symbol, setupName: d.setupType ? SETUP_NAME[d.setupType] ?? d.setupType : "Setup", timeframe: d.setupTimeframe,
      entry: plan.entry, stop: plan.stop, t1: plan.t1, live, qualifyingBar, planLabel: v ? `Your Plan v${v.version}` : "System plan", url: LIVE_URL,
    });
    const inApp = prefs.channels.in_app;
    // Insert first (the key reserves the event) so a crash mid-send can never cause a duplicate.
    const row = await deps.store.insert({
      alertId: null, symbol: d.symbol, type: READY_EVENT_TYPE, price: d.currentPrice, level: plan.entry, dataSource: d.dataSource, dataStatus: d.dataStatus,
      condition: key, planVersion: v?.version ?? 0, message: msg.inApp,
      delivery: { in_app: { status: inApp ? "delivered" : "skipped", error: inApp ? undefined : "In-app alerts are switched off" }, telegram: { status: "sending", attempts: 0 }, email: { status: "sending", attempts: 0 }, push: { status: prefs.channels.push ? "queued_browser" : "skipped" }, text: msg.text, subject: msg.subject, lines: msg.lines } as any,
      acknowledged: !inApp, acknowledgedAt: inApp ? null : new Date(),
    });
    seen.add(key);
    dailySessionAlertMap.set(sessionKey, { sent: true, timestamp: Date.now() });
    console.log(`[ready-alerts] READY event #${row.id} ${d.symbol} ${key}`);
    const fail = (e: any) => ({ status: "failed", kind: "NETWORK", error: String(e?.message ?? e).slice(0, 160), attempts: 1, attemptedAt: new Date().toISOString(), nextAt: null });
    const [tg, em] = await Promise.all([deliverTelegram(msg.text, 0).catch(fail), deliverEmail(msg.subject, msg.lines, 0).catch(fail)]);
    await deps.store.setDelivery(row.id, { ...(row.delivery as any), telegram: tg, email: em });
  })().catch((e) => { console.error("[ready-alerts]", e?.message ?? e); }).finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
}

/** 30-minute heads-up: one in-app event per setup × 30m bar. No Telegram / email (in-app only by design). */
export async function recordEarly(d: SwingDecision, e: NonNullable<SwingDecision["earlyLook"]>): Promise<void> {
  if (!deps.enabled()) return;
  const key = earlyKey(d.symbol, d.setupType, d.setupTimestamp, e.barEnd);
  if (seen.has(key)) return;
  try {
    if (await deps.store.findByKey(key, EARLY_EVENT_TYPE)) { seen.add(key); return; }
    const prefs = await deps.loadPrefs();
    if (!prefs.channels.in_app) { seen.add(key); return; }
    const text = earlyMessage({ symbol: d.symbol, close: e.close, trigger: e.trigger, barEnd: e.barEnd, oneHourCloseAt: e.oneHourCloseAt });
    await deps.store.insert({ alertId: null, symbol: d.symbol, type: EARLY_EVENT_TYPE, price: e.close, level: e.trigger, dataSource: "yahoo 30m", dataStatus: d.dataStatus,
      condition: key, planVersion: 0, message: text,
      delivery: { in_app: { status: "delivered" }, telegram: { status: "skipped", error: "Heads-ups are in-app only" }, email: { status: "skipped", error: "Heads-ups are in-app only" }, push: { status: "skipped" }, text } as any,
      acknowledged: false, acknowledgedAt: null });
    seen.add(key);
  } catch (err: any) { console.error("[ready-alerts] early", err?.message ?? err); }
}

/** Retry undelivered Telegram for confirmed Ready events (transient failures only, limited backoff). */
let retrying = false;
export async function retryReadyDeliveries(now = Date.now()) {
  if (retrying || !deps.enabled()) return { retried: 0 };
  retrying = true;
  try {
    const rows = await deps.store.recent(now - 24 * 3600_000);
    let retried = 0;
    for (const r of rows) {
      const del = (r.delivery ?? {}) as any;
      // "sending" older than 2 min = the process died mid-send; treat as a failed attempt.
      const needs = (x: any) => !!x && ((x.status === "sending" && now - new Date(r.firedAt).getTime() > 120_000)
        || (x.status === "failed" && x.nextAt && new Date(x.nextAt).getTime() <= now));
      const patch: any = {};
      if (needs(del.telegram)) patch.telegram = await deliverTelegram(del.text ?? r.message, del.telegram.attempts ?? 0);
      if (needs(del.email)) patch.email = await deliverEmail(del.subject ?? `Chizzle: ${r.symbol}`, del.lines ?? [del.text ?? r.message], del.email.attempts ?? 0);
      if (!Object.keys(patch).length) continue;
      await deps.store.setDelivery(r.id, { ...del, ...patch });
      retried++;
    }
    return { retried };
  } finally { retrying = false; }
}

let timer: NodeJS.Timeout | null = null;
export function startReadyAlerts() {
  if (timer) return;
  onReadyDecision((d, bar) => { void recordReady(d, bar); });
  onEarlyLook((d, e) => { void recordEarly(d, e); });
  timer = setInterval(() => {
    if (seen.size > 250) {
      const keep = Array.from(seen).slice(-150);
      seen.clear();
      for (const k of keep) seen.add(k);
    }
    if (dailySessionAlertMap.size > 250) {
      const keepEntries = Array.from(dailySessionAlertMap.entries()).slice(-150);
      dailySessionAlertMap.clear();
      for (const [k, v] of keepEntries) dailySessionAlertMap.set(k, v);
    }
    void (async () => {
      if (pending.size === 0) return;
      const { isUSMarketOpenCT } = await import("../marketHours");
      if (!isUSMarketOpenCT()) return;
      await retryReadyDeliveries();
    })().catch((e) => console.error("[ready-alerts] retry", e?.message ?? e));
  }, 60_000);
  timer.unref?.();
}

export const _test = { seen, pending, deps, reset: () => { seen.clear(); pending.clear(); } };
