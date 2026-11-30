import React, { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Brain, Check, Flame, ShieldAlert, Wind, X } from "lucide-react";
import { useOptionalGlobalState } from "@/lib/globalState";
import { useAccountSnapshot } from "@/components/swing/FundingPanel";
import { usePersistentState } from "@/hooks/use-persistent-state";

const PRO_TRADER_RULES = [
  "A 1R stop loss is a normal business expense, not a mistake.",
  "Missing a trade is always better than chasing a bad entry.",
  "Wait for the 1H candle to close green—never buy a falling knife.",
  "Grade your process, not your profit. Consistency compounds the account.",
  "Never widen a stop loss once your Fidelity OCO bracket is live.",
  "Trade the market you have, not the market you wish you had.",
  "Position sizing protects your mental capital more than any indicator.",
  "If a setup runs past the max-chase price, let it go—another one is forming.",
  "High-probability swings start at rising 10-EMA / 20-SMA support, not mid-air.",
  "Your only job before entry is verifying regime, support, and 1.5R room.",
  "Scale 50% at 1.5R and move stop to breakeven to turn winners into stress-free runners.",
  "Never hold a new swing entry through an earnings coin flip within 48 hours.",
  "Stand-down and red-regime days are for Practice Drills, not forcing live capital.",
  "Boredom trades are the #1 silent leak in prop-style accounts.",
  "One A+ setup per day beats five C- setups every single month.",
  "Respect the 4.0% max portfolio heat cap—manage open risk before adding.",
  "When focus is 1/5 or 2/5, capital preservation is the winning trade.",
  "Pre-commit to your exit plan before clicking Buy Limit.",
  "Process streaks build confidence; random outcomes do not.",
  "Close the day with an honest 2-minute reflection so tomorrow starts sharper.",
] as const;

export interface DailyPrepDayRecord {
  dateKey: string;
  mindsetScore: number | null;
  playbookChecks: {
    regimeChecked: boolean;
    riskCapChecked: boolean;
    topSetupsChecked: boolean;
    alertsChecked: boolean;
    commit1H: boolean;
  };
  eodChecks: {
    waited1H: boolean;
    respectedRiskOco: boolean;
    noChasing: boolean;
    managedRunners: boolean;
  };
  sessionSummary: string;
  updatedAt: string;
}

const DEFAULT_DAY_RECORD = (dateKey: string): DailyPrepDayRecord => ({
  dateKey,
  mindsetScore: null,
  playbookChecks: {
    regimeChecked: false,
    riskCapChecked: false,
    topSetupsChecked: false,
    alertsChecked: false,
    commit1H: false,
  },
  eodChecks: {
    waited1H: false,
    respectedRiskOco: false,
    noChasing: false,
    managedRunners: false,
  },
  sessionSummary: "",
  updatedAt: new Date().toISOString(),
});

/**
 * Returns the active trading day key (`YYYY-MM-DD` in America/Chicago),
 * resetting at 6:00 AM CT each morning.
 */
export function getActivePrepDateKey(now: Date = new Date()): string {
  const ctStr = now.toLocaleString("en-US", { timeZone: "America/Chicago" });
  const ct = new Date(ctStr);
  if (ct.getHours() < 6) {
    ct.setDate(ct.getDate() - 1);
  }
  const yyyy = ct.getFullYear();
  const mm = String(ct.getMonth() + 1).padStart(2, "0");
  const dd = String(ct.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function computeDisciplineStreak(history: Record<string, DailyPrepDayRecord>, todayKey: string): number {
  let streak = 0;
  const cursor = new Date(`${todayKey}T12:00:00`);
  for (let i = 0; i < 90; i++) {
    const yyyy = cursor.getFullYear();
    const mm = String(cursor.getMonth() + 1).padStart(2, "0");
    const dd = String(cursor.getDate()).padStart(2, "0");
    const key = `${yyyy}-${mm}-${dd}`;
    const rec = history[key];
    const pbCount = rec
      ? Object.values(rec.playbookChecks).filter(Boolean).length
      : 0;
    const eodCount = rec
      ? Object.values(rec.eodChecks).filter(Boolean).length
      : 0;
    const isComplete = Boolean(rec && pbCount === 5 && (eodCount > 0 || rec.mindsetScore != null));
    if (isComplete) {
      streak++;
      cursor.setDate(cursor.getDate() - 1);
      // Skip Sat/Sun when walking backwards
      while (cursor.getDay() === 0 || cursor.getDay() === 6) {
        cursor.setDate(cursor.getDate() - 1);
      }
    } else if (i === 0) {
      // Today not finished yet — check yesterday's streak
      cursor.setDate(cursor.getDate() - 1);
      while (cursor.getDay() === 0 || cursor.getDay() === 6) {
        cursor.setDate(cursor.getDate() - 1);
      }
    } else {
      break;
    }
  }
  return streak;
}

export function DailyPrepHeaderPill() {
  const [open, setOpen] = useState(false);
  const [dateKey, setDateKey] = useState(() => getActivePrepDateKey());
  const [history, setHistory] = usePersistentState<Record<string, DailyPrepDayRecord>>(
    "chizzle-daily-prep-history-v1",
    {}
  );

  // Auto-reset at 6:00 AM CT if tab remains open overnight
  useEffect(() => {
    const t = setInterval(() => {
      const next = getActivePrepDateKey();
      if (next !== dateKey) setDateKey(next);
    }, 60_000);
    return () => clearInterval(t);
  }, [dateKey]);

  const today = history[dateKey] ?? DEFAULT_DAY_RECORD(dateKey);
  const completedCount = Object.values(today.playbookChecks).filter(Boolean).length;
  const isPrepDone = completedCount === 5;
  const streak = useMemo(() => computeDisciplineStreak(history, dateKey), [history, dateKey]);

  const updateToday = (updater: (prev: DailyPrepDayRecord) => DailyPrepDayRecord) => {
    setHistory((prev) => {
      const safePrev = prev || {};
      const curr = safePrev[dateKey] ?? DEFAULT_DAY_RECORD(dateKey);
      return {
        ...safePrev,
        [dateKey]: { ...updater(curr), updatedAt: new Date().toISOString() },
      };
    });
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-testid="button-daily-prep-pill"
        className={`flex items-center gap-1.5 text-xs font-mono font-bold px-2.5 py-1 rounded-lg border cursor-pointer transition-colors ${
          isPrepDone
            ? "border-emerald-400/60 bg-emerald-500/15 text-emerald-300"
            : "border-amber-400/50 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25"
        }`}
      >
        <span>
          {isPrepDone
            ? `[ ✓ Prep Done • Streak: ${streak}d ]`
            : `[ 🧠 Daily Prep: ${completedCount}/5 ]`}
        </span>
      </button>

      {open && (
        <DailyPrepMindsetDrawer
          dateKey={dateKey}
          record={today}
          streak={streak}
          onUpdate={updateToday}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function DailyPrepMindsetDrawer({
  dateKey,
  record,
  streak,
  onUpdate,
  onClose,
}: {
  dateKey: string;
  record: DailyPrepDayRecord;
  streak: number;
  onUpdate: (updater: (prev: DailyPrepDayRecord) => DailyPrepDayRecord) => void;
  onClose: () => void;
}) {
  const [activeTab, setActiveTab] = useState<"mindset" | "playbook" | "eod">("mindset");
  const [breathingActive, setBreathingActive] = useState(false);
  const [breathingSecs, setBreathingSecs] = useState(60);

  const global = useOptionalGlobalState();
  const acct = useAccountSnapshot();
  const equity = Number(acct?.equity) || 1614.95;
  const maxRisk1Pct = +(equity * 0.01).toFixed(2);

  const { data: regimeData } = useQuery<{
    effective?: { code: "green" | "yellow" | "red"; source?: string };
  }>({ queryKey: ["/api/regime"], staleTime: 60_000 });

  const { data: alertStatus } = useQuery<{
    ok: boolean;
    telegramConfigured: boolean;
    emailConfigured: boolean;
  }>({ queryKey: ["/api/alerts/status"], staleTime: 30_000 });

  const { data: scanData } = useQuery<{ rows?: Array<{ decision: any }> }>({
    queryKey: ["/api/swing/scan?selection=DEFAULT_PLUS_CUSTOM"],
    staleTime: 30_000,
  });

  useEffect(() => {
    if (!breathingActive) return;
    const t = setInterval(() => {
      setBreathingSecs((prev) => {
        if (prev <= 1) {
          setBreathingActive(false);
          return 60;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [breathingActive]);

  const breathingPhase = useMemo(() => {
    const elapsed = 60 - breathingSecs;
    const step = Math.floor((elapsed % 16) / 4);
    if (step === 0) return "Inhale (4s)";
    if (step === 1) return "Hold (4s)";
    if (step === 2) return "Exhale (4s)";
    return "Hold (4s)";
  }, [breathingSecs]);

  const dailyRule = useMemo(() => {
    const dayNum = Math.floor(Date.parse(dateKey) / 86_400_000) || 0;
    return PRO_TRADER_RULES[Math.abs(dayNum) % PRO_TRADER_RULES.length];
  }, [dateKey]);

  const regimeCode = (regimeData?.effective?.code ?? "yellow").toUpperCase();
  const regimeGuidance =
    regimeCode === "GREEN"
      ? "GREEN Regime: Trend tailwind — standard 1%–2% risk on confirmed 1H bounces."
      : regimeCode === "RED"
      ? "RED Regime: Capital protection — Practice Drills or strict 1% risk only."
      : "YELLOW Regime: Selective setups only — strict 1% risk and tight support levels.";

  const top3Setups = useMemo(() => {
    const rows = Array.isArray(scanData?.rows) ? scanData!.rows : [];
    return rows
      .map((r) => r.decision)
      .filter((d) => d && d.symbol && d.setupStatus !== "READY_TO_TRADE" && (d.entryPrice ?? 0) > 0 && (d.currentPrice ?? 0) > 0)
      .map((d) => ({
        symbol: d.symbol,
        distPct: Math.abs(((d.currentPrice - d.entryPrice) / d.entryPrice) * 100),
        testedLine: String(d.testedLine || "20_SMA").replace("_", "-").toUpperCase(),
        earningsWithin48h: Boolean(d.earningsWithin48h || (d.hoursToEarnings != null && Number(d.hoursToEarnings) <= 48)),
      }))
      .sort((a, b) => a.distPct - b.distPct)
      .slice(0, 3);
  }, [scanData]);

  const eodChecksCount = Object.values(record.eodChecks).filter(Boolean).length;
  const playbookCount = Object.values(record.playbookChecks).filter(Boolean).length;
  const disciplineScore = Math.round(
    ((playbookCount / 5) * 50) +
      ((eodChecksCount / 4) * 40) +
      (record.mindsetScore != null ? 10 : 0)
  );

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-sm"
      onClick={onClose}
      data-testid="daily-prep-drawer"
    >
      <div
        className="w-full max-w-xl h-full overflow-y-auto bg-[#0B1220] border-l border-slate-700/80 p-5 text-slate-100 font-mono flex flex-col gap-4 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-800 pb-3">
          <div>
            <div className="flex items-center gap-2">
              <Brain className="w-5 h-5 text-cyan-300" />
              <h2 className="text-sm font-black uppercase tracking-wider text-white">
                Daily Prep &amp; Mindset
              </h2>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/15 border border-amber-400/40 text-amber-300 text-[11px] font-bold">
                <Flame className="w-3 h-3" /> Streak: {streak}d
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Session {dateKey} · Resets 6:00 AM CT · Discipline Score: {disciplineScore}%
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-white cursor-pointer"
            aria-label="Close Daily Prep Drawer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 3 Tabs */}
        <div className="grid grid-cols-3 gap-1.5 bg-slate-950 p-1 rounded-xl border border-slate-800 text-xs">
          {([
            { id: "mindset", label: "1. Mindset Check" },
            { id: "playbook", label: `2. Playbook (${playbookCount}/5)` },
            { id: "eod", label: "3. End-of-Day Grade" },
          ] as const).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id)}
              className={`py-2 px-2 rounded-lg font-bold transition-colors cursor-pointer ${
                activeTab === t.id
                  ? "bg-cyan-500/20 text-cyan-300 border border-cyan-500/40"
                  : "text-slate-400 hover:text-white"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* TAB 1: MINDSET CHECK */}
        {activeTab === "mindset" && (
          <div className="space-y-4">
            {/* Box Breathing Reset */}
            <div className="rounded-xl border border-slate-800 bg-[#0F172A] p-4 flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-cyan-300 uppercase">
                  60-Second Reset (4-4-4-4 Box Breathing)
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (breathingActive) {
                      setBreathingActive(false);
                      setBreathingSecs(60);
                    } else {
                      setBreathingSecs(60);
                      setBreathingActive(true);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/50 text-cyan-200 text-xs font-bold cursor-pointer"
                >
                  <Wind className="w-3.5 h-3.5" />
                  <span>{breathingActive ? "Stop Reset" : "[ 🌬️ 60s Box-Breathing Reset ]"}</span>
                </button>
              </div>
              {breathingActive && (
                <div className="flex items-center justify-center py-3">
                  <div className="w-28 h-28 rounded-full border-4 border-cyan-400/70 bg-cyan-500/10 flex flex-col items-center justify-center animate-pulse">
                    <span className="text-lg font-black text-white tabular-nums">{breathingSecs}s</span>
                    <span className="text-[11px] text-cyan-300 font-bold">{breathingPhase}</span>
                  </div>
                </div>
              )}
            </div>

            {/* Honest State Score */}
            <div className="rounded-xl border border-slate-800 bg-[#0F172A] p-4 space-y-3">
              <div className="text-xs font-bold text-white uppercase">
                Honest Mental State Score (1 = Foggy/Stressed → 5 = Calm &amp; Sharp)
              </div>
              <div className="grid grid-cols-5 gap-2">
                {[
                  { score: 1, label: "1 · Foggy" },
                  { score: 2, label: "2 · Low" },
                  { score: 3, label: "3 · Okay" },
                  { score: 4, label: "4 · Focused" },
                  { score: 5, label: "5 · Sharp" },
                ].map((opt) => (
                  <button
                    key={opt.score}
                    type="button"
                    onClick={() =>
                      onUpdate((prev) => ({ ...prev, mindsetScore: opt.score }))
                    }
                    className={`py-2 px-1 rounded-lg border text-[11px] font-bold cursor-pointer transition-colors ${
                      record.mindsetScore === opt.score
                        ? "bg-emerald-500/20 border-emerald-400 text-emerald-300"
                        : "bg-slate-950 border-slate-800 text-slate-400 hover:text-white"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {record.mindsetScore != null && record.mindsetScore <= 2 && (
                <div className="rounded-lg border border-amber-400/50 bg-amber-500/15 p-3 text-xs text-amber-200 space-y-2">
                  <div className="flex items-start gap-2">
                    <ShieldAlert className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                    <span>
                      Low focus detected. Pros protect capital on off days — switch to Practice Mode or cap risk at 1% today.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => global?.setIsPracticeMode?.(true)}
                    className="px-3 py-1.5 rounded bg-amber-400 text-slate-950 font-black uppercase text-[11px] cursor-pointer"
                  >
                    [ Switch to Practice Mode ]
                  </button>
                </div>
              )}
            </div>

            {/* Daily Pro-Trader Rule */}
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/20 p-4 space-y-1.5">
              <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-400">
                Daily Pro-Trader Rule
              </div>
              <p className="text-sm font-semibold text-white leading-relaxed">“{dailyRule}”</p>
            </div>
          </div>
        )}

        {/* TAB 2: TODAY'S PLAYBOOK */}
        {activeTab === "playbook" && (
          <div className="space-y-2.5 text-xs">
            {/* 1. Market Regime */}
            <label className="flex items-start gap-3 rounded-xl border border-slate-800 bg-[#0F172A] p-3 cursor-pointer">
              <input
                type="checkbox"
                checked={record.playbookChecks.regimeChecked}
                onChange={(e) =>
                  onUpdate((p) => ({
                    ...p,
                    playbookChecks: { ...p.playbookChecks, regimeChecked: e.target.checked },
                  }))
                }
                className="mt-1 accent-emerald-400"
              />
              <div className="space-y-1">
                <div className="flex items-center gap-2 font-bold text-white">
                  <span>1. Check Market Regime:</span>
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] ${
                      regimeCode === "GREEN"
                        ? "bg-emerald-500/20 text-emerald-300"
                        : regimeCode === "RED"
                        ? "bg-rose-500/20 text-rose-300"
                        : "bg-amber-500/20 text-amber-300"
                    }`}
                  >
                    {regimeCode}
                  </span>
                </div>
                <p className="text-[11px] text-slate-400">{regimeGuidance}</p>
              </div>
            </label>

            {/* 2. Dollar Risk Cap */}
            <label className="flex items-start gap-3 rounded-xl border border-slate-800 bg-[#0F172A] p-3 cursor-pointer">
              <input
                type="checkbox"
                checked={record.playbookChecks.riskCapChecked}
                onChange={(e) =>
                  onUpdate((p) => ({
                    ...p,
                    playbookChecks: { ...p.playbookChecks, riskCapChecked: e.target.checked },
                  }))
                }
                className="mt-1 accent-emerald-400"
              />
              <div className="space-y-1">
                <div className="font-bold text-white">2. Confirm Dollar Risk Cap</div>
                <p className="text-[11px] text-cyan-300 tabular-nums">
                  1.0% = ${maxRisk1Pct.toFixed(2)} max risk per trade (Equity: ${equity.toFixed(2)})
                </p>
              </div>
            </label>

            {/* 3. Top 3 Closest Setups */}
            <label className="flex items-start gap-3 rounded-xl border border-slate-800 bg-[#0F172A] p-3 cursor-pointer">
              <input
                type="checkbox"
                checked={record.playbookChecks.topSetupsChecked}
                onChange={(e) =>
                  onUpdate((p) => ({
                    ...p,
                    playbookChecks: { ...p.playbookChecks, topSetupsChecked: e.target.checked },
                  }))
                }
                className="mt-1 accent-emerald-400"
              />
              <div className="space-y-1.5 flex-1">
                <div className="font-bold text-white">3. Check Top 3 Closest Setups</div>
                {top3Setups.length === 0 ? (
                  <p className="text-[11px] text-slate-400">No pending setups loaded yet.</p>
                ) : (
                  <div className="space-y-1">
                    {top3Setups.map((s) => (
                      <div key={s.symbol} className="flex items-center justify-between text-[11px] bg-slate-950/70 px-2 py-1 rounded border border-slate-800">
                        <span className="font-bold text-white">
                          {s.symbol} <span className="text-slate-400 font-normal">({s.testedLine})</span>
                        </span>
                        <div className="flex items-center gap-2">
                          {s.earningsWithin48h && (
                            <span className="text-rose-400 font-bold">⚠️ Earnings &lt;48h</span>
                          )}
                          <span className="text-cyan-300 tabular-nums">{s.distPct.toFixed(2)}% away</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </label>

            {/* 4. Verify Alerts & Broker Readiness */}
            <label className="flex items-start gap-3 rounded-xl border border-slate-800 bg-[#0F172A] p-3 cursor-pointer">
              <input
                type="checkbox"
                checked={record.playbookChecks.alertsChecked}
                onChange={(e) =>
                  onUpdate((p) => ({
                    ...p,
                    playbookChecks: { ...p.playbookChecks, alertsChecked: e.target.checked },
                  }))
                }
                className="mt-1 accent-emerald-400"
              />
              <div className="space-y-1">
                <div className="font-bold text-white">4. Verify Alerts &amp; Broker Readiness</div>
                <div className="flex items-center gap-3 text-[11px]">
                  <span className={alertStatus?.telegramConfigured ? "text-emerald-400" : "text-rose-400"}>
                    ● Telegram: {alertStatus?.telegramConfigured ? "Connected" : "Missing ENV"}
                  </span>
                  <span className={alertStatus?.emailConfigured ? "text-emerald-400" : "text-rose-400"}>
                    ● Email: {alertStatus?.emailConfigured ? "Connected" : "Missing ENV"}
                  </span>
                </div>
              </div>
            </label>

            {/* 5. Pre-Commit to the 1H Rule */}
            <label className="flex items-start gap-3 rounded-xl border border-emerald-500/30 bg-emerald-950/15 p-3 cursor-pointer">
              <input
                type="checkbox"
                checked={record.playbookChecks.commit1H}
                onChange={(e) =>
                  onUpdate((p) => ({
                    ...p,
                    playbookChecks: { ...p.playbookChecks, commit1H: e.target.checked },
                  }))
                }
                className="mt-1 accent-emerald-400"
              />
              <div className="space-y-1">
                <div className="font-bold text-emerald-300">5. Pre-Commit to the 1H Rule</div>
                <p className="text-[11px] text-slate-300">
                  I will only enter confirmed 1H green closes inside the max-chase zone and immediately set my Fidelity OCO bracket.
                </p>
              </div>
            </label>
          </div>
        )}

        {/* TAB 3: END-OF-DAY BEHAVIOR REFLECTION */}
        {activeTab === "eod" && (
          <div className="space-y-4 text-xs">
            <div className="rounded-xl border border-slate-800 bg-[#0F172A] p-4 space-y-2.5">
              <div className="font-bold text-white uppercase text-[11px] pb-1 border-b border-slate-800">
                Behavior Scorecards (Rule Compliance)
              </div>
              {([
                { key: "waited1H", label: "Waited for 1H candle confirmation (no early guessing)" },
                { key: "respectedRiskOco", label: "Respected max risk % and used Fidelity OCO" },
                { key: "noChasing", label: "Did not chase extended tickers" },
                { key: "managedRunners", label: "Managed open runners / moved stops to breakeven at 1.5R" },
              ] as const).map((item) => (
                <label key={item.key} className="flex items-center gap-2.5 cursor-pointer text-slate-200">
                  <input
                    type="checkbox"
                    checked={record.eodChecks[item.key]}
                    onChange={(e) =>
                      onUpdate((p) => ({
                        ...p,
                        eodChecks: { ...p.eodChecks, [item.key]: e.target.checked },
                      }))
                    }
                    className="accent-emerald-400"
                  />
                  <span>{item.label}</span>
                </label>
              ))}
            </div>

            <div className="rounded-xl border border-slate-800 bg-[#0F172A] p-4 space-y-2">
              <label className="block font-bold text-white uppercase text-[11px]">
                One-Sentence Session Summary
              </label>
              <input
                type="text"
                value={record.sessionSummary}
                onChange={(e) =>
                  onUpdate((p) => ({ ...p, sessionSummary: e.target.value }))
                }
                placeholder="e.g., Followed my plan and skipped a choppy open"
                className="w-full rounded-lg bg-slate-950 border border-slate-700 focus:border-cyan-400 px-3 py-2 text-xs text-white outline-none"
              />
            </div>

            <div className="rounded-xl border border-emerald-500/40 bg-emerald-950/20 p-4 flex items-center justify-between">
              <div>
                <div className="text-[10px] text-emerald-300 uppercase font-bold">
                  Daily Discipline Score
                </div>
                <div className="text-2xl font-black text-white tabular-nums">{disciplineScore}%</div>
              </div>
              <div className="text-right">
                <div className="text-[10px] text-amber-300 uppercase font-bold">Discipline Streak</div>
                <div className="text-xl font-black text-amber-300 tabular-nums flex items-center gap-1 justify-end">
                  <Flame className="w-5 h-5" /> {streak} Days
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="mt-auto pt-3 border-t border-slate-800 flex items-center justify-between text-[11px] text-slate-400">
          <span>Saved automatically per trading day (CT)</span>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 font-bold cursor-pointer"
          >
            <Check className="w-3.5 h-3.5" /> Done
          </button>
        </div>
      </div>
    </div>
  );
}
