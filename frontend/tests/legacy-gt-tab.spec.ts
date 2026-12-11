import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { t } from "../lib/i18n/th";

// A-8: a saved single-ROI case opens its Ground Truth where the saved GT is. Without any Field
// results that is "ทั้งเอกสาร / ROI" (not an empty "run OCR" Field list); with Field results the
// per-Field view stays the default. Runs against the isolated E2E backend.
const backend = process.env.E2E_API_URL || "http://127.0.0.1:8000";

test("legacy detail opens the GT view that holds the saved data", async ({ page, request }) => {
  const doc = await (await request.post(`${backend}/api/documents`, {
    multipart: { file: { name: "legacy-gt-tab.png", mimeType: "image/png", buffer: fs.readFileSync(path.resolve("public/sample-document.png")) } },
  })).json();
  const saved = await (await request.post(`${backend}/api/test-cases`, {
    data: { document_id: doc.id, roi: { x1: 80, y1: 225, x2: 850, y2: 355 }, ground_truth_raw: "ข้อความอ้างอิงที่บันทึกไว้" },
  })).json();

  await page.goto(`/test/${saved.id}`);
  await expect(page.getByRole("button", { name: "ทั้งเอกสาร / ROI", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel(t("What should the document say?"), { exact: true })).toHaveValue("ข้อความอ้างอิงที่บันทึกไว้");
  await expect(page.getByText("รัน OCR เพื่อแสดง Fields จากกรอบข้อความ")).toHaveCount(0);

  // With Field results saved, the per-Field view is still the default.
  const run = await request.post(`${backend}/api/test-cases/${saved.id}/run`, { data: { pipelines: ["mint"] } });
  expect(run.ok()).toBe(true);
  const detail = await (await request.get(`${backend}/api/test-cases/${saved.id}`)).json();
  expect(detail.runs.some((r: { fields?: unknown[] }) => r.fields?.length), "the run saved Field results").toBe(true);
  await page.reload();
  await expect(page.getByRole("button", { name: "ราย Field", exact: true })).toHaveAttribute("aria-pressed", "true");
});
