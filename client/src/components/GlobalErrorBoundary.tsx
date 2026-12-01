import React, { Component, type ErrorInfo, type ReactNode } from "react";
import { RefreshCw, ShieldAlert, Trash2 } from "lucide-react";

export interface GlobalErrorBoundaryProps {
  children: ReactNode;
}

interface GlobalErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  componentStack: string;
}

export class GlobalErrorBoundary extends Component<
  GlobalErrorBoundaryProps,
  GlobalErrorBoundaryState
> {
  private autoRecoverTimer: ReturnType<typeof setTimeout> | null = null;

  public state: GlobalErrorBoundaryState = {
    hasError: false,
    error: null,
    componentStack: "",
  };

  public static getDerivedStateFromError(error: Error): Partial<GlobalErrorBoundaryState> {
    return { hasError: true, error };
  }

  public componentWillUnmount() {
    if (this.autoRecoverTimer) {
      clearTimeout(this.autoRecoverTimer);
      this.autoRecoverTimer = null;
    }
  }

  public componentDidCatch(error: Error, info: ErrorInfo) {
    const componentStack = info?.componentStack || "";
    this.setState({ componentStack });
    try {
      if (typeof window !== "undefined" && typeof localStorage !== "undefined") {
        localStorage.setItem(
          "chizzle_last_crash",
          JSON.stringify({
            message: error?.message || String(error),
            stack: error?.stack || "",
            componentStack,
            timestamp: new Date().toISOString(),
          })
        );
      }
    } catch {}
    console.error("[GlobalErrorBoundary] Caught root exception:", error, info);

    // Self-healing auto-recovery: attempt clean remount after 2.5s (reload if it recurs immediately)
    if (this.autoRecoverTimer) clearTimeout(this.autoRecoverTimer);
    const lastRecoverAt = Number(sessionStorage.getItem("chizzle_last_auto_recover") || 0);
    const now = Date.now();
    this.autoRecoverTimer = setTimeout(() => {
      this.autoRecoverTimer = null;
      if (now - lastRecoverAt < 10_000) {
        if (typeof window !== "undefined") window.location.reload();
        return;
      }
      try { sessionStorage.setItem("chizzle_last_auto_recover", String(now)); } catch {}
      this.setState({ hasError: false, error: null, componentStack: "" });
    }, 2500);
  }

  private handleReload = () => {
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  };

  private handleResetCacheAndReload = () => {
    if (typeof window !== "undefined") {
      try {
        const preserve = [
          "action-center-custom-watchlist",
          "ac-ticker-capital-map",
          "ac-ticker-risk-map",
          "chizzle-practice-trades-log",
          "chizzle-daily-prep-history-v1",
        ];
        const toDelete: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && !preserve.some((p) => k.includes(p))) {
            toDelete.push(k);
          }
        }
        toDelete.forEach((k) => localStorage.removeItem(k));
      } catch {}
      window.location.reload();
    }
  };

  public render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        className="min-h-screen w-full bg-[#060913] text-slate-200 flex items-center justify-center p-6 font-mono"
        data-testid="global-error-boundary"
      >
        <div className="max-w-lg w-full rounded-xl bg-[#0B111E] border border-rose-500/50 p-6 shadow-2xl space-y-4">
          <div className="flex items-center gap-2.5 text-rose-400">
            <ShieldAlert className="w-5 h-5 shrink-0" />
            <h1 className="text-sm font-black uppercase tracking-wider">
              [ ↻ Recovering Live Desk... ]
            </h1>
          </div>

          <div className="rounded-lg bg-slate-950 border border-slate-800 p-3 text-xs text-rose-300 break-words">
            {this.state.error?.message || "Unknown runtime error"}
          </div>

          {this.state.componentStack && (
            <pre className="max-h-32 overflow-auto rounded-lg bg-slate-950/80 border border-slate-800 p-2.5 text-[10px] text-slate-400 whitespace-pre-wrap">
              {this.state.componentStack.trim()}
            </pre>
          )}

          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={this.handleReload}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/60 text-emerald-300 text-xs font-bold uppercase tracking-wider cursor-pointer"
              data-testid="button-global-reload"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>[ ↻ Reload Live Desk ]</span>
            </button>

            <button
              type="button"
              onClick={this.handleResetCacheAndReload}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/60 text-amber-300 text-xs font-bold uppercase tracking-wider cursor-pointer"
              data-testid="button-global-reset-cache"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>[ 🧹 Reset Cache &amp; Reload ]</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
}

export default GlobalErrorBoundary;
