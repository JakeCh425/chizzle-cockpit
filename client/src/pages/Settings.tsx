import { useState, useEffect } from "react";
import { invalidateSwing } from "@/components/swing/PlanRefresh";
import { errMsg } from "@/lib/errors";
import { useQuery } from "@tanstack/react-query";
import { Panel, Chip } from "@/components/Panel";
import { apiRequest, queryClient } from "@/lib/queryClient";
import type { Settings as SettingsType, RegimeState, RegimeInputsRow, Trade } from "@shared/schema";
import { CHIZZLE_WEIGHTS, WATCHLIST_WEIGHTS } from "@/lib/engine";
import { useToast } from "@/hooks/use-toast";
import { useFeedStatus, useFeedConnection } from "@/lib/priceFeed";

interface RegimePayload {
  state: RegimeState;
  latestInputs: RegimeInputsRow | null;
  effective: { code: "green" | "yellow" | "red"; source: "AUTO" | "MANUAL" };
}

function RiskSlider({
  label,
  color,
  value,
  onChange,
  active,
  equity = 0,
}: {
  label: string;
  color: "green" | "amber" | "red";
  value: string;
  onChange: (v: string) => void;
  active: boolean;
  equity?: number;
}) {
  const hueVar =
    color === "green" ? "--signal-green" : color === "amber" ? "--signal-amber" : "--signal-red";
  const textColor =
    color === "green" ? "text-signal-green" : color === "amber" ? "text-signal-amber" : "text-signal-red";
  const v = Number(value) || 0;
  return (
    <div
      className="border rounded-sm p-3 transition-colors"
      style={{
        borderColor: active ? `hsl(var(${hueVar}) / 0.6)` : "hsl(var(--ink-line) / 0.6)",
        background: active ? `hsl(var(${hueVar}) / 0.06)` : "transparent",
      }}
    >
      <div className="flex items-baseline justify-between mb-2">
        <span className="text-[10px] uppercase tracking-wider text-slate-gray">{label}</span>
        {active && <span className="text-[9px] uppercase tracking-wider text-neon-blue">• ACTIVE</span>}
      </div>
      <div className="flex items-baseline gap-2 mb-2">
        <span className={`font-mono-num tabular-nums text-2xl font-semibold ${textColor}`}>{v.toFixed(1)}</span>
        <span className="text-[12px] text-slate-gray">% per trade</span>
      </div>
      <div className="text-[10.5px] text-soft-white/80 mb-1" data-testid={`text-risk-dollars-${color}`}>
        {equity > 0 ? `≈ $${((equity * v) / 100).toFixed(2)} at risk per trade` : "Set equity to see $"}
      </div>
      <input
        type="range"
        min={0.25}
        max={10}
        step={0.25}
        value={v}
        onChange={(e) => onChange(e.target.value)}
        className="w-full cursor-pointer"
        style={{ accentColor: `hsl(var(${hueVar}))` }}
        data-testid={`slider-risk-${color}`}
      />
      <div className="flex justify-between text-[9px] text-slate-gray mt-1">
        <span>0.25%</span>
        <span>5%</span>
        <span>10%</span>
      </div>
    </div>
  );
}

// ── Branding ──────────────────────────────────────────────────────────────────────
function BrandingPanel() {
  const { toast } = useToast();
  const { data: settings } = useQuery<SettingsType>({ queryKey: ["/api/settings"] });
  const [name, setName] = useState("");
  const [font, setFont] = useState<"display" | "mono" | "serif" | "sans">("display");
  const [svg, setSvg]  = useState("");
  const [svgError, setSvgError] = useState<string | null>(null);

  useEffect(() => {
    if (settings) {
      setName(settings.brandName || "");
      setFont(((settings.brandFont as any) || "display"));
      setSvg(settings.brandIconSvg || "");
    }
  }, [settings]);

  // Very small SVG sanity check — must start with <svg and contain a closing tag.
  const validateSvg = (s: string): string | null => {
    if (!s.trim()) return null; // empty = fall back to default logo
    const trimmed = s.trim();
    if (!trimmed.toLowerCase().startsWith("<svg")) return "Must start with <svg ...>";
    if (!trimmed.toLowerCase().includes("</svg>")) return "Missing </svg> closing tag";
    return null;
  };

  const save = async () => {
    const err = validateSvg(svg);
    if (err) { setSvgError(err); return; }
    setSvgError(null);
    try {
      await apiRequest("PATCH", "/api/settings", {
        brandName: name.trim() || "CHIZZLE WEALTH ENGINE",
        brandFont: font,
        brandIconSvg: svg.trim() || null,
      });
      queryClient.invalidateQueries({ queryKey: ["/api/settings"] }); void invalidateSwing(); // card equity/shares re-read the new Risk Profile
      toast({ title: "Branding saved" });
    } catch (e) {
      toast({ title: "Save failed", description: errMsg(e) });
    }
  };

  const fontPreviewClass =
    font === "mono"  ? "font-mono"
    : font === "serif" ? "font-serif"
    : font === "sans"  ? "font-sans"
    :                    "font-display";

  const [first, ...rest] = (name || "CHIZZLE WEALTH ENGINE").split(" ");
  const tail = rest.join(" ");

  return (
    <Panel title="Branding" hint="Header logo, name, and font — saved to your account">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Field label="Brand name (header text)">
          <input
            type="text"
            data-testid="input-brand-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="CHIZZLE WEALTH ENGINE"
            className="form-input"
          />
          <div className="text-[10px] text-slate-gray mt-1">First word gets the neon accent; the rest stays blue.</div>
        </Field>

        <Field label="Font family">
          <select
            data-testid="select-brand-font"
            value={font}
            onChange={(e) => setFont(e.target.value as any)}
            className="form-input"
          >
            <option value="display">Display (Space Grotesk) — default</option>
            <option value="mono">Mono (JetBrains Mono)</option>
            <option value="serif">Serif (system serif)</option>
            <option value="sans">Sans (system sans-serif)</option>
          </select>
        </Field>
      </div>

      <div className="mt-4">
        <Field label="Custom logo SVG (optional — paste raw <svg>…</svg> markup)">
          <textarea
            data-testid="input-brand-svg"
            value={svg}
            onChange={(e) => { setSvg(e.target.value); setSvgError(null); }}
            placeholder='<svg viewBox="0 0 32 32" fill="none">…</svg>'
            rows={5}
            className="form-input"
            style={{ fontFamily: "JetBrains Mono, monospace", fontSize: 11, lineHeight: 1.4 }}
          />
          {svgError && (
            <div className="text-[10px] text-signal-red mt-1" data-testid="text-svg-error">{svgError}</div>
          )}
          <div className="text-[10px] text-slate-gray mt-1">
            Uses <span className="font-mono">currentColor</span> so the icon inherits the header's neon-blue.
            Leave blank to restore the default candlestick mark.
          </div>
        </Field>
      </div>

      <div className="mt-4 border border-ink-line/60 rounded-sm p-3 bg-ink-black/40">
        <div className="text-[10px] uppercase tracking-wider text-slate-gray mb-2">Live preview</div>
        <div className="flex items-center gap-3 text-neon-blue">
          {svg.trim() && !validateSvg(svg) ? (
            <span
              className="inline-flex items-center justify-center"
              style={{ width: 26, height: 26 }}
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          ) : (
            <div className="w-[26px] h-[26px] border border-dashed border-ink-line rounded-sm flex items-center justify-center text-[9px] text-slate-gray">SVG</div>
          )}
          <span className={`${fontPreviewClass} font-semibold tracking-tight text-[16px] text-soft-white`}>
            <span className="text-neon-blue">{first}</span>{tail && <> <span className="text-neon-blue">{tail}</span></>}
          </span>
        </div>
      </div>

      <div className="mt-4 flex justify-end">
        <button
          onClick={save}
          data-testid="button-save-branding"
          className="px-4 py-2 border border-neon-blue/60 bg-neon-blue/20 text-neon-blue text-[11px] uppercase tracking-wider font-display rounded-sm"
        >
          Save Branding
        </button>
      </div>
    </Panel>
  );
}

// ─── Sidebar labels editor ──────────────────────────────────────────────
// Lets the user rename any sidebar nav item. Stored in settings.sidebarLabels
// as JSON { href: label }. Blank input = use the default.
const SIDEBAR_NAV_DEFAULTS: { href: string; label: string }[] = [
  { href: "/",              label: "Cockpit" },
  { href: "/watchlist",     label: "Watchlist" },
  { href: "/trades",        label: "Trades" },
  { href: "/trade-planner", label: "Trade Planner" },
  { href: "/journal",       label: "Journal" },
  { href: "/leap",          label: "LEAP Ladder" },
  { href: "/analytics",     label: "Analytics" },
  { href: "/signals",       label: "Signal History" },
  { href: "/spec",          label: "Spec Review" },
  { href: "/settings",      label: "Settings" },
];

function SidebarLabelsPanel() {
  const { toast } = useToast();
  const { data: settings } = useQuery<SettingsType>({ queryKey: ["/api/settings"] });
  const [labels, setLabels] = useState<Record<string, string>>({});

  useEffect(() => {
    if (settings?.sidebarLabels) {
      try { setLabels(JSON.parse(settings.sidebarLabels)); } catch { setLabels({}); }
    }
  }, [settings]);

  const setOne = (href: string, value: string) =>
    setLabels((prev) => {
      const next = { ...prev };
      if (value.trim()) next[href] = value; else delete next[href];
      return next;
    });

  const save = async () => {
    try {
      await apiRequest("PATCH", "/api/settings", { sidebarLabels: JSON.stringify(labels) });
      queryClient.invalidateQueries({ queryKey: ["/api/settings"] }); void invalidateSwing(); // card equity/shares re-read the new Risk Profile
      toast({ title: "Sidebar labels saved" });
    } catch (e) {
      toast({ title: "Save failed", description: errMsg(e) });
    }
  };

  const resetAll = () => setLabels({});

  return (
    <Panel title="Sidebar Labels" hint="Rename any nav item. Leave blank to use the default.">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {SIDEBAR_NAV_DEFAULTS.map((item) => (
          <Field key={item.href} label={`${item.label} — ${item.href}`}>
            <input
              type="text"
              data-testid={`input-sidebar-label-${item.href.replace(/\W/g, "-")}`}
              value={labels[item.href] || ""}
              onChange={(e) => setOne(item.href, e.target.value)}
              placeholder={item.label}
              className="form-input"
            />
          </Field>
        ))}
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <button
          onClick={resetAll}
          data-testid="button-reset-sidebar-labels"
          className="px-3 py-2 border border-ink-line text-slate-gray hover:text-neon-blue hover:border-neon-blue text-[11px] uppercase tracking-wider font-display rounded-sm"
        >
          Reset all
        </button>
        <button
          onClick={save}
          data-testid="button-save-sidebar-labels"
          className="px-4 py-2 border border-neon-blue/60 bg-neon-blue/20 text-neon-blue text-[11px] uppercase tracking-wider font-display rounded-sm"
        >
          Save Labels
        </button>
      </div>
    </Panel>
  );
}

// ─── Trading Vehicles styling ──────────────────────────────────────────────
// Controls the pinned SMH/QQQ/SPY (and any user-pinned) cards in the Cockpit's
// FLEX Scanner: how big the ticker symbol shows, and what color the body copy
// (Px/chg/SMA row + trend/struct/trig block) picks up.
function VehicleStylePanel() {
  const { toast } = useToast();
  const { data: settings } = useQuery<SettingsType>({ queryKey: ["/api/settings"] });
  const [scale, setScale] = useState<"sm"|"md"|"lg"|"xl"|"2xl">("lg");
  const [color, setColor] = useState("#94a3b8");

  useEffect(() => {
    if (settings) {
      setScale((settings.vehicleTickerScale as any) || "lg");
      setColor(settings.vehicleBodyColor || "#94a3b8");
    }
  }, [settings]);

  const save = async () => {
    try {
      await apiRequest("PATCH", "/api/settings", {
        vehicleTickerScale: scale,
        vehicleBodyColor: color,
      });
      queryClient.invalidateQueries({ queryKey: ["/api/settings"] }); void invalidateSwing(); // card equity/shares re-read the new Risk Profile
      toast({ title: "Vehicle style saved" });
    } catch (e) {
      toast({ title: "Save failed", description: errMsg(e) });
    }
  };

  const scaleCls =
    scale === "sm"   ? "text-sm"    :
    scale === "md"   ? "text-base"  :
    scale === "xl"   ? "text-xl"    :
    scale === "2xl"  ? "text-2xl"   :
                       "text-lg";

  return (
    <Panel title="Trading Vehicles" hint="How pinned SMH/QQQ/SPY cards look in the Cockpit">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Field label="Ticker symbol size">
          <select
            data-testid="select-vehicle-ticker-scale"
            value={scale}
            onChange={(e) => setScale(e.target.value as any)}
            className="form-input"
          >
            <option value="sm">Small</option>
            <option value="md">Medium</option>
            <option value="lg">Large (default)</option>
            <option value="xl">Extra large</option>
            <option value="2xl">Huge</option>
          </select>
        </Field>

        <Field label="Body text color">
          <div className="flex items-center gap-2">
            <input
              type="color"
              data-testid="input-vehicle-body-color"
              value={color}
              onChange={(e) => setColor(e.target.value)}
              className="h-9 w-14 rounded border border-ink-line bg-ink-black cursor-pointer"
            />
            <input
              type="text"
              value={color}
              onChange={(e) => setColor(e.target.value)}
              placeholder="#94a3b8"
              className="form-input flex-1 font-mono text-[11px]"
            />
            <button
              type="button"
              onClick={() => setColor("#94a3b8")}
              className="text-[10px] px-2 py-1 border border-ink-line text-slate-gray hover:text-neon-blue hover:border-neon-blue rounded"
              title="Reset to default slate"
            >
              reset
            </button>
          </div>
          <div className="text-[10px] text-slate-gray mt-1">
            Recolors the Px/chg/SMA row and TREND/STRUCT/TRIG labels on pinned cards. Green/red day-change and support/resistance keep their signal colors.
          </div>
        </Field>
      </div>

      <div className="mt-4 border border-ink-line/60 rounded-sm p-3 bg-ink-black/40">
        <div className="text-[10px] uppercase tracking-wider text-slate-gray mb-2">Live preview</div>
        <div className="rounded border-2 border-signal-red bg-ink-black p-2 space-y-1">
          <div className="flex items-center gap-1.5">
            <span className={`font-mono ${scaleCls} font-bold text-signal-red`}>SMH</span>
            <span className="text-[11px] px-1 py-0.5 rounded bg-signal-red/10 text-signal-red font-bold">STANDBY</span>
          </div>
          <div className="flex flex-wrap gap-x-2 text-[11px] font-mono border-t border-ink-line pt-1" style={{ color }}>
            <span>Px <span className="text-soft-white">$564.41</span></span>
            <span>chg <span className="text-signal-green">+0.68%</span></span>
            <span>20 <span className="text-soft-white">$557.39</span> -1.07%</span>
            <span>50 <span className="text-soft-white">$564.61</span> -1.87%</span>
            <span>200 <span className="text-soft-white">$487.27</span> +4.52%</span>
          </div>
          <div className="text-[12px] leading-tight" style={{ color }}>
            <div><span className="text-neon-blue font-bold">TREND:</span> Px 564.41 vs 20 557.39 / 50 564.61 / 200 487.27</div>
            <div><span className="text-neon-blue font-bold">STRUCT:</span> Base near 537.73; HL not yet confirmed</div>
            <div><span className="text-neon-blue font-bold">TRIG:</span> Blocked: Relative volume 0.44x below 0.8x floor</div>
          </div>
        </div>
      </div>

      <div className="mt-4 flex justify-end">
        <button
          onClick={save}
          data-testid="button-save-vehicle-style"
          className="px-4 py-2 border border-neon-blue/60 bg-neon-blue/20 text-neon-blue text-[11px] uppercase tracking-wider font-display rounded-sm"
        >
          Save Vehicle Style
        </button>
      </div>
    </Panel>
  );
}

// Beginner risk presets — one click fills every Risk Profile + Governor field.
// Everything stays editable afterwards; nothing here is enforced.
type RiskPreset = { id: string; label: string; blurb: string; g: number; y: number; r: number; posG: number; posY: number; posR: number; openRisk: number; minRR: number; dailyX: number; weeklyPct: number; dd: number; scaleDD: number };
const RISK_PRESETS: RiskPreset[] = [
  { id: "conservative", label: "Conservative", blurb: "1% / 0.75% / 0.5% · small, slow, safest while learning", g: 1, y: 0.75, r: 0.5, posG: 3, posY: 2, posR: 1, openRisk: 3, minRR: 2, dailyX: 2, weeklyPct: 5, dd: 10, scaleDD: 5 },
  { id: "medium", label: "Medium", blurb: "2% / 1.5% / 1% · balanced default", g: 2, y: 1.5, r: 1, posG: 3, posY: 2, posR: 1, openRisk: 6, minRR: 2, dailyX: 2, weeklyPct: 9, dd: 15, scaleDD: 8 },
  { id: "medium-plus", label: "Medium+ (aggressive at times)", blurb: "2.5% / 1.5% / 1% · leans in only when GREEN", g: 2.5, y: 1.5, r: 1, posG: 3, posY: 2, posR: 1, openRisk: 7.5, minRR: 2, dailyX: 2, weeklyPct: 10, dd: 15, scaleDD: 8 },
  { id: "aggressive", label: "Aggressive", blurb: "3% / 2% / 1% · bigger swings, bigger drawdowns", g: 3, y: 2, r: 1, posG: 4, posY: 3, posR: 1, openRisk: 9, minRR: 2, dailyX: 2, weeklyPct: 12, dd: 20, scaleDD: 10 },
];

export default function SettingsPage() {
  const { toast } = useToast();
  const { data: settings } = useQuery<SettingsType>({ queryKey: ["/api/settings"] });
  const { data: regimePayload } = useQuery<RegimePayload>({ queryKey: ["/api/regime"] });

  const activeRegime: "GREEN" | "YELLOW" | "RED" =
    (regimePayload?.effective?.code?.toUpperCase() as "GREEN" | "YELLOW" | "RED" | undefined) || "YELLOW";

  const [equity, setEquity] = useState("");
  const [riskG, setRiskG] = useState("5");
  const [riskY, setRiskY] = useState("3");
  const [riskR, setRiskR] = useState("1");
  const [maxRisk, setMaxRisk] = useState("6");
  const [minRR, setMinRR] = useState("2");
  const [maxPosG, setMaxPosG] = useState("4");
  const [maxPosY, setMaxPosY] = useState("3");
  const [maxPosR, setMaxPosR] = useState("2");
  // Phase 5 — Risk Governor fields
  const [maxDailyLoss, setMaxDailyLoss] = useState("50");
  const [maxWeeklyLoss, setMaxWeeklyLoss] = useState("150");
  const [maxDD, setMaxDD] = useState("15");
  const [scaleUpTrades, setScaleUpTrades] = useState("20");
  const [scaleUpExp, setScaleUpExp] = useState("0.3");
  const [scaleDownDD, setScaleDownDD] = useState("8");

  const activeRiskPct =
    activeRegime === "GREEN" ? Number(riskG) : activeRegime === "RED" ? Number(riskR) : Number(riskY);

  useEffect(() => {
    if (settings) {
      setEquity(String(settings.equity));
      setRiskG(String(settings.riskPctGreen));
      setRiskY(String(settings.riskPctYellow));
      setRiskR(String(settings.riskPctRed));
      setMaxRisk(String(settings.maxOpenRiskPct));
      setMinRR(String(settings.minRR));
      setMaxPosG(String(settings.maxPositionsGreen));
      setMaxPosY(String(settings.maxPositionsYellow));
      setMaxPosR(String(settings.maxPositionsRed));
      setMaxDailyLoss(String(settings.maxDailyLossAmount));
      setMaxWeeklyLoss(String(settings.maxWeeklyLossAmount));
      setMaxDD(String(settings.maxDrawdownPercent));
      setScaleUpTrades(String(settings.scaleUpMinTrades));
      setScaleUpExp(String(settings.scaleUpMinExpectancy));
      setScaleDownDD(String(settings.scaleDownDrawdownPercent));
    }
  }, [settings]);

  const matchedPreset = RISK_PRESETS.find((p) =>
    Number(riskG) === p.g && Number(riskY) === p.y && Number(riskR) === p.r && Number(maxRisk) === p.openRisk &&
    Number(maxPosG) === p.posG && Number(maxPosY) === p.posY && Number(maxPosR) === p.posR)?.id ?? null;

  const applyPreset = async (p: RiskPreset) => {
    const eq = Number(equity) || 0;
    const daily = Math.round((eq * p.g * p.dailyX) / 100);
    const weekly = Math.round((eq * p.weeklyPct) / 100);
    setRiskG(String(p.g)); setRiskY(String(p.y)); setRiskR(String(p.r));
    setMaxPosG(String(p.posG)); setMaxPosY(String(p.posY)); setMaxPosR(String(p.posR));
    setMaxRisk(String(p.openRisk)); setMinRR(String(p.minRR));
    if (eq > 0) { setMaxDailyLoss(String(daily)); setMaxWeeklyLoss(String(weekly)); }
    setMaxDD(String(p.dd)); setScaleDownDD(String(p.scaleDD));
    await apiRequest("PATCH", "/api/settings", {
      riskPctGreen: p.g, riskPctYellow: p.y, riskPctRed: p.r,
      maxPositionsGreen: p.posG, maxPositionsYellow: p.posY, maxPositionsRed: p.posR,
      maxOpenRiskPct: p.openRisk, minRR: p.minRR,
      ...(eq > 0 ? { maxDailyLossAmount: daily, maxWeeklyLossAmount: weekly } : {}),
      maxDrawdownPercent: p.dd, scaleDownDrawdownPercent: p.scaleDD,
    });
    queryClient.invalidateQueries({ queryKey: ["/api/settings"] }); void invalidateSwing(); // card equity/shares re-read the new Risk Profile
    queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0] ?? "").startsWith("/api/swing") });
    toast({ title: `${p.label} preset applied`, description: "Saved. Every field is still editable — tweak anything below." });
  };

  // Soft "do these fit together?" notes — informational only, never block saving.
  const eqN = Number(equity) || 0;
  const fitNotes: string[] = [];
  ([["GREEN", riskG, maxPosG], ["YELLOW", riskY, maxPosY], ["RED", riskR, maxPosR]] as const).forEach(([rg, pct, pos]) => {
    const p = Number(pct), n = Number(pos), cap = Number(maxRisk);
    if (p > 0 && n > 0 && cap > 0 && p * n > cap + 1e-9) {
      fitNotes.push(`${rg}: ${n} positions × ${p}% = ${(p * n).toFixed(2)}% open risk, above your ${cap}% cap — only ${Math.max(1, Math.floor(cap / p + 1e-9))} will fit at full size.`);
    }
  });
  const biggestRiskDollars = (eqN * Math.max(Number(riskG) || 0, Number(riskY) || 0, Number(riskR) || 0)) / 100;
  if (eqN > 0 && Number(maxDailyLoss) > 0 && biggestRiskDollars > Number(maxDailyLoss)) {
    fitNotes.push(`One full stop-out (≈ $${biggestRiskDollars.toFixed(2)}) is bigger than your $${maxDailyLoss} daily loss cap.`);
  }
  if (Number(maxWeeklyLoss) > 0 && Number(maxDailyLoss) > Number(maxWeeklyLoss)) fitNotes.push("Daily loss cap is larger than the weekly cap.");
  if (Number(scaleDownDD) > 0 && Number(maxDD) > 0 && Number(scaleDownDD) >= Number(maxDD)) fitNotes.push("Scale-down drawdown should be smaller than max drawdown so you slow down before the hard stop.");

  const save = async () => {
    await apiRequest("PATCH", "/api/settings", {
      equity: Number(equity),
      riskPctGreen: Number(riskG),
      riskPctYellow: Number(riskY),
      riskPctRed: Number(riskR),
      maxOpenRiskPct: Number(maxRisk),
      minRR: Number(minRR),
      maxPositionsGreen: Number(maxPosG),
      maxPositionsYellow: Number(maxPosY),
      maxPositionsRed: Number(maxPosR),
      watchlistTier: Number(equity) >= 2500 ? 2 : 1,
      maxDailyLossAmount: Number(maxDailyLoss),
      maxWeeklyLossAmount: Number(maxWeeklyLoss),
      maxDrawdownPercent: Number(maxDD),
      scaleUpMinTrades: Number(scaleUpTrades),
      scaleUpMinExpectancy: Number(scaleUpExp),
      scaleDownDrawdownPercent: Number(scaleDownDD),
    });
    queryClient.invalidateQueries({ queryKey: ["/api/settings"] }); void invalidateSwing(); // card equity/shares re-read the new Risk Profile
    queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0] ?? "").startsWith("/api/swing") });
    toast({ title: "Settings saved", description: "Swing engine $ risk follows these values when linked." });
  };

  const confirmReset = async () => {
    if (!window.confirm("Wipe all trades, journal, LEAP positions, equity history, and reseed the watchlist?")) return;
    await apiRequest("POST", "/api/reset", {});
    queryClient.invalidateQueries();
    toast({ title: "Cockpit reset", description: "Fresh seed state restored." });
  };

  return (
    <div className="p-3 md:p-4 space-y-4 max-w-5xl">
      <div className="flex items-baseline gap-3 pb-1 border-b border-ink-line/60">
        <h1 className="font-display text-[15px] tracking-[0.2em] uppercase text-soft-white">Settings</h1>
        <span className="text-[10px] uppercase tracking-wider text-slate-gray">Account · Regime · Tickers</span>
      </div>
      <Panel title="Account">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Account Equity ($)">
            <input type="number" step="0.01" data-testid="input-equity" value={equity} onChange={e => setEquity(e.target.value)} className="form-input num" />
          </Field>
          <Field label="Watchlist Tier">
            <div className="mt-1">
              <Chip tone={Number(equity) >= 2500 ? "blue" : "neutral"}>Tier {Number(equity) >= 2500 ? "2 unlocked" : "1"}</Chip>
            </div>
          </Field>
        </div>
      </Panel>

      <RegimeEnginePanel />

      <Panel
        title="Risk Profile"
        hint={`Active: ${activeRegime} · ${activeRiskPct.toFixed(1)}% per trade`}
      >
        <div className="text-[11px] text-slate-gray mb-2">
          Pick a starting preset, then fine-tune anything. Risk per trade follows the market regime automatically
          (GREEN → YELLOW → RED), and the Swing engine's $ risk + min R:R use these same numbers. Practice / analysis only.
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2 mb-3" data-testid="group-risk-presets">
          {RISK_PRESETS.map((p) => (
            <button key={p.id} type="button" onClick={() => applyPreset(p)} data-testid={`button-preset-${p.id}`}
              className={`text-left border rounded-sm px-2 py-1.5 transition-colors ${matchedPreset === p.id ? "border-neon-blue bg-neon-blue/10" : "border-ink-line/70 hover:border-neon-blue/60"}`}>
              <div className="text-[11px] uppercase tracking-wider text-soft-white">{p.label}{matchedPreset === p.id ? " · current" : ""}</div>
              <div className="text-[10px] text-slate-gray mt-0.5">{p.blurb}</div>
            </button>
          ))}
        </div>
        <div className="grid grid-cols-3 gap-4">
          <RiskSlider label="Green Regime" color="green" value={riskG} onChange={setRiskG} active={activeRegime === "GREEN"} equity={eqN} />
          <RiskSlider label="Yellow Regime" color="amber" value={riskY} onChange={setRiskY} active={activeRegime === "YELLOW"} equity={eqN} />
          <RiskSlider label="Red Regime" color="red" value={riskR} onChange={setRiskR} active={activeRegime === "RED"} equity={eqN} />
        </div>
        <div className="grid grid-cols-3 gap-3 mt-4 pt-3 border-t border-ink-line/60">
          <Field label="Max Positions Green"><input type="number" value={maxPosG} onChange={e => setMaxPosG(e.target.value)} className="form-input num" /></Field>
          <Field label="Max Positions Yellow"><input type="number" value={maxPosY} onChange={e => setMaxPosY(e.target.value)} className="form-input num" /></Field>
          <Field label="Max Positions Red"><input type="number" value={maxPosR} onChange={e => setMaxPosR(e.target.value)} className="form-input num" /></Field>
          <Field label="Max Open Risk %"><input type="number" step="0.5" value={maxRisk} onChange={e => setMaxRisk(e.target.value)} className="form-input num" /></Field>
          <Field label="Min RR"><input type="number" step="0.1" value={minRR} onChange={e => setMinRR(e.target.value)} className="form-input num" /></Field>
        </div>
        <div className="mt-3 text-[10.5px] text-slate-gray leading-relaxed" data-testid="text-risk-glossary">
          <b className="text-soft-white/90">Max positions</b> = trades open at once in that regime. <b className="text-soft-white/90">Max open risk %</b> = total of all open stops combined.
          {" "}<b className="text-soft-white/90">Min RR</b> = reward must be at least this many times the risk to the first target.
        </div>
        {fitNotes.length > 0 ? (
          <div className="mt-2 border border-signal-amber/50 bg-signal-amber/5 rounded-sm px-2 py-1.5 text-[10.5px] text-signal-amber space-y-0.5" data-testid="notes-risk-fit">
            {fitNotes.map((n) => <div key={n}>• {n}</div>)}
            <div className="text-slate-gray">Just a heads-up — you can still save any values.</div>
          </div>
        ) : (
          <div className="mt-2 text-[10.5px] text-signal-green" data-testid="notes-risk-fit-ok">✓ Risk %, positions, open-risk cap and loss caps all fit together.</div>
        )}
      </Panel>

      <Panel
        title="Risk Governor"
        hint="Soft warnings shown in Planner + Cockpit. Not enforced server-side."
      >
        <div className="text-[11px] text-slate-gray mb-3">
          Loss caps reset at local midnight (daily) and Monday 00:00 CT (weekly). Drawdown is peak-to-current of cumulative realized P&L across all closed trades.
        </div>
        <div className="grid grid-cols-3 gap-3">
          <Field label="Max Daily Loss ($)">
            <input type="number" step="1" value={maxDailyLoss} onChange={(e) => setMaxDailyLoss(e.target.value)} className="form-input num" data-testid="input-max-daily-loss" />
          </Field>
          <Field label="Max Weekly Loss ($)">
            <input type="number" step="1" value={maxWeeklyLoss} onChange={(e) => setMaxWeeklyLoss(e.target.value)} className="form-input num" data-testid="input-max-weekly-loss" />
          </Field>
          <Field label="Max Drawdown %">
            <input type="number" step="0.5" value={maxDD} onChange={(e) => setMaxDD(e.target.value)} className="form-input num" data-testid="input-max-drawdown" />
          </Field>
        </div>
        <div className="grid grid-cols-3 gap-3 mt-3 pt-3 border-t border-ink-line/60">
          <Field label="Scale-Up Min Trades">
            <input type="number" step="1" value={scaleUpTrades} onChange={(e) => setScaleUpTrades(e.target.value)} className="form-input num" data-testid="input-scale-up-trades" />
          </Field>
          <Field label="Scale-Up Min Expectancy (R)">
            <input type="number" step="0.05" value={scaleUpExp} onChange={(e) => setScaleUpExp(e.target.value)} className="form-input num" data-testid="input-scale-up-exp" />
          </Field>
          <Field label="Scale-Down Drawdown %">
            <input type="number" step="0.5" value={scaleDownDD} onChange={(e) => setScaleDownDD(e.target.value)} className="form-input num" data-testid="input-scale-down-dd" />
          </Field>
        </div>
      </Panel>

      <PriceFeedPanel />

      <Panel title="Chizzle Score Weights" hint="Read-only — locked to v1.0 blueprint">
        <div className="grid grid-cols-2 gap-2">
          {Object.entries(CHIZZLE_WEIGHTS).map(([k, v]) => (
            <div key={k} className="flex justify-between items-center px-2 py-1.5 border border-ink-line/60 rounded-sm">
              <span className="text-[11px] text-slate-gray uppercase tracking-wider">{k}</span>
              <span className="font-mono-num tabular-nums">{v}</span>
            </div>
          ))}
        </div>
      </Panel>

      <Panel title="Watchlist Score Weights" hint="Read-only">
        <div className="grid grid-cols-2 gap-2">
          {Object.entries(WATCHLIST_WEIGHTS).map(([k, v]) => (
            <div key={k} className="flex justify-between items-center px-2 py-1.5 border border-ink-line/60 rounded-sm">
              <span className="text-[11px] text-slate-gray uppercase tracking-wider">{k}</span>
              <span className="font-mono-num tabular-nums">{v}</span>
            </div>
          ))}
        </div>
      </Panel>

      <BrandingPanel />

      <VehicleStylePanel />

      <SidebarLabelsPanel />

      <ArchivedTradesPanel />

      <div className="flex justify-between items-center gap-3">
        <button
          onClick={confirmReset}
          data-testid="button-reset"
          className="px-4 py-2 border border-signal-red/60 bg-signal-red/10 text-signal-red text-[11px] uppercase tracking-wider rounded-sm hover:bg-signal-red/20"
        >
          Reset All Data
        </button>
        <button
          onClick={save}
          data-testid="button-save-settings"
          className="px-5 py-2 border border-neon-blue/60 bg-neon-blue/20 text-neon-blue text-[12px] uppercase tracking-wider font-display rounded-sm"
        >
          Save Settings
        </button>
      </div>

      <style>{`
        .form-input { background: hsl(var(--ink-black)); border: 1px solid hsl(var(--ink-line)); border-radius: 2px; padding: 6px 10px; font-size: 13px; color: hsl(var(--soft-white)); width: 100%; outline: none; margin-top: 4px; }
        .form-input:focus { border-color: hsl(var(--neon-blue) / 0.6); }
        .form-input.num { font-family: "JetBrains Mono", monospace; font-variant-numeric: tabular-nums; }
      `}</style>
    </div>
  );
}

function ArchivedTradesPanel() {
  const { toast } = useToast();
  const { data: archived } = useQuery<Trade[]>({ queryKey: ["/api/trades/archived"] });
  const restore = async (t: Trade) => {
    try {
      await apiRequest("POST", `/api/trades/${t.id}/restore`, {});
      queryClient.invalidateQueries({ queryKey: ["/api/trades"] });
      queryClient.invalidateQueries({ queryKey: ["/api/trades/archived"] });
      toast({ title: "Restored", description: `${t.ticker} returned to main view.` });
    } catch (e: unknown) {
      toast({ title: "Restore failed", description: errMsg(e) });
    }
  };
  const deleteForever = async (t: Trade) => {
    if (!confirm(
      `Permanently delete ${t.ticker} from system?\n\nThis CANNOT be undone. The trade will be removed from history and analytics forever.`
    )) return;
    try {
      await apiRequest("DELETE", `/api/trades/${t.id}/forever`, undefined);
      queryClient.invalidateQueries({ queryKey: ["/api/trades/archived"] });
      toast({ title: "Deleted", description: `${t.ticker} permanently removed.` });
    } catch (e: unknown) {
      toast({ title: "Delete failed", description: errMsg(e) });
    }
  };
  const deleteAll = async () => {
    const n = list.length;
    if (!confirm(
      `Permanently delete ALL ${n} archived trade${n === 1 ? "" : "s"} from system?\n\nThis CANNOT be undone. Every archived trade will be wiped from history and analytics forever.\n\nType OK in the next prompt to confirm.`
    )) return;
    const confirm2 = prompt(`Type DELETE to confirm permanent deletion of ${n} archived trade${n === 1 ? "" : "s"}:`);
    if (confirm2 !== "DELETE") {
      toast({ title: "Cancelled", description: "Nothing was deleted." });
      return;
    }
    try {
      const raw = await apiRequest("DELETE", "/api/trades/archived", undefined);
      const res = (await raw.json().catch(() => ({}))) as { deleted?: number };
      queryClient.invalidateQueries({ queryKey: ["/api/trades/archived"] });
      toast({ title: "All cleared", description: `${res.deleted ?? n} archived trade${(res.deleted ?? n) === 1 ? "" : "s"} permanently removed.` });
    } catch (e: unknown) {
      toast({ title: "Delete failed", description: errMsg(e) });
    }
  };
  const list = archived || [];
  return (
    <Panel
      title="Archived Trades"
      hint={`${list.length} soft-deleted · auto-cleanup after 45 days`}
      action={
        list.length > 0 ? (
          <button
            onClick={deleteAll}
            data-testid="button-delete-all-archived"
            className="text-[10px] uppercase tracking-wider text-signal-red hover:text-signal-red/80 transition-colors flex items-center gap-1 px-2 py-1 border border-signal-red/40 hover:bg-signal-red/10 rounded-sm"
            title="Permanently delete all archived trades"
          >
            × Delete All
          </button>
        ) : null
      }
    >
      <div className="text-[11px] text-slate-gray mb-2">
        Soft-deleted trades are kept here for 45 days, then auto-removed from the system.
        Restore brings a trade back into history. Delete permanently removes it from analytics.
      </div>
      {list.length === 0 ? (
        <div className="text-[12px] text-slate-gray py-2">No archived trades.</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-[12px]">
            <thead>
              <tr className="text-[10px] uppercase tracking-wider text-slate-gray">
                <th className="text-left px-2 py-1.5">Ticker</th>
                <th className="text-left px-2 py-1.5">Regime</th>
                <th className="text-left px-2 py-1.5">Status</th>
                <th className="text-right px-2 py-1.5">Entry</th>
                <th className="text-right px-2 py-1.5">Exit</th>
                <th className="text-left px-2 py-1.5">Opened</th>
                <th className="px-2 py-1.5"></th>
              </tr>
            </thead>
            <tbody>
              {list.map(t => (
                <tr key={t.id} className="border-t border-ink-line/60">
                  <td className="px-2 py-1.5 font-mono-num">{t.ticker}</td>
                  <td className="px-2 py-1.5">
                    <Chip tone={t.regimeAtEntry === "GREEN" ? "green" : t.regimeAtEntry === "YELLOW" ? "amber" : "red"}>{t.regimeAtEntry}</Chip>
                  </td>
                  <td className="px-2 py-1.5">
                    <Chip tone={t.status === "OPEN" ? "blue" : t.status === "DISCARDED" ? "red" : t.status === "PENDING" ? "amber" : "neutral"}>{t.status}</Chip>
                  </td>
                  <td className="px-2 py-1.5 text-right font-mono-num tabular-nums">{t.entry.toFixed(2)}</td>
                  <td className="px-2 py-1.5 text-right font-mono-num tabular-nums">{t.exit?.toFixed(2) ?? "—"}</td>
                  <td className="px-2 py-1.5 text-[10px] text-slate-gray">{new Date(t.openedAt).toLocaleDateString()}</td>
                  <td className="px-2 py-1.5 text-right">
                    <div className="inline-flex items-center gap-1 justify-end">
                      <button
                        onClick={() => restore(t)}
                        data-testid={`button-restore-trade-${t.id}`}
                        className="px-2 py-1 border border-neon-blue/40 bg-neon-blue/10 text-neon-blue text-[10px] uppercase tracking-wider rounded-sm hover:bg-neon-blue/20"
                      >
                        Restore
                      </button>
                      <button
                        onClick={() => deleteForever(t)}
                        data-testid={`button-delete-trade-${t.id}`}
                        className="px-2 py-1 border border-signal-red/40 bg-signal-red/10 text-signal-red text-[10px] uppercase tracking-wider rounded-sm hover:bg-signal-red/20"
                        title="Permanently delete this trade"
                      >
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function PriceFeedPanel() {
  const { data: status } = useFeedStatus();
  const { state } = useFeedConnection();
  const stateColor =
    state === "LIVE" ? "text-neon-blue"
    : state === "STALE" ? "text-signal-amber"
    : state === "CONNECTING" ? "text-slate-gray"
    : "text-signal-red";
  return (
    <Panel title="Price Feed" hint="Read-only — server-driven live quotes">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-[12px]">
        <Stat label="Provider" value={status?.provider ?? "—"} />
        <Stat label="Tier" value={status?.tier ?? "—"} />
        <Stat label="Cadence" value={status?.cadenceSec ? `${status.cadenceSec}s` : "—"} />
        <Stat label="Session" value={status?.session ?? "—"} />
        <Stat label="Source" value={status?.useSimulator ? "SIMULATOR" : "FINNHUB"} />
        <Stat label="Errors / 1h" value={String(status?.errorsLastHour ?? 0)} />
        <Stat label="Connection" value={<span className={stateColor}>{state}</span>} />
        <Stat
          label="Last tick"
          value={status?.ageSec != null ? `${status.ageSec}s ago` : "—"}
        />
      </div>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-[12px]">
          <thead>
            <tr className="text-[10px] uppercase tracking-wider text-slate-gray">
              <th className="text-left px-2 py-1">Symbol</th>
              <th className="text-right px-2">Price</th>
              <th className="text-right px-2">Last poll</th>
            </tr>
          </thead>
          <tbody>
            {(status?.symbols || []).map(s => (
              <tr key={s.symbol} className="border-t border-ink-line/40">
                <td className="px-2 py-1 font-display tracking-wide">{s.symbol}</td>
                <td className="px-2 py-1 text-right font-mono-num tabular-nums">{s.price != null ? s.price.toFixed(2) : "—"}</td>
                <td className="px-2 py-1 text-right text-slate-gray font-mono-num tabular-nums">{s.ageSec != null ? `${s.ageSec}s` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex justify-between items-center px-2 py-1.5 border border-ink-line/60 rounded-sm">
      <span className="text-[10px] text-slate-gray uppercase tracking-wider">{label}</span>
      <span className="font-mono-num tabular-nums text-[12px]">{value}</span>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="text-[10px] uppercase tracking-wider text-slate-gray">{label}</label>
      {children}
    </div>
  );
}

// ─── Regime Engine ──────────────────────────────────────────────────────────
function RegimeEnginePanel() {
  const { toast } = useToast();
  const { data: payload, isLoading } = useQuery<RegimePayload>({
    queryKey: ["/api/regime"],
    // Low-Credit Mode: manual refresh only — no polling.
  });
  const [busy, setBusy] = useState(false);

  const state = payload?.state;
  const latest = payload?.latestInputs ?? null;
  const source = payload?.effective?.source ?? "AUTO";
  const effectiveCode = payload?.effective?.code ?? "yellow";

  const codeTone: Record<string, "green" | "amber" | "red"> = { green: "green", yellow: "amber", red: "red" };

  const recompute = async () => {
    setBusy(true);
    try {
      await apiRequest("POST", "/api/regime/recompute", {});
      queryClient.invalidateQueries({ queryKey: ["/api/regime"] });
      queryClient.invalidateQueries({ queryKey: ["/api/regime/history"] });
      queryClient.invalidateQueries({ queryKey: ["/api/settings"] }); void invalidateSwing(); // card equity/shares re-read the new Risk Profile
      toast({ title: "Regime recomputed", description: "Pulled fresh Yahoo data and reclassified." });
    } catch (e: unknown) {
      toast({ title: "Recompute failed", description: errMsg(e), variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  const setOverride = async (enabled: boolean, regime?: "green" | "yellow" | "red") => {
    const label = regime ? regime.toUpperCase() : "";
    if (enabled && regime && !window.confirm(`Override regime to ${label}? All new entries will use ${label} risk rules until you disable override.`)) return;
    if (!enabled && !window.confirm("Disable manual override and return control to the auto-engine?")) return;
    try {
      await apiRequest("POST", "/api/regime/override", { enabled, regime });
      queryClient.invalidateQueries({ queryKey: ["/api/regime"] });
      queryClient.invalidateQueries({ queryKey: ["/api/settings"] }); void invalidateSwing(); // card equity/shares re-read the new Risk Profile
      toast({ title: enabled ? `Manual override → ${label}` : "Override disabled", description: enabled ? "Auto-engine continues classifying in the background." : "Effective regime now follows the auto-engine." });
    } catch (e: unknown) {
      toast({ title: "Override failed", description: errMsg(e), variant: "destructive" });
    }
  };

  const sinceLabel = state?.currentRegimeSince
    ? new Date(state.currentRegimeSince).toLocaleString([], { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    : "—";
  const lastClassifiedLabel = state?.lastClassifiedAt
    ? new Date(state.lastClassifiedAt).toLocaleString([], { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    : "—";

  // Inputs table rows (label, value, threshold, ok)
  type Row = { label: string; value: React.ReactNode; threshold: string; ok: boolean | null };
  const rows: Row[] = latest ? [
    { label: "SPY price", value: latest.spyPrice.toFixed(2), threshold: "—", ok: null },
    { label: "SPY 50-SMA", value: latest.spySma50.toFixed(2), threshold: "—", ok: null },
    { label: "SPY > 50-SMA", value: latest.spyAbove50 ? "yes" : "no", threshold: "yes → green", ok: latest.spyAbove50 },
    { label: "SPY > 200-SMA", value: latest.spyAbove200 ? "yes" : "no", threshold: "yes → green", ok: latest.spyAbove200 },
    { label: "SPY 50-SMA rising", value: latest.spySma50Rising ? "yes" : "no", threshold: "yes → green", ok: latest.spySma50Rising },
    { label: "QQQ price", value: latest.qqqPrice.toFixed(2), threshold: "—", ok: null },
    { label: "QQQ 50-SMA", value: latest.qqqSma50.toFixed(2), threshold: "—", ok: null },
    { label: "QQQ > 50-SMA", value: latest.qqqAbove50 ? "yes" : "no", threshold: "yes → green", ok: latest.qqqAbove50 },
    { label: "VIX (VIXY proxy)", value: latest.vixLevel.toFixed(2), threshold: "< 20 → green · > 25 → red", ok: latest.vixLevel < 20 ? true : latest.vixLevel > 25 ? false : null },
    { label: "VIX 5-day slope", value: latest.vixSlope5d.toFixed(3), threshold: "falling preferred", ok: latest.vixSlope5d <= 0 },
    { label: "Breadth proxy", value: `${latest.breadthProxyPct.toFixed(0)}%`, threshold: "≥ 55% → green · < 45% → red", ok: latest.breadthProxyPct >= 55 ? true : latest.breadthProxyPct < 45 ? false : null },
    { label: "RSP > 50-SMA", value: latest.rspAbove50Sma ? "yes" : "no", threshold: "yes preferred", ok: latest.rspAbove50Sma },
    { label: "Distribution days (25)", value: String(latest.distributionDays), threshold: "≤ 4 → ok · ≥ 6 → red", ok: latest.distributionDays <= 4 ? true : latest.distributionDays >= 6 ? false : null },
    { label: "Follow-through day", value: latest.followThroughDay ? "yes" : "no", threshold: "recent yes → green-favored", ok: latest.followThroughDay ? true : null },
  ] : [];

  let ddDates: string[] = [];
  try { ddDates = JSON.parse(latest?.distributionDayDates || "[]"); } catch { /* noop */ }

  return (
    <Panel title="Regime Engine" hint={state?.stale ? "Auto-classified · STALE" : "Auto-classified"}>
      <div className="space-y-3">
        <div className="flex items-center gap-3 flex-wrap">
          <div className="text-[10px] uppercase tracking-wider text-slate-gray">Auto-engine</div>
          <Chip tone={codeTone[effectiveCode]} data-testid="text-regime-effective">
            {effectiveCode.toUpperCase()}
          </Chip>
          <span
            data-testid="pill-regime-source"
            className={`inline-flex items-center px-1.5 py-0.5 border text-[9px] tracking-widest uppercase font-display rounded-sm ${
              source === "MANUAL"
                ? "border-signal-amber/40 bg-signal-amber/10 text-signal-amber"
                : "border-neon-blue/40 bg-neon-blue/10 text-neon-blue"
            }`}
          >
            {source}
          </span>
          {state?.stale && (
            <span className="inline-flex items-center px-1.5 py-0.5 border border-signal-amber/40 bg-signal-amber/10 text-signal-amber text-[9px] tracking-widest uppercase font-display rounded-sm">
              STALE
            </span>
          )}
          <div className="text-[11px] text-slate-gray font-mono">since {sinceLabel}</div>
          <button
            onClick={recompute}
            disabled={busy}
            data-testid="button-regime-recompute"
            className="ml-auto px-3 py-1.5 border border-neon-blue/60 bg-neon-blue/10 text-neon-blue text-[11px] uppercase tracking-wider rounded-sm hover:bg-neon-blue/20 disabled:opacity-50"
          >
            {busy ? "Recomputing…" : "Recompute now"}
          </button>
        </div>

        <div className="text-[11px] text-slate-gray font-mono">Last classified · {lastClassifiedLabel}</div>
        {state?.lastError && (
          <div className="text-[10px] text-signal-amber">Last fetch error · {state.lastError}</div>
        )}
        {state?.pendingRegime && state.pendingRegime !== state.currentRegime && (
          <div data-testid="text-pending-regime" className="text-[11px] text-slate-gray font-mono">
            → pending {state.pendingRegime.toUpperCase()} · {state.pendingConsecutiveCount}/2 closes confirmed
          </div>
        )}

        <div className="pt-2 border-t border-ink-line">
          <div className="text-[10px] uppercase tracking-wider text-slate-gray mb-2">Manual override</div>
          <div className="flex gap-2 flex-wrap">
            {(["green", "yellow", "red"] as const).map(r => {
              const active = state?.manualOverride && state.manualOverrideRegime === r;
              const ru = r.toUpperCase();
              return (
                <button
                  key={r}
                  data-testid={`button-regime-${r}`}
                  onClick={() => setOverride(true, r)}
                  className={`px-3 py-1.5 border text-[11px] uppercase tracking-wider font-display rounded-sm
                    ${active
                      ? r === "green" ? "border-signal-green bg-signal-green/15 text-signal-green"
                      : r === "yellow" ? "border-signal-amber bg-signal-amber/15 text-signal-amber"
                      : "border-signal-red bg-signal-red/15 text-signal-red"
                      : "border-ink-line text-slate-gray hover:text-soft-white"}`}
                >
                  {ru}
                </button>
              );
            })}
            <button
              onClick={() => setOverride(false)}
              disabled={!state?.manualOverride}
              data-testid="button-regime-auto"
              className="px-3 py-1.5 border border-neon-blue/60 bg-neon-blue/10 text-neon-blue text-[11px] uppercase tracking-wider rounded-sm hover:bg-neon-blue/20 disabled:opacity-40"
            >
              Disable override · use AUTO
            </button>
          </div>
          <p className="mt-2 text-[10px] text-slate-gray">
            Override is binding for new entries only. Open positions keep their original stops. The auto-engine continues classifying in the background.
          </p>
        </div>

        <div className="pt-2 border-t border-ink-line">
          <div className="text-[10px] uppercase tracking-wider text-slate-gray mb-2">Inputs · latest classification</div>
          {isLoading ? (
            <div className="text-[12px] text-slate-gray py-2">Loading…</div>
          ) : !latest ? (
            <div className="text-[12px] text-slate-gray py-2">No regime inputs yet. Try "Recompute now" to fetch from Yahoo.</div>
          ) : (
            <div className="overflow-x-auto">
              <table data-testid="table-regime-inputs" className="w-full text-[12px]">
                <thead>
                  <tr className="text-[10px] uppercase tracking-wider text-slate-gray">
                    <th className="text-left px-2 py-1.5 font-medium">Input</th>
                    <th className="text-right px-2 py-1.5 font-medium">Value</th>
                    <th className="text-left px-2 py-1.5 font-medium">Threshold</th>
                    <th className="text-center px-2 py-1.5 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(row => (
                    <tr key={row.label} className="border-t border-ink-line/60">
                      <td className="px-2 py-1.5">{row.label}</td>
                      <td className="px-2 py-1.5 text-right font-mono-num tabular-nums">{row.value}</td>
                      <td className="px-2 py-1.5 text-[10px] text-slate-gray uppercase tracking-wider">{row.threshold}</td>
                      <td className="px-2 py-1.5 text-center">
                        {row.ok === true ? <span className="text-signal-green">✓</span>
                          : row.ok === false ? <span className="text-signal-red">✗</span>
                          : <span className="text-slate-gray">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {ddDates.length > 0 && (
          <div className="pt-2 border-t border-ink-line">
            <div className="text-[10px] uppercase tracking-wider text-slate-gray mb-1.5">Distribution days · last 25 sessions</div>
            <div className="flex flex-wrap gap-1.5">
              {ddDates.map(d => (
                <span key={d} className="inline-flex items-center px-1.5 py-0.5 border border-signal-red/40 bg-signal-red/10 text-signal-red text-[10px] font-mono tabular-nums rounded-sm">
                  {d}
                </span>
              ))}
            </div>
          </div>
        )}

        <div className="pt-2 border-t border-ink-line text-[10px] text-slate-gray">
          VIX uses the VIXY ETF as a proxy (Finnhub free tier doesn’t cover ^VIX). Yahoo daily closes power SMAs, distribution days, follow-through, and breadth. Refresh: server start + 6:15 PM ET daily + every 15 min during US market hours.
        </div>

        <AlertChannelStatusCard />
      </div>
    </Panel>
  );
}

function AlertChannelStatusCard() {
  const { toast } = useToast();
  const [testing, setTesting] = useState(false);
  const statusQ = useQuery<{
    ok: boolean;
    telegramConfigured: boolean;
    emailConfigured: boolean;
    lastAlertSentAt?: string | null;
    lastError?: string | null;
    recentDispatchedAlerts?: Array<{
      timestamp: string;
      ticker: string;
      status: string;
      reason: string;
      dedupeKey?: string;
    }>;
  }>({
    queryKey: ["/api/alerts/status"],
    staleTime: 15_000,
  });

  const handleTestAlerts = async () => {
    setTesting(true);
    try {
      const res = await fetch("/api/alerts/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ticker: "SPY",
          entryPrice: 590.0,
          stopLoss: 584.0,
          livePrice: 590.25,
          shares: 2,
          allocated: 1180.0,
          dollarRisk: 12.0,
          equityRiskPct: 0.74,
          target1_5R: 599.0,
          profit1_5R: 18.0,
          target2_0R: 602.0,
          profit2_0R: 24.0,
        }),
      });
      const json = await res.json();
      void statusQ.refetch();
      const tgInfo = json.telegramSent
        ? `Sent (HTTP ${json.telegramStatus ?? 200})`
        : json.telegramError || "Skipped";
      const emInfo = json.emailSent
        ? `Sent (HTTP ${json.emailStatus ?? 200})`
        : json.emailError || "Skipped";
      toast({
        title: json.telegramSent || json.emailSent ? "Test Alert Dispatched" : "Test Alert Failed",
        description: `Telegram: ${tgInfo} · Email: ${emInfo}`,
        variant: !json.telegramSent && !json.emailSent ? "destructive" : "default",
      });
    } catch (e: any) {
      toast({ title: "Test Alert Error", description: e?.message || "Failed", variant: "destructive" });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="pt-3 border-t border-ink-line flex flex-col gap-2 font-mono text-xs">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-bold text-cyan-300 uppercase">Ready-to-Trade Alerts:</span>
          <span className={`inline-flex items-center gap-1.5 ${statusQ.data?.telegramConfigured ? "text-emerald-400" : "text-rose-400"}`}>
            <span className={`h-2 w-2 rounded-full ${statusQ.data?.telegramConfigured ? "bg-emerald-400" : "bg-rose-500"}`} />
            Telegram: {statusQ.data?.telegramConfigured ? "Connected" : "Missing ENV"}
          </span>
          <span className={`inline-flex items-center gap-1.5 ${statusQ.data?.emailConfigured ? "text-emerald-400" : "text-rose-400"}`}>
            <span className={`h-2 w-2 rounded-full ${statusQ.data?.emailConfigured ? "bg-emerald-400" : "bg-rose-500"}`} />
            Email: {statusQ.data?.emailConfigured ? "Connected" : "Missing ENV"}
          </span>
        </div>
        <button
          type="button"
          onClick={handleTestAlerts}
          disabled={testing}
          className="px-3 py-1.5 rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/50 text-cyan-300 font-bold uppercase cursor-pointer disabled:opacity-50"
          data-testid="button-test-telegram-email-alert"
        >
          {testing ? "Sending..." : "[ 🔔 Send Test Alert Now ]"}
        </button>
      </div>
      {(statusQ.data?.lastAlertSentAt || statusQ.data?.lastError) && (
        <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
          {statusQ.data?.lastAlertSentAt && (
            <span>Last Sent: {new Date(statusQ.data.lastAlertSentAt).toLocaleString()}</span>
          )}
          {statusQ.data?.lastError && (
            <span className="text-rose-300 truncate">Last Error: {statusQ.data.lastError}</span>
          )}
        </div>
      )}
      {Array.isArray(statusQ.data?.recentDispatchedAlerts) && statusQ.data.recentDispatchedAlerts.length > 0 && (
        <div className="pt-2 border-t border-slate-800 space-y-1.5">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            Last 10 Dispatched Alerts
          </div>
          <div className="space-y-1 max-h-44 overflow-y-auto">
            {statusQ.data.recentDispatchedAlerts.slice(0, 10).map((a, idx) => (
              <div
                key={`${a.timestamp}-${a.ticker}-${idx}`}
                className="flex items-center justify-between gap-2 text-[11px] font-mono bg-slate-900/70 border border-slate-800/80 rounded px-2 py-1"
              >
                <span className="text-slate-400 shrink-0">
                  {new Date(a.timestamp).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "2-digit", minute: "2-digit", second: "2-digit" })} CT
                </span>
                <span className="font-bold text-white shrink-0">{a.ticker}</span>
                <span
                  className={`px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 ${
                    a.status === "SENT" || a.status === "TEST_SENT"
                      ? "bg-emerald-500/20 text-emerald-300"
                      : a.status === "SKIPPED"
                      ? "bg-slate-800 text-slate-400"
                      : "bg-rose-500/20 text-rose-300"
                  }`}
                >
                  {a.status}
                </span>
                <span className="text-slate-400 truncate text-right">{a.reason}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
