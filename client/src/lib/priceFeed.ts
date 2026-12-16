// ============================================================================
//  Client-side price feed plumbing — connects to the backend SSE stream and
//  exposes hooks: useLivePrices, useFeedConnection, useFeedStatus.
//  The Finnhub credential never reaches the browser. All quotes are pushed
//  by the backend price service.
// ============================================================================
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { isMarketOpen, getMarketStatus, getEtTimeParts, isUSMarketHoliday, type MarketStatusInfo } from "./marketHours";
import { safeFetchJson } from "./queryClient";
import { marketDataStore, globalStore, useMarketDataStore, STALE_TICK_THRESHOLD_MS, LIVE_EXCHANGE_TIMEOUT_MS, STATIC_LAST_CLOSE_BADGE } from "./useMarketDataStore";

export { isMarketOpen, getMarketStatus, getEtTimeParts, isUSMarketHoliday, type MarketStatusInfo, marketDataStore, globalStore, useMarketDataStore, STALE_TICK_THRESHOLD_MS, LIVE_EXCHANGE_TIMEOUT_MS, STATIC_LAST_CLOSE_BADGE };

// Match server snapshot shape
export interface LiveQuote {
  symbol: string;
  price: number;
  prevClose: number;
  change: number;
  changePct: number;
  high: number;
  low: number;
  open: number;
  ts: number;
  receivedAt: number; // ms
  source: "FINNHUB" | "POLYGON" | "TWELVEDATA" | "TIINGO_IEX" | "YAHOO" | "NASDAQ" | "SIMULATOR" | "OVERRIDE" | "LAST_CLOSE";
}

// Backwards-compat alias (older code imports `SimTick`)
export type SimTick = { symbol: string; price: number; ts: number };

// ─────────────────────────────────────────────────────────────────────────────
// Market session classifier (America/New_York basis, label is independent
// of viewer's locale)
export type Session = "PRE" | "OPEN" | "MIDDAY" | "CLOSE" | "POST" | "OFF";

export function marketSession(now = new Date()): Session {
  const status = getMarketStatus(now);
  if (status.session === "REGULAR") {
    const et = getEtTimeParts(now);
    if (et.totalSeconds < 10 * 3600 + 30 * 60) return "OPEN";
    if (et.totalSeconds < 15 * 3600) return "MIDDAY";
    return "CLOSE";
  }
  if (status.session === "PRE") return "PRE";
  if (status.session === "POST") return "POST";
  return "OFF";
}

export function isMarketHours(now = new Date()): boolean {
  return isMarketOpen(now);
}

export function chicagoClock(now = new Date()): string {
  return now.toLocaleTimeString("en-US", {
    timeZone: "America/Chicago",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Module-level singleton state for the SSE connection. We share one stream
// across the whole app and let components subscribe to updates.
const API_BASE = "__PORT_5000__".startsWith("__") ? "" : "__PORT_5000__";

type Listener = (snap: Record<string, LiveQuote>) => void;
const listeners = new Set<Listener>();
const statusListeners = new Set<(s: ConnState) => void>();

type TickListener = (quote: LiveQuote) => void;
const tickListeners = new Set<TickListener>();

export function subscribeTick(l: TickListener): () => void {
  tickListeners.add(l);
  return () => tickListeners.delete(l);
}

export type ConnState = "CONNECTING" | "LIVE" | "STALE" | "DISCONNECTED" | "STATIC";

let snapshotState: Record<string, LiveQuote> = {};
let connState: ConnState = isMarketOpen() ? "CONNECTING" : "STATIC";
let lastEventAt = 0;
let es: EventSource | null = null;
let ws: WebSocket | null = null;
const subscribedSymbols = new Set<string>();

export function isPrimaryWsOpen(): boolean {
  return Boolean(ws && ws.readyState === WebSocket.OPEN);
}

export function subscribeSymbol(symbol: string) {
  subscribeSymbols([symbol]);
}

/** Single batched WebSocket subscription payload to avoid provider rate-limit disconnects. */
export function subscribeSymbols(symbols: string[]) {
  const newlyAdded: string[] = [];
  for (const raw of symbols) {
    const s = (raw ?? "").toString().toUpperCase().split(":").pop()!;
    if (s && !subscribedSymbols.has(s)) {
      subscribedSymbols.add(s);
      newlyAdded.push(s);
    }
  }
  if (newlyAdded.length === 0) return;
  if (!isMarketOpen()) {
    fetch(`${API_BASE}/api/prices`)
      .then((r) => (r.ok ? r.json() : null))
      .then((snap) => {
        if (snap && typeof snap === "object") {
          for (const s of newlyAdded) {
            if (snap[s]) applyQuote(snap[s]);
          }
        }
      })
      .catch(() => {});
    return;
  }
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({ type: "subscribe", symbols: Array.from(subscribedSymbols) }));
    } catch {}
  } else {
    fetch(`${API_BASE}/api/prices/subscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbols: Array.from(subscribedSymbols) }),
    }).catch(() => {});
  }
}

export function unsubscribeSymbol(symbol: string) {
  const s = symbol.toUpperCase().split(":").pop()!;
  if (!s || !subscribedSymbols.has(s)) return;
  subscribedSymbols.delete(s);
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({ type: "unsubscribe", symbols: [s] }));
    } catch {}
  }
}

export async function forceRefreshPrice(symbol?: string): Promise<boolean> {
  const sym = symbol ? symbol.toUpperCase().split(":").pop()! : undefined;
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({ type: "refresh", symbol: sym }));
    } catch {}
  }
  try {
    const res = await fetch(`${API_BASE}/api/prices/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbol: sym }),
    });
    if (res.ok) {
      fallbackPollOnce();
      return true;
    }
  } catch {}
  return false;
}

let pollTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let wsReconnectInterval: ReturnType<typeof setInterval> | null = null;
let wsHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
let wsPingSentAt = 0;
let wsRetryCount = 0;
let wsMissedHeartbeats = 0;
let started = false;

// ─── Single-Tab Stream Leader via BroadcastChannel('chizzle_feed') ──────────
const FEED_TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const LEADER_LEASE_MS = 5000;
let isFeedLeader = true;
let activeLeaderId: string | null = FEED_TAB_ID;
let lastLeaderSeenAt = Date.now();
let feedBroadcastChannel: BroadcastChannel | null = null;
let leaderHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

function initFeedBroadcastChannel(): void {
  if (feedBroadcastChannel || typeof BroadcastChannel === "undefined") return;
  try {
    feedBroadcastChannel = new BroadcastChannel("chizzle_feed");
    feedBroadcastChannel.onmessage = (ev: MessageEvent) => {
      try {
        const msg = ev.data;
        if (!msg || typeof msg !== "object" || msg.senderId === FEED_TAB_ID) return;
        if (msg.type === "LEADER_HEARTBEAT") {
          // Tie-break: if both claim leader, lower senderId wins deterministically
          if (!activeLeaderId || msg.senderId <= activeLeaderId || Date.now() - lastLeaderSeenAt > LEADER_LEASE_MS) {
            activeLeaderId = msg.senderId;
            lastLeaderSeenAt = Date.now();
            if (isFeedLeader && msg.senderId !== FEED_TAB_ID) {
              isFeedLeader = false;
              if (ws) { try { ws.close(); } catch {} ws = null; }
              stopFallbackPolling();
            }
          }
        } else if (msg.type === "LEADER_RESIGN") {
          if (activeLeaderId === msg.senderId) {
            activeLeaderId = FEED_TAB_ID;
            isFeedLeader = true;
            lastLeaderSeenAt = Date.now();
            if (isMarketOpen()) connectWS();
          }
        } else if (msg.type === "FEED_SNAPSHOT" && msg.quotes) {
          lastLeaderSeenAt = Date.now();
          setSnapshot(msg.quotes as Record<string, LiveQuote>, true);
          setConn("LIVE");
        } else if (msg.type === "FEED_TICK" && msg.quote) {
          lastLeaderSeenAt = Date.now();
          applyQuote(msg.quote as LiveQuote, true);
          setConn("LIVE");
        }
      } catch {}
    };
    feedBroadcastChannel.postMessage({ type: "LEADER_HEARTBEAT", senderId: FEED_TAB_ID });
    if (!leaderHeartbeatTimer) {
      leaderHeartbeatTimer = setInterval(() => {
        const now = Date.now();
        if (isFeedLeader) {
          lastLeaderSeenAt = now;
          try { feedBroadcastChannel?.postMessage({ type: "LEADER_HEARTBEAT", senderId: FEED_TAB_ID }); } catch {}
        } else if (now - lastLeaderSeenAt > LEADER_LEASE_MS) {
          // Previous leader tab closed or froze — promote this tab
          activeLeaderId = FEED_TAB_ID;
          isFeedLeader = true;
          lastLeaderSeenAt = now;
          try { feedBroadcastChannel?.postMessage({ type: "LEADER_HEARTBEAT", senderId: FEED_TAB_ID }); } catch {}
          if (isMarketOpen() && (!ws || ws.readyState !== WebSocket.OPEN)) {
            connectWS();
          }
        }
      }, 2000);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("beforeunload", () => {
        if (isFeedLeader) {
          try { feedBroadcastChannel?.postMessage({ type: "LEADER_RESIGN", senderId: FEED_TAB_ID }); } catch {}
        }
      });
    }
  } catch {
    isFeedLeader = true;
  }
}

export function getWsRetryCount(): number {
  return wsRetryCount;
}

export function resetWsRetryCount(): void {
  wsRetryCount = 0;
}

export function getWsMissedHeartbeats(): number {
  return wsMissedHeartbeats;
}

export function resetWsMissedHeartbeats(): void {
  wsMissedHeartbeats = 0;
}

export function isHeartbeatActive(): boolean {
  return wsHeartbeatTimer !== null;
}

export function isFallbackPollingActive(): boolean {
  return pollTimer !== null;
}

/**
 * Outlier Rejection / Bad Tick Filter:
 * Rejects sudden anomalies where an incoming tick is >5% (or >3.5%) away from reference price.
 * Validates against lastValidTick or previousClose before passing to execution engine or chart.
 */
export function isBadTick(symbol: string, newPrice: number, referencePrice?: number): boolean {
  if (!Number.isFinite(newPrice) || newPrice <= 0) return true;
  const sym = symbol.toUpperCase().split(":").pop()!;
  const ref = referencePrice ?? snapshotState[sym]?.price ?? marketDataStore.getState().lastValidTicks[sym]?.price;
  if (ref && ref > 0) {
    const deviation = Math.abs(newPrice - ref) / ref;
    if (deviation > 0.05 || deviation > 0.035) {
      console.warn(`[priceFeed:badTick] Dropped outlier tick for ${sym}: $${newPrice} vs ref $${ref} (${(deviation * 100).toFixed(1)}% deviation)`);
      return true;
    }
  }
  return false;
}

function setSnapshot(next: Record<string, LiveQuote>, fromBroadcast = false) {
  marketDataStore.setSnapshot(next);
  const filtered: Record<string, LiveQuote> = {};
  for (const [sym, q] of Object.entries(next)) {
    if (isBadTick(sym, q.price, q.prevClose)) {
      if (snapshotState[sym]) filtered[sym] = snapshotState[sym];
    } else {
      filtered[sym] = q;
    }
  }
  snapshotState = filtered;
  listeners.forEach(l => l(snapshotState));
  if (!fromBroadcast && isFeedLeader && feedBroadcastChannel) {
    try { feedBroadcastChannel.postMessage({ type: "FEED_SNAPSHOT", senderId: FEED_TAB_ID, quotes: filtered }); } catch {}
  }
}

function applyQuote(raw: LiveQuote & { p?: number; lastPrice?: number; c?: number; regularMarketPrice?: number; last?: number; close?: number; t?: number; timestamp?: number }, fromBroadcast = false) {
  const mappedPrice = Number(
    raw?.price ??
    raw?.p ??
    raw?.lastPrice ??
    raw?.c ??
    raw?.regularMarketPrice ??
    raw?.last ??
    raw?.close
  );
  if (!raw || !raw.symbol || !Number.isFinite(mappedPrice) || mappedPrice <= 0) {
    return;
  }

  const msg = { symbol: raw.symbol.toUpperCase().split(":").pop()!, price: mappedPrice };

  const rawTs = raw.ts ?? raw.t ?? (raw.timestamp ? (raw.timestamp < 1e11 ? raw.timestamp : Math.floor(raw.timestamp / 1000)) : Math.floor(Date.now() / 1000));
  const q: LiveQuote = {
    ...raw,
    symbol: msg.symbol,
    price: mappedPrice,
    ts: rawTs,
    receivedAt: raw.receivedAt || Date.now(),
  };

  const applied = marketDataStore.validateAndApplyTick({
    symbol: q.symbol,
    price: q.price,
    p: raw.p,
    lastPrice: raw.lastPrice,
    c: raw.c,
    regularMarketPrice: raw.regularMarketPrice,
    prevClose: q.prevClose,
    timestamp: q.ts ? q.ts * 1000 : q.receivedAt,
    ts: q.ts,
    source: q.source,
  });
  if (!applied || isBadTick(q.symbol, q.price, q.prevClose)) {
    return;
  }
  snapshotState = { ...snapshotState, [q.symbol]: q };
  lastEventAt = Date.now();
  listeners.forEach(l => l(snapshotState));
  tickListeners.forEach(l => l(q));
  if (!fromBroadcast && isFeedLeader && feedBroadcastChannel) {
    try { feedBroadcastChannel.postMessage({ type: "FEED_TICK", senderId: FEED_TAB_ID, quote: q }); } catch {}
  }
}

export async function fetchLiveQuote(symbol: string): Promise<LiveQuote | null> {
  const sym = symbol.toUpperCase().trim().split(":").pop()!;
  try {
    const payload = await safeFetchJson<any>(`${API_BASE}/api/quote/${encodeURIComponent(sym)}`, { timeoutMs: 6000 });
    if (!payload) return null;
    const mappedPrice = Number(
      payload?.price ??
      payload?.p ??
      payload?.lastPrice ??
      payload?.c ??
      payload?.regularMarketPrice ??
      payload?.last ??
      payload?.close
    );
    if (!Number.isFinite(mappedPrice) || mappedPrice <= 0) return null;
    const quote: LiveQuote = {
      symbol: sym,
      price: mappedPrice,
      change: Number(payload?.change ?? payload?.d ?? 0),
      changePct: Number(payload?.changePct ?? payload?.dp ?? 0),
      prevClose: Number(payload?.prevClose ?? payload?.pc ?? mappedPrice),
      high: Number(payload?.high ?? payload?.h ?? mappedPrice),
      low: Number(payload?.low ?? payload?.l ?? mappedPrice),
      open: Number(payload?.open ?? payload?.o ?? mappedPrice),
      source: payload?.source || "FINNHUB",
      ts: Number(payload?.ts ?? payload?.t ?? Math.floor(Date.now() / 1000)),
      receivedAt: Date.now(),
    };
    applyQuote(quote);
    return snapshotState[sym] ?? null;
  } catch (err) {
    console.warn(`[priceFeed] fetchLiveQuote failed for ${sym}:`, err);
    return null;
  }
}

function setConn(next: ConnState) {
  marketDataStore.setStatus(next);
  if (connState === next) return;
  connState = next;
  statusListeners.forEach(l => l(connState));
}

function ensureBackgroundWsReconnect() {
  if (wsReconnectInterval) return;
  wsReconnectInterval = setInterval(() => {
    // If market is closed, completely disable WebSocket reconnection attempts
    if (!isMarketOpen()) {
      if (ws) {
        try { ws.close(); } catch {}
        ws = null;
      }
      return;
    }
    // If primary WebSocket is not open and no exponential backoff timer is pending, attempt reconnection
    if (typeof document !== "undefined" && document.hidden) return;
    if ((!ws || ws.readyState !== WebSocket.OPEN) && !reconnectTimer && !isReconnecting) {
      console.info("[priceFeed] Background check: attempting primary WebSocket reconnection...");
      connectWS();
    }
  }, 30_000);
}

export async function fetchLastOfficialClose(): Promise<Record<string, LiveQuote>> {
  try {
    const j = await safeFetchJson<Record<string, LiveQuote>>(`${API_BASE}/api/prices`, { timeoutMs: 6000 });
    if (!j || typeof j !== "object") return snapshotState;
    const next: Record<string, LiveQuote> = {};
    for (const k of Object.keys(j)) {
      const q = j[k];
      if (q && Number.isFinite(Number(q.price)) && Number(q.price) > 0) {
        next[k] = q;
      }
    }
    lastEventAt = Date.now();
    setSnapshot(next);
    setConn("STATIC");
    return next;
  } catch (err) {
    console.warn("[priceFeed] Failed to fetch last official close:", err);
    return snapshotState;
  }
}

function fallbackPollOnce() {
  if (!isMarketOpen()) {
    fetchLastOfficialClose();
    return;
  }
  const activeTicker = marketDataStore.getState().activeTicker;
  const sym = activeTicker ? activeTicker.toUpperCase().trim().split(":").pop()! : undefined;

  fetch(`${API_BASE}/api/prices`)
    .then(r => r.ok ? r.json() : null)
    .then(j => {
      if (!j || typeof j !== "object") return;
      const next: Record<string, LiveQuote> = { ...snapshotState };
      for (const k of Object.keys(j)) {
        if (j[k]) next[k] = j[k];
      }
      lastEventAt = Date.now();
      setSnapshot(next);
      if (sym && next[sym]) {
        applyQuote(next[sym]);
      }
    })
    .catch(() => { /* ignore */ });

  if (sym) {
    fetch(`${API_BASE}/api/quote/${encodeURIComponent(sym)}`)
      .then(r => r.ok ? r.json() : null)
      .then(q => {
        if (q) applyQuote(q);
      })
      .catch(() => {});
  }
}

function startFallbackPolling() {
  if (!isMarketOpen()) {
    fetchLastOfficialClose();
    return;
  }
  if (pollTimer) return;
  fallbackPollOnce();
  pollTimer = setInterval(fallbackPollOnce, isMarketHours() ? 5000 : 10000);
}

function stopFallbackPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  marketDataStore.setPollingBackup(false);
}

function startWsHeartbeat() {
  stopWsHeartbeat();
  wsHeartbeatTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      wsPingSentAt = Date.now();
      wsMissedHeartbeats++;
      if (wsMissedHeartbeats >= 3) {
        console.warn(
          `[priceFeed:heartbeat] Primary socket failed ${wsMissedHeartbeats} heartbeats (30s). Activating single global REST fallback polling loop.`
        );
        marketDataStore.setPollingBackup(true);
        startFallbackPolling();
      }
      try {
        ws.send(JSON.stringify({ type: "ping", ts: wsPingSentAt }));
      } catch (err) {
        console.warn("[priceFeed:heartbeat] Error sending ping:", err);
      }
    } else {
      stopWsHeartbeat();
      handleWsDisconnect();
    }
  }, 30_000);
}

function stopWsHeartbeat() {
  if (wsHeartbeatTimer) {
    clearInterval(wsHeartbeatTimer);
    wsHeartbeatTimer = null;
  }
}

const WS_BACKOFF_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const;
let isReconnecting = false;
const pendingWsQuotes = new Map<string, LiveQuote>();
let wsBatchFlushTimer: ReturnType<typeof setTimeout> | null = null;

function flushWsQuoteBatch() {
  wsBatchFlushTimer = null;
  if (pendingWsQuotes.size === 0) return;
  const batch = Array.from(pendingWsQuotes.values());
  pendingWsQuotes.clear();
  for (const q of batch) {
    applyQuote(q);
  }
  setConn("LIVE");
  stopFallbackPolling();
}

function enqueueWsQuote(q: LiveQuote) {
  if (!q?.symbol) return;
  pendingWsQuotes.set(q.symbol.toUpperCase(), q);
  if (!wsBatchFlushTimer) {
    wsBatchFlushTimer = setTimeout(flushWsQuoteBatch, 500);
  }
}

export function pausePriceFeed() {
  isReconnecting = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (wsBatchFlushTimer) {
    clearTimeout(wsBatchFlushTimer);
    wsBatchFlushTimer = null;
  }
  pendingWsQuotes.clear();
  stopWsHeartbeat();
  stopFallbackPolling();
  if (ws) {
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
    } catch {}
    ws = null;
  }
}

function handleWsDisconnect() {
  stopWsHeartbeat();
  wsMissedHeartbeats = 0;
  if (ws) {
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
    } catch {}
    ws = null;
  }

  if (!isMarketOpen()) {
    isReconnecting = false;
    setConn("STATIC");
    return;
  }

  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    isReconnecting = false;
    return;
  }

  if (isReconnecting || reconnectTimer) return;
  isReconnecting = true;

  wsRetryCount++;
  marketDataStore.incrementReconnectCount();
  const delay = WS_BACKOFF_MS[Math.min(wsRetryCount - 1, WS_BACKOFF_MS.length - 1)];

  marketDataStore.setStatus("RECONNECTING");

  // While reconnecting, activate single 5s batched REST polling fallback so prices stay steady
  marketDataStore.setPollingBackup(true);
  startFallbackPolling();

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    isReconnecting = false;
    connectWS();
  }, delay);
}

function connectWS() {
  if (!isFeedLeader) {
    return;
  }
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (!isMarketOpen()) {
    console.info("[Boot:PriceFeed] Market is CLOSED (Weekend/After-Hours). Disabling WebSocket connection attempts.");
    fetchLastOfficialClose();
    setConn("STATIC");
    return;
  }
  if (typeof window === "undefined" || typeof WebSocket === "undefined") {
    connectSSE();
    return;
  }
  try {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const host = window.location.host;
    const wsUrl = `${proto}//${host}/ws/prices`;

    if (typeof console !== "undefined") {
      console.log("[Boot:PriceFeed] Attempting primary WebSocket connection to:", wsUrl);
    }

    ws = new WebSocket(wsUrl);
    setConn("CONNECTING");

    ws.onopen = () => {
      console.info("[Boot:PriceFeed] Primary WebSocket reconnected! Clearing STALE state.");
      isReconnecting = false;
      wsRetryCount = 0;
      wsMissedHeartbeats = 0;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      lastEventAt = Date.now();
      setConn("LIVE");
      stopFallbackPolling();
      startWsHeartbeat();
      if (es) {
        try { es.close(); } catch {}
        es = null;
      }
      if (subscribedSymbols.size > 0) {
        try {
          ws?.send(JSON.stringify({ type: "subscribe", symbols: Array.from(subscribedSymbols) }));
        } catch {}
      }
      try {
        ws?.send(JSON.stringify({ type: "refresh" }));
      } catch {}
    };

    ws.onmessage = (ev) => {
      try {
        wsMissedHeartbeats = 0;
        if (marketDataStore.getState().isPollingBackup) {
          stopFallbackPolling();
        }
        const j = JSON.parse(ev.data);
        if (j?.type === "pong") {
          const roundTrip = wsPingSentAt > 0 ? Date.now() - wsPingSentAt : (j.ts ? Date.now() - j.ts : 15);
          marketDataStore.setLatency(roundTrip > 0 ? roundTrip : 15);
          lastEventAt = Date.now();
          return;
        }
        if (j?.type === "hello" && Array.isArray(j?.quotes)) {
          const next: Record<string, LiveQuote> = { ...snapshotState };
          for (const q of j.quotes as LiveQuote[]) {
            const mappedPrice = Number((q as any)?.price ?? (q as any)?.p ?? (q as any)?.lastPrice ?? (q as any)?.c ?? (q as any)?.regularMarketPrice);
            if (q?.symbol && Number.isFinite(mappedPrice) && mappedPrice > 0) {
              const normalized = { ...q, price: mappedPrice };
              if (!isBadTick(q.symbol, mappedPrice, q.prevClose)) {
                next[q.symbol] = normalized;
              }
            }
          }
          if (Object.keys(next).length) {
            lastEventAt = Date.now();
            setSnapshot(next);
            setConn("LIVE");
          }
        } else if (j?.type === "tick" && j?.quote) {
          enqueueWsQuote(j.quote as LiveQuote);
        } else if (j?.symbol && (j?.price != null || j?.p != null || j?.lastPrice != null || j?.c != null)) {
          const msg = {
            symbol: String(j.symbol),
            price: Number(j.price ?? j.p ?? j.lastPrice ?? j.c),
          };
          enqueueWsQuote({ ...j, symbol: msg.symbol, price: msg.price } as LiveQuote);
        }
      } catch {}
    };

    ws.onerror = () => {
      handleWsDisconnect();
    };

    ws.onclose = () => {
      handleWsDisconnect();
    };
  } catch {
    handleWsDisconnect();
  }
}


/**
 * Hard reconnect function for wake-from-sleep or connection resets.
 * Closes dead WebSocket and SSE handles, resets timers, and instantly reconnects.
 */
export function reconnectPriceFeed() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  stopWsHeartbeat();
  if (ws) {
    try {
      ws.onclose = null;
      ws.onerror = null;
      ws.close();
    } catch {}
    ws = null;
  }
  if (es) {
    try {
      es.close();
    } catch {}
    es = null;
  }
  wsRetryCount = 0;
  if (!isMarketOpen()) {
    console.info("[Boot:PriceFeed] reconnectPriceFeed(): Market is CLOSED. Disabling WebSocket connection and fetching last official close.");
    fetchLastOfficialClose();
    setConn("STATIC");
    return;
  }
  setConn("CONNECTING");
  connectWS();
  fallbackPollOnce();
}

function connectSSE() {
  if (!isMarketOpen()) {
    fetchLastOfficialClose();
    setConn("STATIC");
    return;
  }
  if (typeof window === "undefined" || typeof EventSource === "undefined") {
    startFallbackPolling();
    return;
  }
  try {
    es = new EventSource(`${API_BASE}/api/prices/stream`);
  } catch (e) {
    setConn("DISCONNECTED");
    startFallbackPolling();
    return;
  }
  setConn("CONNECTING");

  es.addEventListener("hello", (ev: MessageEvent) => {
    try {
      const j = JSON.parse(ev.data);
      const next: Record<string, LiveQuote> = {};
      for (const q of (j.quotes || []) as LiveQuote[]) next[q.symbol] = q;
      if (Object.keys(next).length) {
        lastEventAt = Date.now();
        setSnapshot(next);
      }
    } catch (e) { /* ignore */ }
  });

  es.onmessage = (ev: MessageEvent) => {
    try {
      const j = JSON.parse(ev.data);
      if (j?.type === "tick" && j?.quote) {
        applyQuote(j.quote as LiveQuote);
        setConn("LIVE");
        stopFallbackPolling();
      }
    } catch (e) { /* ignore */ }
  };

  es.onerror = () => {
    setConn("DISCONNECTED");
    if (es) { try { es.close(); } catch {} es = null; }
    startFallbackPolling();
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectSSE();
      }, 5000);
    }
  };

  es.onopen = () => {
    // Don't go straight to LIVE until first tick arrives; "hello" triggers above.
    setConn(lastEventAt ? "LIVE" : "CONNECTING");
  };
}

export function ensurePriceFeed() {
  if (started) return;
  started = true;
  initFeedBroadcastChannel();
  if (typeof console !== "undefined") {
    console.log("[Boot:PriceFeed] ensurePriceFeed() starting singleton price feed stream");
  }

  const checkMarketHoursFeedMode = () => {
    if (isMarketOpen()) {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        connectWS();
      }
      ensureBackgroundWsReconnect();
    } else {
      if (ws) {
        try {
          ws.onclose = null;
          ws.onerror = null;
          ws.close();
        } catch {}
        ws = null;
      }
      if (es) {
        try { es.close(); } catch {}
        es = null;
      }
      stopFallbackPolling();
      fetchLastOfficialClose();
      setConn("STATIC");
    }
  };

  checkMarketHoursFeedMode();

  // Strict 10-second Timeout Fallback:
  // If the app attempts to connect to the live exchange and receives no valid ticks
  // for > 10 seconds, automatically execute a REST API call to fetch 'Last Official Close',
  // set isLoading to false, and mark STATIC: LAST CLOSE.
  setTimeout(() => {
    const st = marketDataStore.getState();
    if (!lastEventAt && (st.currentPrice === null || st.isLoading || st.isLoadingTicker)) {
      void fetchLastOfficialClose();
      void marketDataStore.triggerTimeoutFallback(st.activeTicker);
      setConn("STATIC");
    }
  }, LIVE_EXCHANGE_TIMEOUT_MS);

  // Stale-monitor ("last tick timestamp" checker):
  // Re-evaluate every 1s based on WebSocket status and lastTickTimestamp / lastEventAt.
  // If the market is OPEN and no new data has been received for > 15 seconds,
  // automatically trigger a background REST API call to fetch a fresh quote and mark DELAYED.
  let lastStaleFetchAt = 0;
  setInterval(() => {
    if (typeof document !== "undefined" && document.hidden) return;
    const marketOpenNow = isMarketOpen();
    if (!marketOpenNow) {
      if (connState !== "STATIC" && connState !== "DISCONNECTED") {
        setConn("STATIC");
      }
      return;
    }
    const lastTickTimestamp = marketDataStore.getState().lastTickTimestamp || lastEventAt;
    if (lastTickTimestamp) {
      const age = Date.now() - lastTickTimestamp;
      if (age > 15000) {
        setConn("STALE");
        marketDataStore.setStatus("DELAYED");
        if (Date.now() - lastStaleFetchAt > 15000) {
          lastStaleFetchAt = Date.now();
          void marketDataStore.checkStaleState(true);
          void marketDataStore.fetchLastClose();
        }
        return;
      }
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      setConn("LIVE");
      return;
    }
    if (!lastEventAt) return;
    const age = Date.now() - lastEventAt;
    if (age <= 15000) setConn("LIVE");
    else if (age < 5 * 60 * 1000) setConn("STALE");
    else setConn("DISCONNECTED");
  }, 1000);

  // Periodically check for market open/close transitions (every 10 seconds)
  setInterval(checkMarketHoursFeedMode, 10000);

  // Force morning / wake-from-sleep data sync & reconnect when user focuses the tab (debounced 500ms)
  if (typeof window !== "undefined") {
    let morningSyncTimer: ReturnType<typeof setTimeout> | null = null;
    const handleMorningSync = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (morningSyncTimer) clearTimeout(morningSyncTimer);
      morningSyncTimer = setTimeout(() => {
        morningSyncTimer = null;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        if (isMarketOpen()) {
          if (!ws || ws.readyState !== WebSocket.OPEN) {
            reconnectPriceFeed();
          } else {
            fallbackPollOnce();
          }
        } else {
          void fetchLastOfficialClose();
        }
      }, 500);
    };
    window.addEventListener("pageshow", handleMorningSync);
    if (typeof document !== "undefined") {
      document.addEventListener("resume", handleMorningSync);
    }
  }
}

export function subscribe(l: Listener): () => void {
  listeners.add(l);
  // Push current snapshot immediately
  if (Object.keys(snapshotState).length) l(snapshotState);
  return () => listeners.delete(l);
}

export function subscribeStatus(l: (s: ConnState) => void): () => void {
  statusListeners.add(l);
  l(connState);
  return () => statusListeners.delete(l);
}

export function getSnapshot(): Record<string, LiveQuote> {
  return snapshotState;
}

export function getLastEventAt(): number {
  return lastEventAt;
}

// ─────────────────────────────────────────────────────────────────────────────
// React hooks
export function useFeedConnection(): { state: ConnState; lastEventAt: number; ageSec: number; source: string; isMarketOpen: boolean } {
  const [state, setState] = useState<ConnState>(connState);
  const [tick, setTick] = useState(0);
  const [marketOpen, setMarketOpen] = useState(() => isMarketOpen());
  const [source, setSource] = useState<string>(() => {
    const snap = getSnapshot();
    const first = Object.values(snap)[0];
    return first?.source || "FINNHUB";
  });

  useEffect(() => {
    ensurePriceFeed();
    const off = subscribeStatus(setState);
    const offSnap = subscribe((snap) => {
      const first = Object.values(snap)[0];
      if (first?.source) setSource(first.source);
    });
    const t = setInterval(() => {
      setTick(x => x + 1);
      setMarketOpen(isMarketOpen());
    }, 1000);
    return () => { off(); offSnap(); clearInterval(t); };
  }, []);

  const ageSec = lastEventAt ? Math.round((Date.now() - lastEventAt) / 1000) : -1;
  return { state, lastEventAt, ageSec, source, isMarketOpen: marketOpen };
}

export function useFeedSource(): string {
  const { source } = useFeedConnection();
  return source;
}

export interface FeedStatusPayload {
  provider: "Finnhub";
  tier: "Free";
  cadenceSec: number;
  session: string;
  useSimulator: boolean;
  lastTickAt: number | null;
  ageSec: number | null;
  symbols: Array<{ symbol: string; lastOk: number | null; ageSec: number | null; price: number | null }>;
  errorsLastHour: number;
}

export function useFeedStatus() {
  return useQuery<FeedStatusPayload>({
    queryKey: ["/api/price-feed-status"],
    // Low-Credit Mode: manual refresh only — no polling.
  });
}
