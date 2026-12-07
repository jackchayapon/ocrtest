import { expect, test, type Page } from "@playwright/test";
import { mockUX } from "./ux-stability-fixture";
import { fieldOcrStatus } from "../lib/field-ocr-status";

// A-7: on the Ground Truth step a Field is marked "OCR error" (✕) only when no Pipeline read it.
// One Pipeline failing next to successful ones is a partial success: the banner says so and the
// Field labels stay clean. Labels are read from the Konva nodes the page drew.
type Run = { status: string; fields: { global_field_id: string; status: string }[] };

// Deterministic classification table: pending, cancelled, missing or not-yet-returned results are
// never counted as failures.
test("Field OCR status: success, partial, total failure, unresolved and none", () => {
  const run = (status: string, fields: [string, string][]) => ({ status, fields: fields.map(([global_field_id, s]) => ({ global_field_id, status: s })) });
  const cases: [string, Parameters<typeof fieldOcrStatus>[0], ReturnType<typeof fieldOcrStatus>][] = [
    ["no runs", [], "none"],
    ["all read", [run("success", [["f", "success"]]), run("success", [["f", "success"]])], "success"],
    ["one read, one failed", [run("success", [["f", "success"]]), run("error", [["f", "error"]])], "partial"],
    ["all returned and failed", [run("error", [["f", "error"]]), run("error", [["f", "error"]])], "failed_all"],
    ["failed + still running without this Field", [run("error", [["f", "error"]]), run("running", [])], "unresolved"],
    ["failed + finished run that never returned this Field", [run("error", [["f", "error"]]), run("success", [["g", "success"]])], "unresolved"],
    ["failed + run with an unknown per-Field state (e.g. cancelled)", [run("error", [["f", "error"]]), run("running", [["f", "cancelled"]])], "unresolved"],
    ["read + still running elsewhere", [run("success", [["f", "success"]]), run("running", [])], "success"],
    ["only running, nothing returned", [run("running", [])], "unresolved"],
    ["legacy result without a per-Field status", [run("success", [["f", null as unknown as string]])], "success"],
  ];
  for (const [name, runs, expected] of cases) expect(fieldOcrStatus(runs, "f"), name).toBe(expected);
});

async function labelTexts(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const konva = (window as unknown as { Konva: { stages: { find: (s: string) => { getLayer: () => { name: () => string } | null; text: () => string }[] }[] } }).Konva;
    return konva.stages.flatMap((stage) => stage.find("Text")).filter((n) => n.getLayer()?.name() === "fixed-review-fields").map((n) => n.text());
  });
}

async function openGroundTruth(page: Page, fail: (run: Run, index: number) => void) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const state = await mockUX(page, 3, { groundTruth: true });
  (state.record.runs as Run[]).forEach(fail);
  await page.goto("/workflow/ux-case/ground-truth?edit=1");
  const viewer = page.getByTestId("document-viewer");
  await expect(viewer).toHaveAttribute("aria-busy", "false");
  await expect.poll(async () => (await labelTexts(page)).length).toBe(3);
  return labelTexts(page);
}

test("one failing Pipeline beside successful ones does not mark every Field as OCR error", async ({ page }) => {
  const texts = await openGroundTruth(page, (run, i) => {
    if (i !== 0) return; // Pipeline p1 fails on every Field; p2 and p3 read them all
    run.status = "error";
    for (const field of run.fields) field.status = "error";
  });
  expect(texts.filter((t) => /OCR error|✕/.test(t))).toEqual([]);
  await expect(page.getByRole("alert").filter({ hasText: "OCR สำเร็จบางส่วน" })).toBeVisible();
  await expect(page.getByTestId("field-label-legend")).toContainText("OCR error (ทุก Pipeline อ่าน Field นี้ไม่สำเร็จ)");
});

test("a Field that every Pipeline failed on is marked, the others are not", async ({ page }) => {
  const texts = await openGroundTruth(page, (run) => {
    run.status = "error";
    run.fields.find((f) => f.global_field_id === "f2")!.status = "error";
  });
  const marked = texts.filter((t) => /OCR error|✕/.test(t));
  expect(marked).toHaveLength(1);
  expect(marked[0]).toMatch(/^(Field )?0?2\b/);
});

test("a Field that one Pipeline failed and another has not returned yet is not marked", async ({ page }) => {
  const texts = await openGroundTruth(page, (run, i) => {
    if (i === 2) { run.status = "running"; run.fields = run.fields.filter((f) => f.global_field_id !== "f2"); return; }
    run.status = "error";
    run.fields.find((f) => f.global_field_id === "f2")!.status = "error";
  });
  expect(texts.filter((t) => /OCR error|✕/.test(t))).toEqual([]);
});
