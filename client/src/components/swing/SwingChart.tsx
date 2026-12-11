// PR 3e — §Q3/§Q4 Multi-Timeframe Learning Chart.
// Bars come from /api/swing/bars; every marker, level and zone comes from the
// shared SwingDecision.chart overlay (never computed here). Indicators (SMA/BB)
// are plain visual overlays. Analysis / practice only.
import { useLiveStatusLabel } from "@/lib/liveStatus";
import { Palette, Settings } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AreaSeries, CandlestickSeries, HistogramSeries, LineSeries, LineStyle, createChart, createSeriesMarkers,
  type IChartApi, type ISeriesApi, type SeriesMarker, type Time, type UTCTimestamp,
} from "lightweight-charts";
import type { ChartMarker, ChartLevel, ChartZone, SwingDecision } from "@shared/swingDecision";
import { STATUS_LABEL } from "@shared/swingDecision";
import { DATA_TONE, fmtCT, swingGet, fetchBarsWithFallback, type BarsResp } from "@/lib/swing";
import { usePersistentState } from "@/hooks/use-persistent-state";
import { expiredExplainer } from "@shared/tradeSummary";
import { hasPlan, stopLimitFor } from "./TradeTicket";
import type { PlanVersion } from "@shared/practicePlan";
import { isContextTf, useContextUiEnabled, useMarketContext } from "@/lib/marketContext";
import { atrOf, macdSeries, rsiSeries, vwapSeries } from "@shared/marketContext";
import { dayChipText, dayRaySpan, dimColor, FOCUS_FADE_MS, focusView, isIntradayTf, layoutGutter, mergeNearbyLevels, mergeTolerance, PANE_MIN_H, srBandAlpha, srLabel, touchesAny } from "@shared/chartFocus";
import { ctParts } from "@shared/marketContext";
import LiveTickerCornerBadge from "./LiveTickerCornerBadge";
import { useLiveQuote } from "@/lib/useLivePrices";
import { useGlobalState } from "@/lib/globalState";
import { useMarketDataStore, marketDataStore, globalStore } from "@/lib/useMarketDataStore";
import { useExecutionTriggers } from "@/hooks/useExecutionTriggers";
import { usePositionSizer } from "@/hooks/usePositionSizer";
import FidelityExecutionGuide from "@/components/FidelityExecutionGuide";
import type { ChartDrawing, DrawingPoint } from "@shared/chartDrawings";
import {
  DAY_COLORS, DrawingEditor, DrawingPrimitive, DrawingToolbar, IndicatorsMenu, POINTS_NEEDED, TOOLBAR_W, paramsFor, useDayOverlays, useDrawings, useIndicatorSettings, visibleOn, type Tool,
} from "./chartEco";
const PANE_H = 110;

export const TFS = ["15m", "30m", "1H", "4H", "D", "W"] as const;
export type Tf = typeof TFS[number];
const TF_LABEL: Record<Tf, string> = { "15m": "15m", "30m": "30m", "1H": "1H", "4H": "4H", D: "Daily", W: "Weekly" };
const RANGES = ["5D", "1M", "3M", "6M", "YTD", "1Y", "ALL"] as const;
const DEFAULT_RANGE: Record<Tf, typeof RANGES[number]> = { "15m": "5D", "30m": "5D", "1H": "1M", "4H": "3M", D: "1Y", W: "ALL" };
const TYPES = ["Candles", "Hollow", "Line", "Area"] as const;

export const TF_GUIDE: Record<Tf, string> = {
  W: "Use Weekly to understand the major trend and important long-term support and resistance. A Weekly reclaim is only confirmed after Friday’s close.",
  D: "Use Daily to judge whether a swing trend is healthy, reclaiming support, or pulling back into a potential setup zone.",
  "4H": "Use 4H to identify the actual swing setup: reclaim, base, breakout-retest, higher low, hammer, engulfing, or continuation.",
  "1H": "Use 1H to time the entry trigger: wait for a closed confirmation above the setup high or retest reversal high.",
  "15m": "Use intraday timeframes for visual learning and finer timing only. Do not let a 15m or 30m candle override a missing 1H/4H confirmation unless Intraday Learning Mode is explicitly enabled.",
  "30m": "Use intraday timeframes for visual learning and finer timing only. Do not let a 15m or 30m candle override a missing 1H/4H confirmation unless Intraday Learning Mode is explicitly enabled.",
};

export const MARKER_COLOR: Record<ChartMarker["kind"], string> = {
  FORMING: "#facc15", CONFIRMED: "#3b82f6", READY: "#22c55e", EXTENDED: "#f97316", INVALIDATED: "#f87171", EXPIRED: "#94a3b8",
};
const GUTTER_W = 132;
// Clear S/R (beginner wording): Strong ≥ 75, Medium ≥ 50, else Light.
type SrGrade = "Strong" | "Medium" | "Light";
const srGrade = (n: number): SrGrade => (n >= 75 ? "Strong" : n >= 50 ? "Medium" : "Light");
const SR_DOTS: Record<SrGrade, string> = { Strong: "●●●", Medium: "●●○", Light: "●○○" };
const srWhy = (l: { source: string; touches: number; strength: number; label: string }) =>
  `${l.source === "PDH" ? "Yesterday's high" : l.source === "PDL" ? "Yesterday's low" : l.source === "DRAWING" ? `Your line${l.label ? ` "${l.label}"` : ""}` : l.source === "ENGINE_ZONE" ? "Engine zone" : `Swing pivot · ${l.label}`} · strength ${l.strength}/100`;
const LEVEL_COLOR: Record<ChartLevel["kind"], string> = { ENTRY: "#22c55e", STOP: "#ef4444", T1: "#14b8a6", T2: "#a855f7" };
const ZONE_COLOR: Record<ChartZone["kind"], string> = { RETEST: "rgba(56,189,248,0.14)", SUPPORT: "rgba(34,197,94,0.08)", RESISTANCE: "rgba(248,113,113,0.08)" };
const ZONE_EDGE: Record<ChartZone["kind"], string> = { RETEST: "#38bdf8", SUPPORT: "#22c55e", RESISTANCE: "#f87171" };

function sma(vals: number[], n: number): (number | null)[] {
  const out: (number | null)[] = []; let s = 0;
  vals.forEach((v, i) => { s += v; if (i >= n) s -= vals[i - n]; out.push(i >= n - 1 ? s / n : null); });
  return out;
}
function bb(vals: number[], n = 20, k = 2) {
  const m = sma(vals, n);
  return vals.map((_, i) => {
    if (m[i] == null) return null;
    const w = vals.slice(i - n + 1, i + 1), mu = m[i]!;
    const sd = Math.sqrt(w.reduce((a, x) => a + (x - mu) ** 2, 0) / n);
    return { u: mu + k * sd, m: mu, l: mu - k * sd };
  });
}
const ctFmt = (t: number, withTime: boolean) =>
  new Date(t * 1000).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}) });

type Overlay = "sma10" | "sma20" | "sma50" | "sma200" | "bb" | "volume" | "sr" | "plan" | "markers" | "ext";
const OV_DEFAULT: Record<Overlay, boolean> = { sma10: true, sma20: true, sma50: true, sma200: false, bb: false, volume: true, sr: true, plan: true, markers: true, ext: false };
const OVERLAY_LABEL: Record<Overlay, string> = { sma10: "SMA 10", sma20: "SMA20", sma50: "SMA50", sma200: "SMA200", bb: "Bollinger", volume: "Volume", sr: "S/R zones", plan: "Plan levels", markers: "Markers", ext: "Extended hours" };

/** SMA key — colors match the lines drawn on the chart. */
export const SMA_META = [
  { key: "sma20" as const, n: 20, label: "SMA 20", color: "#22D3EE", role: "Short-term trend", desc: "Average close of the last 20 bars. Price holding above it = short-term momentum; the engine uses it as the trailing-stop reference." },
  { key: "sma50" as const, n: 50, label: "SMA 50", color: "#F43F5E", role: "Medium-term trend", desc: "Average close of the last 50 bars. Pullbacks that hold it keep the swing trend intact." },
  { key: "sma200" as const, n: 200, label: "SMA 200", color: "#FFD700", role: "Long-term trend", desc: "Average close of the last 200 bars. Above = long-term uptrend; below = defensive." },
];
export const ALL_SMA_META = [
  { key: "sma10" as const, n: 10, label: "SMA 10", color: "#FFFFFF", role: "Momentum support", desc: "Average close of the last 10 bars. Shallow pullback support during high-momentum runaway bull trends." },
  ...SMA_META,
];
export type SmaKey = typeof ALL_SMA_META[number]["key"];

export const DEFAULT_SMA_COLORS: Record<SmaKey, string> = {
  sma10: "#FFFFFF",  // Bright White / Silver (#FFFFFF)
  sma20: "#22D3EE",  // Blue (#22D3EE)
  sma50: "#F43F5E",  // Red/Magenta (#F43F5E)
  sma200: "#FFD700", // Golden Yellow (#FFD700)
};

export const DEFAULT_SMA_WIDTHS: Record<SmaKey, number> = {
  sma10: 1,
  sma20: 2,
  sma50: 2,
  sma200: 2,
};

export const PRESET_SMA_PALETTE = [
  "#2563eb", // Blue
  "#22d3ee", // Cyan
  "#10b981", // Emerald
  "#fbbf24", // Gold/Amber
  "#f97316", // Orange
  "#dc2626", // Dark Red
  "#ec4899", // Pink
  "#c026d3", // Magenta
  "#ffffff", // White
];

export interface SwingChartProps {
  decision: SwingDecision | undefined;
  /** Focused symbol — lets bars load in parallel with the decision. */
  symbol?: string;
  tf: Tf; onTf: (t: Tf) => void;
  scope: "CURRENT" | "LAST5" | "ALL"; onScope: (s: "CURRENT" | "LAST5" | "ALL") => void;
  intradayLearningMode?: boolean;
  onMarker: (m: ChartMarker) => void;
  selectedMarkerId?: string | null;
  /** True while the matching trade card is hovered — reveals plan levels on the chart. */
  highlight?: boolean;
  /** Section R6 — selected user-adjusted plan version (dashed "Practice Plan vN" lines). */
  userPlan?: PlanVersion | null;
  /** Section R4 — active practice-alert levels (drawn with a bell in the label gutter). */
  alertLevels?: { price: number; type: string }[];
  /** ARMED / ACTIVE trade on this symbol — its plan levels stay visible in Focus mode. */
  lockedPlan?: boolean;
}

function SwingChartInner({ symbol: symbolProp, decision, tf, onTf, scope, onScope, intradayLearningMode, onMarker, selectedMarkerId, highlight, userPlan, alertLevels, lockedPlan }: SwingChartProps) {
  const statusLabel = useLiveStatusLabel();
  const symbol = (symbolProp || decision?.symbol || "").toUpperCase() || undefined;
  const liveQuoteStatus = useLiveQuote(symbol);
  const [isFidelityGuideOpen, setIsFidelityGuideOpen] = useState(false);
  // Chart controls remember how you last left them (per timeframe for the range).
  const [rangeByTf, setRangeByTf] = usePersistentState<Partial<Record<Tf, typeof RANGES[number]>>>("swing-chart-range", {});
  const range = (rangeByTf[tf] && (RANGES as readonly string[]).includes(rangeByTf[tf]!)) ? rangeByTf[tf]! : DEFAULT_RANGE[tf];
  const setRange = (r: typeof RANGES[number]) => setRangeByTf((m) => ({ ...m, [tf]: r }));
  const [type, setType] = usePersistentState<typeof TYPES[number]>("swing-chart-type", "Candles");
  const [ovSaved, setOv] = usePersistentState<Record<Overlay, boolean>>("swing-chart-overlays", OV_DEFAULT);
  const ov: Record<Overlay, boolean> = useMemo(() => ({ ...OV_DEFAULT, ...ovSaved }), [JSON.stringify(ovSaved)]);
  const [smaColors, setSmaColors] = usePersistentState<Record<SmaKey, string>>("swing-chart-sma-colors", DEFAULT_SMA_COLORS);
  const [smaWidths, setSmaWidths] = usePersistentState<Record<SmaKey, number>>("swing-chart-sma-widths", DEFAULT_SMA_WIDTHS);

  // Auto-hide S/R lines when viewing 1H or 4H charts and SMAs (20 or 50) are active
  const is1Hor4H = tf === "1H" || tf === "4H";
  const hasSmaActive = Boolean(ov.sma20 || ov.sma50);
  const srEffective = ov.sr && !(is1Hor4H && hasSmaActive);

  useEffect(() => {
    if ((tf === "1H" || tf === "4H") && (ov.sma20 || ov.sma50) && ov.sr) {
      setOv((prev) => ({ ...prev, sr: false }));
    }
  }, [tf, ov.sma20, ov.sma50]);
  const [colorPickerOpen, setColorPickerOpen] = useState(false);
  const colorPickerRef = useRef<HTMLDivElement | null>(null);
  const smaSeriesMapRef = useRef<Map<SmaKey, ISeriesApi<any>>>(new Map());

  // Close color picker on outside click or Escape
  useEffect(() => {
    if (!colorPickerOpen) return;
    const close = (e: MouseEvent) => {
      if (colorPickerRef.current && !colorPickerRef.current.contains(e.target as Node)) {
        setColorPickerOpen(false);
      }
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setColorPickerOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [colorPickerOpen]);

  // Dynamically update existing series color and lineWidth via applyOptions without redrawing chart
  useEffect(() => {
    for (const [key, sr] of smaSeriesMapRef.current.entries()) {
      const color = smaColors[key] || DEFAULT_SMA_COLORS[key];
      const lineWidth = smaWidths[key] || DEFAULT_SMA_WIDTHS[key] || 2;
      try {
        sr.applyOptions({ color, lineWidth });
      } catch {
        // Chart may have been removed / rebuilt
      }
    }
  }, [smaColors, smaWidths]);
  const [tip, setTip] = useState<{ title: string; lines: string[] } | null>(null);
  // Crosshair readout for the SMA key + hover callout when the cursor is on an SMA line.
  const [smaHover, setSmaHover] = useState<{ vals: Partial<Record<SmaKey, number>>; hit: SmaKey | null; x: number; y: number } | null>(null);
  const [smaLast, setSmaLast] = useState<Partial<Record<SmaKey, number>>>({});
  // Clean chart by default: plan lines, labels and marker text only appear while the
  // chart (or its trade card) is hovered, or when "Keep levels on" is pinned.
  const [hoverChart, setHoverChart] = useState(false);
  const [pinLevels, setPinLevels] = usePersistentState<boolean>("swing-chart-pin-levels", false);
  // Focus mode: a clean candle chart until you hover it; extras fade out FOCUS_FADE_MS after you leave.
  const [focus, setFocus] = usePersistentState<boolean>("swing-chart-focus", true);
  const [paneMin, setPaneMin] = usePersistentState<boolean>("swing-chart-panes-min", true);
  const [revealed, setRevealed] = useState(false);
  useEffect(() => {
    if (hoverChart) { setRevealed(true); return; }
    const t = setTimeout(() => setRevealed(false), FOCUS_FADE_MS);
    return () => clearTimeout(t);
  }, [hoverChart]);
  const fv = focusView({ focus, revealed, pinLevels, highlight: !!highlight, lockedPlan: !!lockedPlan, planOn: ov.plan });
  const fvRef = useRef(fv); fvRef.current = fv;
  const hoverRef = useRef(false); hoverRef.current = hoverChart;
  const revealRef = useRef(false); revealRef.current = revealed;
  const showInfo = fv.plan;
  const gutterOnPlan = ov.plan && (hasPlan(decision) || !!userPlan || !!alertLevels?.length);
  const userLevels = useMemo(() => {
    const r = userPlan?.result; if (!r) return [];
    const v = userPlan!.version;
    return ([["ENTRY", "Entry", r.entry], ["STOP", "Stop", r.stop], ["STOPLMT", "Stop lmt", r.stopLimit], ["T1", "T1", r.t1], ["T2", "T2", r.t2]] as const)
      .filter(([, , p]) => p != null).map(([kind, name, price]) => ({ kind, name, price: price as number, v,
        color: kind === "STOPLMT" ? "#fca5a5" : LEVEL_COLOR[kind as keyof typeof LEVEL_COLOR] ?? "#cbd5e1" }));
  }, [userPlan?.id]);
  const alertKey = JSON.stringify(alertLevels ?? []);
  const alertLv = useMemo(() => (alertLevels ?? []).filter((a) => Number.isFinite(a.price)), [alertKey]);
  // Chart Ecosystem Parts 2–3 — day levels, indicator settings, drawings (all additive toggles).
  const [dayOv, setDayOv] = useDayOverlays();
  const [ind, setInd] = useIndicatorSettings(tf);
  const [indOpen, setIndOpen] = useState(false);
  const [drawUi] = usePersistentState<boolean>("chart-drawings", true);
  const dr = useDrawings(symbol, drawUi);
  const drawOn = drawUi && dr.enabled;
  const [tool, setTool] = useState<Tool>("select");
  const [selId, setSelId] = useState<number | null>(null);
  const [hideDr, setHideDr] = usePersistentState<boolean>("chart-drawings-hidden", false);
  const [textAt, setTextAt] = useState<{ x: number; y: number; pt: DrawingPoint } | null>(null);
  const [textVal, setTextVal] = useState("");
  const [isAITipsOpen, setIsAITipsOpen] = useState(false);
  const primRef = useRef<DrawingPrimitive | null>(null);
  const draftRef = useRef<{ type: Tool; points: DrawingPoint[] } | null>(null);
  const visDrawings = useMemo(() => dr.list.filter((x) => visibleOn(x, tf)), [dr.list, tf]);
  const selected = visDrawings.find((x) => x.id === selId) ?? null;
  const drRef = useRef(dr); drRef.current = dr;
  const layerRef = useRef({ visDrawings, selId, hideDr }); layerRef.current = { visDrawings, selId, hideDr };
  const showRef = useRef(showInfo); showRef.current = showInfo;
  const planLinesRef = useRef<{ line: any; title: string; axis: boolean }[]>([]);
  const activePriceLinesRef = useRef<any[]>([]);
  /** Wipe all active ENTRY, STOP, T1, T2, HOD, LOD price lines from the series before redrawing on timeframe/ticker switch. */
  const wipeActivePriceLines = (series: ISeriesApi<any> | null) => {
    if (series) {
      for (const pl of activePriceLinesRef.current) {
        try {
          series.removePriceLine(pl);
        } catch {
          /* chart rebuilt */
        }
      }
    }
    activePriceLinesRef.current = [];
    planLinesRef.current = [];
    focusLinesRef.current = [];
  };
  /** Focus mode: lines hidden while the chart is clean (day levels, far S/R, zone edges) and faint-able series. */
  const focusLinesRef = useRef<{ line: any; nearest?: boolean; width?: number; color?: string; touching?: boolean }[]>([]);
  /** Day range active (HOD/LOD or PDH/PDL on) → non-touching S/R dims to 20 % until you hover the chart. */
  const dayOnRef = useRef(false);
  const dimRef = useRef<{ s: ISeriesApi<any>; color: string; width: number }[]>([]);
  /** Apply the current Focus view to every focus-aware line / series (used on build and on hover change). */
  const applyFocus = () => {
    const f = fvRef.current;
    for (const p of focusLinesRef.current) {
      const dimSr = p.color != null && dayOnRef.current && !revealRef.current && !p.touching;
      const color = p.color != null ? (dimSr ? dimColor(p.color, 0.2) : p.color) : undefined;
      try { p.line.applyOptions({ ...(p.nearest ? { lineVisible: true, lineWidth: f.full ? (p.width ?? 1) : 1 } : { lineVisible: f.full }), ...(color ? { color } : {}) }); } catch { /* chart rebuilt */ }
    }
    for (const x of dimRef.current) {
      try { x.s.applyOptions({ color: f.dimIndicators ? dimColor(x.color) : x.color, lineWidth: (f.dimIndicators ? 1 : x.width) as any }); } catch { /* chart rebuilt */ }
    }
  };
  // Part 5 lifecycle guard: true while no live chart instance exists (before mount / after cleanup), so async
  // callbacks (rAF, ResizeObserver, hover/drawing effects) never touch a removed chart ("Object is disposed").
  const disposedRef = useRef(true);
  const markerRef = useRef<{ plugin: any; full: SeriesMarker<Time>[]; bare: SeriesMarker<Time>[] } | null>(null);
  const drawRef = useRef<() => void>(() => {});

  const bars = useQuery<BarsResp>({
    queryKey: ["/api/swing/bars", symbol ?? "", tf, range, ov.ext ? "1" : "0"],
    queryFn: ({ signal }) => fetchBarsWithFallback(symbol ?? "", tf, range, Boolean(ov.ext), signal),
    enabled: !!symbol, staleTime: 60_000, retry: 1, retryDelay: 1500,
    // Keep the current chart on screen while a new range/timeframe loads (same symbol only).
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey?.[1] === (symbol ?? "") ? prev : undefined),
  });
  const [waitSec, setWaitSec] = useState(0);
  useEffect(() => {
    if (!bars.isFetching) { setWaitSec(0); return; }
    const t0 = Date.now(); const id = setInterval(() => setWaitSec(Math.round((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(id);
  }, [bars.isFetching]);

  // Clean mount/unmount when switching symbols (e.g. AAPL -> JPM) to prevent race conditions
  useEffect(() => {
    if (mainRef.current) {
      try {
        mainRef.current.setData([]);
      } catch {}
    }
    setWaitSec(0);
  }, [symbol]);

  const boxRef = useRef<HTMLDivElement>(null);
  const bandRef = useRef<HTMLDivElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const mainRef = useRef<ISeriesApi<any> | null>(null);
  const data = bars.data?.bars ?? [];
  // Part 1 — indicator values come from the shared market context (same bars, same formulas) when it
  // matches the bars on screen; otherwise the chart keeps its previous local math. Visuals are identical.
  const [ctxUi] = useContextUiEnabled();
  const indParams = paramsFor(ind);
  const ctxQ = useMarketContext(symbol, tf, { series: true, stamp: decision?.evaluatedAt ?? null, enabled: ctxUi && !ov.ext && isContextTf(tf), params: indParams });
  // Day levels on 15m/30m (or extended view) come from the lean 1H context — same server numbers.
  const dayQ = useMarketContext(symbol, "1H", { stamp: decision?.evaluatedAt ?? null, enabled: ctxUi && (!isContextTf(tf) || ov.ext) });
  const dayCtx = (ctxQ.data && ctxQ.data.symbol === symbol ? ctxQ.data : null) ?? (dayQ.data && dayQ.data.symbol === symbol ? dayQ.data : null);
  const day = dayCtx?.day ?? null;
  const dayLines = useMemo(() => {
    const out: { key: string; price: number; color: string; text: string; high?: boolean }[] = [];
    if (!day) return out; // intraday: session-bounded rays · Daily/Weekly: short right-anchored brackets
    const live = day.state === "LIVE" ? " · live" : "";
    if (dayOv.hodlod && day.hod != null) out.push({ key: "HOD", price: day.hod, color: DAY_COLORS.HOD, text: `HOD $${day.hod.toFixed(2)}${live}`, high: true });
    if (dayOv.hodlod && day.lod != null) out.push({ key: "LOD", price: day.lod, color: DAY_COLORS.LOD, text: `LOD $${day.lod.toFixed(2)}${live}` });
    if (dayOv.pdhpdl && day.pdh != null) out.push({ key: "PDH", price: day.pdh, color: DAY_COLORS.PDH, text: `PDH $${day.pdh.toFixed(2)}`, high: true });
    if (dayOv.pdhpdl && day.pdl != null) out.push({ key: "PDL", price: day.pdl, color: DAY_COLORS.PDL, text: `PDL $${day.pdl.toFixed(2)}` });
    if (dayOv.pre && day.premarket) { out.push({ key: "PMH", price: day.premarket.high, color: DAY_COLORS.PMH, text: `PM high $${day.premarket.high.toFixed(2)}` }); out.push({ key: "PML", price: day.premarket.low, color: DAY_COLORS.PML, text: `PM low $${day.premarket.low.toFixed(2)}` }); }
    return out;
  }, [JSON.stringify(day), dayOv.hodlod, dayOv.pdhpdl, dayOv.pre]);
  dayOnRef.current = dayLines.some((l) => l.key === "HOD" || l.key === "LOD" || l.key === "PDH" || l.key === "PDL");
  // Auto S/R (top 3 above / below) from the context for THIS timeframe (pivots + PDH/PDL + your lines).
  const srCtx = ctxQ.data && ctxQ.data.symbol === symbol && ctxQ.data.tf === tf ? ctxQ.data.sr : null;
  const srClear = ind.sr.style !== "minimal";
  const srAtr = ctxQ.data && ctxQ.data.symbol === symbol && ctxQ.data.tf === tf ? ctxQ.data.indicators.atr : null;
  const srLines = useMemo(() => {
    if (!ind.sr.on || !srEffective || !srCtx) return [];
    const n = Math.min(3, Math.max(1, ind.sr.count || 3));
    // Clean-up rule: same-side levels within ½ ATR merge into one zone (strongest level represents it).
    const ref = srCtx.above[0]?.price ?? srCtx.below[0]?.price ?? 0;
    const tol = mergeTolerance(ref, srAtr);
    const mAb = mergeNearbyLevels(srCtx.above, tol).sort((a, z) => a.low - z.low);
    const mBe = mergeNearbyLevels(srCtx.below, tol).sort((a, z) => z.high - a.high);
    if (!srClear) return [ // "Minimal lines": the original look
      ...srCtx.above.slice(0, n).map((l, i) => ({ price: l.price, color: "#f87171", text: `R $${l.price.toFixed(2)} · ${l.strength}`, src: l.source, side: "R" as const, strength: l.strength, grade: srGrade(l.strength), nearest: i === 0, touches: l.touches, why: srWhy(l) })),
      ...srCtx.below.slice(0, n).map((l, i) => ({ price: l.price, color: "#4ade80", text: `S $${l.price.toFixed(2)} · ${l.strength}`, src: l.source, side: "S" as const, strength: l.strength, grade: srGrade(l.strength), nearest: i === 0, touches: l.touches, why: srWhy(l) })),
    ];
    const ab = mAb.slice(0, n), be = mBe.slice(0, n);
    const nA = ab[0]?.price ?? null, nB = be[0]?.price ?? null;
    return [
      ...ab.map((l) => ({ price: l.price, low: l.low, high: l.high, members: l.members, color: "#f87171", text: srLabel("R", l, SR_DOTS[srGrade(l.strength)], l.price === nA), src: l.source, side: "R" as const, strength: l.strength, grade: srGrade(l.strength), nearest: l.price === nA, touches: l.touches, why: srWhy(l) })),
      ...be.map((l) => ({ price: l.price, low: l.low, high: l.high, members: l.members, color: "#4ade80", text: srLabel("S", l, SR_DOTS[srGrade(l.strength)], l.price === nB), src: l.source, side: "S" as const, strength: l.strength, grade: srGrade(l.strength), nearest: l.price === nB, touches: l.touches, why: srWhy(l) })),
    ];
  }, [JSON.stringify(srCtx), ind.sr.on, ind.sr.count, srClear, srAtr, srEffective]);
  const panes = (ind.macd.on ? 1 : 0) + (ind.rsi.on ? 1 : 0);
  const paneH = paneMin ? PANE_MIN_H : PANE_H;
  const chartH = 380 + panes * paneH;
  const [indLast, setIndLast] = useState<{ atr: number | null; rsi: number | null; hist: number | null; vwap: number | null }>({ atr: null, rsi: null, hist: null, vwap: null });
  const ctxSeries = useMemo(() => {
    const c = ctxQ.data, sr = c?.series;
    if (!c || !sr || !data.length || ov.ext || !isContextTf(tf)) return null;
    const lb = data[data.length - 1], cb = c.bars?.[c.bars.length - 1];
    if (!cb || cb.t !== lb.t || Math.abs(cb.c - lb.c) > 1e-9) return null; // different snapshot → local math
    const idx = new Map<number, number>(); sr.t.forEach((t, i) => idx.set(t, i));
    return { idx, sr };
  }, [ctxQ.data, data, ov.ext, tf]);
  const ctxUsedRef = useRef<"ctx" | "local" | "server">("local");
  const intraday = tf === "15m" || tf === "30m" || tf === "1H" || tf === "4H";
  const gutterOn = gutterOnPlan || dayLines.length > 0 || srLines.length > 0;

  // Markers snapped to the nearest displayed bar at or before the marker's bar time.
  const snapped = useMemo(() => {
    const ms = decision?.chart?.markers ?? [];
    if (!data.length) return [] as (ChartMarker & { at: number })[];
    return ms.map((m) => {
      let at = data[0].t;
      for (const b of data) { if (b.t <= m.time) at = b.t; else break; }
      return m.time < data[0].t ? null : { ...m, at };
    }).filter(Boolean) as (ChartMarker & { at: number })[];
  }, [decision, data]);

  useEffect(() => {
    const el = boxRef.current;
    if (!el || !data.length) return;
    const chart = createChart(el, {
      height: 380, autoSize: true,
      layout: {
        background: { color: "#0B0E14" },
        textColor: "#94a3b8",
        fontSize: 11,
        fontFamily: "'Roboto Mono', 'Fira Code', 'Courier New', monospace",
      },
      grid: {
        vertLines: { color: "rgba(255, 255, 255, 0.05)", style: LineStyle.Dotted },
        horzLines: { color: "rgba(255, 255, 255, 0.05)", style: LineStyle.Dotted },
      },
      rightPriceScale: { borderColor: "rgba(255, 255, 255, 0.08)" },
      timeScale: {
        rightOffset: 12,
        borderColor: "rgba(255, 255, 255, 0.08)",
        timeVisible: intraday,
        secondsVisible: false,
        tickMarkFormatter: (t: Time) => ctFmt(Number(t), false),
      },
      localization: { timeFormatter: (t: Time) => ctFmt(Number(t), intraday) + (intraday ? " CT" : "") },
      crosshair: { mode: 0 },
    });
    chartRef.current = chart;
    let isDisposed = false;
    disposedRef.current = false;
    const closes = data.map((b) => b.c);
    const times = data.map((b) => b.t as UTCTimestamp);
    let main: ISeriesApi<any>;
    if (type === "Line") { main = chart.addSeries(LineSeries, { color: "#38bdf8", lineWidth: 2 }); main.setData(data.map((b) => ({ time: b.t as UTCTimestamp, value: b.c }))); }
    else if (type === "Area") { main = chart.addSeries(AreaSeries, { lineColor: "#38bdf8", topColor: "rgba(56,189,248,0.3)", bottomColor: "rgba(56,189,248,0.02)", lineWidth: 2 }); main.setData(data.map((b) => ({ time: b.t as UTCTimestamp, value: b.c }))); }
    else {
      const hollow = type === "Hollow";
      main = chart.addSeries(CandlestickSeries, {
        upColor: hollow ? "rgba(0,0,0,0)" : "#26a69a",
        downColor: "#ef5350",
        borderVisible: false,
        wickUpColor: "#26a69a",
        wickDownColor: "#ef5350",
      });
      // The unfinished bar is drawn faded so it is never mistaken for a closed confirmation.
      main.setData(data.map((b) => ({ time: b.t as UTCTimestamp, open: b.o, high: b.h, low: b.l, close: b.c,
        ...(b.closed ? {} : { color: "rgba(148,163,184,0.35)", borderColor: "#94a3b8", wickColor: "#94a3b8" }) })));
    }
    mainRef.current = main;
    if (ov.volume) {
      const v = chart.addSeries(HistogramSeries, { priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
      v.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
      v.setData(data.map((b) => ({ time: b.t as UTCTimestamp, value: b.v, color: b.c >= b.o ? "rgba(34,197,94,0.35)" : "rgba(239,68,68,0.35)" })));
    }
    focusLinesRef.current = []; dimRef.current = [];
    const line = (vals: (number | null)[], color: string, style = LineStyle.Solid) => {
      const s = chart.addSeries(LineSeries, { color, lineWidth: 1, lineStyle: style, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
      dimRef.current.push({ s, color, width: 1 });
      const lineData = times
        .map((t, i) => ({ time: t, value: vals[i] }))
        .filter((pt): pt is { time: UTCTimestamp; value: number } => pt.value != null && Number.isFinite(pt.value));
      s.setData(lineData);
    };
    const smaSeries: { key: SmaKey; s: ISeriesApi<any> }[] = [];
    const last: Partial<Record<SmaKey, number>> = {};
    const fromCtx = (vals: (number | null)[], key: "sma10" | "sma20" | "sma50" | "sma200" | "bbU" | "bbL") => {
      if (bars.data?.smas?.[key as SmaKey] && bars.data.smas[key as SmaKey]!.length === data.length) {
        return bars.data.smas[key as SmaKey]!;
      }
      return vals.map((v, i) => {
        if (ctxSeries) {
          const j = ctxSeries.idx.get(data[i].t);
          const srRecord = ctxSeries.sr as unknown as Record<string, (number | null)[] | undefined>;
          if (j != null && srRecord[key]?.[j] != null) return srRecord[key]![j];
        }
        return v;
      });
    };
    ctxUsedRef.current = ctxSeries ? "ctx" : (bars.data?.smas ? "server" : "local");
    smaSeriesMapRef.current.clear();
    for (const m of ALL_SMA_META) {
      if (!ov[m.key]) continue;
      // Calculate / retrieve full continuous SMA using at least 200 previous periods
      let vals: (number | null)[] = [];
      if (bars.data?.smas?.[m.key] && bars.data.smas[m.key]!.length === data.length && bars.data.smas[m.key]!.every((v) => v != null)) {
        vals = bars.data.smas[m.key]!;
      } else {
        const rawWarmup = (bars.data?.warmupBars ?? []).map((b) => b.c);
        const anchor = rawWarmup[0] ?? closes[0] ?? 100;
        const padCount = Math.max(0, 200 - rawWarmup.length);
        const paddedWarmup = padCount > 0 ? [...Array(padCount).fill(anchor), ...rawWarmup] : rawWarmup;
        const fullCloses = [...paddedWarmup, ...closes];
        const fullSma = sma(fullCloses, m.n);
        vals = fullSma.slice(paddedWarmup.length);
      }

      const color = smaColors[m.key] || DEFAULT_SMA_COLORS[m.key] || m.color;
      const width = smaWidths[m.key] || DEFAULT_SMA_WIDTHS[m.key] || 2;
      const sr = chart.addSeries(LineSeries, {
        color,
        lineWidth: Math.min(4, Math.max(1, Math.round(width))) as 1 | 2 | 3 | 4,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: true,
        crosshairMarkerRadius: 3,
        title: "",
      });

      // Filter out null/non-finite values gracefully so the line draws continuously without breaking
      const lineData = times
        .map((t, i) => ({ time: t, value: vals[i] }))
        .filter((pt): pt is { time: UTCTimestamp; value: number } => pt.value != null && Number.isFinite(pt.value));
      sr.setData(lineData);

      smaSeries.push({ key: m.key, s: sr });
      smaSeriesMapRef.current.set(m.key, sr);
      dimRef.current.push({ s: sr, color, width });
      const lv = [...vals].reverse().find((v) => v != null); if (lv != null) last[m.key] = lv;
    }
    setSmaLast(last);
    chart.subscribeCrosshairMove((p) => {
      if (!p.point || p.time == null) { setSmaHover(null); return; }
      const vals: Partial<Record<SmaKey, number>> = {};
      let hit: SmaKey | null = null, best = 7; // px tolerance for "on the line"
      for (const { key, s: sr } of smaSeries) {
        const v = (p.seriesData.get(sr) as any)?.value;
        if (v == null) continue;
        vals[key] = v;
        const y = sr.priceToCoordinate(v);
        if (y != null && Math.abs(y - p.point.y) < best) { best = Math.abs(y - p.point.y); hit = key; }
      }
      setSmaHover({ vals, hit, x: p.point.x, y: p.point.y });
    });
    if (ov.bb) { const b = bb(closes, ind.bb.n, ind.bb.k); line(fromCtx(b.map((x) => x?.u ?? null), "bbU"), ind.bb.color, LineStyle.Dotted); line(fromCtx(b.map((x) => x?.l ?? null), "bbL"), ind.bb.color, LineStyle.Dotted); }
    // Part 3 — VWAP (intraday only), MACD + RSI sub-panes, ATR readout. Context series when they match the
    // bars on screen; otherwise the same shared formulas run on the displayed bars (labelled "local").
    const pick = (key: "macd" | "signal" | "hist" | "rsi" | "vwap", local: (number | null)[]) => {
      const arr = ctxSeries?.sr[key] as (number | null)[] | undefined;
      if (!ctxSeries || !arr) return local;
      return data.map((b, i) => { const j = ctxSeries.idx.get(b.t); return j == null ? local[i] : (arr[j] ?? null); });
    };
    const lastNum = (a: (number | null)[]) => { for (let i = a.length - 1; i >= 0; i--) if (a[i] != null) return a[i] as number; return null; };
    let vw: (number | null)[] = [], mdH: (number | null)[] = [], rsv: (number | null)[] = [];
    if (ind.vwap.on && intraday) { vw = pick("vwap", vwapSeries(data)); line(vw, ind.vwap.color, LineStyle.Solid); }
    let pane = 1;
    if (ind.macd.on) {
      const lm = macdSeries(closes, ind.macd.fast, ind.macd.slow, ind.macd.signal);
      const mL = pick("macd", lm.map((x) => x?.macd ?? null)), sL = pick("signal", lm.map((x) => x?.signal ?? null)); mdH = pick("hist", lm.map((x) => x?.hist ?? null));
      const hs = chart.addSeries(HistogramSeries, { priceLineVisible: false, lastValueVisible: false, title: "" }, pane);
      hs.setData(mdH.map((v, i) => (v == null ? { time: times[i] } : { time: times[i], value: v, color: v >= 0 ? ind.macd.cUp + "99" : ind.macd.cDown + "99" })) as any);
      const ms = chart.addSeries(LineSeries, { color: ind.macd.cMacd, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }, pane);
      ms.setData(mL.map((v, i) => (v == null ? { time: times[i] } : { time: times[i], value: v })) as any);
      const ss = chart.addSeries(LineSeries, { color: ind.macd.cSignal, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }, pane);
      ss.setData(sL.map((v, i) => (v == null ? { time: times[i] } : { time: times[i], value: v })) as any);
      pane++;
    }
    if (ind.rsi.on) {
      rsv = pick("rsi", rsiSeries(closes, ind.rsi.n));
      const rs = chart.addSeries(LineSeries, { color: ind.rsi.color, lineWidth: 1, priceLineVisible: false, lastValueVisible: true, crosshairMarkerVisible: false }, pane);
      rs.setData(rsv.map((v, i) => (v == null ? { time: times[i] } : { time: times[i], value: v })) as any);
      for (const g of [70, 30]) rs.createPriceLine({ price: g, color: "#475569", lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: "" });
      pane++;
    }
    try { const ps = chart.panes(); for (let i = 1; i < ps.length; i++) ps[i].setHeight(paneH); } catch { /* single pane */ }
    const atrNow = ind.atr.on ? (ctxSeries && !indParams && dayCtx?.tf === tf ? dayCtx.indicators.atr : atrOf(data.filter((b) => b.closed), ind.atr.n)) : null;
    setIndLast({ atr: atrNow, rsi: rsv.length ? lastNum(rsv) : null, hist: mdH.length ? lastNum(mdH) : null, vwap: vw.length ? lastNum(vw) : null });
    // Part 2 — day levels + auto S/R: native createPriceLine() pinned strictly to the right-hand Y-axis scale.
    wipeActivePriceLines(main);
    const fv0 = fvRef.current;
    const dayPrices = dayLines.map((l) => l.price);
    for (const l of dayLines) {
      const dl = main.createPriceLine({
        price: l.price,
        color: l.color,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        lineVisible: true,
        title: l.key,
      });
      activePriceLinesRef.current.push(dl);
      focusLinesRef.current.push({ line: dl, nearest: true, width: 1, color: l.color, touching: true });
    }
    for (const l of srLines) {
      const width = srClear && (l.nearest || l.grade === "Strong") ? 2 : 1;
      const pl = main.createPriceLine(srClear
        ? { price: l.price, color: l.color, lineWidth: fv0.full ? width : 1, lineStyle: l.nearest ? LineStyle.Solid : l.grade === "Light" ? LineStyle.Dotted : LineStyle.Dashed, axisLabelVisible: l.nearest, lineVisible: fv0.full || l.nearest, title: l.side }
        : { price: l.price, color: l.color, lineWidth: 1, lineStyle: LineStyle.SparseDotted, axisLabelVisible: false, lineVisible: fv0.full || l.nearest, title: "" });
      activePriceLinesRef.current.push(pl);
      focusLinesRef.current.push({ line: pl, nearest: l.nearest, width, color: l.color, touching: touchesAny(l.price, dayPrices, srAtr) });
    }
    // Part 3 — drawing layer (custom series primitive; anchored to price + time on every timeframe).
    if (drawOn) { const pr = new DrawingPrimitive(); pr.times = data.map((b) => b.t); main.attachPrimitive(pr); primRef.current = pr; const L = layerRef.current; pr.drawings = L.visDrawings; pr.selected = L.selId; pr.hidden = L.hideDr; } else primRef.current = null;

    const overlay = decision?.chart;
    const vis = showRef.current;
    if (ov.plan && overlay) for (const l of overlay.levels.filter((x) => x.current)) {
      const line = main.createPriceLine({ price: l.price, color: LEVEL_COLOR[l.kind], lineWidth: l.kind === "ENTRY" ? 2 : 1,
        lineStyle: l.style === "dashed" ? LineStyle.Dashed : LineStyle.Solid, lineVisible: vis, axisLabelVisible: true, title: l.kind });
      activePriceLinesRef.current.push(line);
      planLinesRef.current.push({ line, title: l.kind, axis: true });
    }
    if (ov.plan) for (const u of userLevels) {
      const line = main.createPriceLine({ price: u.price, color: u.color, lineWidth: 1, lineStyle: LineStyle.LargeDashed, lineVisible: vis, axisLabelVisible: true, title: u.name });
      activePriceLinesRef.current.push(line);
      planLinesRef.current.push({ line, title: u.name, axis: true });
    }
    if (ov.plan) for (const a of alertLv) {
      const line = main.createPriceLine({ price: a.price, color: "#38bdf8", lineWidth: 1, lineStyle: LineStyle.Dashed, lineVisible: vis, axisLabelVisible: true, title: "ALERT" });
      activePriceLinesRef.current.push(line);
      planLinesRef.current.push({ line, title: "ALERT", axis: true });
    }
    if (overlay) for (const z of overlay.zones.filter((x) => x.current && (x.kind === "RETEST" ? ov.plan : srEffective))) {
      const retest = z.kind === "RETEST";
      const hi = main.createPriceLine({ price: z.high, color: ZONE_EDGE[z.kind], lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, lineVisible: retest ? vis : fv0.full, title: "" });
      const lo = main.createPriceLine({ price: z.low, color: ZONE_EDGE[z.kind], lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, lineVisible: retest ? vis : fv0.full, title: "" });
      activePriceLinesRef.current.push(hi, lo);
      if (retest) planLinesRef.current.push({ line: hi, title: "", axis: false }, { line: lo, title: "", axis: false });
      else focusLinesRef.current.push({ line: hi }, { line: lo });
    }
    if (ov.markers && snapped.length) {
      // Cluster: one visible marker per bar; the rest stay in the accessible list below.
      const byBar = new Map<number, (ChartMarker & { at: number })[]>();
      for (const m of snapped) byBar.set(m.at, [...(byBar.get(m.at) ?? []), m]);
      const ms: SeriesMarker<Time>[] = Array.from(byBar.entries()).sort((a, b) => a[0] - b[0]).map(([at, g]) => {
        const m = g.find((x) => x.current) ?? g[g.length - 1];
        const up = m.kind === "READY" || m.kind === "CONFIRMED" || m.kind === "FORMING";
        return { time: at as UTCTimestamp, position: up ? "belowBar" : "aboveBar", color: MARKER_COLOR[m.kind],
          shape: m.kind === "READY" ? "arrowUp" : m.kind === "FORMING" ? "circle" : m.kind === "CONFIRMED" ? "square" : "arrowDown",
          text: g.length > 1 ? `${m.label} (+${g.length - 1})` : m.label, size: m.id === selectedMarkerId ? 2 : 1 };
      });
      const bare = ms.map((m) => ({ ...m, text: "" }));
      const plugin = createSeriesMarkers(main, bare);
      markerRef.current = { plugin, full: bare, bare };
    } else markerRef.current = null;
    chart.subscribeClick((p) => {
      if (p.time == null) return;
      const hit = snapped.filter((m) => m.at === Number(p.time));
      if (hit.length) onMarker(hit.find((x) => x.current) ?? hit[hit.length - 1]);
    });

    // Day levels: intraday → dashed ray across the active session only; Daily/Weekly → short bracket
    // over the last few candles next to the price scale. Never a full-width line through history.
    // NOTE: Horizontal background shading bands (Support/Resistance zones) have been completely removed
    // to keep the chart clean, institutional, and legible. Strict horizontal lines (createPriceLine)
    // and right-hand gutter price tags remain intact.
    const drawBands = () => {
      const host = bandRef.current; if (!host) return;
      host.innerHTML = "";
      if (dayLines.length) {
        const span = dayRaySpan(tf, data.map((b) => b.t), day?.sessionDate ?? null, (t) => ctParts(t).ymd);
        if (span) {
          const ts = chart.timeScale();
          let bs = 6; try { bs = (ts.options() as any).barSpacing ?? 6; } catch { /* */ }
          const xa = ts.timeToCoordinate(times[span.fromIdx]), xb = ts.timeToCoordinate(times[span.toIdx]);
          let paneH2 = host.clientHeight; try { paneH2 = chart.panes()[0].getHeight(); } catch { /* single pane */ }
          if (xb != null) {
            const x2 = xb + bs / 2 + (span.bounded === "BRACKET" ? 6 : 2), x1 = Math.max(0, span.bounded === "BRACKET" ? Math.min((xa ?? 0) - bs / 2, x2 - 28) : (xa ?? 0) - bs / 2);
            for (const l of dayLines) {
              const y = main.priceToCoordinate(l.price);
              if (y == null || y < 0 || y > paneH2) continue;
              const r = document.createElement("div");
              r.setAttribute("data-testid", "day-ray"); r.setAttribute("data-key", l.key); r.setAttribute("data-bounded", span.bounded);
              r.style.cssText = span.bounded === "BRACKET"
                ? `position:absolute;left:${x1}px;width:${Math.max(28, x2 - x1)}px;top:${y - 1}px;height:0;border-top:2px solid ${l.color};pointer-events:none;box-shadow:0 0 0 1px rgba(5,10,19,.6)`
                : `position:absolute;left:${x1}px;width:${Math.max(4, x2 - x1)}px;top:${y}px;height:0;border-top:1px dashed ${l.color};pointer-events:none`;
              if (span.bounded === "BRACKET") { // small end cap so it reads as a bracket, not a stray line
                const cap = document.createElement("div");
                cap.style.cssText = `position:absolute;left:0;top:${l.high ? -1 : -6}px;width:0;height:6px;border-left:2px solid ${l.color}`;
                r.appendChild(cap);
              }
              host.appendChild(r);
            }
          }
        }
      }
    };
    // Right-hand label gutter: plan labels sit beside the price scale (never on candles),
    // stacked without overlap, each with a thin leader line to its exact price.
    const gLevels = ov.plan && overlay ? overlay.levels.filter((x) => x.current).map((l) => {
      const r = /([\d.]+R)/.exec(l.label)?.[1];
      const name = l.kind === "ENTRY" ? "Entry" : l.kind === "STOP" ? "Stop" : l.kind;
      return { price: l.price, color: LEVEL_COLOR[l.kind], text: `${name} $${l.price.toFixed(2)}${r ? ` · ${r}` : ""}` };
    }) : [];
    const stopLv = gLevels.length ? overlay?.levels.find((x) => x.current && x.kind === "STOP") : undefined;
    const sl = stopLv ? stopLimitFor(stopLv.price) : null;
    if (sl != null) gLevels.push({ price: sl, color: "#fca5a5", text: `Stop lmt $${sl.toFixed(2)}` });
    if (ov.plan) for (const u of userLevels) (gLevels as any[]).push({ price: u.price, color: u.color, text: `v${u.v} ${u.name} $${u.price.toFixed(2)}`, dashed: true });
    if (ov.plan) for (const a of alertLv) {
      const hit = (gLevels as any[]).find((l) => Math.abs(l.price - a.price) < 0.006);
      if (hit) hit.bell = true;
      else (gLevels as any[]).push({ price: a.price, color: "#38bdf8", text: `Alert $${a.price.toFixed(2)}`, dashed: true, bell: true });
    }
    const allDay = dayLines.map((l) => ({ price: l.price, color: l.color, text: l.text, dashed: true, kind: "day", dayHigh: !!l.high, key: l.key }));
    const allSr = srLines.map((l) => ({ price: l.price, color: l.color, text: l.text, dashed: true, kind: "sr", nearest: l.nearest }));
    const drawGutter = () => {
      const g = gutterRef.current; if (!g) return;
      g.innerHTML = "";
      // Focus mode (clean): only the nearest support / resistance label; everything else returns on hover.
      const always = fvRef.current.full ? [...allDay, ...allSr] : [...allDay, ...allSr.filter((l) => l.nearest)];
      const lv = [...(showRef.current ? gLevels : []), ...always] as typeof gLevels;
      if (!lv.length) return;
      let H0 = g.clientHeight; try { H0 = Math.min(H0, chart.panes()[0].getHeight() + 26); } catch { /* */ }
      const H = H0, W = g.clientWidth, LEAD = 14;
      const pts = lv.map((l) => ({ ...l, y: main.priceToCoordinate(l.price) as number | null }))
        .filter((l) => l.y != null && (l.y as number) > -40 && (l.y as number) < H + 40)
        .sort((a, b) => (a.y as number) - (b.y as number)) as (typeof gLevels[number] & { y: number })[];
      // ≥18 px between every label; a day high/low within 0.25 ATR of another level steps above/below it.
      const pos = layoutGutter(pts.map((p) => ({ price: p.price, y: p.y, kind: ((p as any).kind ?? "plan") as any, dayHigh: (p as any).dayHigh })), { H, atr: srAtr });
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("width", String(W)); svg.setAttribute("height", String(H));
      svg.style.cssText = "position:absolute;left:0;top:0;pointer-events:none";
      g.appendChild(svg);
      pts.forEach((p, i) => {
        const ln = document.createElementNS("http://www.w3.org/2000/svg", "path");
        ln.setAttribute("d", `M0 ${p.y} L4 ${p.y} L${LEAD} ${pos[i]}`);
        ln.setAttribute("stroke", p.color); ln.setAttribute("fill", "none"); ln.setAttribute("stroke-width", "1");
        svg.appendChild(ln);
        const d = document.createElement("div");
        d.textContent = p.text;
        d.setAttribute("data-testid", "gutter-label");
        d.style.cssText = (p as any).dashed
          ? `position:absolute;left:${LEAD}px;right:2px;top:${pos[i] - 8}px;height:16px;line-height:14px;padding:0 4px;border-radius:3px;font:600 10px ui-monospace,monospace;white-space:nowrap;overflow:hidden;color:${p.color};background:#050a13;border:1px dashed ${p.color}`
          : `position:absolute;left:${LEAD}px;right:2px;top:${pos[i] - 8}px;height:16px;line-height:16px;padding:0 4px;border-radius:3px;font:600 10px ui-monospace,monospace;white-space:nowrap;overflow:hidden;color:#050a13;background:${p.color}`;
        if ((p as any).dashed) d.setAttribute("data-testid", (p as any).kind === "day" ? "gutter-label-day" : (p as any).kind === "sr" ? "gutter-label-sr" : "gutter-label-user");
        if ((p as any).kind === "day") { // solid pill: gold text on dark (HOD/LOD), sky text on navy (PDH/PDL)
          const k = (p as any).key as string;
          d.style.background = k === "PDH" || k === "PDL" ? "#0b1a33" : k === "HOD" || k === "LOD" ? "#1c1406" : "#0b1220";
          d.style.borderStyle = "solid"; d.style.fontWeight = "700"; d.setAttribute("data-key", k);
        }
        if ((p as any).nearest) { d.style.borderStyle = "solid"; d.style.fontWeight = "800"; d.setAttribute("data-nearest", "1"); }
        if ((p as any).bell) {
          // Bell = an active practice price alert sits on this level (not an order).
          const b = document.createElementNS("http://www.w3.org/2000/svg", "svg");
          b.setAttribute("viewBox", "0 0 24 24"); b.setAttribute("width", "9"); b.setAttribute("height", "9");
          b.setAttribute("fill", "none"); b.setAttribute("stroke", "currentColor"); b.setAttribute("stroke-width", "2.5");
          b.style.cssText = "display:inline-block;vertical-align:-1px;margin-right:3px";
          b.innerHTML = '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>';
          d.prepend(b); d.setAttribute("data-alert", "1"); d.title = "Active practice price alert on this level";
        }
        g.appendChild(d);
      });
    };
    drawRef.current = () => { drawBands(); drawGutter(); };
    applyFocus();
    chart.timeScale().fitContent();
    chart.timeScale().applyOptions({ rightOffset: 12 });
    const raf = () => { if (isDisposed) return; requestAnimationFrame(() => { if (isDisposed) return; try { drawBands(); drawGutter(); } catch { /* disposed */ } }); };
    chart.timeScale().subscribeVisibleLogicalRangeChange(raf);
    const ro = new ResizeObserver(() => {
      if (!el || el.clientWidth === 0 || el.clientHeight === 0 || (typeof document !== "undefined" && document.hidden)) return;
      raf();
    });
    ro.observe(el);
    let alive = true;
    const safeDraw = () => { if (alive && !isDisposed) { try { drawBands(); drawGutter(); } catch { /* chart already disposed */ } } };
    const tm = setTimeout(safeDraw, 60);
    return () => {
      isDisposed = true; disposedRef.current = true;
      alive = false; clearTimeout(tm); primRef.current = null; drawRef.current = () => {};
      wipeActivePriceLines(mainRef.current);
      ro.disconnect();
      try { chart.timeScale().unsubscribeVisibleLogicalRangeChange(raf); } catch { /* already disposed */ }
      try {
        if (chartRef.current) { chartRef.current.remove(); chartRef.current = null; }
      } catch (err) {
        console.warn("Chart disposal safely intercepted:", err);
        chartRef.current = null;
      }
      mainRef.current = null; if (bandRef.current) bandRef.current.innerHTML = ""; if (gutterRef.current) gutterRef.current.innerHTML = ""; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, tf, data, type, ov, decision, snapped, selectedMarkerId, intraday, userLevels, alertLv, ctxSeries, JSON.stringify(ind), dayLines, srLines, drawOn, srClear, srAtr, paneH]);

  // Part 3 — keep the drawing layer in sync without rebuilding the chart.
  useEffect(() => {
    const pr = primRef.current; if (!pr || disposedRef.current) return;
    pr.drawings = visDrawings; pr.selected = selId; pr.hidden = hideDr;
    try { pr.update(); } catch (err) { console.warn("Chart disposal safely intercepted:", err); }
  }, [visDrawings, selId, hideDr, data]);
  useEffect(() => { setSelId(null); setTool("select"); draftRef.current = null; setTextAt(null); }, [symbol]);
  // Pointer handling: capture-phase on the chart box so a drag on a drawing never pans the chart.
  useEffect(() => {
    const el = boxRef.current; if (!el || !drawOn) return;
    const rel = (e: MouseEvent) => { const r = el.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    let drag: { id: number; handle: number | null; start: DrawingPoint; orig: ChartDrawing } | null = null;
    const down = (e: MouseEvent) => {
      const pr = primRef.current; if (!pr || e.button !== 0) return;
      const { x, y } = rel(e);
      if (tool !== "select") {
        e.stopPropagation(); e.preventDefault();
        const pt = pr.pointAt(x, y); if (!pt) return;
        if (tool === "TEXT") { setTextAt({ x, y, pt }); setTextVal(""); return; }
        const need = POINTS_NEEDED[tool];
        const draft = draftRef.current && draftRef.current.type === tool ? draftRef.current : { type: tool, points: [] as DrawingPoint[] };
        draft.points = [...draft.points, pt];
        if (draft.points.length >= need) {
          draftRef.current = null; pr.preview = null; pr.update();
          void drRef.current.create({ symbol: symbol!, type: tool, points: draft.points.slice(0, need), color: tool === "RECT" ? "#38bdf8" : tool === "FIB" ? "#f59e0b" : "#e2e8f0", style: { width: 1, dash: "solid" }, label: "", tfVisibility: ["ALL"], locked: false })
            .then((c) => { if (c) setSelId(c.id); });
          setTool("select");
        } else { draftRef.current = draft; pr.preview = { type: tool, points: [pt, pt], color: "#e2e8f0" }; pr.update(); }
        return;
      }
      const h = pr.hit(x, y);
      if (!h) { setSelId(null); return; }
      e.stopPropagation(); e.preventDefault();
      setSelId(h.id);
      const orig = pr.drawings.find((q) => q.id === h.id); const start = pr.pointAt(x, y);
      if (orig && start && !orig.locked) drag = { id: h.id, handle: h.handle, start, orig };
    };
    const move = (e: MouseEvent) => {
      const pr = primRef.current; if (!pr) return;
      const { x, y } = rel(e);
      if (draftRef.current && pr.preview) { const pt = pr.pointAt(x, y); if (pt) { pr.preview = { ...pr.preview, points: [draftRef.current.points[0], pt] }; pr.update(); } return; }
      if (!drag) return;
      const pt = pr.pointAt(x, y); if (!pt) return;
      const dp = pt.price - drag.start.price, dt = pt.time - drag.start.time;
      const pts = drag.orig.points.map((q, i) => drag!.handle == null ? { price: Math.round((q.price + dp) * 100) / 100, time: drag!.orig.type === "HLINE" ? q.time : q.time + dt } : i === drag!.handle ? pt : q);
      pr.drawings = pr.drawings.map((q) => (q.id === drag!.id ? { ...q, points: pts } : q)); pr.update();
    };
    const up = () => {
      const pr = primRef.current; if (!drag || !pr) { drag = null; return; }
      const now = pr.drawings.find((q) => q.id === drag!.id);
      if (now && JSON.stringify(now.points) !== JSON.stringify(drag.orig.points)) void drRef.current.update(drag.id, { points: drag.orig.points }, { points: now.points });
      drag = null;
    };
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === "INPUT") return;
      if (e.key === "Escape") { draftRef.current = null; if (primRef.current) { primRef.current.preview = null; primRef.current.update(); } setTool("select"); setTextAt(null); }
    };
    el.addEventListener("mousedown", down, true); window.addEventListener("mousemove", move); window.addEventListener("mouseup", up); window.addEventListener("keydown", key);
    return () => { el.removeEventListener("mousedown", down, true); window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); window.removeEventListener("keydown", key); };
  }, [tool, drawOn, symbol]);

  // Toggle plan info without rebuilding the chart.
  useEffect(() => {
    if (disposedRef.current) return;
    for (const p of planLinesRef.current) {
      try { p.line.applyOptions({ lineVisible: showInfo, axisLabelVisible: showInfo && p.axis, title: showInfo ? p.title : "" }); } catch { /* chart rebuilt */ }
    }
    const m = markerRef.current;
    if (m) { try { m.plugin.setMarkers(showInfo ? m.full : m.bare); } catch { /* chart rebuilt */ } }
    try { drawRef.current(); } catch { /* chart rebuilding */ }
  }, [showInfo]);

  // Focus mode: hide / restore the extras without rebuilding the chart.
  useEffect(() => {
    if (disposedRef.current) return;
    applyFocus();
    try { drawRef.current(); } catch { /* chart rebuilding */ }
  }, [fv.full, fv.dimIndicators, revealed]);

  // "C" while the pointer is over the chart: switch Focus ↔ Full (ignored while typing).
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (!hoverRef.current || e.ctrlKey || e.metaKey || e.altKey || (e.key !== "c" && e.key !== "C")) return;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      setFocus((f) => !f);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [setFocus]);

  const b = bars.data && (!symbol || !bars.data.symbol || bars.data.symbol === symbol) ? bars.data : undefined;
  const visualOnly = (tf === "15m" || tf === "30m") && !intradayLearningMode;
  const d = decision && (!symbol || decision.symbol === symbol) ? decision : undefined;
  const chips = d ? [
    { k: "Weekly regime", v: d.weeklyRegime + (d.weeklyReclaimForming ? " (reclaim forming)" : "") },
    { k: "Daily regime", v: d.dailyRegime },
    { k: "4H setup", v: d.setupType ? `${d.setupType.replace(/_/g, " ")} — ${statusLabel(d.setupStatus)}` : statusLabel(d.setupStatus) },
    { k: "1H confirmation", v: d.setupStatus === "READY_TO_TRADE" ? "Closed above trigger" : d.lastCompletedBar1H ? `Last closed 1H ${fmtCT(d.lastCompletedBar1H)}` : "—" },
  ] : [];

  // Derived price and trade states for massive header & Fidelity cheat sheet
  const global = useGlobalState();
  const market = useMarketDataStore();
  const ticker = symbol ?? d?.symbol ?? "—";
  const isTickerMatchedStore = ticker !== "—" && market.activeTicker === ticker && market.currentPrice != null;
  const globalPrice =
    (isTickerMatchedStore ? globalStore.currentPrice : null) ??
    (symbol ? (market.prices[symbol] ?? global.livePrices[symbol]) : null) ??
    (symbol === global.activeTicker ? (market.currentPrice ?? market.prices[global.activeTicker] ?? global.activePrice) : null);
  const rawPrice = globalPrice ?? liveQuoteStatus.price ?? d?.currentPrice ?? b?.bars?.[b.bars.length - 1]?.c ?? 0;
  const currentPrice = rawPrice.toFixed(2);

  // Stream live ticks into unclosed candlestick in real time without redrawing entire historical dataset
  useEffect(() => {
    const main = mainRef.current;
    if (!main || disposedRef.current || !data || data.length === 0 || !Number.isFinite(rawPrice) || rawPrice <= 0) return;
    const lastBar = data[data.length - 1];
    if (!lastBar) return;
    const isBad = marketDataStore.isBadTick(ticker, rawPrice, lastBar.c);
    if (isBad) {
      console.warn(`[SwingChart:BadTick] Dropped outlier tick for ${ticker}: $${rawPrice} vs lastBar $${lastBar.c} (>5% jump). Candlestick NOT updated.`);
      return;
    }
    const time = lastBar.t as UTCTimestamp;
    const open = lastBar.o;
    const high = Math.max(lastBar.h, rawPrice);
    const low = Math.min(lastBar.l, rawPrice);
    const close = rawPrice;
    try {
      if (type === "Line" || type === "Area") {
        main.update({ time, value: close });
      } else {
        const hollow = type === "Hollow";
        main.update({
          time,
          open,
          high,
          low,
          close,
          ...(lastBar.closed
            ? {}
            : {
                color: hollow ? "rgba(0,0,0,0)" : close >= open ? "#26a69a" : "#ef5350",
                borderColor: close >= open ? "#26a69a" : "#ef5350",
                wickColor: close >= open ? "#26a69a" : "#ef5350",
              }),
        });
      }
    } catch {
      // Safely handle during chart re-render or teardown
    }
  }, [rawPrice, type, data]);
  const priorClose = liveQuoteStatus.quote?.prevClose ?? (b?.bars && b.bars.length > 1 ? b.bars[0].c : null);
  const computedChange = priorClose != null && priorClose > 0 ? rawPrice - priorClose : 0;
  const priceChange = liveQuoteStatus.quote?.change ?? computedChange;
  const effectivePct = liveQuoteStatus.quote?.changePct != null
    ? liveQuoteStatus.quote.changePct
    : (priorClose != null && priorClose > 0 ? (computedChange / priorClose) * 100 : 0);
  const priceChangePercent = `${effectivePct >= 0 ? "+" : ""}${effectivePct.toFixed(2)}`;

  const effectiveEntry = userLevels.find((l) => l.kind === "ENTRY")?.price ?? decision?.entryPrice ?? decision?.currentTrigger ?? decision?.originalTrigger ?? null;
  const effectiveTarget1 = userLevels.find((l) => l.kind === "T1")?.price ?? decision?.target1 ?? null;
  const effectiveStop = userLevels.find((l) => l.kind === "STOP")?.price ?? decision?.structuralStop ?? decision?.stopBuffer ?? null;
  const effectiveTarget2 = userLevels.find((l) => l.kind === "T2")?.price ?? decision?.target2 ?? (effectiveEntry != null && effectiveStop != null ? +(effectiveEntry + Math.abs(effectiveEntry - effectiveStop) * 2.0).toFixed(2) : (effectiveEntry != null && effectiveTarget1 != null ? +(effectiveEntry + (effectiveTarget1 - effectiveEntry) * (2.0 / 1.5)).toFixed(2) : null));

  const chartSizer = usePositionSizer({
    accountEquity: global.accountEquity,
    riskPercentage: global.riskPercentage,
    entryPrice: effectiveEntry,
    stopLossPrice: effectiveStop,
  });
  const effectiveShares = userPlan?.result.shares ?? decision?.suggestedShares ?? chartSizer.calculatedShares;

  const lastBarClose = b?.bars && b.bars.length > 0 ? b.bars[b.bars.length - 1].c : null;
  const executionTrigger = useExecutionTriggers(
    rawPrice,
    lastBarClose,
    effectiveEntry,
    effectiveStop,
    effectiveTarget1
  );

  // De-cluttered native execution markers via series.setMarkers() on the active bar
  useEffect(() => {
    const m = markerRef.current;
    if (!m || disposedRef.current || !data || data.length === 0) return;
    const base = showInfo ? m.full : m.bare;
    if (!executionTrigger.signalType) {
      try { m.plugin.setMarkers(base); } catch {}
      return;
    }
    const lastBar = data[data.length - 1];
    if (!lastBar) return;
    const isBuy = executionTrigger.signalType === "BUY";
    const isTarget = executionTrigger.signalType === "TARGET_HIT";
    const execMarker: SeriesMarker<Time> = {
      time: lastBar.t as UTCTimestamp,
      position: isBuy ? "belowBar" : "aboveBar",
      color: isBuy ? "#26a69a" : isTarget ? "#26a69a" : "#ef5350",
      shape: isBuy ? "arrowUp" : "arrowDown",
      text: isBuy ? "BUY" : isTarget ? "T1 HIT" : "STOP",
      size: 1,
    };
    try {
      m.plugin.setMarkers([...base, execMarker]);
    } catch {}
  }, [executionTrigger.signalType, showInfo, data]);

  // Dynamic Buy Zone: checks if price pulls back to within 0.5% of 20-SMA
  const isPullbackTo20Sma = useMemo(() => {
    const s20 = smaLast.sma20;
    if (!s20 || s20 <= 0 || !rawPrice || rawPrice <= 0) return false;
    return Math.abs(rawPrice - s20) / s20 <= 0.005;
  }, [rawPrice, smaLast.sma20]);

  const btn = (on: boolean) => `px-2 py-0.5 rounded border text-[11px] font-mono ${on ? "border-neon-blue text-soft-white bg-neon-blue/10" : "border-ink-line text-slate-gray hover:text-soft-white"}`;
  return (
    <div className="space-y-2" data-testid="swing-chart">
      {/* Massive Bold Header (Step 1) */}
      <div className="flex flex-col mb-4" data-testid="swing-chart-header">
        <div className="flex items-baseline gap-4 flex-wrap">
          <h1 className="text-5xl font-extrabold tracking-tight text-white" data-testid="swing-chart-ticker">
            {ticker}
          </h1>
          <h2
            className={`text-5xl font-bold ${priceChange >= 0 ? "text-green-500" : "text-red-500"}`}
            data-testid="swing-chart-price"
          >
            ${currentPrice}
          </h2>
          <span className="text-xl text-gray-400" data-testid="swing-chart-pct">
            {priceChangePercent}%
          </span>
          {(market.isDelayed || liveQuoteStatus.isDelayed) && (
            <span
              data-testid="badge-delayed-data-warning"
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md border border-amber-400 bg-amber-500/20 text-amber-300 font-mono text-xs font-extrabold tracking-wider uppercase shadow-[0_0_12px_rgba(245,158,11,0.35)]"
            >
              [ ⚠️ DELAYED DATA ]
            </span>
          )}
          {(bars.data?.isStatic || bars.data?.source === "STATIC" || b?.source === "STATIC") && (
            <span
              data-testid="badge-static-bars"
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md border border-amber-400 bg-amber-500/20 text-amber-300 font-mono text-xs font-extrabold tracking-wider uppercase shadow-[0_0_12px_rgba(245,158,11,0.35)]"
            >
              [ ⚠️ STATIC {TF_LABEL[tf]} BARS ]
            </span>
          )}
          {market.isLoadingTicker && (
            <span
              data-testid="chart-loading-state"
              className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded border border-cyan-500/40 bg-cyan-950/60 text-cyan-300 font-mono text-[11px] font-bold uppercase animate-pulse"
            >
              Loading {ticker}…
            </span>
          )}
          {executionTrigger.activeSignalText && (
            <div
              data-testid="chart-execution-alert"
              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono font-black tracking-wider uppercase border shadow-md animate-pulse ${
                executionTrigger.signalType === "BUY"
                  ? "bg-emerald-500/20 text-emerald-300 border-emerald-400/50 shadow-[0_0_12px_rgba(52,211,153,0.35)]"
                  : executionTrigger.signalType === "TARGET_HIT"
                  ? "bg-emerald-500/20 text-emerald-300 border-emerald-400/50 shadow-[0_0_12px_rgba(52,211,153,0.35)]"
                  : "bg-rose-500/20 text-rose-300 border-rose-400/50 shadow-[0_0_12px_rgba(244,63,94,0.35)]"
              }`}
            >
              <span>[{executionTrigger.activeSignalText}]</span>
            </div>
          )}
          {isPullbackTo20Sma && (
            <div
              data-testid="badge-ready-to-buy-zone"
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono font-black tracking-wider uppercase border border-emerald-400/50 bg-emerald-500/20 text-emerald-300 shadow-[0_0_12px_rgba(52,211,153,0.35)] animate-pulse"
            >
              <span className="h-2 w-2 rounded-full bg-emerald-400 animate-ping" />
              <span>[ READY TO BUY · 20-SMA ZONE ]</span>
            </div>
          )}
          <button
            type="button"
            onClick={() => setIsFidelityGuideOpen((prev) => !prev)}
            className="ml-auto px-3.5 py-1.5 rounded-lg border border-emerald-500/50 bg-emerald-950/80 hover:bg-emerald-900 text-emerald-300 font-mono text-xs font-bold transition-all shadow-md cursor-pointer hover:scale-105 active:scale-95 flex items-center gap-1.5"
            data-testid="button-view-fidelity-ticket"
            title="Toggle Fidelity Trade Ticket Cheat Sheet"
          >
            <span>[View Fidelity Ticket]</span>
          </button>
        </div>
        {/* Dense data source string placed directly below the giant price */}
        <div className="text-sm text-gray-500 flex flex-wrap items-center gap-2 font-mono mt-1" data-testid="swing-chart-dense-meta">
          <span className="text-neon-blue font-bold" data-testid="text-chart-tf">{TF_LABEL[tf]}</span>
          <span>·</span>
          <span>{b?.session === "EXTENDED" ? "Extended hours" : "RTH"}</span>
          <span>·</span>
          <span>src {b?.source ?? d?.dataSource ?? "—"}</span>
          {d?.exchange || b?.exchange ? (
            <>
              <span>·</span>
              <span>{d?.exchange ?? b?.exchange}</span>
            </>
          ) : null}
          <span>·</span>
          <span>quote {fmtCT(d?.quoteTimestamp ?? b?.quoteTimestamp)}</span>
          <span>·</span>
          <span>last closed bar {fmtCT(b?.lastCompletedBar)}</span>
          {(d?.dataStatus || b?.dataStatus) && (
            <span className={`px-1.5 rounded border text-[11px] ${DATA_TONE[d?.dataStatus ?? b!.dataStatus] ?? ""}`} data-testid="badge-chart-data">
              {d?.dataStatus ?? b?.dataStatus}
            </span>
          )}
        </div>
      </div>
      {chips.length > 0 && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-1.5" data-testid="swing-context-chips">
          {chips.map((c) => (
            <div key={c.k} className="rounded border border-ink-line bg-ink-deep px-2 py-1">
              <div className="text-[9.5px] uppercase tracking-wide text-slate-gray font-mono">{c.k}</div>
              <div className="text-[11px] text-soft-white truncate" title={c.v}>{c.v}</div>
            </div>
          ))}
        </div>
      )}
      {/* Controls */}
      <div className="flex flex-wrap gap-1 items-center" role="toolbar" aria-label="Chart controls">
        {TFS.map((t) => <button key={t} className={btn(tf === t)} onClick={() => onTf(t)} aria-pressed={tf === t} data-testid={`button-tf-${t}`}>{TF_LABEL[t]}</button>)}
        <span className="w-px h-4 bg-ink-line mx-1" />
        {RANGES.map((r) => <button key={r} className={btn(range === r)} onClick={() => setRange(r)} aria-pressed={range === r} data-testid={`button-range-${r}`}>{r === "ALL" ? "All" : r}</button>)}
        <span className="w-px h-4 bg-ink-line mx-1" />
        {TYPES.map((t) => <button key={t} className={btn(type === t)} onClick={() => setType(t)} aria-pressed={type === t} data-testid={`button-type-${t}`}>{t}</button>)}
        <span className="w-px h-4 bg-ink-line mx-1" />
        <button className={`${btn(focus)} inline-flex items-center gap-1`} onClick={() => setFocus(!focus)} aria-pressed={focus} data-testid="toggle-focus-mode"
          title={focus ? "Focus: clean candles + nearest support / resistance. Hover the chart to show everything; it clears 1.5 s after you leave. Press C over the chart to switch." : "Full: every line and band stays on. Press C over the chart to switch back to Focus."}>
          <span aria-hidden="true">◎</span>{focus ? "Focus" : "Full view"}
        </button>
      </div>
      <div className="flex flex-wrap gap-1 items-center">
        {(Object.keys(OVERLAY_LABEL) as Overlay[]).map((k) => {
          const isSma = k === "sma10" || k === "sma20" || k === "sma50" || k === "sma200";
          const smaColor = isSma ? (smaColors[k as SmaKey] || DEFAULT_SMA_COLORS[k as SmaKey]) : undefined;
          const isSr = k === "sr";
          const active = isSr ? srEffective : ov[k];
          return (
            <button
              key={k}
              className={`${btn(active)} inline-flex items-center gap-1`}
              onClick={() => {
                if ((k === "sma20" || k === "sma50") && !ov[k] && (tf === "1H" || tf === "4H")) {
                  // Programmatically toggle S/R zones button OFF when SMAs are turned ON on 1H or 4H
                  setOv({ ...ov, [k]: true, sr: false });
                  return;
                }
                if (k === "sr") {
                  if (!srEffective && is1Hor4H && hasSmaActive) {
                    // If user manually turns S/R back ON while on 1H/4H with SMAs active,
                    // turn SMAs OFF to keep the chart clean and focused
                    setOv({ ...ov, sr: true, sma20: false, sma50: false });
                    return;
                  }
                  setOv({ ...ov, sr: !ov.sr });
                  return;
                }
                setOv({ ...ov, [k]: !ov[k] });
              }}
              aria-pressed={active}
              data-testid={`toggle-overlay-${k}`}
            >
              {isSma && <span className="inline-block w-2.5 h-0.5 rounded-full transition-colors" style={{ background: smaColor }} />}
              {OVERLAY_LABEL[k]}
            </button>
          );
        })}
        {/* Settings / Color Palette button next to SMA indicator toggles */}
        <div className="relative inline-flex" ref={colorPickerRef}>
          <button
            className={`${btn(colorPickerOpen)} inline-flex items-center gap-1 text-[11px]`}
            onClick={() => setColorPickerOpen(!colorPickerOpen)}
            aria-label="SMA Color Settings"
            title="SMA Color Palette & Settings"
            data-testid="button-sma-color-picker"
          >
            <Palette className="h-3 w-3" aria-hidden />
            <Settings className="h-2.5 w-2.5 opacity-70" aria-hidden />
          </button>

          {colorPickerOpen && (
            <div
              className="absolute left-0 top-full z-40 mt-1.5 w-64 rounded-xl border border-ink-line bg-[#0B1220]/95 p-3.5 shadow-2xl backdrop-blur-md text-[11px] font-mono text-soft-white"
              role="dialog"
              aria-label="SMA Color Preferences"
              data-testid="popover-sma-color-picker"
            >
              <div className="flex items-center justify-between pb-2 mb-2.5 border-b border-white/10">
                <span className="font-bold uppercase tracking-wider text-[10px] text-slate-300">
                  SMA Colors
                </span>
                <button
                  onClick={() => {
                    setSmaColors(DEFAULT_SMA_COLORS);
                    setSmaWidths(DEFAULT_SMA_WIDTHS);
                  }}
                  className="text-[9.5px] uppercase tracking-wider text-slate-400 hover:text-cyan-400 transition-colors"
                  title="Reset to default theme colors and line widths"
                  data-testid="button-sma-reset-colors"
                >
                  Reset
                </button>
              </div>

              <div className="space-y-3.5">
                {ALL_SMA_META.map((m) => {
                  const curColor = smaColors[m.key] || DEFAULT_SMA_COLORS[m.key];
                  const curWidth = smaWidths[m.key] || DEFAULT_SMA_WIDTHS[m.key] || 2;
                  return (
                    <div key={m.key} className="space-y-1.5 p-2 rounded-lg bg-slate-900/60 border border-white/5" data-testid={`sma-color-setting-${m.key}`}>
                      <div className="flex items-center justify-between">
                        <span className="font-bold flex items-center gap-1.5" style={{ color: curColor }}>
                          <span
                            className="w-3 rounded-full inline-block transition-all"
                            style={{ backgroundColor: curColor, height: curWidth }}
                          />
                          {m.label}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <input
                            type="color"
                            value={curColor}
                            onChange={(e) =>
                              setSmaColors((prev) => ({ ...prev, [m.key]: e.target.value }))
                            }
                            className="sr-only"
                            id={`sma-color-input-${m.key}`}
                            data-testid={`input-sma-color-${m.key}`}
                          />
                          <label
                            htmlFor={`sma-color-input-${m.key}`}
                            className="h-5 w-5 rounded border border-white/20 cursor-pointer shadow-sm transition-transform hover:scale-110 active:scale-95 block"
                            style={{ backgroundColor: curColor }}
                            title={`Pick custom color for ${m.label}`}
                          />
                          <span className="text-[10px] text-slate-400 uppercase tabular-nums">
                            {curColor}
                          </span>
                        </div>
                      </div>

                      {/* Predefined Palette Swatches */}
                      <div className="flex items-center gap-1 pt-0.5">
                        {PRESET_SMA_PALETTE.map((hex) => (
                          <button
                            key={hex}
                            onClick={() =>
                              setSmaColors((prev) => ({ ...prev, [m.key]: hex }))
                            }
                            className={`h-4 w-4 rounded-full border transition-transform ${
                              curColor.toLowerCase() === hex.toLowerCase()
                                ? "border-white scale-110 ring-1 ring-white/50"
                                : "border-transparent opacity-80 hover:opacity-100 hover:scale-105"
                            }`}
                            style={{ backgroundColor: hex }}
                            title={hex}
                            aria-label={`Set ${m.label} to ${hex}`}
                            data-testid={`palette-${m.key}-${hex}`}
                          />
                        ))}
                      </div>

                      {/* Line Thickness Controls (1–4) */}
                      <div className="flex items-center justify-between pt-1 border-t border-white/5 text-[10px]">
                        <span className="text-slate-400 font-medium">Thickness</span>
                        <div className="flex items-center gap-1.5">
                          <select
                            value={curWidth}
                            onChange={(e) =>
                              setSmaWidths((prev) => ({
                                ...prev,
                                [m.key]: Math.min(4, Math.max(1, parseInt(e.target.value, 10) || 2)),
                              }))
                            }
                            className="bg-slate-800 border border-white/10 rounded px-1.5 py-0.5 text-[10px] text-soft-white focus:outline-none focus:border-cyan-400"
                            data-testid={`select-sma-width-${m.key}`}
                            aria-label={`${m.label} thickness`}
                          >
                            <option value={1}>1px (Thin)</option>
                            <option value={2}>2px (Normal)</option>
                            <option value={3}>3px (Thick)</option>
                            <option value={4}>4px (Heavy)</option>
                          </select>
                          <div className="flex items-center gap-0.5">
                            {[1, 2, 3, 4].map((w) => (
                              <button
                                key={w}
                                type="button"
                                onClick={() =>
                                  setSmaWidths((prev) => ({ ...prev, [m.key]: w }))
                                }
                                className={`px-1.5 py-0.5 rounded text-[9.5px] font-mono transition-all ${
                                  curWidth === w
                                    ? "bg-cyan-500/25 text-cyan-300 border border-cyan-400/60 font-bold shadow-[0_0_8px_rgba(34,211,238,0.2)]"
                                    : "bg-slate-800/60 text-slate-400 border border-white/5 hover:text-white"
                                }`}
                                data-testid={`button-sma-width-${m.key}-${w}`}
                                title={`${m.label} thickness: ${w}px`}
                              >
                                {w}px
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
        <span className="relative inline-flex">
          <button className={`${btn(indOpen || ind.macd.on || ind.rsi.on || ind.vwap.on)} inline-flex items-center gap-1`} onClick={() => setIndOpen(!indOpen)} aria-expanded={indOpen} data-testid="button-indicators-menu">Indicators +</button>
          {indOpen && <div className="absolute left-0 top-full"><IndicatorsMenu s={ind} set={setInd} bbOn={ov.bb} onBb={(v) => setOv({ ...ov, bb: v })} intraday={intraday} onClose={() => setIndOpen(false)} /></div>}
        </span>
        <button
          type="button"
          data-testid="button-toggle-ai-tips"
          onClick={() => (isAITipsOpen ? setIsAITipsOpen(false) : setIsAITipsOpen(true))}
          aria-pressed={isAITipsOpen}
          title="Toggle AI Actionable Tips overlay"
          className={`${btn(isAITipsOpen)} inline-flex items-center gap-1 font-bold`}
        >
          <span>✨</span>
          <span>💡 AI Tips</span>
        </button>
        <span className="w-px h-4 bg-ink-line mx-1" />
        {([["hodlod", "HOD/LOD", "Today's high / low (live in RTH, fixed at the 15:00 CT close)"], ["pdhpdl", "PDH/PDL", "Prior-day high / low"], ["pre", "Pre-market", "Pre-market high / low (extended hours; RTH stays the default)"]] as const).map(([k, label, title]) => (
          <button key={k} className={`${btn(dayOv[k])} inline-flex items-center gap-1`} onClick={() => setDayOv({ [k]: !dayOv[k] })} aria-pressed={dayOv[k]} title={title} data-testid={`toggle-day-${k}`}>
            {dayOv[k] && <span className="inline-block w-2.5 border-t border-dashed" style={{ borderColor: k === "hodlod" ? DAY_COLORS.HOD : k === "pdhpdl" ? DAY_COLORS.PDH : DAY_COLORS.PMH }} />}
            <span data-testid={`text-day-chip-${k}`} style={dayOv[k] && k !== "pre" ? { color: k === "hodlod" ? DAY_COLORS.HOD : DAY_COLORS.PDH, fontWeight: 700 } : undefined}>{dayChipText(k, dayOv[k], day, !!(ctxQ.isFetching || dayQ.isFetching))}</span>
          </button>
        ))}
        {dayOv.pre && day && !day.premarket && <span className="text-[10px] text-slate-gray font-mono" data-testid="text-premarket-none">no pre-market bars</span>}
        {ov.plan && (
          <button className={`${btn(pinLevels)} inline-flex items-center gap-1`} onClick={() => setPinLevels(!pinLevels)} aria-pressed={pinLevels} data-testid="toggle-pin-levels"
            title="Off = clean chart; levels show only while you hover the chart or its trade card.">
            {pinLevels ? "Levels: always on" : "Levels: on hover"}
          </button>
        )}
        <span className="w-px h-4 bg-ink-line mx-1" />
        <button className={`${btn(false)} inline-flex items-center gap-1`} onClick={() => bars.refetch()} disabled={bars.isFetching} data-testid="button-refresh-bars" title="Reload bars for this symbol / timeframe">
          {bars.isFetching ? `Loading… ${waitSec}s` : "↻ Refresh"}
        </button>
        <span className="w-px h-4 bg-ink-line mx-1" />
        <span className="text-[10px] text-slate-gray font-mono">History</span>
        {(["CURRENT", "LAST5", "ALL"] as const).map((s) => (
          <button key={s} className={btn(scope === s)} onClick={() => onScope(s)} aria-pressed={scope === s} data-testid={`button-scope-${s}`}>{s === "CURRENT" ? "Current" : s === "LAST5" ? "Last 5" : "All"}</button>
        ))}
      </div>
      {visualOnly && (
        <div className="rounded border border-signal-amber/40 bg-signal-amber/5 px-2 py-1 text-[11px] text-signal-amber font-mono" role="note" data-testid="note-visual-only">
          {b?.visualOnlyNote ?? "15m / 30m are visual only — they never confirm a setup unless Intraday Learning Mode is on."}
        </div>
      )}
      <div className="relative" data-testid="swing-chart-stage-container">
        <div className="relative rounded border border-ink-line overflow-hidden" style={{ height: chartH }}
          onMouseEnter={() => setHoverChart(true)} onMouseLeave={() => setHoverChart(false)} data-testid="chart-hover-area" data-panes={panes} data-focus={focus ? "1" : "0"} data-clean={fv.full ? "0" : "1"}>
          {/* Dynamic 20-SMA Pullback Buy Zone Glow */}
          {isPullbackTo20Sma && (
            <div
              data-testid="chart-buy-zone-highlight"
              className="absolute inset-0 pointer-events-none animate-pulse z-0"
              style={{
                background: "radial-gradient(circle at 50% 50%, rgba(38, 166, 154, 0.16) 0%, rgba(0, 255, 102, 0.05) 50%, transparent 80%)",
              }}
            />
          )}
          {drawOn && <DrawingToolbar tool={tool} setTool={(t) => { setTool(t); draftRef.current = null; if (primRef.current) { primRef.current.preview = null; primRef.current.update(); } }} api={dr} selected={selected} hidden={hideDr} setHidden={setHideDr}
            onDelete={() => { if (selected && !selected.locked) { void dr.remove(selected); setSelId(null); } }}
            onLock={() => { if (selected) void dr.update(selected.id, { locked: selected.locked }, { locked: !selected.locked }); }} />}
          <div ref={boxRef} className="absolute inset-y-0" style={{ left: drawOn ? TOOLBAR_W : 0, right: 0, cursor: tool !== "select" ? "crosshair" : undefined }} data-testid="chart-canvas-box" data-tool={tool} />
          <div ref={bandRef} className="hidden" style={{ left: drawOn ? TOOLBAR_W : 0, right: 0, zIndex: 3 }} data-testid="chart-band-layer" />
          {textAt && (
            <form className="absolute z-30 flex gap-1" style={{ left: (drawOn ? TOOLBAR_W : 0) + textAt.x, top: Math.max(0, textAt.y - 14) }}
              onSubmit={(e) => { e.preventDefault(); const t = textVal.trim(); if (t) void dr.create({ symbol: symbol!, type: "TEXT", points: [textAt.pt], color: "#38bdf8", style: { width: 1, dash: "solid" }, label: t.slice(0, 80), tfVisibility: ["ALL"], locked: false }).then((c) => { if (c) setSelId(c.id); }); setTextAt(null); setTool("select"); }}>
              <input autoFocus className="w-40 rounded border border-neon-blue bg-[#0b1220] px-1.5 py-0.5 text-[11px] text-[#f1f5f9]" placeholder="Note text, Enter to save" maxLength={80} value={textVal} onChange={(e) => setTextVal(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { setTextAt(null); setTool("select"); } }} data-testid="input-drawing-text" />
            </form>
          )}
        {selected && tool === "select" && <DrawingEditor d={selected} tf={tf} price={decision?.currentPrice ?? null} api={dr} onClose={() => setSelId(null)} right={62} />}
        {drawOn && !dr.ready && !dr.loading && <div className="absolute z-20 bottom-8 rounded bg-[#050a13]/90 px-1.5 py-0.5 text-[9.5px] font-mono text-slate-gray" style={{ left: TOOLBAR_W + 6 }} data-testid="text-drawings-not-ready">Drawings storage not set up</div>}
        {dr.err && <div className="absolute z-20 bottom-8 rounded bg-[#050a13]/90 px-1.5 py-0.5 text-[10px] font-mono text-rose-300" style={{ left: (drawOn ? TOOLBAR_W : 0) + 6 }} role="alert" data-testid="text-drawing-error">{dr.err}</div>}
        {gutterOn && (
          <div className="hidden" style={{ width: GUTTER_W }} data-testid="chart-label-gutter">
            <div ref={gutterRef} className="absolute inset-0 pointer-events-none" />
          </div>
        )}
        {data.length > 0 && fv.full && ALL_SMA_META.some((m) => ov[m.key]) && (
          <div className="absolute top-1.5 z-10 flex flex-wrap gap-x-3 gap-y-0.5 rounded bg-[#050a13]/85 px-2 py-1 text-[10.5px] font-mono pointer-events-none" style={{ left: (drawOn ? TOOLBAR_W : 0) + 8 }} data-testid="legend-sma" data-indicator-source={ctxSeries ? "context" : "local"}>
            {ALL_SMA_META.filter((m) => ov[m.key]).map((m) => {
              const v = smaHover?.vals[m.key] ?? smaLast[m.key];
              const on = smaHover?.hit === m.key;
              const curColor = smaColors[m.key] || DEFAULT_SMA_COLORS[m.key] || m.color;
              const curWidth = smaWidths[m.key] || DEFAULT_SMA_WIDTHS[m.key] || 2;
              return (
                <span key={m.key} className="flex items-center gap-1" style={{ color: on ? "#f1f5f9" : "#94a3b8" }} data-testid={`legend-${m.key}`}>
                  <span className="inline-block w-3 rounded-full" style={{ height: on ? Math.max(4, curWidth + 1) : curWidth, background: curColor }} />
                  <span style={{ color: curColor }} className="font-bold">{m.label}</span>
                  <span>{m.role.replace(" trend", "")}</span>
                  <span style={{ color: "#f1f5f9" }}>{v != null ? `${v.toFixed(2)}` : "—"}</span>
                </span>
              );
            })}
          </div>
        )}
        {data.length > 0 && fv.full && (ind.atr.on || ind.macd.on || ind.rsi.on || (ind.vwap.on && intraday)) && (
          <div className="absolute z-10 rounded bg-[#050a13]/85 px-2 py-0.5 text-[10.5px] font-mono pointer-events-none flex gap-x-3" style={{ left: (drawOn ? TOOLBAR_W : 0) + 8, top: ALL_SMA_META.some((m) => ov[m.key]) ? 28 : 6 }} data-testid="legend-indicators" data-indicator-source={ctxSeries ? "context" : "local"}>
            {ind.atr.on && <span data-testid="legend-atr"><span style={{ color: "#94a3b8" }}>ATR({ind.atr.n})</span> <span style={{ color: "#f1f5f9" }}>{indLast.atr != null ? indLast.atr.toFixed(2) : "—"}</span></span>}
            {ind.vwap.on && intraday && <span style={{ color: ind.vwap.color }} data-testid="legend-vwap">VWAP {indLast.vwap != null ? indLast.vwap.toFixed(2) : "—"}</span>}
            {ind.macd.on && <span data-testid="legend-macd"><span style={{ color: ind.macd.cMacd }}>MACD({ind.macd.fast},{ind.macd.slow},{ind.macd.signal})</span> <span style={{ color: "#f1f5f9" }}>hist {indLast.hist != null ? (indLast.hist >= 0 ? "+" : "") + indLast.hist.toFixed(3) : "—"}</span></span>}
            {ind.rsi.on && <span data-testid="legend-rsi"><span style={{ color: ind.rsi.color }}>RSI({ind.rsi.n})</span> <span style={{ color: "#f1f5f9" }}>{indLast.rsi != null ? indLast.rsi.toFixed(1) : "—"}</span></span>}
            <span style={{ color: "#64748b" }}>{ctxSeries ? "src context" : "src local"}</span>
          </div>
        )}
        {smaHover?.hit && (() => {
          const m = ALL_SMA_META.find((x) => x.key === smaHover.hit)!;
          const hitColor = smaColors[m.key] || DEFAULT_SMA_COLORS[m.key] || m.color;
          const v = smaHover.vals[m.key];
          const w = boxRef.current?.clientWidth ?? 800;
          const left = Math.min(Math.max(8, smaHover.x + 14), w - 250);
          const top = Math.max(30, smaHover.y - 70);
          return (
            <div className="absolute z-20 w-[236px] rounded border bg-[#0b1220] px-2 py-1.5 text-[11px] shadow-lg pointer-events-none" style={{ left, top, borderColor: hitColor }} role="tooltip" data-testid="tooltip-sma">
              <div className="flex items-center gap-1.5 font-mono font-bold" style={{ color: hitColor }}>
                <span className="inline-block w-3 h-1 rounded-full" style={{ background: hitColor }} /> {m.label} · {m.role}
              </div>
              <div className="font-mono" style={{ color: "#f1f5f9" }}>{v != null ? `$${v.toFixed(2)}` : "—"} on this {TF_LABEL[tf]} bar</div>
              <div className="leading-snug mt-0.5" style={{ color: "#cbd5e1" }}>{m.desc}</div>
            </div>
          );
        })()}
        {data.length > 0 && panes > 0 && (
          <button className="absolute z-20 rounded border border-ink-line bg-[#050a13]/90 px-1.5 py-0.5 text-[10px] font-mono text-slate-gray hover:text-soft-white hover:border-neon-blue/60"
            style={{ left: (drawOn ? TOOLBAR_W : 0) + 6, top: 380 - 26 + 3 }} onClick={() => setPaneMin(!paneMin)} aria-expanded={!paneMin} data-testid="button-toggle-panes"
            title={paneMin ? "Expand the indicator panes" : "Collapse the indicator panes to a thin strip"}>
            {paneMin ? "▸" : "▾"} {[ind.macd.on && "MACD", ind.rsi.on && "RSI"].filter(Boolean).join(" · ")}{paneMin ? " — click to expand" : ""}
          </button>
        )}
        {(bars.isLoading || !symbol) && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 text-xs text-slate-gray" data-testid="chart-loading">
            <span>Loading {symbol ?? ""} {TF_LABEL[tf]} bars… {waitSec > 0 ? `${waitSec}s` : ""}</span>
            {waitSec >= 12 && <span className="text-[10.5px]">Data vendors are slow right now — it keeps trying. You can also press ↻ Refresh.</span>}
          </div>
        )}
        {!bars.isLoading && bars.isFetching && data.length > 0 && (
          <div className="absolute z-10 top-1.5 right-16 rounded bg-[#050a13]/85 px-1.5 py-0.5 text-[9.5px] font-mono pointer-events-none" style={{ color: "#94a3b8" }} data-testid="chart-updating">updating… {waitSec}s</div>
        )}
        {!bars.isLoading && !bars.isFetching && symbol && !data.length && (
          <div className="absolute inset-0 flex items-center justify-center text-xs text-rose-300" data-testid="text-chart-error">
            <span>{b?.error ?? (bars.error as Error)?.message ?? "Data unavailable"} — {symbol} stays on the watchlist and re-checks on the next closed 1H bar.</span>
            <button className="ml-2 underline" style={{ pointerEvents: "auto" }} onClick={() => bars.refetch()} data-testid="button-retry-bars">Retry</button>
          </div>
        )}

        {/* On-Demand Floating Action Button (FAB) in bottom-right corner when AI Tips is closed */}
        {!isAITipsOpen && (
          <button
            type="button"
            data-testid="fab-toggle-ai-tips"
            onClick={() => setIsAITipsOpen(true)}
            title="Open AI Actionable Tips"
            className="absolute bottom-3 right-4 z-30 flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-gray-950/85 hover:bg-gray-900 backdrop-blur-md border border-cyan-900/50 hover:border-cyan-400/60 text-cyan-300 text-xs font-mono font-bold shadow-2xl transition-all cursor-pointer"
          >
            <span>✨</span>
            <span>💡 AI Tips</span>
          </button>
        )}

        {/* Collapsible On-Demand AI Actionable Tips Overlay (anchored to top-right edge out of center grid) */}
        {isAITipsOpen && (
          <div
            data-testid="chart-ai-actionable-tips"
            className="absolute top-16 right-4 z-50 w-80 p-3.5 bg-gray-950/85 backdrop-blur-md border border-cyan-900/50 shadow-2xl rounded-xl text-xs text-gray-200 select-none"
          >
            <div className="flex items-center justify-between pb-2 mb-2 border-b border-cyan-900/40">
              <div className="flex items-center gap-1.5">
                <span className="p-0.5 rounded bg-cyan-500/20 text-cyan-300 border border-cyan-400/40 text-[10px]">
                  ✨
                </span>
                <span className="font-mono text-[11px] font-bold uppercase tracking-wider text-cyan-300">
                  AI Actionable Tips
                </span>
                <span className="text-[9.5px] font-mono uppercase px-1.5 py-0.5 rounded bg-white/10 text-slate-400">
                  {ticker}
                </span>
              </div>
              <button
                type="button"
                data-testid="button-close-ai-tips"
                onClick={() => setIsAITipsOpen(false)}
                aria-label="Close AI Actionable Tips"
                title="Dismiss AI Actionable Tips"
                className="px-1.5 py-0.5 rounded text-[10px] font-mono font-bold text-slate-400 hover:text-white hover:bg-white/10 border border-transparent hover:border-cyan-800/60 transition-colors cursor-pointer"
              >
                [ X ]
              </button>
            </div>

            <div className="space-y-1.5 font-sans text-[11px]">
              {Boolean((rawPrice > (smaLast.sma20 ?? rawPrice * 0.985) * 1.03) || d?.setupType?.includes("10-SMA") || d?.notes?.includes("10-SMA")) ? (
                <>
                  <div className="flex items-start gap-1.5">
                    <span className="text-purple-400 font-bold shrink-0 mt-0.5">●</span>
                    <p className="text-slate-200 leading-snug">
                      Holding tight 10-SMA momentum support. This is a runaway trend trade.
                    </p>
                  </div>
                  <div className="flex items-start gap-1.5">
                    <span className="text-cyan-400 font-bold shrink-0 mt-0.5">●</span>
                    <p className="text-slate-300 leading-snug">
                      Await 1H candle close above the 10-SMA line to confirm shallow bounce.
                    </p>
                  </div>
                  <div className="flex items-start gap-1.5">
                    <span className="text-emerald-400 font-bold shrink-0 mt-0.5">●</span>
                    <p className="text-slate-300 leading-snug">
                      Keep stops tight directly below the 10-SMA wick (-1R). Scale 50% at 1.5R.
                    </p>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex items-start gap-1.5">
                    <span className="text-cyan-400 font-bold shrink-0 mt-0.5">●</span>
                    <p className="text-slate-200 leading-snug">
                      Holding structural 20-SMA support at ${+(rawPrice * 0.985).toFixed(2)}. Await candle close above ${effectiveEntry != null ? effectiveEntry.toFixed(2) : "0.00"} to confirm bounce.
                    </p>
                  </div>
                  <div className="flex items-start gap-1.5">
                    <span className="text-amber-400 font-bold shrink-0 mt-0.5">●</span>
                    <p className="text-slate-300 leading-snug">
                      Demand volume spike &gt;1.2x average needed. Avoid chasing entry if current candle exceeds 1.5 ATR.
                    </p>
                  </div>
                  <div className="flex items-start gap-1.5">
                    <span className="text-emerald-400 font-bold shrink-0 mt-0.5">●</span>
                    <p className="text-slate-300 leading-snug">
                      Hard stop pinned below structural low at ${effectiveStop != null ? effectiveStop.toFixed(2) : "0.00"}. Scale 50% at T1 (${effectiveTarget1 != null ? effectiveTarget1.toFixed(2) : "0.00"}).
                    </p>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Floating Fidelity Execution Guide Modal Overlay (outside overflow-hidden chart grid) */}
      <FidelityExecutionGuide
        isOpen={isFidelityGuideOpen}
        onClose={() => setIsFidelityGuideOpen(false)}
        ticker={ticker}
        entryPrice={effectiveEntry}
        target1={effectiveTarget1}
        target2={effectiveTarget2}
        stopLoss={effectiveStop}
        calculatedShares={effectiveShares}
      />
    </div>

      {/* Consolidated Compact Status Bar Footer (combines 4H/TF Guide & Signal Expired into a single status bar) */}
      <div
        data-testid="chart-consolidated-status-footer"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-ink-line bg-[#0B0E14]/90 px-3 py-1.5 text-[11px] font-mono text-slate-400"
      >
        <p className="text-[11px] text-slate-gray flex-1 min-w-0" data-testid="text-tf-guide">
          <span className="text-soft-white font-mono font-bold">{TF_LABEL[tf]} Guide:</span> {TF_GUIDE[tf]}
        </p>
        {d?.setupStatus === "SIGNAL_EXPIRED" ? (
          <div className="flex items-center gap-2 shrink-0">
            <span className="px-2 py-0.5 rounded bg-slate-800 border border-slate-600/60 text-slate-300 text-[10px] font-bold uppercase tracking-wider">
              Signal Expired
            </span>
            <ExpiredExplainer d={d} />
          </div>
        ) : (
          <span className="text-[10px] text-slate-500 shrink-0">
            Status: <strong className="text-slate-300">{d ? statusLabel(d.setupStatus) : "Active"}</strong>
          </span>
        )}
      </div>
      {/* Accessible marker list — every chart marker is also a keyboard-reachable button */}
      {ov.markers && (decision?.chart?.markers.length ?? 0) > 0 && (
        <div className="flex flex-wrap gap-1" aria-label="Chart markers" data-testid="list-markers">
          {decision!.chart!.markers.map((m) => (
            <button key={m.id} onClick={() => onMarker(m)} onMouseEnter={() => setTip({ title: m.label, lines: m.tooltip })} onMouseLeave={() => setTip(null)}
              onFocus={() => setTip({ title: m.label, lines: m.tooltip })} onBlur={() => setTip(null)}
              className={`px-1.5 py-0.5 rounded border text-[10.5px] font-mono ${m.id === selectedMarkerId ? "bg-white/10" : ""}`}
              style={{ borderColor: MARKER_COLOR[m.kind], color: MARKER_COLOR[m.kind], opacity: m.current ? 1 : 0.65 }}
              aria-label={`${m.label}, ${m.timeframe}, ${ctFmt(m.time, true)}${m.current ? ", current" : ", history"}`} data-testid={`button-marker-${m.id}`}>
              {m.label} · {m.timeframe} · {ctFmt(m.time, m.timeframe === "1H" || m.timeframe === "4H")}
            </button>
          ))}
        </div>
      )}
      {ov.plan && (decision?.chart?.levels.filter((l) => l.current).length ?? 0) > 0 && (
        <div className="flex flex-wrap gap-1" aria-label="Plan levels">
          {decision!.chart!.levels.filter((l) => l.current).map((l) => (
            <span key={l.id} tabIndex={0} onMouseEnter={() => setTip({ title: l.label, lines: l.tooltip })} onMouseLeave={() => setTip(null)}
              onFocus={() => setTip({ title: l.label, lines: l.tooltip })} onBlur={() => setTip(null)}
              className="px-1.5 py-0.5 rounded border text-[10.5px] font-mono" style={{ borderColor: LEVEL_COLOR[l.kind], color: LEVEL_COLOR[l.kind], borderStyle: l.style === "dashed" ? "dashed" : "solid" }}
              data-testid={`level-${l.kind}`}>{l.label}</span>
          ))}
          {decision!.chart!.zones.filter((z) => z.current && z.kind === "RETEST").map((z) => (
            <span key={z.id} tabIndex={0} onMouseEnter={() => setTip({ title: z.label, lines: z.tooltip })} onMouseLeave={() => setTip(null)}
              className="px-1.5 py-0.5 rounded border border-sky-400/60 text-sky-300 text-[10.5px] font-mono bg-sky-400/10" data-testid="zone-retest">{z.label}</span>
          ))}
        </div>
      )}
      {ov.plan && userPlan && (
        <div className="flex flex-wrap items-center gap-1" aria-label={`Practice Plan v${userPlan.version} levels`} data-testid="chart-user-plan">
          <span className="text-[10px] font-mono text-neon-blue font-bold">PRACTICE PLAN v{userPlan.version} (USER-ADJUSTED, dashed):</span>
          {userLevels.map((u) => (
            <span key={u.kind} tabIndex={0} className="px-1.5 py-0.5 rounded border border-dashed text-[10.5px] font-mono" style={{ borderColor: u.color, color: u.color }}
              onMouseEnter={() => setTip({ title: `Practice Plan v${u.v} · ${u.name} $${u.price.toFixed(2)}`, lines: [
                u.kind === "ENTRY" ? userPlan.result.explain.mustHappen : u.kind === "STOP" || u.kind === "STOPLMT" ? userPlan.result.explain.whyStop : userPlan.result.explain.whyTargets,
                "User-adjusted practice estimate — not a broker order.",
              ] })}
              onMouseLeave={() => setTip(null)} onFocus={() => setTip({ title: `Practice Plan v${u.v} · ${u.name}`, lines: [userPlan.result.explain.whatChanged] })} onBlur={() => setTip(null)}
              data-testid={`level-user-${u.kind}`}>v{u.v} {u.name} ${u.price.toFixed(2)}</span>
          ))}
          {userPlan.result.originalMathInvalid && <span className="text-[10.5px] font-mono font-bold text-signal-amber" data-testid="text-chart-original-math">Original plan math no longer applies.</span>}
        </div>
      )}
      {tip && (
        <div className="rounded border border-ink-line bg-ink-deep px-2 py-1.5 text-[11px]" role="tooltip" data-testid="chart-tooltip">
          <div className="text-soft-white font-mono font-bold">{tip.title}</div>
          <ul className="list-disc pl-4 text-slate-gray">{tip.lines.map((x, i) => <li key={i}>{x}</li>)}</ul>
        </div>
      )}
    </div>
  );
}

export const SwingChart = memo(SwingChartInner);
export default SwingChart;

/** Why a card shows Signal Expired, and when it can reset. */
export function ExpiredExplainer({ d }: { d: SwingDecision }) {
  const ex = expiredExplainer(d, Date.now());
  if (!ex) return null;
  return (
    <div className="rounded border border-slate-500/40 bg-slate-500/5 px-2.5 py-1.5 text-[11px] space-y-0.5" data-testid="explainer-expired">
      <div><span className="font-mono font-bold text-slate-300">WHY EXPIRED:</span> <span className="text-soft-white/90">{ex.why}</span></div>
      <div><span className="font-mono font-bold text-slate-300">WHEN IT RESETS:</span> <span className="text-soft-white/90">{ex.reset}</span></div>
      {ex.whatIf && <div><span className="font-mono font-bold text-neon-blue">3-BAR WHAT-IF:</span> <span className="text-soft-white/90">{ex.whatIf}</span></div>}
      <div className="text-slate-gray">{ex.tip}</div>
    </div>
  );
}
