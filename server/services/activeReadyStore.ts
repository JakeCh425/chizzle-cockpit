import fs from "node:fs";
import path from "node:path";

export interface ActiveReadySetup {
  setupId: string;
  ticker: string;
  stage: "READY";
  entryPrice: number;
  stopLoss: number;
  t1: number;
  t2: number;
  t3: number;
  target1_5R: number;
  target2_0R: number;
  target3_0R: number;
  confirmedAt: string;
  confirmedAtMs: number;
  confirmedAtLabel: string;
  expiresAt: string;
  expiresAtMs: number;
  expiresAtLabel: string;
  maxChasePrice: number;
  alertSent: boolean;
  shares: number;
  allocated?: number;
  dollarRisk?: number;
  equityRiskPct?: number;
  livePrice?: number;
  confirmedCandleTimestamp?: string;
  chaseBreachCount?: number;
}

const DATA_DIR = path.resolve(process.cwd(), ".data");
const STORE_FILE = path.join(DATA_DIR, "active_ready_setups.json");
const LATCH_DURATION_MS = 180 * 60 * 1000; // Strictly 180 minutes

const activeReadySetups = new Map<string, ActiveReadySetup>();

function formatCT(ms: number): string {
  try {
    return (
      new Date(ms).toLocaleTimeString("en-US", {
        timeZone: "America/Chicago",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      }) + " CT"
    );
  } catch {
    return new Date(ms).toISOString();
  }
}

function loadFromDisk(): void {
  try {
    if (!fs.existsSync(STORE_FILE)) return;
    const raw = fs.readFileSync(STORE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const nowMs = Date.now();
      for (const item of parsed) {
        if (item?.ticker && Number.isFinite(item.entryPrice) && Number.isFinite(item.expiresAtMs) && nowMs <= item.expiresAtMs) {
          activeReadySetups.set(String(item.ticker).toUpperCase(), item);
        }
      }
    }
  } catch {
    // Ignore corrupt disk cache
  }
}

function saveToDisk(): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(STORE_FILE, JSON.stringify(Array.from(activeReadySetups.values()), null, 2), "utf8");
  } catch {
    // Best-effort persistence
  }
}

loadFromDisk();

export function formatServerTimeCT(now: Date = new Date()): string {
  try {
    return (
      now.toLocaleTimeString("en-US", {
        timeZone: "America/Chicago",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
        hour12: true,
      }) + " CT"
    );
  } catch {
    return now.toISOString();
  }
}

export function upsertActiveReadySetup(
  setup: Omit<ActiveReadySetup, "setupId" | "confirmedAtLabel" | "expiresAtLabel" | "t1" | "t2" | "t3"> & {
    setupId?: string;
    confirmedAtLabel?: string;
    expiresAtLabel?: string;
    t1?: number;
    t2?: number;
    t3?: number;
  }
): ActiveReadySetup {
  const sym = String(setup.ticker || "").trim().toUpperCase();
  const existing = activeReadySetups.get(sym);
  const nowMs = Date.now();

  // Preserve fixed confirmedAt / expiresAt / setupId if already latched & unexpired
  if (existing && nowMs <= existing.expiresAtMs) {
    const updated: ActiveReadySetup = {
      ...existing,
      livePrice: setup.livePrice ?? existing.livePrice,
      shares: setup.shares ?? existing.shares,
      allocated: setup.allocated ?? existing.allocated,
      dollarRisk: setup.dollarRisk ?? existing.dollarRisk,
      equityRiskPct: setup.equityRiskPct ?? existing.equityRiskPct,
      alertSent: true,
    };
    activeReadySetups.set(sym, updated);
    saveToDisk();
    return updated;
  }

  const confirmedAtMs = Number.isFinite(setup.confirmedAtMs) && setup.confirmedAtMs > 0 ? setup.confirmedAtMs : nowMs;
  const expiresAtMs = confirmedAtMs + LATCH_DURATION_MS;
  const setupId = setup.setupId || `${sym}_${confirmedAtMs}_${Number(setup.entryPrice || 0).toFixed(2)}`;

  const normalized: ActiveReadySetup = {
    ...setup,
    setupId,
    ticker: sym,
    stage: "READY",
    t1: setup.t1 ?? setup.target1_5R,
    t2: setup.t2 ?? setup.target2_0R,
    t3: setup.t3 ?? setup.target3_0R,
    confirmedAt: new Date(confirmedAtMs).toISOString(),
    confirmedAtMs,
    confirmedAtLabel: setup.confirmedAtLabel || formatCT(confirmedAtMs),
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs,
    expiresAtLabel: setup.expiresAtLabel || formatCT(expiresAtMs),
    shares: Number(setup.shares || 1),
    alertSent: true,
    chaseBreachCount: 0,
  };
  activeReadySetups.set(sym, normalized);
  saveToDisk();
  return normalized;
}

export function dismissActiveReadySetup(ticker: string): boolean {
  const sym = String(ticker || "").trim().toUpperCase();
  const existed = activeReadySetups.delete(sym);
  if (existed) saveToDisk();
  return existed;
}

export function getActiveReadySetups(livePrices?: Record<string, number>): {
  readySetups: ActiveReadySetup[];
  serverTimeCT: string;
} {
  const nowMs = Date.now();
  let changed = false;

  for (const [sym, s] of activeReadySetups.entries()) {
    // Hard Exit 1: Current time passes fixed expiresAt
    if (nowMs > s.expiresAtMs) {
      activeReadySetups.delete(sym);
      changed = true;
      continue;
    }

    const px = livePrices?.[sym];
    if (typeof px === "number" && Number.isFinite(px) && px > 0) {
      // Hard Exit 2: Live price breaks below stopLoss
      if (px <= s.stopLoss) {
        activeReadySetups.delete(sym);
        changed = true;
        continue;
      }

      // Hard Exit 3: Live price runs above maxChasePrice for 2 consecutive ticks
      if (px > s.maxChasePrice) {
        s.chaseBreachCount = (s.chaseBreachCount ?? 0) + 1;
        changed = true;
        if (s.chaseBreachCount >= 2) {
          activeReadySetups.delete(sym);
          continue;
        }
      } else if ((s.chaseBreachCount ?? 0) > 0) {
        s.chaseBreachCount = 0;
        changed = true;
      }
    }
  }

  if (changed) saveToDisk();

  return {
    readySetups: Array.from(activeReadySetups.values()),
    serverTimeCT: formatServerTimeCT(new Date(nowMs)),
  };
}
