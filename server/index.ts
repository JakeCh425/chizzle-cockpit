import "dotenv/config";
import "./fetchTimeout";
import express, { Response, NextFunction } from 'express';
import type { Request } from 'express';
import { registerRoutes } from "./routes";
import { initStorage, storage } from "./storage";
import { _updateRegimeCache } from "./regimeService";
import { startSMA20AlertEngine } from "./sma20Alerts";
import { startConfirmationDetector } from "./confirmationDetector";
import { startRegimeAlertEngine } from "./regimeAlerts";
import { serveStatic } from "./static";
import { createServer } from "node:http";
import { MarketEngine } from "./services/MarketEngine";

const app = express();
const httpServer = createServer(app);

process.on("unhandledRejection", (reason) => {
  console.error("[process] Unhandled Rejection:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("[process] Uncaught Exception:", err?.stack || err);
  if (err && typeof err === "object" && "code" in err && (err as any).code === "EADDRINUSE") {
    process.exit(1);
  }
});

// Fast health checks registered BEFORE heavy middleware and DB/API startup
app.get("/healthz", (_req, res) => {
  res.status(200).json({ ok: true, uptime: Math.round(process.uptime()) });
});

app.get("/health", (_req, res) => {
  res.status(200).json({
    ok: true,
    status: "ok",
    mode: process.env.LOW_CREDIT_MODE === "true" ? "low-credit" : "normal",
    schedulersDisabled: process.env.LOW_CREDIT_MODE === "true",
    testMode: process.env.VITE_TEST_MODE === "true",
    testModeRaw: process.env.VITE_TEST_MODE ?? null,
    uptime: Math.round(process.uptime()),
    now: new Date().toISOString(),
  });
});

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

// 400-safe JSON parser fallback for /api/trade-check — the Chizzle spec requires
// the evaluator to NEVER return 400. Any malformed JSON is coerced to an
// empty body so the route can respond with an Unknown result instead of 400.
app.use((err: any, req: any, res: any, next: any) => {
  if (err && err.type === "entity.parse.failed") {
    if (req.path === "/api/trade-check") {
      req.body = {};
      return next();
    }
  }
  return next(err);
});

// Health check endpoints are registered at top before middleware

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
      }

      log(logLine);
    }
  });

  next();
});

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function initDbWithBackoff(attempt = 1): Promise<void> {
  if (!process.env.DATABASE_URL) {
    console.warn("[boot] DATABASE_URL not set — skipping DB/regime warmup.");
    return;
  }
  try {
    await withTimeout(initStorage(), 10_000, "initStorage");
    const regState = await withTimeout(storage.getRegimeState(), 8_000, "getRegimeState");
    _updateRegimeCache(regState);
  } catch (err: any) {
    const delayMs = Math.min(30_000, 3_000 * attempt);
    console.warn(`[boot] DB/regime warmup attempt #${attempt} failed (${err?.message ?? err}); retrying in ${delayMs}ms`);
    const t = setTimeout(() => { void initDbWithBackoff(attempt + 1); }, delayMs);
    t.unref?.();
  }
}

const port = Number(process.env.PORT) || 10000;
httpServer.listen(port, "0.0.0.0", () => {
  log(`serving on port ${port} (${process.env.NODE_ENV || "development"})`);

  // Defer all non-essential startup work until after port binding succeeds
  void (async () => {
    void initDbWithBackoff(1);

    try {
      await registerRoutes(httpServer, app);
    } catch (err) {
      console.error("[boot] registerRoutes failed:", err);
    }

    if (process.env.LOW_CREDIT_MODE !== "true") {
      try { startSMA20AlertEngine(); } catch (e) { console.warn("[boot] sma20 engine failed:", e); }
      try { startConfirmationDetector(); } catch (e) { console.warn("[boot] confirmation detector failed:", e); }
      try { startRegimeAlertEngine(); } catch (e) { console.warn("[boot] regime alerts failed:", e); }
    }

    app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
      const status = err.status || err.statusCode || 500;
      const message = err.message || "Internal Server Error";

      console.error("Internal Server Error:", err);

      if (res.headersSent) {
        return next(err);
      }

      return res.status(status).json({ message });
    });

    try {
      if (process.env.NODE_ENV === "production") {
        serveStatic(app);
      } else {
        const { setupVite } = await import("./vite");
        await setupVite(httpServer, app);
      }
    } catch (err) {
      console.error("[boot] static/vite setup failed:", err);
    }

    try {
      MarketEngine.start(app, port);
    } catch (err) {
      console.warn("[boot] MarketEngine.start failed:", err);
    }
  })();
});

function gracefulShutdown(signal: string) {
  console.log(`[process] Received ${signal}, shutting down gracefully...`);
  try { MarketEngine.stop?.(); } catch {}
  httpServer.close(() => {
    console.log("[process] HTTP server closed.");
    process.exit(0);
  });
  const forceTimer = setTimeout(() => process.exit(0), 5_000);
  forceTimer.unref?.();
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
