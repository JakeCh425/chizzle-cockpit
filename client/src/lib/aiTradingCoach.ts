// ============================================================================
//  AI Trading Coach — Post-Trade 5-Pillar Analyzer, Grader (A+..F), & Mistake Tracker
// ============================================================================

export type TraderGrade =
  | "A+"
  | "A"
  | "A-"
  | "B+"
  | "B"
  | "B-"
  | "C+"
  | "C"
  | "C-"
  | "D"
  | "F";

export interface CoachTradeInput {
  id: string;
  symbol: string;
  entryPrice: number;
  exitPrice?: number | null;
  stopLoss?: number | null;
  target1?: number | null;
  shares: number;
  accountEquity?: number;
  dollarRisk?: number | null;
  pnl?: number | null;
  rMultiple?: number | null;
  exitReason?: string | null;
  timeframe?: string | null;
  setupType?: string | null;
  marketRegime?: string | null;
  enteredDuringMarketHours?: boolean;
  extendedEntryPct?: number | null;
  emotionTag?: string | null;
  closedAt?: string | null;
  source?: "LIVE" | "PRACTICE" | "CUSTOM";
}

export interface CoachPillarScore {
  key: "entryQuality" | "exitQuality" | "positionSize" | "riskManagement" | "marketTiming";
  label: string;
  score: number; // 0..100
  summary: string;
}

export interface TradeCoachReport {
  tradeId: string;
  symbol: string;
  source: "LIVE" | "PRACTICE" | "CUSTOM";
  closedAt: string;
  overallScore: number;
  grade: TraderGrade;
  pillars: {
    entryQuality: CoachPillarScore;
    exitQuality: CoachPillarScore;
    positionSize: CoachPillarScore;
    riskManagement: CoachPillarScore;
    marketTiming: CoachPillarScore;
  };
  whatWentRight: string[];
  whatWentWrong: string[];
  oneLesson: string;
  oneImprovement: string;
  mistakes: string[];
  rMultiple: number | null;
  pnl: number | null;
}

export interface RecurringMistakeStat {
  mistake: string;
  count: number;
  pctOfTrades: number;
  avgRMultiple: number | null;
  severity: "high" | "medium" | "low";
}

function clampScore(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function scoreToTraderGrade(score: number): TraderGrade {
  if (score >= 97) return "A+";
  if (score >= 93) return "A";
  if (score >= 90) return "A-";
  if (score >= 87) return "B+";
  if (score >= 83) return "B";
  if (score >= 80) return "B-";
  if (score >= 77) return "C+";
  if (score >= 73) return "C";
  if (score >= 70) return "C-";
  if (score >= 60) return "D";
  return "F";
}

export function gradeToBadgeClass(grade: TraderGrade): string {
  if (grade.startsWith("A")) {
    return "bg-emerald-500/20 text-emerald-300 border-emerald-400/60";
  }
  if (grade.startsWith("B")) {
    return "bg-cyan-500/20 text-cyan-300 border-cyan-400/60";
  }
  if (grade.startsWith("C")) {
    return "bg-amber-500/20 text-amber-300 border-amber-400/60";
  }
  return "bg-rose-500/20 text-rose-300 border-rose-400/60";
}

export function analyzeTradeWithCoach(trade: CoachTradeInput): TradeCoachReport {
  const entry = Math.max(0.01, Number(trade.entryPrice) || 0);
  const stop = trade.stopLoss && trade.stopLoss > 0 ? Number(trade.stopLoss) : null;
  const target1 = trade.target1 && trade.target1 > 0 ? Number(trade.target1) : null;
  const exit = trade.exitPrice && trade.exitPrice > 0 ? Number(trade.exitPrice) : null;
  const shares = Math.max(0, Number(trade.shares) || 0);
  const equity = trade.accountEquity && trade.accountEquity > 0 ? Number(trade.accountEquity) : 1614.95;

  const riskPerShare = stop != null && stop < entry ? entry - stop : entry * 0.02;
  const plannedDollarRisk =
    trade.dollarRisk && trade.dollarRisk > 0 ? Number(trade.dollarRisk) : riskPerShare * shares;
  const plannedRiskPct = equity > 0 ? (plannedDollarRisk / equity) * 100 : 0;

  const pnl =
    trade.pnl != null
      ? Number(trade.pnl)
      : exit != null && shares > 0
      ? Number(((exit - entry) * shares).toFixed(2))
      : null;

  const rMultiple =
    trade.rMultiple != null
      ? Number(trade.rMultiple)
      : exit != null && riskPerShare > 0
      ? Number(((exit - entry) / riskPerShare).toFixed(2))
      : pnl != null && plannedDollarRisk > 0
      ? Number((pnl / plannedDollarRisk).toFixed(2))
      : null;

  const plannedRR =
    target1 != null && riskPerShare > 0 ? Number(((target1 - entry) / riskPerShare).toFixed(2)) : null;

  const whatWentRight: string[] = [];
  const whatWentWrong: string[] = [];
  const mistakes: string[] = [];

  // 1. Entry Quality
  let entryScore = 82;
  let entrySummary = "Clean structural entry aligned with setup plan.";
  const extPct = trade.extendedEntryPct ?? 0;
  if (extPct > 1.5) {
    entryScore -= 28;
    entrySummary = `Chased entry ${extPct.toFixed(1)}% above support.`;
    whatWentWrong.push(`Entered ${extPct.toFixed(1)}% extended above planned SMA support.`);
    mistakes.push("Chased Extended Entry");
  } else {
    whatWentRight.push("Entered near planned structural support without chasing.");
  }
  if (plannedRR != null && plannedRR < 1.49) {
    entryScore -= 20;
    entrySummary = `Planned R:R (${plannedRR.toFixed(2)}R) was below 1.5R minimum.`;
    whatWentWrong.push(`Accepted sub-1.5R reward-to-risk (${plannedRR.toFixed(2)}R).`);
    mistakes.push("Low R:R Setup (<1.5R)");
  } else if (plannedRR != null && plannedRR >= 1.5) {
    entryScore += 10;
    whatWentRight.push(`Setup offered asymmetric ${plannedRR.toFixed(2)}R reward-to-risk.`);
  }
  if (trade.emotionTag && ["fomo", "anxious"].includes(trade.emotionTag.toLowerCase())) {
    entryScore -= 15;
    whatWentWrong.push(`Logged emotional state (${trade.emotionTag}) at execution.`);
    mistakes.push("Emotional / FOMO Execution");
  }
  entryScore = clampScore(entryScore);

  // 2. Exit Quality
  let exitScore = 78;
  let exitSummary = "Exit followed bracket plan.";
  const reason = String(trade.exitReason ?? "").toUpperCase();
  if (rMultiple != null) {
    if (rMultiple >= 2.0) {
      exitScore = 96;
      exitSummary = `Captured +${rMultiple.toFixed(2)}R runner.`;
      whatWentRight.push(`Held for +${rMultiple.toFixed(2)}R core/runner target.`);
    } else if (rMultiple >= 1.45) {
      exitScore = 90;
      exitSummary = `Locked in +${rMultiple.toFixed(2)}R at target.`;
      whatWentRight.push(`Executed 1.5R profit-taking discipline (+${rMultiple.toFixed(2)}R).`);
    } else if (rMultiple > 0.1 && rMultiple < 1.0) {
      exitScore = 62;
      exitSummary = `Cut winner early at +${rMultiple.toFixed(2)}R before 1.5R.`;
      whatWentWrong.push(`Exited winning trade early at +${rMultiple.toFixed(2)}R before 1.5R target.`);
      mistakes.push("Cut Winner Early (<1.0R)");
    } else if (rMultiple <= 0.1 && rMultiple >= -1.08) {
      exitScore = reason === "STOP" ? 84 : 74;
      exitSummary =
        reason === "STOP"
          ? `Honored -1.0R stop cleanly (${rMultiple.toFixed(2)}R).`
          : `Closed near planned stop (${rMultiple.toFixed(2)}R).`;
      if (reason === "STOP") {
        whatWentRight.push("Accepted planned -1R stop loss without hesitation.");
      }
    } else if (rMultiple < -1.2) {
      exitScore = 30;
      exitSummary = `Loss exceeded -1R stop (${rMultiple.toFixed(2)}R).`;
      whatWentWrong.push(`Let loss exceed 1R stop (${rMultiple.toFixed(2)}R) — stop was widened or ignored.`);
      mistakes.push("Stop Loss Violated / Widened");
    }
  } else {
    exitSummary = "Trade still open or exit price not yet recorded.";
  }
  exitScore = clampScore(exitScore);

  // 3. Position Size
  let sizeScore = 88;
  let sizeSummary = `${shares} sh • ${plannedRiskPct.toFixed(2)}% account risk.`;
  if (shares <= 0) {
    sizeScore = 40;
    sizeSummary = "0 shares sized — risk cap or buying power exceeded.";
    whatWentWrong.push("Position sized to 0 shares due to risk/capital mismatch.");
    mistakes.push("Zero-Share Sizing Mismatch");
  } else if (plannedRiskPct > 3.05) {
    sizeScore = 32;
    sizeSummary = `Severely oversized (${plannedRiskPct.toFixed(2)}% > 3% max equity risk).`;
    whatWentWrong.push(`Oversized position risking ${plannedRiskPct.toFixed(2)}% of account equity.`);
    mistakes.push("Oversized Position (>2% Risk)");
  } else if (plannedRiskPct > 2.05) {
    sizeScore = 64;
    sizeSummary = `Elevated risk (${plannedRiskPct.toFixed(2)}% > 2% standard cap).`;
    whatWentWrong.push(`Risked ${plannedRiskPct.toFixed(2)}% equity (above 2% standard cap).`);
    mistakes.push("Oversized Position (>2% Risk)");
  } else {
    sizeScore = 94;
    whatWentRight.push(`Sized within strict ${plannedRiskPct.toFixed(2)}% account risk budget.`);
  }
  sizeScore = clampScore(sizeScore);

  // 4. Risk Management
  let riskScore = 86;
  let riskSummary = "Hard stop defined and respected.";
  if (stop == null || stop >= entry) {
    riskScore = 25;
    riskSummary = "Missing or invalid hard stop loss.";
    whatWentWrong.push("Entered trade without a valid protective stop below entry.");
    mistakes.push("Missing Hard Stop");
  } else if (rMultiple != null && rMultiple < -1.2) {
    riskScore = 35;
    riskSummary = `Actual loss (${rMultiple.toFixed(2)}R) breached planned -1R stop.`;
  } else {
    riskScore = 92;
    whatWentRight.push(`Defined hard stop at $${stop.toFixed(2)} before execution.`);
  }
  riskScore = clampScore(riskScore);

  // 5. Market Timing
  let timingScore = 84;
  let timingSummary = "Aligned with regular session & trend structure.";
  const regime = String(trade.marketRegime ?? "").toUpperCase();
  if (trade.enteredDuringMarketHours === false) {
    timingScore -= 25;
    timingSummary = "Executed outside Regular Trading Hours (illiquid spread risk).";
    whatWentWrong.push("Executed outside Regular Trading Hours.");
    mistakes.push("Off-Hours / Unfavorable Timing");
  }
  if (regime === "BEARISH" || regime === "STAND_DOWN") {
    timingScore -= 25;
    timingSummary = `Traded long against ${regime} macro regime.`;
    whatWentWrong.push(`Took long exposure during ${regime} macro regime.`);
    mistakes.push("Traded Against Macro Regime");
  } else if (regime === "BULLISH" || regime === "FAVORABLE" || regime === "GO") {
    timingScore += 10;
    whatWentRight.push("Aligned trade direction with favorable macro regime.");
  }
  timingScore = clampScore(timingScore);

  // Weighted Overall Score
  let overallScore = Math.round(
    entryScore * 0.22 +
      exitScore * 0.22 +
      sizeScore * 0.20 +
      riskScore * 0.22 +
      timingScore * 0.14
  );

  // Risk-discipline cap: violating stop or >3% risk caps maximum grade
  if (mistakes.includes("Stop Loss Violated / Widened") || mistakes.includes("Missing Hard Stop")) {
    overallScore = Math.min(overallScore, 74);
  }
  if (plannedRiskPct > 3.05) {
    overallScore = Math.min(overallScore, 76);
  }

  const grade = scoreToTraderGrade(overallScore);

  // Deduplicate bullets & ensure at least 1 item in right/wrong/lesson/improvement
  const uniqueRight = Array.from(new Set(whatWentRight));
  const uniqueWrong = Array.from(new Set(whatWentWrong));
  const uniqueMistakes = Array.from(new Set(mistakes));

  if (uniqueRight.length === 0) {
    uniqueRight.push("Logged trade data for post-session review and feedback.");
  }
  if (uniqueWrong.length === 0) {
    uniqueWrong.push("No major rule violations detected on this execution.");
  }

  let oneLesson = "Process consistency compounds faster than any single trade outcome.";
  let oneImprovement = "Keep pre-defining entry, -1R stop, and 1.5R/2.0R bracket orders before clicking buy.";

  if (uniqueMistakes.includes("Stop Loss Violated / Widened")) {
    oneLesson = "A widened stop turns a controlled -1R scratch into an account-damaging drawdown.";
    oneImprovement = "Attach a hard OCO stop order immediately on fill and never move it lower.";
  } else if (uniqueMistakes.includes("Missing Hard Stop")) {
    oneLesson = "Undefined downside risk makes position sizing meaningless.";
    oneImprovement = "Never submit an entry order without a valid structural stop below support.";
  } else if (uniqueMistakes.includes("Oversized Position (>2% Risk)")) {
    oneLesson = "Oversizing amplifies emotional decision-making during normal 1H pullbacks.";
    oneImprovement = "Lock sizing to 1%–2% max equity risk using Risk Cap mode before entry.";
  } else if (uniqueMistakes.includes("Chased Extended Entry")) {
    oneLesson = "Chasing extended candles compresses reward-to-risk and increases stop-out odds.";
    oneImprovement = "Use BUY LIMIT orders at the 10-SMA / 20-SMA zone and let price come to you.";
  } else if (uniqueMistakes.includes("Cut Winner Early (<1.0R)")) {
    oneLesson = "Cutting winners below 1R starves your expectancy even with a high win rate.";
    oneImprovement = "Leave your 1.5R scale-out target resting in Fidelity OCO until 1H structure breaks.";
  } else if (uniqueMistakes.includes("Low R:R Setup (<1.5R)")) {
    oneLesson = "Sub-1.5R setups require an unsustainable win rate to stay profitable.";
    oneImprovement = "Filter out any setup whose 1.5R target sits behind overhead resistance.";
  } else if (uniqueMistakes.includes("Traded Against Macro Regime") || uniqueMistakes.includes("Off-Hours / Unfavorable Timing")) {
    oneLesson = "Market timing and macro regime provide the tailwind behind 1H bounces.";
    oneImprovement = "Restrict live entries to Regular Trading Hours during FAVORABLE/SELECTIVE regimes.";
  } else if (rMultiple != null && rMultiple >= 1.5) {
    oneLesson = "Waiting for confirmation and respecting bracket targets produces repeatable A-grade expectancy.";
    oneImprovement = "Scale 50% at 1.5R, move stop to breakeven, and trail the remaining 20%–30% runner.";
  }

  return {
    tradeId: trade.id,
    symbol: trade.symbol.toUpperCase(),
    source: trade.source ?? "LIVE",
    closedAt: trade.closedAt || new Date().toISOString(),
    overallScore,
    grade,
    pillars: {
      entryQuality: { key: "entryQuality", label: "Entry Quality", score: entryScore, summary: entrySummary },
      exitQuality: { key: "exitQuality", label: "Exit Quality", score: exitScore, summary: exitSummary },
      positionSize: { key: "positionSize", label: "Position Size", score: sizeScore, summary: sizeSummary },
      riskManagement: { key: "riskManagement", label: "Risk Management", score: riskScore, summary: riskSummary },
      marketTiming: { key: "marketTiming", label: "Market Timing", score: timingScore, summary: timingSummary },
    },
    whatWentRight: uniqueRight,
    whatWentWrong: uniqueWrong,
    oneLesson,
    oneImprovement,
    mistakes: uniqueMistakes,
    rMultiple,
    pnl,
  };
}

export function aggregateRecurringMistakes(reports: TradeCoachReport[]): RecurringMistakeStat[] {
  if (reports.length === 0) return [];
  const map = new Map<string, { count: number; rSum: number; rCount: number }>();

  for (const r of reports) {
    for (const m of r.mistakes) {
      const curr = map.get(m) ?? { count: 0, rSum: 0, rCount: 0 };
      curr.count += 1;
      if (r.rMultiple != null && Number.isFinite(r.rMultiple)) {
        curr.rSum += r.rMultiple;
        curr.rCount += 1;
      }
      map.set(m, curr);
    }
  }

  const highSeveritySet = new Set([
    "Stop Loss Violated / Widened",
    "Missing Hard Stop",
    "Oversized Position (>2% Risk)",
  ]);

  return Array.from(map.entries())
    .map(([mistake, stats]) => ({
      mistake,
      count: stats.count,
      pctOfTrades: Number(((stats.count / reports.length) * 100).toFixed(1)),
      avgRMultiple: stats.rCount > 0 ? Number((stats.rSum / stats.rCount).toFixed(2)) : null,
      severity: (highSeveritySet.has(mistake) ? "high" : stats.count >= 2 ? "medium" : "low") as
        | "high"
        | "medium"
        | "low",
    }))
    .sort((a, b) => b.count - a.count || a.mistake.localeCompare(b.mistake));
}
