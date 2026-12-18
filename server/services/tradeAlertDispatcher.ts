// ============================================================================
//  Server-Side Trade Alert Dispatcher (Telegram + Resend Email)
//  Shared by MarketEngine (automatic READY transitions) and /api/alerts/*
// ============================================================================

import { buildReadyDeskDedupeKey, buildExecutionPayload } from "../../shared/readyAlerts";
import { upsertActiveReadySetup } from "./activeReadyStore";

export interface DispatchTradeAlertInput {
  setupId?: string;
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
  const frontendUrl = (process.env.FRONTEND_URL || "https://chizzle-cockpit-duyn.onrender.com").replace(/\/+$/, "");
  const maxChasePrice = Number(
    input.maxChasePrice ||
      Math.min(entryPrice * 1.0075, entryPrice + (target1_5R - entryPrice) * 0.4)
  );

  // Write/latch into authoritative activeReadySetups BEFORE firing Telegram/Email
  const now = Date.now();
  const latchedSetup = !isTest
    ? upsertActiveReadySetup({
        setupId: input.setupId,
        ticker,
        stage: "READY",
        entryPrice,
        stopLoss,
        target1_5R,
        target2_0R,
        target3_0R: Number((entryPrice + riskPerShare * 3.0).toFixed(2)),
        confirmedAt: new Date(now).toISOString(),
        confirmedAtMs: now,
        confirmedAtLabel: confirmedTime,
        expiresAt: new Date(now + 180 * 60_000).toISOString(),
        expiresAtMs: now + 180 * 60_000,
        maxChasePrice,
        alertSent: true,
        shares,
        allocated,
        dollarRisk,
        equityRiskPct,
        livePrice,
        confirmedCandleTimestamp: candleTs,
      })
    : null;

  // Deduplicate strictly by latched setupId (or fallback candle-bar key)
  const dedupeKey = latchedSetup?.setupId || input.setupId || buildReadyDeskDedupeKey(ticker, candleTs, entryPrice);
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
    if (dispatchAlertsCache.size > 250) {
      for (const [k, ts] of Array.from(dispatchAlertsCache.entries())) {
        if (now - ts >= TWELVE_HOURS_MS || dispatchAlertsCache.size > 250) {
          dispatchAlertsCache.delete(k);
        }
      }
    }
  }

  const expiresAtMs = latchedSetup?.expiresAtMs ?? now + 180 * 60_000;
  const remainingMinutes = Math.max(0, Math.round((expiresAtMs - now) / 60_000));
  const expiresAtLabel = String(
    latchedSetup?.expiresAtLabel ||
      input.expiresAt ||
      new Date(expiresAtMs).toLocaleTimeString("en-US", {
        timeZone: "America/Chicago",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      }) + " CT"
  );

  const exec = buildExecutionPayload(
    latchedSetup ?? {
      ticker,
      entryPrice,
      stopLoss,
      shares,
      allocated,
      dollarRisk,
      equityRiskPct,
      target1_5R,
      target2_0R,
    },
    livePrice,
    frontendUrl
  );

  const textBody = [
    `${isTest ? "🧪 TEST ALERT — " : ""}⚡ CHIZZLE READY TO TRADE: ${exec.ticker} | Live Price: $${livePrice.toFixed(2)} | Confirmed: ${confirmedTime}`,
    ``,
    `⏳ VALIDITY WINDOW:`,
    `• Lasts Until: ${expiresAtLabel} (${remainingMinutes} mins) • Max Chase Price: $${maxChasePrice.toFixed(2)} (Auto-cancels if price runs above this)`,
    ``,
    `📊 EXECUTION PLAN (${exec.shares} Shares • $${exec.allocated.toFixed(2)} Capital):`,
    `• ${exec.orderLine} • Hard Stop (1.0R): $${exec.stopLoss.toFixed(2)} (-$${exec.dollarRisk.toFixed(2)} / ${exec.equityRiskPct.toFixed(2)}% Acct)`,
    `• Target 1 (1.5R): $${exec.t1.toFixed(2)} (+$${exec.profit1.toFixed(2)} / +${exec.pct1}%)`,
    `• Target 2 (2.0R): $${exec.t2.toFixed(2)} (+$${exec.profit2.toFixed(2)} / +${exec.pct2}%)`,
    `• Target 3 (3.0R): $${exec.t3.toFixed(2)} (+$${exec.profit3.toFixed(2)} / +${exec.pct3}%)`,
    ``,
    `📋 FIDELITY OCO:`,
    `${exec.fidelityOcoLine}`,
    ``,
    `🔗 Open in Cockpit: ${exec.cockpitUrl}`,
  ].join("\n");

  const htmlBody = [
    `<div style="font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background:#060913; color:#e2e8f0; padding:20px; border-radius:10px;">`,
    `<h2 style="margin:0 0 12px; color:#34d399;">${isTest ? "🧪 TEST ALERT — " : ""}⚡ CHIZZLE READY TO TRADE: ${exec.ticker}</h2>`,
    `<p style="margin:0 0 10px;">Live Price: <strong>$${livePrice.toFixed(2)}</strong> &nbsp;|&nbsp; Confirmed: <strong>${confirmedTime}</strong></p>`,
    `<p style="margin:0 0 12px; color:#fbbf24;">⏳ Valid Until: <strong>${expiresAtLabel}</strong> (${remainingMinutes} mins) &nbsp;•&nbsp; Max Chase Price: <strong>$${maxChasePrice.toFixed(2)}</strong></p>`,
    `<div style="background:#0d1424; border:1px solid #1e293b; padding:12px; border-radius:8px; margin-bottom:12px;">`,
    `<div style="font-weight:bold; color:#38bdf8; margin-bottom:6px;">📊 EXECUTION PLAN (${exec.shares} Shares • $${exec.allocated.toFixed(2)} Capital)</div>`,
    `<div>• <strong>${exec.orderLine}</strong> • Hard Stop (1.0R): $${exec.stopLoss.toFixed(2)} (-$${exec.dollarRisk.toFixed(2)} / ${exec.equityRiskPct.toFixed(2)}% Acct)</div>`,
    `<div>• Target 1 (1.5R): $${exec.t1.toFixed(2)} (+$${exec.profit1.toFixed(2)} / +${exec.pct1}%)</div>`,
    `<div>• Target 2 (2.0R): $${exec.t2.toFixed(2)} (+$${exec.profit2.toFixed(2)} / +${exec.pct2}%)</div>`,
    `<div>• Target 3 (3.0R): $${exec.t3.toFixed(2)} (+$${exec.profit3.toFixed(2)} / +${exec.pct3}%)</div>`,
    `</div>`,
    `<div style="background:#0d1424; border:1px solid #1e293b; padding:12px; border-radius:8px; margin-bottom:14px;">`,
    `<div style="font-weight:bold; color:#a78bfa; margin-bottom:6px;">📋 FIDELITY OCO</div>`,
    `<div>${exec.fidelityOcoLine}</div>`,
    `</div>`,
    `<p style="margin:0;"><a href="${exec.cockpitUrl}" style="display:inline-block; background:#10b981; color:#020617; font-weight:bold; padding:10px 16px; border-radius:6px; text-decoration:none;">Open in Cockpit</a></p>`,
    `</div>`,
  ].join("");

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
          html: htmlBody,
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
