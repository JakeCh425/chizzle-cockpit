// ============================================================================
//  Server-Side Trade Alert Dispatcher (Telegram + Resend Email)
//  Shared by MarketEngine (automatic READY transitions) and /api/alerts/*
// ============================================================================

import { buildReadyDeskDedupeKey } from "../../shared/readyAlerts";
import { upsertActiveReadySetup } from "./activeReadyStore";

export interface DispatchTradeAlertInput {
  ticker: string;
  stage?: string;
  step?: number;
  is1HCandleClosedGreen?: boolean;
  isPracticeMode?: boolean;
  isTest?: boolean;
  isTestAlert?: boolean;
  entryTouchedAt?: string | null;
  hasEarningsWithin48h?: boolean;
  quoteAgeSeconds?: number;
  entryPrice?: number;
  stopLoss?: number;
  livePrice?: number;
  shares?: number;
  allocated?: number;
  dollarRisk?: number;
  equityRiskPct?: number;
  target1_5R?: number;
  profit1_5R?: number;
  target2_0R?: number;
  profit2_0R?: number;
  confirmedTime?: string;
  confirmedCandleTimestamp?: string;
  expiresAt?: string;
  remainingMinutes?: number;
  maxChasePrice?: number;
}

export interface DispatchTradeAlertResult {
  ok: boolean;
  skipped: boolean;
  reason?: string;
  dedupeKey?: string;
  telegramSent: boolean;
  telegramStatus: number | null;
  telegramError: string | null;
  emailSent: boolean;
  emailStatus: number | null;
  emailError: string | null;
  errors?: string[];
}

export interface DispatchedAlertAuditEntry {
  timestamp: string;
  ticker: string;
  status: "SENT" | "FAILED" | "SKIPPED" | "TEST_SENT";
  reason: string;
  dedupeKey?: string;
}

const dispatchAlertsCache = new Map<string, number>();
let recentDispatchedAlerts: DispatchedAlertAuditEntry[] = [];
let lastAlertSentAt: string | null = null;
let lastError: string | null = null;

function recordDispatchAudit(entry: DispatchedAlertAuditEntry) {
  recentDispatchedAlerts = [entry, ...recentDispatchedAlerts].slice(0, 10);
}

export function getAlertDiagnosticsStatus() {
  const telegramConfigured = Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
  const emailConfigured = Boolean(
    (process.env.RESEND_API_KEY || process.env.SMTP_HOST) && process.env.ALERT_EMAIL_TO
  );
  return {
    ok: true,
    telegramConfigured,
    emailConfigured,
    alertEmailTo: Boolean(process.env.ALERT_EMAIL_TO),
    lastAlertSentAt,
    lastError,
    recentDispatchedAlerts,
  };
}

export async function dispatchTradeAlert(
  input: DispatchTradeAlertInput
): Promise<DispatchTradeAlertResult> {
  const ticker = String(input.ticker || "SPY").trim().toUpperCase();
  const stage = String(input.stage || "").trim().toUpperCase();
  const isTest = Boolean(input.isTest || input.isTestAlert);

  if (!isTest) {
    if (
      stage !== "READY" ||
      input.is1HCandleClosedGreen !== true ||
      input.isPracticeMode === true ||
      input.hasEarningsWithin48h === true
    ) {
      recordDispatchAudit({
        timestamp: new Date().toISOString(),
        ticker,
        status: "SKIPPED",
        reason: "Not eligible for Ready Desk",
      });
      return {
        ok: true,
        skipped: true,
        reason: "Not eligible for Ready Desk",
        telegramSent: false,
        telegramStatus: null,
        telegramError: null,
        emailSent: false,
        emailStatus: null,
        emailError: null,
      };
    }
  }
  const entryPrice = Number(input.entryPrice || 100);
  const stopLoss = Number(input.stopLoss || +(entryPrice * 0.98).toFixed(2));
  const livePrice = Number(input.livePrice || entryPrice);
  const shares = Number(input.shares || 1);
  const allocated = Number(input.allocated || shares * entryPrice);
  const dollarRisk = Number(input.dollarRisk || Math.abs(entryPrice - stopLoss) * shares);
  const equityRiskPct = Number(input.equityRiskPct || 1.0);
  const riskPerShare = Math.max(0.01, Math.abs(entryPrice - stopLoss));
  const target1_5R = Number(input.target1_5R || entryPrice + riskPerShare * 1.5);
  const profit1_5R = Number(input.profit1_5R || (target1_5R - entryPrice) * shares);
  const target2_0R = Number(input.target2_0R || entryPrice + riskPerShare * 2.0);
  const profit2_0R = Number(input.profit2_0R || (target2_0R - entryPrice) * shares);
  const confirmedTime = String(
    input.confirmedTime ||
      new Date().toLocaleTimeString("en-US", {
        timeZone: "America/Chicago",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      }) + " CT"
  );

  const candleTs =
    input.confirmedCandleTimestamp || new Date().toISOString().slice(0, 13); // YYYY-MM-DDTHH
  const dedupeKey = buildReadyDeskDedupeKey(ticker, candleTs, entryPrice);
  const now = Date.now();
  const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

  if (!isTest) {
    const prevSentAt = dispatchAlertsCache.get(dedupeKey);
    if (prevSentAt && now - prevSentAt < TWELVE_HOURS_MS) {
      return {
        ok: true,
        skipped: true,
        dedupeKey,
        telegramSent: false,
        telegramStatus: null,
        telegramError: null,
        emailSent: false,
        emailStatus: null,
        emailError: null,
      };
    }
    dispatchAlertsCache.set(dedupeKey, now);
  }

  const maxChasePrice = Number(
    input.maxChasePrice ||
      Math.min(entryPrice * 1.0075, entryPrice + (target1_5R - entryPrice) * 0.4)
  );

  // Clamp expiresAt to the earlier of confirmedAt + 180 minutes OR 2:45 PM CT (15m before US market close)
  const threeHoursLaterMs = now + Math.min(180, Number(input.remainingMinutes ?? 180)) * 60_000;
  const ctNow = new Date(new Date(now).toLocaleString("en-US", { timeZone: "America/Chicago" }));
  const ct245 = new Date(ctNow);
  ct245.setHours(14, 45, 0, 0);
  const deltaTo245 = ct245.getTime() - ctNow.getTime();
  const cutoff245Ms = deltaTo245 > 0 ? now + deltaTo245 : threeHoursLaterMs;
  const clampedExpiresMs = Math.min(threeHoursLaterMs, cutoff245Ms);
  const remainingMinutes = Math.max(0, Math.round((clampedExpiresMs - now) / 60_000));
  const expiresAtLabel = String(
    input.expiresAt ||
      new Date(clampedExpiresMs).toLocaleTimeString("en-US", {
        timeZone: "America/Chicago",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      }) + " CT"
  );
  const pct1_5R = entryPrice > 0 ? (((target1_5R - entryPrice) / entryPrice) * 100).toFixed(2) : "0.00";
  const pct2_0R = entryPrice > 0 ? (((target2_0R - entryPrice) / entryPrice) * 100).toFixed(2) : "0.00";
  const t1Shares = shares <= 1 ? shares : Math.max(1, Math.floor(shares * 0.5));
  const frontendUrl = (process.env.FRONTEND_URL || "https://chizzle-cockpit-duyn.onrender.com").replace(/\/+$/, "");

  // Write to authoritative activeReadySetups BEFORE firing Telegram/Email (100% 1-to-1 parity with UI)
  if (!isTest) {
    const target3_0R = Number((entryPrice + riskPerShare * 3.0).toFixed(2));
    upsertActiveReadySetup({
      ticker,
      stage: "READY",
      entryPrice,
      stopLoss,
      target1_5R,
      target2_0R,
      target3_0R,
      confirmedAt: confirmedTime,
      confirmedAtMs: now,
      expiresAt: expiresAtLabel,
      expiresAtMs: clampedExpiresMs,
      maxChasePrice,
      alertSent: true,
      shares,
      allocated,
      dollarRisk,
      equityRiskPct,
      livePrice,
      confirmedCandleTimestamp: candleTs,
    });
  }

  const orderType = livePrice > 0 && entryPrice > livePrice ? "BUY STOP-LIMIT" : "BUY LIMIT";
  const textBody = [
    `${isTest ? "🧪 TEST ALERT — " : ""}⚡ CHIZZLE READY TO TRADE: ${ticker} | Live Price: $${livePrice.toFixed(2)} | Confirmed: ${confirmedTime}`,
    ``,
    `⏳ VALIDITY WINDOW:`,
    `• Lasts Until: ${expiresAtLabel} (${remainingMinutes} mins) • Max Chase Price: $${maxChasePrice.toFixed(2)} (Auto-cancels if price runs above this)`,
    ``,
    `📊 EXECUTION PLAN (${shares} Shares • $${allocated.toFixed(2)} Capital):`,
    `• ${orderType}: $${entryPrice.toFixed(2)} • Hard Stop (1.0R): $${stopLoss.toFixed(2)} (-$${dollarRisk.toFixed(2)} / ${equityRiskPct.toFixed(2)}% Acct)`,
    `• Target 1 (1.5R): $${target1_5R.toFixed(2)} (+$${profit1_5R.toFixed(2)} / +${pct1_5R}%) • Target 2 (2.0R): $${target2_0R.toFixed(2)} (+$${profit2_0R.toFixed(2)} / +${pct2_0R}%)`,
    ``,
    `📋 FIDELITY OCO:`,
    `BUY LIMIT ${shares} ${ticker} @ $${entryPrice.toFixed(2)} | OCO: Sell ${t1Shares} sh Limit @ $${target1_5R.toFixed(2)} (50%) / Sell ${shares} sh Stop @ $${stopLoss.toFixed(2)} (100%)`,
    ``,
    `🔗 Open in Cockpit: ${frontendUrl}/#/?ticker=${encodeURIComponent(ticker)}`,
  ].join("\n");

  let telegramSent = false;
  let telegramStatus: number | null = null;
  let telegramError: string | null = null;
  let emailSent = false;
  let emailStatus: number | null = null;
  let emailError: string | null = null;
  const errors: string[] = [];

  const tgToken = process.env.TELEGRAM_BOT_TOKEN;
  const tgChatId = process.env.TELEGRAM_CHAT_ID;
  if (tgToken && tgChatId) {
    try {
      const tgRes = await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: tgChatId, text: textBody }),
      });
      telegramStatus = tgRes.status;
      telegramSent = tgRes.ok;
      if (!tgRes.ok) {
        const bodyText = await tgRes.text().catch(() => "");
        telegramError = `HTTP ${tgRes.status}${bodyText ? `: ${bodyText.slice(0, 180)}` : ""}`;
        errors.push(`Telegram ${telegramError}`);
      }
    } catch (err: any) {
      telegramError = err?.message || String(err);
      errors.push(`Telegram: ${telegramError}`);
    }
  } else {
    telegramError = "Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID";
  }

  const resendKey = process.env.RESEND_API_KEY;
  const emailTo = process.env.ALERT_EMAIL_TO;
  if (resendKey && emailTo) {
    try {
      const subject = `${isTest ? "[TEST] " : ""}⚡ READY TO TRADE: ${ticker} @ $${entryPrice.toFixed(2)} (${shares} sh)`;
      const emRes = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${resendKey}`,
        },
        body: JSON.stringify({
          from: process.env.ALERT_EMAIL_FROM || "Chizzle Alerts <onboarding@resend.dev>",
          to: [emailTo],
          subject,
          text: textBody,
        }),
      });
      emailStatus = emRes.status;
      emailSent = emRes.ok;
      if (!emRes.ok) {
        const bodyText = await emRes.text().catch(() => "");
        emailError = `HTTP ${emRes.status}${bodyText ? `: ${bodyText.slice(0, 180)}` : ""}`;
        errors.push(`Email ${emailError}`);
      }
    } catch (err: any) {
      emailError = err?.message || String(err);
      errors.push(`Email: ${emailError}`);
    }
  } else {
    emailError = "Missing RESEND_API_KEY or ALERT_EMAIL_TO";
  }

  if (telegramSent || emailSent) {
    lastAlertSentAt = new Date().toISOString();
  }
  if (errors.length > 0) {
    lastError = errors.join(" | ");
  } else if (telegramSent || emailSent) {
    lastError = null;
  }

  recordDispatchAudit({
    timestamp: new Date().toISOString(),
    ticker,
    status: isTest ? "TEST_SENT" : telegramSent || emailSent ? "SENT" : "FAILED",
    reason: isTest
      ? "Manual Test Alert"
      : telegramSent || emailSent
      ? `Ready Desk Promotion ($${entryPrice.toFixed(2)})`
      : errors.join(" | ") || "Delivery failed",
    dedupeKey,
  });

  return {
    ok: true,
    skipped: false,
    dedupeKey,
    telegramSent,
    telegramStatus,
    telegramError,
    emailSent,
    emailStatus,
    emailError,
    errors: errors.length > 0 ? errors : undefined,
  };
}
