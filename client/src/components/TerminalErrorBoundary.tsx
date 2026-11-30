import React, { Component, type ErrorInfo, type ReactNode } from "react";
import { RefreshCw, ShieldAlert } from "lucide-react";

export interface TerminalErrorBoundaryProps {
  children: ReactNode;
  moduleName?: string;
  fullPage?: boolean;
}

interface TerminalErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  countdown: number;
}

export class TerminalErrorBoundary extends Component<
  TerminalErrorBoundaryProps,
  TerminalErrorBoundaryState
> {
  private timerId: ReturnType<typeof setInterval> | null = null;

  public state: TerminalErrorBoundaryState = {
    hasError: false,
    error: null,
    countdown: 3,
  };

  public static getDerivedStateFromError(error: Error): Partial<TerminalErrorBoundaryState> {
    return { hasError: true, error, countdown: 3 };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error(
      `[TerminalErrorBoundary${this.props.moduleName ? `:${this.props.moduleName}` : ""}]`,
      error,
      errorInfo
    );
    this.startAutoRecoveryCountdown();
  }

  public componentWillUnmount() {
    this.clearCountdown();
  }

  private clearCountdown() {
    if (this.timerId) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  private startAutoRecoveryCountdown() {
    this.clearCountdown();
    this.timerId = setInterval(() => {
      this.setState((prev) => {
        if (!prev.hasError) {
          this.clearCountdown();
          return prev;
        }
        if (prev.countdown <= 1) {
          this.clearCountdown();
          return { hasError: false, error: null, countdown: 3 };
        }
        return { ...prev, countdown: prev.countdown - 1 };
      });
    }, 1000);
  }

  private handleResetCacheAndReload = () => {
    this.clearCountdown();
    if (typeof window !== "undefined") {
      try {
        const preserve = ["action-center-custom-watchlist", "ac-ticker-capital-map", "ac-ticker-risk-map", "chizzle-practice-trades-log"];
        const toDelete: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && !preserve.some((p) => k.includes(p))) toDelete.push(k);
        }
        toDelete.forEach((k) => localStorage.removeItem(k));
      } catch {}
      window.location.reload();
    }
  };

  private handleReload = () => {
    this.clearCountdown();
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  };

  private handleRetryNow = () => {
    this.clearCountdown();
    this.setState({ hasError: false, error: null, countdown: 3 });
  };

  public render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const containerClass = this.props.fullPage
      ? "min-h-screen w-full bg-[#0B1220] text-slate-100 flex items-center justify-center p-6"
      : "w-full rounded-xl bg-[#0B1220] border border-amber-500/40 text-slate-100 p-6 flex items-center justify-center";

    return (
      <div className={containerClass} data-testid="terminal-error-boundary">
        <div className="max-w-md w-full rounded-xl bg-[#0F172A] border border-slate-700/80 p-5 shadow-2xl font-mono space-y-4">
          <div className="flex items-center gap-2.5 text-amber-300">
            <ShieldAlert className="w-5 h-5 shrink-0" />
            <h2 className="text-sm font-black uppercase tracking-wider">
              [ ⚠️ Session Recovered — Reloading Live Desk ]
            </h2>
          </div>

          <p className="text-xs text-slate-400 leading-relaxed">
            {this.props.moduleName
              ? `${this.props.moduleName} encountered a transient state interruption.`
              : "A transient rendering interruption occurred."}{" "}
            Auto-recovering in{" "}
            <span className="text-emerald-400 font-bold tabular-nums">{this.state.countdown}s</span>.
          </p>

          {this.state.error?.message && (
            <div className="text-[11px] text-rose-300/90 bg-slate-950/80 border border-slate-800 rounded p-2 break-words">
              {this.state.error.message}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={this.handleResetCacheAndReload}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/60 text-amber-300 text-xs font-bold uppercase tracking-wider cursor-pointer"
              data-testid="button-reset-cache-reload"
            >
              <span>[ Reset Cache &amp; Reload ]</span>
            </button>

            <button
              type="button"
              onClick={this.handleReload}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/60 text-emerald-300 text-xs font-bold uppercase tracking-wider cursor-pointer"
              data-testid="button-reload-terminal"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>[ Reload Terminal ]</span>
            </button>

            <button
              type="button"
              onClick={this.handleRetryNow}
              className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-200 text-xs font-semibold uppercase tracking-wider cursor-pointer"
            >
              Retry Now
            </button>
          </div>
        </div>
      </div>
    );
  }
}

export default TerminalErrorBoundary;
