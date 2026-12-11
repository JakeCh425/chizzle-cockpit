import React, { Component, type ErrorInfo, type ReactNode } from "react";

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
        style={{
          minHeight: "100vh",
          width: "100%",
          backgroundColor: "#06080F",
          color: "#F1F5F9",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "24px",
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          boxSizing: "border-box",
        }}
        data-testid="global-error-boundary"
      >
        <div
          style={{
            maxWidth: "520px",
            width: "100%",
            borderRadius: "12px",
            backgroundColor: "#0B111E",
            border: "1px solid rgba(244, 63, 94, 0.5)",
            padding: "24px",
            boxShadow: "0 20px 50px rgba(0,0,0,0.6)",
          }}
        >
          <h1
            style={{
              margin: "0 0 12px 0",
              fontSize: "14px",
              fontWeight: 900,
              textTransform: "uppercase",
              letterSpacing: "0.08em",
              color: "#FB7185",
            }}
          >
            [ ↻ Recovering Live Desk ]
          </h1>

          <div
            style={{
              borderRadius: "8px",
              backgroundColor: "#020617",
              border: "1px solid #1E293B",
              padding: "12px",
              fontSize: "12px",
              color: "#FDA4AF",
              wordBreak: "break-word",
              marginBottom: "12px",
            }}
          >
            {this.state.error?.message || "Unknown runtime error"}
          </div>

          {this.state.componentStack && (
            <pre
              style={{
                maxHeight: "128px",
                overflow: "auto",
                borderRadius: "8px",
                backgroundColor: "rgba(2, 6, 23, 0.8)",
                border: "1px solid #1E293B",
                padding: "10px",
                fontSize: "10px",
                color: "#94A3B8",
                whiteSpace: "pre-wrap",
                margin: "0 0 14px 0",
              }}
            >
              {this.state.componentStack.trim()}
            </pre>
          )}

          <div style={{ display: "flex", flexWrap: "wrap", gap: "10px", paddingTop: "4px" }}>
            <button
              type="button"
              onClick={this.handleReload}
              style={{
                padding: "8px 14px",
                borderRadius: "8px",
                backgroundColor: "rgba(16, 185, 129, 0.2)",
                border: "1px solid rgba(52, 211, 153, 0.6)",
                color: "#6EE7B7",
                fontSize: "12px",
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: "0.05em",
                cursor: "pointer",
              }}
              data-testid="button-global-reload"
            >
              [ ↻ Restore Live Desk ]
            </button>

            <button
              type="button"
              onClick={this.handleResetCacheAndReload}
              style={{
                padding: "8px 14px",
                borderRadius: "8px",
                backgroundColor: "rgba(245, 158, 11, 0.2)",
                border: "1px solid rgba(251, 191, 36, 0.6)",
                color: "#FCD34D",
                fontSize: "12px",
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: "0.05em",
                cursor: "pointer",
              }}
              data-testid="button-global-reset-cache"
            >
              [ 🧹 Reset Cache &amp; Reload ]
            </button>
          </div>
        </div>
      </div>
    );
  }
}

export default GlobalErrorBoundary;
