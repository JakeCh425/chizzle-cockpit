import fs from "node:fs";
import path from "node:path";
import { isRegularMarketHours } from "../marketHours";

export interface ActiveReadySetup {
  ticker: string;
  stage: "READY";
  entryPrice: number;
  stopLoss: number;
  target1_5R: number;
  target2_0R: number;
  target3_0R: number;
  confirmedAt: string;
  confirmedAtMs: number;
  expiresAt: string;
  expiresAtMs: number;
  maxChasePrice: number;
  alertSent: boolean;
  shares?: number;
  allocated?: number;
  dollarRisk?: number;
  equityRiskPct?: number;
  livePrice?: number;
  confirmedCandleTimestamp?: string;
}

const DATA_DIR = path.resolve(process.cwd(), ".data");
const STORE_FILE = path.join(DATA_DIR, "active_ready_setups.json");

const activeReadySetups = new Map<string, ActiveReadySetup>();

function loadFromDisk(): void {
  try {
    if (!fs.existsSync(STORE_FILE)) return;
    const raw = fs.readFileSync(STORE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item?.ticker && Number.isFinite(item.entryPrice)) {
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

export function upsertActiveReadySetup(setup: ActiveReadySetup): ActiveReadySetup {
  const sym = String(setup.ticker || "").trim().toUpperCase();
  const normalized: ActiveReadySetup = {
    ...setup,
    ticker: sym,
    stage: "READY",
    alertSent: true,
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
  const marketOpen = isRegularMarketHours(nowMs);
  let changed = false;

  for (const [sym, s] of activeReadySetups.entries()) {
    if (!marketOpen || nowMs > s.expiresAtMs) {
      activeReadySetups.delete(sym);
      changed = true;
      continue;
    }
    const px = livePrices?.[sym];
    if (typeof px === "number" && Number.isFinite(px) && px > 0) {
      if (px > s.maxChasePrice || px <= s.stopLoss) {
        activeReadySetups.delete(sym);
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
