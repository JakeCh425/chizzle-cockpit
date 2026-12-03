import { useSyncExternalStore } from "react";
import type { ConfirmedHeroTrade } from "@/hooks/useStrategyEngine";
import type { ClientNotificationAuditEntry } from "@/hooks/useNotificationAuditLog";

export const safeTrim = (val: any): string => (typeof val === "string" ? val.trim() : "");

export type SetupStage = 1 | 2 | 3;

export interface SetupStageInfo {
  stage: SetupStage;
  stageBadge: string;
  distanceToSma20Pct: number | null;
  supportFloorPrice: number | null;
  testedLine: "10_EMA" | "20_SMA" | "50_SMA" | string | null;
  minsRemaining: number;
  statusText: string;
  isInitializing?: boolean;
}

export interface SetupLifecycleTimestamps {
  entryTouchedAt: string | null;
  confirmedReadyAt: string | null;
  confirmedReadyAtMs?: number | null;
  sessionDate?: string | null;
}

export function getTradingSessionDateCT(now: Date = new Date()): string {
  const ct = new Date(now.toLocaleString("en-US", { timeZone: "America/Chicago" }));
  if (ct.getHours() < 8 || (ct.getHours() === 8 && ct.getMinutes() < 30)) {
    ct.setDate(ct.getDate() - 1);
  }
  const yyyy = ct.getFullYear();
  const mm = String(ct.getMonth() + 1).padStart(2, "0");
  const dd = String(ct.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export interface ReadyValidityWindow {
  confirmedAtMs: number;
  confirmedAtLabel: string;
  expiresAtMs: number;
  expiresAtLabel: string;
  remainingMinutes: number;
  formattedCountdown: string;
  maxChasePrice: number;
}

export type ReadyRemovalReason = "EXPIRED" | "CHASED" | "STOP_BREACHED" | null;

export interface ReadyLifecycleStatus {
  validity: ReadyValidityWindow;
  isStaleQuote: boolean;
  quoteAgeSec: number;
  removalReason: ReadyRemovalReason;
  removalBadge: string | null;
}

/**
 * Computes the sticky READY TO TRADE validity window:
 * - Expires at the earlier of confirmedAt + 3 hours OR 2:45 PM CT (15m before market close)
 * - maxChasePrice = min(entry * 1.0075, entry + (target1_5R - entry) * 0.40)
 */
export function computeReadyValidityWindow(params: {
  confirmedAtMs?: number | null;
  entryPrice: number;
  target1_5R: number;
  nowMs?: number;
}): ReadyValidityWindow {
  const nowMs = params.nowMs ?? Date.now();
  const confirmedAtMs = params.confirmedAtMs && params.confirmedAtMs > 0 ? params.confirmedAtMs : nowMs;
  const threeHoursLater = confirmedAtMs + 3 * 3600_000;

  // Compute today's 2:45 PM CT (14:45 America/Chicago) in epoch ms
  const ctNowStr = new Date(confirmedAtMs).toLocaleString("en-US", { timeZone: "America/Chicago" });
  const ctNow = new Date(ctNowStr);
  const ct245 = new Date(ctNow);
  ct245.setHours(14, 45, 0, 0);
  const deltaTo245 = ct245.getTime() - ctNow.getTime();
  const cutoff245Ms = deltaTo245 > 0 ? confirmedAtMs + deltaTo245 : threeHoursLater;

  const expiresAtMs = Math.min(threeHoursLater, cutoff245Ms);
  const remainingMs = Math.max(0, expiresAtMs - nowMs);
  const remainingMinutes = Math.floor(remainingMs / 60_000);
  const hours = Math.floor(remainingMinutes / 60);
  const mins = remainingMinutes % 60;
  const formattedCountdown = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;

  const entry = Math.max(0, params.entryPrice);
  const t1 = Math.max(entry, params.target1_5R);
  const maxChasePrice = Number(
    Math.min(entry * 1.0075, entry + (t1 - entry) * 0.4).toFixed(2)
  );

  return {
    confirmedAtMs,
    confirmedAtLabel: formatTimeCT(new Date(confirmedAtMs), false),
    expiresAtMs,
    expiresAtLabel: formatTimeCT(new Date(expiresAtMs), false),
    remainingMinutes,
    formattedCountdown,
    maxChasePrice,
  };
}

/**
 * Evaluates live-quote freshness (> 60s lock) and the 3 auto-removal triggers
 * (Time Expired, Moved Above maxChasePrice, or Stop Breached).
 */
export function evaluateReadyCardLifecycle(params: {
  livePrice: number;
  quoteTimestampMs?: number | null;
  isMarketOpenNow: boolean;
  isPractice: boolean;
  entryPrice: number;
  stopLoss: number;
  target1_5R: number;
  confirmedAtMs?: number | null;
  nowMs?: number;
}): ReadyLifecycleStatus {
  const nowMs = params.nowMs ?? Date.now();
  const validity = computeReadyValidityWindow({
    confirmedAtMs: params.confirmedAtMs,
    entryPrice: params.entryPrice,
    target1_5R: params.target1_5R,
    nowMs,
  });

  const qTs = params.quoteTimestampMs && params.quoteTimestampMs > 0 ? params.quoteTimestampMs : nowMs;
  const quoteAgeSec = Math.max(0, Math.floor((nowMs - qTs) / 1000));
  const isStaleQuote = params.isMarketOpenNow && !params.isPractice && nowMs - qTs > 60_000;

  let removalReason: ReadyRemovalReason = null;
  let removalBadge: string | null = null;

  if (!params.isPractice) {
    if (nowMs >= validity.expiresAtMs || !params.isMarketOpenNow) {
      removalReason = "EXPIRED";
      removalBadge = "[ ⌛ SETUP EXPIRED — AWAITING FRESH SIGNAL ]";
    } else if (params.livePrice > 0 && params.stopLoss > 0 && params.livePrice <= params.stopLoss) {
      removalReason = "STOP_BREACHED";
      removalBadge = "[ 🛑 INVALIDATED — SUPPORT BROKEN ]";
    } else if (params.livePrice > validity.maxChasePrice && validity.maxChasePrice > 0) {
      const pctAbove = (((params.livePrice - params.entryPrice) / Math.max(0.01, params.entryPrice)) * 100).toFixed(2);
      removalReason = "CHASED";
      removalBadge = `[ 🚀 ENTRY MISSED (+${pctAbove}% ABOVE LIMIT) — DO NOT CHASE ]`;
    }
  }

  return {
    validity,
    isStaleQuote,
    quoteAgeSec,
    removalReason,
    removalBadge,
  };
}

export function formatTimeCT(date: Date = new Date(), withSeconds = true): string {
  return date.toLocaleTimeString("en-US", {
    timeZone: "America/Chicago",
    hour: "numeric",
    minute: "2-digit",
    ...(withSeconds ? { second: "2-digit" } : {}),
    hour12: true,
  }) + " CT";
}

export type MarketCyclePhase = "PRE_MARKET" | "RTH" | "CLOSE_CLEANUP" | "AFTER_HOURS";

/**
 * Classifies the 4 automated market cycle phases in America/Chicago:
 * - PRE_MARKET: 6:00 AM - 8:30 AM CT (weekdays)
 * - RTH: 8:30 AM - 2:45 PM CT (weekdays, live execution window)
 * - CLOSE_CLEANUP: 2:45 PM - 3:00 PM CT (weekdays, expire intraday READY cards)
 * - AFTER_HOURS: 3:00 PM - 6:00 AM CT or weekends/holidays
 */
export function getMarketCyclePhase(isOpenNow: boolean, now: Date = new Date()): MarketCyclePhase {
  const ct = new Date(now.toLocaleString("en-US", { timeZone: "America/Chicago" }));
  const day = ct.getDay();
  const mins = ct.getHours() * 60 + ct.getMinutes();
  if (day === 0 || day === 6) return "AFTER_HOURS";
  if (mins >= 6 * 60 && mins < 8 * 60 + 30) return "PRE_MARKET";
  if (isOpenNow && mins >= 8 * 60 + 30 && mins < 14 * 60 + 45) return "RTH";
  if (isOpenNow && mins >= 14 * 60 + 45 && mins < 15 * 60) return "CLOSE_CLEANUP";
  return "AFTER_HOURS";
}

const RTH_1H_CLOSES_CT_SEC = [
  9 * 3600 + 30 * 60,  // 9:30 AM CT
  10 * 3600 + 30 * 60, // 10:30 AM CT
  11 * 3600 + 30 * 60, // 11:30 AM CT
  12 * 3600 + 30 * 60, // 12:30 PM CT
  13 * 3600 + 30 * 60, // 1:30 PM CT
  14 * 3600 + 30 * 60, // 2:30 PM CT
  15 * 3600,           // 3:00 PM CT (final 30m bar)
];

export function get1HCandleCountdown(now: Date = new Date()): {
  minutes: number;
  seconds: number;
  totalSeconds: number;
  isMarketOpen: boolean;
  currentCloseKey: string;
  formatted: string;
} {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(now);
    const get = (type: string) => parts.find((p) => p.type === type)?.value || "";
    const weekday = get("weekday");
    const hour = Number(get("hour")) % 24;
    const minute = Number(get("minute"));
    const second = Number(get("second"));
    const totalSecCT = hour * 3600 + minute * 60 + second;
    const isMarketOpen =
      weekday !== "Sat" &&
      weekday !== "Sun" &&
      totalSecCT >= 8 * 3600 + 30 * 60 &&
      totalSecCT < 15 * 3600;

    if (!isMarketOpen) {
      return {
        minutes: 0,
        seconds: 0,
        totalSeconds: 0,
        isMarketOpen: false,
        currentCloseKey: "CLOSED",
        formatted: "MARKET CLOSED",
      };
    }

    const nextCloseSec =
      RTH_1H_CLOSES_CT_SEC.find((c) => c > totalSecCT) ?? 15 * 3600;
    const remaining = Math.max(0, nextCloseSec - totalSecCT);
    const minutes = Math.floor(remaining / 60);
    const seconds = remaining % 60;
    const ymd = `${get("year")}-${get("month")}-${get("day")}`;
    return {
      minutes,
      seconds,
      totalSeconds: remaining,
      isMarketOpen: true,
      currentCloseKey: `${ymd}-${nextCloseSec}`,
      formatted: `${minutes}m ${String(seconds).padStart(2, "0")}s left`,
    };
  } catch {
    return {
      minutes: 0,
      seconds: 0,
      totalSeconds: 0,
      isMarketOpen: false,
      currentCloseKey: "CLOSED",
      formatted: "MARKET CLOSED",
    };
  }
}

export interface TradeSetupStoreState {
  activeExecutionSetups: ConfirmedHeroTrade[];
  stages: Record<string, SetupStageInfo>;
  tradeSetups: Record<string, any>;
  dismissedSymbols: Set<string>;
  setupTimestamps: Record<string, SetupLifecycleTimestamps>;
}

type Listener = () => void;

class TradeSetupStore {
  private state: TradeSetupStoreState = {
    activeExecutionSetups: [],
    stages: {},
    tradeSetups: {},
    dismissedSymbols: new Set<string>(),
    setupTimestamps: {},
  };

  private listeners = new Set<Listener>();

  constructor() {
    this.loadPersistedState();
  }

  private loadPersistedState() {
    if (typeof window === "undefined") return;
    try {
      // Startup Freshness Gate: NEVER hydrate READY cards directly from localStorage
      localStorage.removeItem("chizzle_active_execution_setups");
      this.state.activeExecutionSetups = [];
      const savedTs = localStorage.getItem("chizzle_setup_timestamps");
      if (savedTs) {
        const parsedTs = JSON.parse(savedTs);
        if (parsedTs && typeof parsedTs === "object") {
          this.state.setupTimestamps = parsedTs;
        }
      }
    } catch {}
  }

  public clearAllReadySetups(): void {
    this.state = {
      ...this.state,
      activeExecutionSetups: [],
    };
    if (typeof window !== "undefined") {
      try {
        localStorage.removeItem("chizzle_active_execution_setups");
      } catch {}
    }
    this.notify();
  }

  private persistTimestamps() {
    if (typeof window === "undefined") return;
    try {
      localStorage.setItem(
        "chizzle_setup_timestamps",
        JSON.stringify(this.state.setupTimestamps)
      );
    } catch {}
  }

  public getTimestamps(symbol: string): SetupLifecycleTimestamps {
    const sym = (symbol || "").toUpperCase().trim();
    const rec = this.state.setupTimestamps[sym];
    const currentSession = getTradingSessionDateCT();
    if (!rec || (rec.sessionDate && rec.sessionDate !== currentSession)) {
      return { entryTouchedAt: null, confirmedReadyAt: null, confirmedReadyAtMs: null, sessionDate: currentSession };
    }
    return rec;
  }

  /**
   * Captures exact `entryTouchedAt` (HH:MM:SS CT) the first moment proximity <= 0.25%
   * during Regular Trading Hours, and clears it if invalidated (> 1.5% away before confirming)
   * or when a new trading session starts at 8:30 AM CT.
   */
  public syncEntryTouchTimestamp(
    symbol: string,
    proximityPct: number,
    isMarketOpenNow: boolean
  ): void {
    const sym = (symbol || "").toUpperCase().trim();
    if (!sym) return;
    const currentSession = getTradingSessionDateCT();
    const rawPrev = this.state.setupTimestamps[sym];
    const isStaleSession = Boolean(rawPrev && rawPrev.sessionDate !== currentSession);

    if (isStaleSession) {
      const nextMap = { ...this.state.setupTimestamps };
      delete nextMap[sym];
      this.state = { ...this.state, setupTimestamps: nextMap };
      this.persistTimestamps();
      this.notify();
    }

    const prev = this.getTimestamps(sym);

    if (proximityPct <= 0.5 && isMarketOpenNow && !prev.entryTouchedAt) {
      this.state = {
        ...this.state,
        setupTimestamps: {
          ...this.state.setupTimestamps,
          [sym]: {
            ...prev,
            entryTouchedAt: formatTimeCT(new Date(), true),
            sessionDate: currentSession,
          },
        },
      };
      this.persistTimestamps();
      this.notify();
      return;
    }

    if (prev.entryTouchedAt && !prev.confirmedReadyAt && proximityPct > 1.5) {
      this.state = {
        ...this.state,
        setupTimestamps: {
          ...this.state.setupTimestamps,
          [sym]: {
            entryTouchedAt: null,
            confirmedReadyAt: null,
          },
        },
      };
      this.persistTimestamps();
      this.notify();
    }
  }

  public markConfirmedReady(symbol: string): void {
    const sym = (symbol || "").toUpperCase().trim();
    if (!sym) return;
    const prev = this.getTimestamps(sym);
    if (prev.confirmedReadyAt) return;
    this.state = {
      ...this.state,
      setupTimestamps: {
        ...this.state.setupTimestamps,
        [sym]: {
          entryTouchedAt: prev.entryTouchedAt ?? formatTimeCT(new Date(), true),
          confirmedReadyAt: formatTimeCT(new Date(), false),
          confirmedReadyAtMs: Date.now(),
        },
      },
    };
    this.persistTimestamps();
    this.notify();
  }

  private persistActiveSetups() {
    if (typeof window === "undefined") return;
    try {
      localStorage.setItem(
        "chizzle_active_execution_setups",
        JSON.stringify(this.state.activeExecutionSetups)
      );
    } catch {}
  }

  public getState(): TradeSetupStoreState {
    return this.state;
  }

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify() {
    this.listeners.forEach((listener) => listener());
  }

  /**
   * Adds or updates a confirmed execution setup in activeExecutionSetups.
   * Guarantees the setup is never swallowed by local component filters.
   */
  public addActiveExecutionSetup(setup: ConfirmedHeroTrade) {
    if (!setup) return;
    const rawTicker = setup.symbol ?? (setup as any).ticker ?? "";
    const cleanTicker = (rawTicker ?? "").toString().trim().toUpperCase();
    const sym = cleanTicker;
    if (!sym) return;

    if (this.state.dismissedSymbols.has(sym)) {
      // Re-enable if explicitly re-confirmed
      this.state.dismissedSymbols.delete(sym);
    }

    const index = this.state.activeExecutionSetups.findIndex(
      (s) => (s.symbol ?? (s as any).ticker ?? "").toString().trim().toUpperCase() === sym
    );

    const updated = {
      ...setup,
      symbol: sym,
      ticker: sym,
      isTradeConfirmed: true,
      status: "CONFIRMED BOUNCE",
      timestamp: setup.timestamp || Date.now(),
    };

    if (index >= 0) {
      this.state.activeExecutionSetups[index] = {
        ...this.state.activeExecutionSetups[index],
        ...updated,
      };
    } else {
      this.state.activeExecutionSetups = [updated, ...this.state.activeExecutionSetups];
    }

    // Also update stage to Stage 3
    this.state.stages[sym] = {
      stage: 3,
      stageBadge: "[ ⚡ ACTIVE EXECUTION READY ]",
      distanceToSma20Pct: 0,
      supportFloorPrice: updated.entryPrice,
      testedLine: updated.testedLine || "20_SMA",
      minsRemaining: 0,
      statusText: `1H candle closed green. Active execution ready at $${updated.entryPrice.toFixed(2)}.`,
      isInitializing: false,
    };

    this.persistActiveSetups();
    this.notify();
  }

  public removeActiveExecutionSetup(symbol: string) {
    const cleanTicker = (symbol ?? "").toString().trim().toUpperCase();
    const sym = cleanTicker;
    if (!sym) return;
    this.state.activeExecutionSetups = this.state.activeExecutionSetups.filter(
      (s) => (s.symbol ?? (s as any).ticker ?? "").toString().trim().toUpperCase() !== sym
    );
    this.persistActiveSetups();
    this.notify();
  }

  public dismissHeroTrade(symbol: string) {
    const cleanTicker = (symbol ?? "").toString().trim().toUpperCase();
    const sym = cleanTicker;
    if (!sym) return;
    this.state.dismissedSymbols.add(sym);
    this.removeActiveExecutionSetup(sym);
  }

  public clearDismissed() {
    this.state.dismissedSymbols.clear();
    this.notify();
  }

  /**
   * Marks a trade confirmed and immediately appends to activeExecutionSetups
   */
  public setTradeConfirmed(
    symbol: string,
    isConfirmed: boolean,
    details?: Partial<ConfirmedHeroTrade>
  ) {
    const cleanTicker = (symbol ?? "").toString().trim().toUpperCase();
    const sym = cleanTicker;
    if (!sym) return;
    if (!isConfirmed) {
      this.removeActiveExecutionSetup(sym);
      return;
    }

    const livePrice = details?.currentPrice || details?.entryPrice || 100;
    const entry = details?.entryPrice || livePrice;
    const stop = details?.stopLoss || +(entry * 0.985).toFixed(2);
    const risk = Math.max(0.01, +(entry - stop).toFixed(2));
    const target1 = details?.target1 || +(entry + 1.5 * risk).toFixed(2);
    const target2 = details?.target2 || +(entry + 2.0 * risk).toFixed(2);
    const shares = details?.shares || Math.max(1, Math.floor(250 / risk));
    const t1Shares = details?.t1Shares || Math.max(1, Math.floor(shares * 0.5));
    const t2Shares = details?.t2Shares || Math.max(1, shares - t1Shares);

    const setup: ConfirmedHeroTrade = {
      symbol: sym,
      ticker: sym,
      currentPrice: livePrice,
      entryPrice: entry,
      stopLoss: stop,
      riskPerShare: risk,
      target1,
      target2,
      testedLine: details?.testedLine || "20_SMA",
      status: "CONFIRMED BOUNCE",
      isTradeConfirmed: true,
      shares,
      t1Shares,
      t2Shares,
      timestamp: Date.now(),
    };

    this.addActiveExecutionSetup(setup);
  }

  /**
   * Synchronizes backend notification audit log (/api/alerts/audit-log)
   * into activeExecutionSetups so JPM and any confirmed alert sent to Telegram
   * automatically appears in the top Active Execution Zone banner.
   */
  public syncFromBackendAuditLog(
    bySymbol: Record<string, ClientNotificationAuditEntry>
  ) {
    let changed = false;

    for (const [rawSym, entry] of Object.entries(bySymbol)) {
      if (!entry) continue;
      const cleanTicker = (rawSym ?? "").toString().trim().toUpperCase();
      const sym = cleanTicker;
      if (!sym) continue;

      const isConfirmedAlert =
        entry.alertType === "CONFIRMED_1H_20SMA" ||
        entry.alertType === "CONFIRMED_1H_10SMA" ||
        entry.alertType === "READY_TO_TRADE" ||
        entry.alertType === "CONFIRMED_1H_CLOSE" ||
        (entry.status === "SENT" && !entry.alertType?.includes("PROXIMITY")) ||
        (entry.status === "STUBBED" && !entry.alertType?.includes("PROXIMITY"));

      if (isConfirmedAlert) {
        const alreadyPresent = this.state.activeExecutionSetups.some(
          (s) => s.symbol.toUpperCase() === sym
        );

        if (!alreadyPresent && !this.state.dismissedSymbols.has(sym)) {
          const entryPrice = entry.entryPrice > 0 ? entry.entryPrice : 100;
          const stopLoss = entry.stopLoss > 0 ? entry.stopLoss : +(entryPrice * 0.985).toFixed(2);
          const riskPerShare = Math.max(0.01, +(entryPrice - stopLoss).toFixed(2));
          const target1 = entry.target1 > 0 ? entry.target1 : +(entryPrice + 1.5 * riskPerShare).toFixed(2);
          const target2 = +(entryPrice + 2.0 * riskPerShare).toFixed(2);
          const shares = entry.calculatedShares > 0 ? entry.calculatedShares : Math.max(1, Math.floor(250 / riskPerShare));
          const t1Shares = Math.max(1, Math.floor(shares * 0.5));
          const t2Shares = Math.max(1, shares - t1Shares);

          const heroTrade: ConfirmedHeroTrade = {
            symbol: sym,
            ticker: sym,
            currentPrice: entryPrice,
            entryPrice,
            stopLoss,
            riskPerShare,
            target1,
            target2,
            testedLine: entry.alertType?.includes("10SMA") ? "10_SMA" : "20_SMA",
            status: "CONFIRMED BOUNCE",
            isTradeConfirmed: true,
            shares,
            t1Shares,
            t2Shares,
            timestamp: entry.firedAt || entry.lastAlertTimestamp || Date.now(),
          };

          this.state.activeExecutionSetups = [heroTrade, ...this.state.activeExecutionSetups];
          this.state.stages[sym] = {
            stage: 3,
            stageBadge: "[ ⚡ ACTIVE EXECUTION READY ]",
            distanceToSma20Pct: 0,
            supportFloorPrice: entryPrice,
            testedLine: heroTrade.testedLine,
            minsRemaining: 0,
            statusText: `1H candle closed green. Active execution ready at $${entryPrice.toFixed(2)}.`,
            isInitializing: false,
          };
          changed = true;
        }
      }
    }

    if (changed) {
      this.persistActiveSetups();
      this.notify();
    }
  }

  /**
   * Calculates the remaining minutes until the top of the next hour (1H bar close).
   */
  public getMinsToNext1HClose(now = new Date()): number {
    const mins = now.getMinutes();
    return Math.max(1, 60 - mins);
  }

  /**
   * Evaluates and updates the 3-Stage Lifecycle for a symbol:
   * - STAGE 1: [ WATCH / PENDING RETEST ] (Price > 1.0% away from MAs)
   * - STAGE 2: [ ⏳ TESTING SUPPORT / AWAITING 1H CLOSE ] (Price within 0.5% of MA)
   * - STAGE 3: [ ⚡ ACTIVE EXECUTION READY ] (1H candle closed green)
   */
  public evaluateSetupStage(params: {
    symbol?: string;
    ticker?: string;
    currentPrice?: number;
    sma20?: number | null;
    sma50?: number | null;
    ema10?: number | null;
    isTradeConfirmed?: boolean;
    isInitializing?: boolean;
    now?: Date;
    status?: string;
    setupStatus?: string;
  }): SetupStageInfo {
    try {
      if (!params || typeof params !== "object") {
        throw new Error("Missing parameters for evaluateSetupStage");
      }
      const rawTicker = (params as any).ticker ?? params.symbol;
      const cleanTicker = (rawTicker ?? "").toString().trim().toUpperCase();
      const cleanStatus = ((params as any).status ?? (params as any).setupStatus ?? "").toString().trim();
      const sym = cleanTicker;

      if (!sym) {
        return {
          stage: 1,
          stageBadge: "[ PENDING / STAGE_UNKNOWN ]",
          distanceToSma20Pct: null,
          supportFloorPrice: null,
          testedLine: null,
          minsRemaining: 0,
          statusText: cleanStatus ? `Status: PENDING (${cleanStatus})` : "Status: PENDING / STAGE_UNKNOWN",
          isInitializing: false,
        };
      }

      const price = typeof params.currentPrice === "number" ? params.currentPrice : 0;
      const now = params.now || new Date();
      const minsRemaining = this.getMinsToNext1HClose(now);

      // Initializing state takes temporary precedence
      if (params.isInitializing) {
        const info: SetupStageInfo = {
          stage: 1,
          stageBadge: "[ INITIALIZING SCAN... ]",
          distanceToSma20Pct: null,
          supportFloorPrice: null,
          testedLine: null,
          minsRemaining,
          statusText: "Status: Initializing scanner & connecting WebSocket feed...",
          isInitializing: true,
        };
        this.state.stages[sym] = info;
        this.notify();
        return info;
      }

      // Stage 3: Trade Confirmed (1H candle closed green off MA)
      if (params.isTradeConfirmed) {
        const info: SetupStageInfo = {
          stage: 3,
          stageBadge: "[ ⚡ ACTIVE EXECUTION READY ]",
          distanceToSma20Pct: 0,
          supportFloorPrice: params.sma20 ?? price,
          testedLine: "20_SMA",
          minsRemaining: 0,
          statusText: "1H candle closed green holding support. Active execution ready.",
          isInitializing: false,
        };
        this.state.stages[sym] = info;
        this.notify();
        return info;
      }

      const sma20 = params.sma20 ?? null;
      const sma50 = params.sma50 ?? null;
      const ema10 = params.ema10 ?? null;

      let dist20Pct: number | null = null;
      if (sma20 && sma20 > 0 && price > 0) {
        dist20Pct = +(((price - sma20) / sma20) * 100).toFixed(2);
      }

      // Check proximity to any key MA: 10-EMA, 20-SMA, 50-SMA (within 0.5% = 0.005)
      let closestLine: "10_EMA" | "20_SMA" | "50_SMA" | null = null;
      let closestFloorPrice: number | null = null;
      let minDistanceFraction = Infinity;

      const candidates: Array<{ line: "10_EMA" | "20_SMA" | "50_SMA"; val: number | null }> = [
        { line: "10_EMA", val: ema10 },
        { line: "20_SMA", val: sma20 },
        { line: "50_SMA", val: sma50 },
      ];

      for (const c of candidates) {
        if (c.val && c.val > 0 && price > 0) {
          const frac = Math.abs(price - c.val) / c.val;
          if (frac < minDistanceFraction) {
            minDistanceFraction = frac;
            closestLine = c.line;
            closestFloorPrice = c.val;
          }
        }
      }

      // STAGE 2: Price pulled back within 0.5% of 10-EMA, 20-SMA, or 50-SMA
      if (minDistanceFraction <= 0.005 && closestFloorPrice != null) {
        const floorStr = closestFloorPrice.toFixed(2);
        const info: SetupStageInfo = {
          stage: 2,
          stageBadge: "[ ⏳ TESTING SUPPORT / AWAITING 1H CLOSE ]",
          distanceToSma20Pct: dist20Pct,
          supportFloorPrice: closestFloorPrice,
          testedLine: closestLine,
          minsRemaining,
          statusText: `Testing Support Floor ($${floorStr}) | Countdown: Awaiting 1H Bar Close (${minsRemaining} mins remaining)`,
          isInitializing: false,
        };
        this.state.stages[sym] = info;
        this.notify();
        return info;
      }

      // STAGE 1: Price > 1.0% away from moving averages
      const distText = dist20Pct != null ? (dist20Pct >= 0 ? `+${dist20Pct}%` : `${dist20Pct}%`) : "+1.50%";
      const info: SetupStageInfo = {
        stage: 1,
        stageBadge: "[ WATCH / PENDING RETEST ]",
        distanceToSma20Pct: dist20Pct,
        supportFloorPrice: sma20,
        testedLine: "20_SMA",
        minsRemaining,
        statusText: `Current Distance to 20-SMA: ${distText} | Status: WAITING FOR PULLBACK`,
        isInitializing: false,
      };
      this.state.stages[sym] = info;
      this.notify();
      return info;
    } catch (err) {
      console.warn("[evaluateSetupStage] Error evaluating setup payload:", err, params);
      return {
        stage: 1,
        stageBadge: "[ PENDING / STAGE_UNKNOWN ]",
        distanceToSma20Pct: null,
        supportFloorPrice: null,
        testedLine: null,
        minsRemaining: 0,
        statusText: "Status: PENDING / STAGE_UNKNOWN",
        isInitializing: false,
      };
    }
  }

  public getStage(symbol: string): SetupStageInfo | null {
    const cleanTicker = (symbol ?? "").toString().trim().toUpperCase();
    const sym = cleanTicker;
    if (!sym) return null;
    return this.state.stages[sym] ?? null;
  }
}

export const tradeSetupStore = new TradeSetupStore();

export function useTradeSetupStore<T = TradeSetupStoreState>(
  selector?: (state: TradeSetupStoreState) => T
): T {
  const slice = useSyncExternalStore(
    tradeSetupStore.subscribe.bind(tradeSetupStore),
    () => {
      const state = tradeSetupStore.getState();
      return selector ? selector(state) : (state as any);
    },
    () => {
      const state = tradeSetupStore.getState();
      return selector ? selector(state) : (state as any);
    }
  );
  return slice;
}
