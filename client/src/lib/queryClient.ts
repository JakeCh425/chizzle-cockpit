import { QueryClient, QueryFunction } from "@tanstack/react-query";

const API_BASE = "__PORT_5000__".startsWith("__") ? "" : "__PORT_5000__";

let rateLimitCircuitUntil = 0;

export function isRateLimitCircuitOpen(): boolean {
  return Date.now() < rateLimitCircuitUntil;
}

export function tripRateLimitCircuit(ms = 30_000): void {
  rateLimitCircuitUntil = Date.now() + ms;
}

async function throwIfResNotOk(res: Response) {
  if (!res.ok) {
    if (res.status === 429 || res.status === 503) {
      tripRateLimitCircuit(30_000);
    }
    const text = (await res.text().catch(() => "")) || res.statusText;
    throw new Error(`${res.status}: ${text}`);
  }
}

async function parseJsonSafe<T>(res: Response): Promise<T> {
  const contentType = res.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new Error(`Expected JSON response, received ${contentType || "unknown"} (HTTP ${res.status})`);
  }
  return (await res.json()) as T;
}

/**
 * Strict JSON Guard for background polls & wake-up fetches:
 * Verifies res.ok AND content-type: application/json before calling res.json().
 * Returns null silently on HTML error pages (502/503), network drops, or timeouts.
 */
export async function safeFetchJson<T = any>(
  url: string,
  options?: RequestInit & { timeoutMs?: number }
): Promise<T | null> {
  if (isRateLimitCircuitOpen()) return null;
  const { timeoutMs = 8000, signal, ...fetchOpts } = options || {};
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", () => controller.abort(), { once: true });
  }

  try {
    const fullUrl = url.startsWith("http") ? url : `${API_BASE}${url}`;
    const res = await fetch(fullUrl, { ...fetchOpts, signal: controller.signal });
    if (res.status === 429 || res.status === 503) {
      tripRateLimitCircuit(30_000);
      return null;
    }
    if (!res.ok) return null;
    const ct = res.headers.get("content-type") || "";
    if (!ct.toLowerCase().includes("application/json")) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
  signal?: AbortSignal,
  timeoutMs: number = 10000,
): Promise<Response> {
  if (isRateLimitCircuitOpen()) {
    throw new Error("429: Rate limit circuit breaker active (paused 30s)");
  }
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
  }

  try {
    const res = await fetch(`${API_BASE}${url}`, {
      method,
      headers: data ? { "Content-Type": "application/json" } : {},
      body: data ? JSON.stringify(data) : undefined,
      signal: controller.signal,
    });

    await throwIfResNotOk(res);
    return res;
  } catch (err: any) {
    if (controller.signal.aborted || err?.name === "AbortError") {
      throw new Error(`Request timed out after ${timeoutMs}ms. Please check your connection and try again.`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey }) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort(new Error("Request timed out after 8000ms"));
    }, 8000);
    try {
      const res = await fetch(`${API_BASE}${queryKey.join("/")}`, {
        signal: controller.signal,
      });

      if (unauthorizedBehavior === "returnNull" && res.status === 401) {
        return null;
      }

      await throwIfResNotOk(res);
      return await parseJsonSafe<any>(res);
    } finally {
      clearTimeout(timeoutId);
    }
  };

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),
      refetchInterval: false,
      refetchOnWindowFocus: false,
      staleTime: Infinity,
      retry: false,
    },
    mutations: {
      retry: false,
    },
  },
});
