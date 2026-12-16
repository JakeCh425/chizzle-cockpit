import { createRoot } from "react-dom/client";
import App from "./App";
import GlobalErrorBoundary from "./components/GlobalErrorBoundary";
import "./index.css";

if (typeof window !== "undefined") {
  // Unregister any stale Service Workers so old cached shells never trap the browser on a dead build
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker
      .getRegistrations()
      .then((regs) => regs.forEach((r) => void r.unregister()))
      .catch(() => {});
  }

  // Auto-reload if Render deploys a new build while a tab is backgrounded and a lazy chunk is stale
  window.addEventListener("vite:preloadError", (e) => {
    e.preventDefault();
    window.location.reload();
  });

  // Catch and log async background rejections/errors cleanly so they never tear down workers or UI
  window.addEventListener("error", (event) => {
    console.warn("[GlobalErrorListener] Caught window error:", event.message || event.error);
  });

  window.addEventListener("unhandledrejection", (event) => {
    console.warn("[GlobalErrorListener] Caught unhandledrejection:", event.reason);
    event.preventDefault();
  });
}

// Apply persisted theme (light | medium | dark). Default = light.
function readTheme(): "light" | "medium" | "dark" {
  try {
    const v = localStorage.getItem("chizzle-theme");
    if (v === "light" || v === "medium" || v === "dark") return v;
  } catch {}
  return "light";
}
const theme = readTheme();
document.documentElement.setAttribute("data-theme", theme);
// Legacy: any code path still keying off .dark gets the dark palette only when dark mode is active.
if (theme === "dark") document.documentElement.classList.add("dark");

if (!window.location.hash) {
  window.location.hash = "#/";
}

createRoot(document.getElementById("root")!).render(
  <GlobalErrorBoundary>
    <App />
  </GlobalErrorBoundary>
);

// Empty-DOM Watchdog: if Chrome drops the renderer tree while idle, auto-reload instead of showing a blank screen
if (typeof window !== "undefined") {
  setInterval(() => {
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    const rootEl = document.getElementById("root");
    if (rootEl && rootEl.childElementCount === 0) {
      console.warn("[Watchdog] Empty #root detected while visible — reloading Live Desk.");
      window.location.reload();
    }
  }, 15_000);
}
