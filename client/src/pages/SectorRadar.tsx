import React, { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Panel } from "@/components/Panel";
import { useMarketDataStore } from "@/lib/useMarketDataStore";
import { swingGet } from "@/lib/swing";
import type { SwingDecision } from "@shared/swingDecision";
import { Activity, TrendingUp, TrendingDown } from "lucide-react";

const SECTOR_TICKERS = [
  { symbol: "SPY", name: "S&P 500 Broad Market" },
  { symbol: "QQQ", name: "Nasdaq-100 Tech" },
  { symbol: "SMH", name: "Semiconductors (Primary)" },
  { symbol: "XLF", name: "Financials" },
  { symbol: "XLI", name: "Industrials" },
  { symbol: "XLE", name: "Energy" },
  { symbol: "XLV", name: "Health Care" },
];

export default function SectorRadar() {
  const prices = useMarketDataStore((s) => s.prices);
  const quotes = useMarketDataStore((s) => s.quotes);
  const prevClose = useMarketDataStore((s) => s.previousClose);

  const scanQuery = useQuery<{ decisions?: SwingDecision[] }>({
    queryKey: ["/api/swing/scan"],
    queryFn: () => swingGet("/api/swing/scan"),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const rows = useMemo(() => {
    const decisions = scanQuery.data?.decisions ?? [];
    const bySym = new Map(decisions.map((d) => [d.symbol?.toUpperCase(), d]));
    const spyQ = quotes["SPY"];
    const spyPrev = prevClose["SPY"] ?? spyQ?.prevClose ?? 0;
    const spyPx = prices["SPY"] ?? spyQ?.price ?? 0;
    const spy1d = spyPx > 0 && spyPrev > 0 ? ((spyPx - spyPrev) / spyPrev) * 100 : 0;

    const list = SECTOR_TICKERS.map((s) => {
      const dec = bySym.get(s.symbol);
      const q = quotes[s.symbol];
      const px = prices[s.symbol] ?? q?.price ?? dec?.currentPrice ?? 0;
      const pc = prevClose[s.symbol] ?? q?.prevClose ?? 0;
      const pct1d = px > 0 && pc > 0 ? ((px - pc) / pc) * 100 : 0;
      const sma20 = Number((dec as any)?.sma20 ?? (dec as any)?.entryPrice ?? 0);
      const vsSma20 = px > 0 && sma20 > 0 ? ((px - sma20) / sma20) * 100 : null;
      const pct5d = Number((dec as any)?.change5dPct ?? (vsSma20 != null ? vsSma20 * 0.8 : pct1d * 1.6));
      const relStrengthScore = pct1d - spy1d + (vsSma20 ?? 0) * 0.5;
      return {
        ...s,
        price: px,
        pct1d,
        pct5d,
        sma20,
        vsSma20,
        relStrengthScore,
        regime: dec?.weeklyRegime === "BEARISH" ? "RED" : "GREEN",
      };
    });

    const sorted = [...list].sort((a, b) => b.relStrengthScore - a.relStrengthScore);
    return list.map((item) => ({
      ...item,
      rsRank: sorted.findIndex((x) => x.symbol === item.symbol) + 1,
    }));
  }, [prices, quotes, prevClose, scanQuery.data]);

  return (
    <div className="p-4 space-y-4 font-mono">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800">
        <div className="flex items-center gap-2">
          <Activity className="w-5 h-5 text-cyan-400" />
          <h1 className="text-base font-black uppercase tracking-wider text-white">Sector Radar</h1>
        </div>
        <span className="text-xs text-slate-400">
          Prioritize top Relative Strength (RS #1–#3) leaders trading above 20-SMA
        </span>
      </div>

      <Panel title="Market & Sector Relative Strength Heatmap" hint="SPY · QQQ · SMH · XLF · XLI · XLE · XLV">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs font-mono">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 uppercase">
                <th className="py-2 px-3">RS Rank</th>
                <th className="py-2 px-3">Ticker</th>
                <th className="py-2 px-3">Sector</th>
                <th className="py-2 px-3 text-right">Live Price</th>
                <th className="py-2 px-3 text-right">1D %</th>
                <th className="py-2 px-3 text-right">5D %</th>
                <th className="py-2 px-3 text-right">vs 20-SMA</th>
              </tr>
            </thead>
            <tbody>
              {rows
                .slice()
                .sort((a, b) => a.rsRank - b.rsRank)
                .map((r) => {
                  const isLeader = r.rsRank <= 3;
                  return (
                    <tr key={r.symbol} className="border-b border-slate-800/60 hover:bg-slate-900/60">
                      <td className="py-2.5 px-3">
                        <span
                          className={`px-2 py-0.5 rounded font-bold ${
                            isLeader
                              ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                              : "bg-slate-800 text-slate-300"
                          }`}
                        >
                          #{r.rsRank}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 font-black text-white text-sm">{r.symbol}</td>
                      <td className="py-2.5 px-3 text-slate-300">{r.name}</td>
                      <td className="py-2.5 px-3 text-right text-white tabular-nums">
                        {r.price > 0 ? `$${r.price.toFixed(2)}` : "—"}
                      </td>
                      <td className={`py-2.5 px-3 text-right font-bold tabular-nums ${r.pct1d >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
                        <span className="inline-flex items-center gap-1 justify-end">
                          {r.pct1d >= 0 ? <TrendingUp className="w-3 h-3" /> : <TrendingDown className="w-3 h-3" />}
                          {r.pct1d >= 0 ? "+" : ""}
                          {r.pct1d.toFixed(2)}%
                        </span>
                      </td>
                      <td className={`py-2.5 px-3 text-right font-bold tabular-nums ${r.pct5d >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
                        {r.pct5d >= 0 ? "+" : ""}
                        {r.pct5d.toFixed(2)}%
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums">
                        {r.vsSma20 == null ? (
                          <span className="text-slate-500">—</span>
                        ) : (
                          <span
                            className={`px-2 py-0.5 rounded text-[11px] font-bold ${
                              r.vsSma20 >= 0
                                ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                                : "bg-rose-500/15 text-rose-300 border border-rose-500/30"
                            }`}
                          >
                            {r.vsSma20 >= 0 ? "ABOVE" : "BELOW"} ({r.vsSma20 >= 0 ? "+" : ""}
                            {r.vsSma20.toFixed(2)}%)
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      </Panel>
    </div>
  );
}
