"use client";
import { useSyncExternalStore } from "react";

/**
 * Global Debug Mode (REQ-14): a display preference, OFF by default, stored as one flag in
 * localStorage. It only chooses whether already-received, allow-listed technical values are
 * shown. It is not a security boundary: it calls no extra endpoint and grants nothing on the
 * server. Privileged server-side diagnostics stay disabled until real authorization exists.
 */
const KEY = "ocrlab.debug-mode";
const listeners = new Set<() => void>();

function read(): boolean {
  try {
    return window.localStorage.getItem(KEY) === "on";
  } catch {
    return false;
  }
}

export function setDebugMode(on: boolean) {
  try {
    if (on) window.localStorage.setItem(KEY, "on");
    else window.localStorage.removeItem(KEY);
  } catch {
    /* Storage unavailable: the preference lasts for this page only. */
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Server render and first hydration are always OFF, so markup never differs by preference. */
export function useDebugMode(): boolean {
  return useSyncExternalStore(subscribe, read, () => false);
}

export type DebugValue = string | number | boolean | null | undefined;

// Identifiers, codes, numbers, ISO times and counts such as "2/3". No spaces, so no free text.
const SAFE_TEXT = /^[A-Za-z0-9_.:\/\-]{1,120}$/;
// Belt and braces on top of the per-panel key allowlist: never show anything shaped like a
// credential, a connection string, a URL or a path, even if a backend field were repurposed.
const SECRET_KEY = /(key|token|secret|password|passwd|credential|auth|cookie|session|dsn|url|uri|header)/i;
const SECRET_VALUE = /^((sk|pk|rk)[-_]|(ghp|gho|ghs|ghu|github_pat)_|xox[abps]-|eyJ[A-Za-z0-9_-]{8,})|bearer|:\/\/|^\/|\/\//i;

/** Returns the displayable form of a value, or null when it must not be shown. */
export function safeDebugValue(key: string, value: DebugValue): string | null {
  if (SECRET_KEY.test(key)) return null;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value !== "string") return null;
  if (!SAFE_TEXT.test(value) || SECRET_VALUE.test(value)) return null;
  return value;
}
