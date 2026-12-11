"use client";
import { Bug } from "lucide-react";
import { safeDebugValue, useDebugMode, type DebugValue } from "@/lib/debug-mode";

export type DebugEntry = { key: string; label: string; value: DebugValue };
export type DebugGroup = { title: string; entries: DebugEntry[] };

/**
 * The one place technical diagnostics are drawn. Renders nothing unless Debug Mode is on, and
 * then only values that pass `safeDebugValue`; anything else is shown as "ซ่อน" so a reviewer
 * can see that a value existed but was withheld.
 */
export default function DebugPanel({ title, groups, note }: { title: string; groups: DebugGroup[]; note?: string }) {
  const on = useDebugMode();
  if (!on) return null;
  return (
    <section className="debug-panel" aria-label={`Debug: ${title}`} data-testid="debug-panel">
      <h2 className="debug-panel-title"><Bug size={14} aria-hidden="true" />Debug · {title}</h2>
      <p className="debug-panel-note">
        แสดงเฉพาะค่าที่หน้านี้ได้รับจาก API อยู่แล้วและผ่าน allowlist · Debug Mode ไม่ใช่การควบคุมสิทธิ์ และไม่เรียก OCR หรือ API เพิ่ม
        {note ? ` · ${note}` : ""}
      </p>
      {groups.length === 0 && <p className="debug-panel-note">ยังไม่มีข้อมูลเทคนิคสำหรับหน้านี้</p>}
      {groups.map((group, index) => (
        <details key={`${group.title}-${index}`} open={groups.length <= 3}>
          <summary>{group.title}</summary>
          <dl>
            {group.entries.filter((e) => e.value !== undefined && e.value !== null && e.value !== "").map((entry, row) => {
              const shown = safeDebugValue(entry.key, entry.value);
              // entry.key names the allowlist rule and repeats (one per Field, and a run and its
              // Fields share names), so it cannot be the React key on its own.
              return (
                <div key={`${row}:${entry.key}`} className="debug-row">
                  <dt>{entry.label}</dt>
                  <dd className={shown === null ? "debug-withheld" : undefined}>{shown ?? "ซ่อน (ไม่อยู่ในรูปแบบที่อนุญาต)"}</dd>
                </div>
              );
            })}
          </dl>
        </details>
      ))}
    </section>
  );
}
