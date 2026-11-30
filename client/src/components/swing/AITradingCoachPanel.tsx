import React, { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { GraduationCap, AlertTriangle, CheckCircle2, XCircle, Lightbulb, ArrowUpRight, Plus } from "lucide-react";
import type { Trade } from "@shared/schema";
import { useSwingTrades } from "@/lib/swingTrades";
import { useAccountSnapshot } from "@/components/swing/FundingPanel";
import { usePersistentState } from "@/hooks/use-persistent-state";
import {
  analyzeTradeWithCoach,
  aggregateRecurringMistakes,
  gradeToBadgeClass,
  scoreToTraderGrade,
  type CoachTradeInput,
  type TradeCoachReport,
} from "@/lib/aiTradingCoach";

function scoreBarColor(score: number): string {
  if (score >= 85) return "bg-emerald-400";
  if (score >= 70) return "bg-cyan-400";
  if (score >= 55) return "bg-amber-400";
  return "bg-rose-500";
}

export function AITradingCoachPanel() {
  const acct = useAccountSnapshot();
  const { data: liveTrades } = useQuery<Trade[]>({ queryKey: ["/api/trades"] });
  const { data: swingTradesResp } = useSwingTrades();
  const [practiceTrades] = usePersistentState<any[]>("chizzle-practice-trades-log", []);
  const [customEvaluations, setCustomEvaluations] = usePersistentState<CoachTradeInput[]>(
    "chizzle-ai-coach-custom-trades",
    []
  );
  const [filterSource, setFilterSource] = useState<"ALL" | "LIVE" | "PRACTICE">("ALL");
  const [showAnalyzerForm, setShowAnalyzerForm] = useState(false);

  // Quick Post-Trade Analyzer Form State
  const [formSymbol, setFormSymbol] = useState("QQQ");
  const [formEntry, setFormEntry] = useState("510.00");
  const [formStop, setFormStop] = useState("502.00");
  const [formTarget, setFormTarget] = useState("522.00");
  const [formExit, setFormExit] = useState("522.00");
  const [formShares, setFormShares] = useState("3");

  const accountEquity = Number(acct?.equity) || 1614.95;

  const normalizedInputs = useMemo<CoachTradeInput[]>(() => {
    const out: CoachTradeInput[] = [];

    for (const t of liveTrades || []) {
      if (t.status !== "CLOSED" && t.exit == null) continue;
      out.push({
        id: `live-${t.id}`,
        symbol: t.ticker,
        entryPrice: Number(t.entry) || 0,
        exitPrice: t.exit != null ? Number(t.exit) : null,
        stopLoss: Number(t.stop) || null,
        target1: Number(t.t1) || null,
        shares: Number(t.shares) || 0,
        accountEquity,
        dollarRisk: Number(t.riskDollars) || null,
        rMultiple: t.rMultiple != null ? Number(t.rMultiple) : null,
        exitReason: t.exitReason,
        setupType: t.setup,
        marketRegime: t.regimeAtEntry,
        emotionTag: t.emotionTag,
        closedAt: t.closedAt || t.openedAt || "",
        source: "LIVE",
      });
    }

    for (const st of swingTradesResp?.trades || []) {
      if (st.status !== "CLOSED") continue;
      out.push({
        id: `swing-${st.id}`,
        symbol: st.symbol,
        entryPrice: st.entry,
        exitPrice: st.exitPrice,
        stopLoss: st.stop,
        target1: st.t1,
        shares: st.shares,
        accountEquity,
        dollarRisk: st.riskDollars,
        pnl: (st as any).pnl ?? null,
        rMultiple: st.rMultiple,
        exitReason: st.exitReason,
        setupType: st.setupType,
        timeframe: st.timeframe,
        closedAt: st.closedAt || st.armedAt,
        source: "PRACTICE",
      });
    }

    for (const pt of practiceTrades || []) {
      out.push({
        id: pt.id || `pt-${pt.symbol}-${pt.loggedAt}`,
        symbol: pt.symbol,
        entryPrice: Number(pt.entryPrice) || 0,
        exitPrice: pt.target1 ? Number(pt.target1) : null,
        stopLoss: pt.stopLoss ? Number(pt.stopLoss) : null,
        target1: pt.target1 ? Number(pt.target1) : null,
        shares: Number(pt.shares) || 1,
        accountEquity,
        dollarRisk: pt.dollarRisk != null ? Number(pt.dollarRisk) : null,
        pnl: pt.simulatedProfit != null ? Number(pt.simulatedProfit) : null,
        rMultiple: pt.rMultiple != null ? Number(pt.rMultiple) : 1.5,
        setupType: pt.setupType,
        timeframe: pt.timeframe,
        closedAt: pt.loggedAt,
        source: "PRACTICE",
      });
    }

    for (const ct of customEvaluations || []) {
      out.push(ct);
    }

    return out;
  }, [liveTrades, swingTradesResp?.trades, practiceTrades, customEvaluations, accountEquity]);

  const filteredInputs = useMemo(() => {
    if (filterSource === "ALL") return normalizedInputs;
    return normalizedInputs.filter((t) =>
      filterSource === "LIVE" ? t.source === "LIVE" : t.source !== "LIVE"
    );
  }, [normalizedInputs, filterSource]);

  const reports = useMemo<TradeCoachReport[]>(
    () =>
      filteredInputs
        .map((t) => analyzeTradeWithCoach(t))
        .sort((a, b) => b.closedAt.localeCompare(a.closedAt)),
    [filteredInputs]
  );

  const recurringMistakes = useMemo(() => aggregateRecurringMistakes(reports), [reports]);

  const summaryStats = useMemo(() => {
    if (reports.length === 0) return null;
    const avgScore = Math.round(reports.reduce((s, r) => s + r.overallScore, 0) / reports.length);
    const avgPillar = (key: keyof TradeCoachReport["pillars"]) =>
      Math.round(reports.reduce((s, r) => s + r.pillars[key].score, 0) / reports.length);
    return {
      avgScore,
      avgGrade: scoreToTraderGrade(avgScore),
      pillars: [
        { label: "Entry Quality", score: avgPillar("entryQuality") },
        { label: "Exit Quality", score: avgPillar("exitQuality") },
        { label: "Position Size", score: avgPillar("positionSize") },
        { label: "Risk Management", score: avgPillar("riskManagement") },
        { label: "Market Timing", score: avgPillar("marketTiming") },
      ],
    };
  }, [reports]);

  const handleAnalyzeCustomTrade = (e: React.FormEvent) => {
    e.preventDefault();
    const sym = formSymbol.trim().toUpperCase() || "SPY";
    const entry = Number(formEntry) || 100;
    const stop = Number(formStop) || 98;
    const t1 = Number(formTarget) || 103;
    const exit = Number(formExit) || 103;
    const shares = Math.max(1, Number(formShares) || 1);
    const nextTrade: CoachTradeInput = {
      id: `custom-${Date.now()}-${sym}`,
      symbol: sym,
      entryPrice: entry,
      stopLoss: stop,
      target1: t1,
      exitPrice: exit,
      shares,
      accountEquity,
      closedAt: new Date().toISOString(),
      source: "CUSTOM",
    };
    setCustomEvaluations((prev) => [nextTrade, ...(prev || [])]);
    setShowAnalyzerForm(false);
  };

  return (
    <div className="space-y-4 font-mono" data-testid="ai-trading-coach-panel">
      {/* Top Bar: Filter + Analyze Trade Button */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-[#0B111E] p-3.5">
        <div className="flex items-center gap-2.5">
          <GraduationCap className="w-5 h-5 text-cyan-300" />
          <div>
            <h2 className="text-sm font-black uppercase tracking-wider text-white">
              AI Trading Coach — 5-Pillar Trade Grader
            </h2>
            <p className="text-[11px] text-slate-400">
              Evaluates Entry, Exit, Size, Risk &amp; Timing · Assigns Grade (A+–F) · Tracks Recurring Mistakes
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-700 bg-slate-950 p-0.5 text-[11px]">
            {(["ALL", "LIVE", "PRACTICE"] as const).map((src) => (
              <button
                key={src}
                type="button"
                onClick={() => setFilterSource(src)}
                className={`px-2.5 py-1 rounded font-bold cursor-pointer ${
                  filterSource === src ? "bg-cyan-500/20 text-cyan-300" : "text-slate-400 hover:text-white"
                }`}
              >
                {src}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setShowAnalyzerForm((prev) => !prev)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/50 text-emerald-300 text-xs font-bold uppercase cursor-pointer"
            data-testid="button-coach-analyze-custom"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Analyze Trade</span>
          </button>
        </div>
      </div>

      {/* Custom Post-Trade Evaluation Form */}
      {showAnalyzerForm && (
        <form
          onSubmit={handleAnalyzeCustomTrade}
          className="rounded-xl border border-cyan-500/40 bg-[#0D1424] p-4 grid grid-cols-2 sm:grid-cols-6 gap-3 items-end text-xs"
        >
          <div>
            <label className="block text-[10px] text-slate-400 uppercase mb-1">Ticker</label>
            <input
              value={formSymbol}
              onChange={(e) => setFormSymbol(e.target.value)}
              className="w-full rounded bg-slate-950 border border-slate-700 px-2 py-1.5 text-white font-bold uppercase"
            />
          </div>
          <div>
            <label className="block text-[10px] text-slate-400 uppercase mb-1">Entry $</label>
            <input
              value={formEntry}
              onChange={(e) => setFormEntry(e.target.value)}
              className="w-full rounded bg-slate-950 border border-slate-700 px-2 py-1.5 text-white tabular-nums"
            />
          </div>
          <div>
            <label className="block text-[10px] text-slate-400 uppercase mb-1">Stop $</label>
            <input
              value={formStop}
              onChange={(e) => setFormStop(e.target.value)}
              className="w-full rounded bg-slate-950 border border-slate-700 px-2 py-1.5 text-white tabular-nums"
            />
          </div>
          <div>
            <label className="block text-[10px] text-slate-400 uppercase mb-1">Target 1.5R $</label>
            <input
              value={formTarget}
              onChange={(e) => setFormTarget(e.target.value)}
              className="w-full rounded bg-slate-950 border border-slate-700 px-2 py-1.5 text-white tabular-nums"
            />
          </div>
          <div>
            <label className="block text-[10px] text-slate-400 uppercase mb-1">Exit $</label>
            <input
              value={formExit}
              onChange={(e) => setFormExit(e.target.value)}
              className="w-full rounded bg-slate-950 border border-slate-700 px-2 py-1.5 text-white tabular-nums"
            />
          </div>
          <div className="flex gap-2">
            <div className="w-16">
              <label className="block text-[10px] text-slate-400 uppercase mb-1">Shares</label>
              <input
                value={formShares}
                onChange={(e) => setFormShares(e.target.value)}
                className="w-full rounded bg-slate-950 border border-slate-700 px-2 py-1.5 text-white tabular-nums"
              />
            </div>
            <button
              type="submit"
              className="flex-1 h-[34px] mt-auto rounded bg-emerald-400 hover:bg-emerald-300 text-slate-950 font-black uppercase cursor-pointer"
            >
              Grade
            </button>
          </div>
        </form>
      )}

      {/* Overall Performance & Recurring Mistakes Tracker */}
      {summaryStats && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="lg:col-span-2 rounded-xl border border-slate-800 bg-[#0B111E] p-4 flex flex-col gap-3">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-300">
                5-Pillar Execution Averages ({reports.length} Trades)
              </span>
              <span
                className={`px-3 py-1 rounded-lg border text-sm font-black ${gradeToBadgeClass(
                  summaryStats.avgGrade
                )}`}
              >
                Avg Grade: {summaryStats.avgGrade} ({summaryStats.avgScore}/100)
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-5 gap-2.5">
              {summaryStats.pillars.map((p) => (
                <div key={p.label} className="rounded-lg bg-slate-900/80 border border-slate-800 p-2.5">
                  <div className="text-[10px] text-slate-400 uppercase truncate">{p.label}</div>
                  <div className="text-lg font-black text-white tabular-nums">{p.score}</div>
                  <div className="mt-1.5 h-1.5 w-full rounded bg-slate-800 overflow-hidden">
                    <div
                      className={`h-full ${scoreBarColor(p.score)}`}
                      style={{ width: `${p.score}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div
            className="rounded-xl border border-slate-800 bg-[#0B111E] p-4 flex flex-col gap-2.5"
            data-testid="recurring-mistakes-tracker"
          >
            <div className="flex items-center gap-2 border-b border-slate-800 pb-2">
              <AlertTriangle className="w-4 h-4 text-amber-400" />
              <span className="text-xs font-bold uppercase tracking-wider text-amber-300">
                Recurring Mistakes
              </span>
            </div>
            {recurringMistakes.length === 0 ? (
              <div className="text-xs text-emerald-400 py-2">
                No recurring mistakes detected across graded trades.
              </div>
            ) : (
              <div className="space-y-2">
                {recurringMistakes.slice(0, 5).map((m) => (
                  <div
                    key={m.mistake}
                    className="flex items-center justify-between gap-2 text-xs rounded-lg bg-slate-900/70 border border-slate-800 px-2.5 py-1.5"
                  >
                    <span className="text-slate-200 truncate">{m.mistake}</span>
                    <span className="shrink-0 text-[11px] font-bold text-amber-300 tabular-nums">
                      {m.count}x ({m.pctOfTrades}%)
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Per-Trade Coach Report Cards */}
      {reports.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-800 bg-[#0B111E]/70 p-8 text-center text-xs text-slate-400">
          No closed or practice trades logged yet. Close a trade or click{" "}
          <strong className="text-emerald-300">Analyze Trade</strong> above to receive a 5-pillar
          Trader Grade (A+–F).
        </div>
      ) : (
        <div className="space-y-3">
          {reports.map((rep) => (
            <div
              key={rep.tradeId}
              className="rounded-xl border border-slate-800 bg-[#0B111E] p-4 flex flex-col gap-3"
              data-testid={`coach-report-${rep.symbol}`}
            >
              {/* Report Header */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
                <div className="flex items-center gap-2.5">
                  <span className="text-lg font-black text-white">{rep.symbol}</span>
                  <span className="text-[10px] px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-300">
                    {rep.source}
                  </span>
                  {rep.rMultiple != null && (
                    <span
                      className={`text-xs font-bold tabular-nums ${
                        rep.rMultiple >= 0 ? "text-emerald-400" : "text-rose-400"
                      }`}
                    >
                      {rep.rMultiple >= 0 ? "+" : ""}
                      {rep.rMultiple.toFixed(2)}R
                    </span>
                  )}
                  {rep.pnl != null && (
                    <span
                      className={`text-xs font-bold tabular-nums ${
                        rep.pnl >= 0 ? "text-emerald-300" : "text-rose-300"
                      }`}
                    >
                      ({rep.pnl >= 0 ? "+" : ""}${rep.pnl.toFixed(2)})
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-[11px] text-slate-500">
                    {new Date(rep.closedAt).toLocaleDateString()}
                  </span>
                  <span
                    className={`px-3 py-1 rounded-lg border text-sm font-black ${gradeToBadgeClass(
                      rep.grade
                    )}`}
                    data-testid={`coach-grade-${rep.symbol}`}
                  >
                    Grade: {rep.grade} ({rep.overallScore})
                  </span>
                </div>
              </div>

              {/* 5 Pillars */}
              <div className="grid grid-cols-1 sm:grid-cols-5 gap-2 text-xs">
                {Object.values(rep.pillars).map((p) => (
                  <div
                    key={p.key}
                    className="rounded-lg bg-slate-900/80 border border-slate-800 p-2 flex flex-col gap-1"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] text-slate-400 uppercase">{p.label}</span>
                      <span className="font-bold text-white tabular-nums">{p.score}</span>
                    </div>
                    <div className="h-1 w-full rounded bg-slate-800 overflow-hidden">
                      <div
                        className={`h-full ${scoreBarColor(p.score)}`}
                        style={{ width: `${p.score}%` }}
                      />
                    </div>
                    <span className="text-[10px] text-slate-400 leading-snug">{p.summary}</span>
                  </div>
                ))}
              </div>

              {/* What Went Right / Wrong */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                <div className="rounded-lg bg-emerald-950/20 border border-emerald-500/30 p-3 space-y-1">
                  <div className="flex items-center gap-1.5 font-bold text-emerald-300 uppercase text-[11px]">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>What Went Right</span>
                  </div>
                  {rep.whatWentRight.map((item, idx) => (
                    <div key={idx} className="text-slate-200">
                      • {item}
                    </div>
                  ))}
                </div>

                <div className="rounded-lg bg-rose-950/20 border border-rose-500/30 p-3 space-y-1">
                  <div className="flex items-center gap-1.5 font-bold text-rose-300 uppercase text-[11px]">
                    <XCircle className="w-3.5 h-3.5" />
                    <span>What Went Wrong</span>
                  </div>
                  {rep.whatWentWrong.map((item, idx) => (
                    <div key={idx} className="text-slate-200">
                      • {item}
                    </div>
                  ))}
                </div>
              </div>

              {/* One Lesson & One Improvement */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                <div className="rounded-lg bg-cyan-950/20 border border-cyan-500/30 p-2.5 flex items-start gap-2">
                  <Lightbulb className="w-4 h-4 text-cyan-300 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold text-cyan-300 uppercase text-[10px] block">
                      One Lesson
                    </span>
                    <span className="text-slate-200">{rep.oneLesson}</span>
                  </div>
                </div>

                <div className="rounded-lg bg-amber-950/20 border border-amber-500/30 p-2.5 flex items-start gap-2">
                  <ArrowUpRight className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold text-amber-300 uppercase text-[10px] block">
                      One Improvement
                    </span>
                    <span className="text-slate-200">{rep.oneImprovement}</span>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
