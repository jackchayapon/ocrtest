import {APIError} from "./api";

/** Backoff for initialization reads. Covers a sleeping/cold-starting backend (Railway wakes the
 * service on the first request; the proxy can fail or the app can answer 5xx meanwhile). */
export const INIT_RETRY_DELAYS_MS = [800, 1600, 3200, 6000, 8000];

/** A failure worth retrying: no response at all (network/CORS on a proxy error page), 5xx, 429. */
export function transient(error: unknown): boolean {
  if (error instanceof APIError) return error.status >= 500 || error.status === 429;
  return !(error instanceof DOMException && error.name === "AbortError");
}

/**
 * Run an idempotent GET until it succeeds, a non-transient error occurs, the delays are exhausted
 * or `isActive()` turns false (component unmounted / superseded). `onRetry` reports the attempt so
 * the UI can stay in its loading state instead of flashing an error.
 */
export async function readWithRetry<T>(load: () => Promise<T>, isActive: () => boolean,
  onRetry?: (attempt: number) => void, delays: number[] = INIT_RETRY_DELAYS_MS): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await load();
    } catch (error) {
      if (!isActive() || attempt >= delays.length || !transient(error)) throw error;
      onRetry?.(attempt + 1);
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
      if (!isActive()) throw error;
    }
  }
}
