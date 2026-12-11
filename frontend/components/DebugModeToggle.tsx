"use client";
import { Bug } from "lucide-react";
import { setDebugMode, useDebugMode } from "@/lib/debug-mode";

export default function DebugModeToggle() {
  const on = useDebugMode();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      className={`debug-toggle ${on ? "on" : ""}`}
      onClick={() => setDebugMode(!on)}
      data-testid="debug-mode-toggle"
    >
      <Bug size={14} aria-hidden="true" />
      <span>Debug Mode</span>
      <span className="debug-toggle-state" aria-hidden="true">{on ? "เปิด" : "ปิด"}</span>
    </button>
  );
}
