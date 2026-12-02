import React, { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Panel } from "@/components/Panel";
import { swingGet } from "@/lib/swing";
import type { SwingDecision } from "@shared/swingDecision";
import { Calendar, AlertTriangle, ShieldCheck } from "lucide-react";

const ETF_SKIP = new Set(["SPY", "QQQ", "SMH", "XLF", "XLI", "XLE", "XLV", "IWM", "DIA"]);

const UPCOMING_MACRO_DATES = [
  { event: "FOMC Rate Decision & Press Conference", cadence: "Every ~6 Weeks (Wed 1:00 PM CT)", impact: "HIGH", note: "Avoid new entries 24h prior unless already in profit" },
  { event: "US CPI Inflation Print", cadence: "Monthly (7:30 AM CT)", impact: "HIGH", note: "Wait for 9:00 AM CT opening dust to settle" },
  { event: "US Nonfarm Payrolls (NFP)", cadence: "1st Friday of Month (7:30 AM CT)", impact: "HIGH", note: "Expect morning gap volatility" },
  { event: "Core PCE Price Index", cadence: "Monthly (7:30 AM CT)", impact: "MEDIUM", note: "Fed's preferred inflation gauge" },
  { event: "Monthly Options Expiration (OpEx)", cadence: "3rd Friday of Month", impact: "MEDIUM", note: "Pinning & afternoon gamma flows" },
];

export default function Catalysts() {
  const scanQuery = useQuery<{ decisions?: SwingDecision[] }>({
    queryKey: ["/api/swing/scan"],
    queryFn: () => swingGet("/api/swing/scan"),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const stockCatalysts = useMemo(() => {
    const decisions = scanQuery.data?.decisions ?? [];
    return decisions
      .filter((d) => d.symbol && !ETF_SKIP.has(d.symbol.toUpperCase()))
      .map((d) => {
        const anyD = d as unknown as {
          earningsWithin48h?: boolean;
          hoursToEarnings?: number | null;
          nextEarningsDate?: string | null;
        };
        const locked48h =
          Boolean(anyD.earningsWithin48h) ||
          (anyD.hoursToEarnings != null && Number(anyD.hoursToEarnings) <= 48);
        return {
          symbol: d.symbol,
          nextEarningsDate: anyD.nextEarningsDate ?? "No print in next 72h",
          hoursToEarnings: anyD.hoursToEarnings ?? null,
          locked48h,
        };
      });
  }, [scanQuery.data]);

  return (
    <div className="p-4 space-y-4 font-mono">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800">
        <div className="flex items-center gap-2">
          <Calendar className="w-5 h-5 text-amber-400" />
          <h1 className="text-base font-black uppercase tracking-wider text-white">Catalysts &amp; Macro Calendar</h1>
        </div>
        <span className="text-xs text-slate-400">
          Auto-locks any stock with earnings inside 48 hours
        </span>
      </div>

      <Panel title="Watchlist Earnings Guard (48-Hour Auto-Lock)" hint="Non-ETF single stocks">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs font-mono">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 uppercase">
                <th className="py-2 px-3">Ticker</th>
                <th className="py-2 px-3">Next Earnings Window</th>
                <th className="py-2 px-3">Guard Status</th>
              </tr>
            </thead>
            <tbody>
              {stockCatalysts.length === 0 ? (
                <tr>
                  <td colSpan={3} className="py-4 px-3 text-slate-400">
                    No single-stock watchlist items loaded yet.
                  </td>
                </tr>
              ) : (
                stockCatalysts.map((item) => (
                  <tr key={item.symbol} className="border-b border-slate-800/60 hover:bg-slate-900/60">
                    <td className="py-2.5 px-3 font-black text-white text-sm">{item.symbol}</td>
                    <td className="py-2.5 px-3 text-slate-300">
                      {item.nextEarningsDate}
                      {item.hoursToEarnings != null ? ` (${Math.round(item.hoursToEarnings)}h)` : ""}
                    </td>
                    <td className="py-2.5 px-3">
                      {item.locked48h ? (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded bg-rose-500/20 border border-rose-500/50 text-rose-300 font-bold">
                          <AlertTriangle className="w-3.5 h-3.5" />
                          EARNINGS IN &lt;48H — AUTO-LOCKED
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 font-bold">
                          <ShieldCheck className="w-3.5 h-3.5" />
                          CLEAR (&gt;48H)
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel title="Key US Macro Event Risk" hint="FOMC · CPI · NFP · PCE · OpEx">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {UPCOMING_MACRO_DATES.map((m) => (
            <div key={m.event} className="p-3 rounded-lg bg-slate-900/70 border border-slate-800 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold text-white text-xs">{m.event}</span>
                <span
                  className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                    m.impact === "HIGH"
                      ? "bg-rose-500/20 text-rose-300 border border-rose-500/40"
                      : "bg-amber-500/20 text-amber-300 border border-amber-500/40"
                  }`}
                >
                  {m.impact} IMPACT
                </span>
              </div>
              <div className="text-[11px] text-cyan-300">{m.cadence}</div>
              <div className="text-[11px] text-slate-400">{m.note}</div>
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
}
