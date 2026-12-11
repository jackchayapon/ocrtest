import { expect, test, type Page } from "@playwright/test";
import { mockUX } from "./ux-stability-fixture";

// "จับคู่ตามตำแหน่งให้อัตโนมัติ" in the GT / DET alignment editor. The route below stands in for
// POST /spatial-comparison with the same rule as the server (overlap of the smaller box >= 0.5,
// one candidate = matched, several = ambiguous). What the server computes from such a request is
// covered by backend/tests/test_full_image_evaluation_contract.py; this file checks what the
// editor sends, shows and saves.
type Roi = { x1: number; y1: number; x2: number; y2: number };
type Override = { box_id: string; reference_id: string | null };
const lines = ["A", "B", "C", "D"];
const references = lines.map((text, i) => ({ id: `gt-${i}`, text, roi: { x1: 20, y1: 20 + i * 60, x2: 320, y2: 50 + i * 60 } as Roi }));
const boxOf = (roi: Roi) => [roi.x1, roi.y1, roi.x2, roi.y2];
function overlap(a: number[], b: number[]) {
  const area = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const small = Math.min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]));
  return small > 0 ? area / small : 0;
}

async function open(page: Page, detections: { bbox: number[]; text: string }[], beforeOpen?: () => Promise<void>) {
  const state = await mockUX(page, 1, { groundTruth: true }), record = state.record;
  record.global_fields[0].roi = { x1: 0, y1: 0, x2: 600, y2: 400 };
  record.ground_truth_raw = lines.join("\n");
  record.global_fields[0].ground_truth_raw = record.ground_truth_raw;
  for (const run of record.runs) {
    run.final_text = detections.map((d) => d.text).join("\n");
    run.fields[0].diagnostics = { boxes: detections };
  }
  const inspections: { run_id: string; overrides: Override[] }[] = [], confirmations: { run_id: string; overrides: Override[]; text_only: boolean }[] = [];
  await page.route("**/api/test-cases/ux-case/spatial-comparison", async (route) => {
    const data = route.request().postDataJSON() as { run_id: string; overrides: Override[] };
    inspections.push(data);
    const fid = record.runs.find((r) => r.id === data.run_id)!.fields[0].id;
    const matches = detections.map((d, i) => {
      const id = `${fid}:${i}`, manual = data.overrides.find((o) => o.box_id === id);
      const candidates = references.map((r) => ({ reference_id: r.id, overlap: overlap(d.bbox, boxOf(r.roi)) })).filter((c) => c.overlap >= 0.5).sort((a, b) => b.overlap - a.overlap);
      const reference_id = manual ? manual.reference_id : candidates.length === 1 ? candidates[0].reference_id : null;
      const status = manual && reference_id ? "manual" : manual || !candidates.length ? "extra" : candidates.length > 1 ? "ambiguous" : "matched";
      return { id, order: i + 1, bbox: d.bbox, text: d.text, reference_id, status, candidates };
    });
    const ambiguous = matches.filter((m) => m.status === "ambiguous");
    const rows = references.map((r, i) => {
      const group = matches.filter((m) => m.reference_id === r.id);
      const status = ambiguous.some((m) => m.candidates.some((c) => c.reference_id === r.id)) ? "ambiguous" : !group.length ? "missing" : group.length > 1 ? "split" : "matched";
      return { id: r.id, order: i + 1, ground_truth: r.text, prediction: group.map((m) => m.text).join(" "), model_orders: group.map((m) => m.order), status, metrics: null };
    });
    await route.fulfill({ json: { run_id: data.run_id, geometry_available: true, gt_confirmed: false, order_complete: false, inversions: [], matches, rows,
      missing: rows.filter((r) => r.status === "missing").length, extra: matches.filter((m) => m.status === "extra").length, ambiguous: ambiguous.length } });
  });
  await page.route("**/api/test-cases/ux-case/full-image-alignment", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { references, geometry_available: true } });
    const data = route.request().postDataJSON();
    confirmations.push(data);
    Object.assign(record, { full_image_alignment: { [data.run_id]: { ...data, fixed_gt: true, padding_version: 1, source_ground_truth: record.ground_truth_raw, ground_truth_raw: record.ground_truth_raw, confirmed_at: "2026-12-07T00:00:00Z" } } });
    await route.fulfill({ json: record });
  });
  await beforeOpen?.();
  await page.goto("/workflow/ux-case/ground-truth?edit=1");
  await page.getByRole("button", { name: "ตรวจและจัดตำแหน่ง GT เทียบ DET แต่ละ Pipeline" }).click();
  const dialog = page.getByRole("dialog"), fid = record.runs[0].fields[0].id as string;
  return { dialog, fid, inspections, confirmations, runId: record.runs[0].id as string };
}
const auto = "จับคู่ตามตำแหน่งให้อัตโนมัติ";

test("one action pairs a reordered detector by position; nothing is saved until confirmed", async ({ page }) => {
  // The detector lists the four lines bottom to top: paired by index, every pair is wrong.
  const detections = [3, 2, 1, 0].map((i) => ({ bbox: boxOf(references[i].roi), text: lines[i] }));
  const { dialog, fid, inspections, confirmations, runId } = await open(page, detections);
  const byIndex = detections.map((_, i) => ({ box_id: `${fid}:${i}`, reference_id: `gt-${i}` }));
  const byPosition = detections.map((_, i) => ({ box_id: `${fid}:${i}`, reference_id: `gt-${3 - i}` }));
  await expect(dialog).toContainText("กรอบตำแหน่งไม่ตรง 4");
  expect(inspections.at(-1)!.overrides).toEqual(byIndex);
  const confirm = dialog.getByRole("button", { name: "ยืนยัน Field ID สำหรับ Pipeline นี้", exact: true });
  await expect(confirm).toBeDisabled();
  await expect(dialog.getByLabel("Pipeline Field แรก").locator(`option[value="${fid}:0"]`)).toHaveText("Field 01 · กรอบ DET 1");

  await page.screenshot({ path: "test-results/stage5/auto-match-before.png", fullPage: true });
  const seen = inspections.length;
  await dialog.getByRole("button", { name: auto, exact: true }).click();
  await expect(dialog).toContainText("กรอบตำแหน่งไม่ตรง 0");
  // First the server's own matcher is asked without any override, then its answer is shown.
  expect(inspections[seen].overrides).toEqual([]);
  expect(inspections.at(-1)!.overrides).toEqual(byPosition);
  await expect(dialog.getByTestId("alignment-auto-note")).toHaveText("จับคู่ตามตำแหน่งแล้ว เปลี่ยน Field ID 4 กรอบ — ตรวจผลแล้วกดยืนยันเพื่อบันทึก");
  await expect(dialog.getByLabel("Pipeline Field แรก").locator(`option[value="${fid}:0"]`)).toHaveText("Field 04 · กรอบ DET 1");
  await expect(dialog.getByText("สลับแล้ว", { exact: true })).toHaveCount(4);
  await expect(dialog.getByRole("button", { name: auto, exact: true })).toHaveCount(0); // nothing left to pair
  await expect(dialog.getByLabel("Pipeline จัดตำแหน่ง")).toBeDisabled(); // unsaved change, as after a manual swap
  expect(confirmations).toHaveLength(0);
  await page.screenshot({ path: "test-results/stage5/auto-match-after.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await dialog.getByTestId("alignment-auto-note").scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: "test-results/stage5/auto-match-after-390x844.png", fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1050 });

  // It is a proposal: cancelling restores the detector order exactly.
  await dialog.getByRole("button", { name: "ยกเลิกการสลับ", exact: true }).click();
  await expect(dialog).toContainText("กรอบตำแหน่งไม่ตรง 4");
  expect(inspections.at(-1)!.overrides).toEqual(byIndex);
  await expect(dialog.getByTestId("alignment-auto-note")).toHaveCount(0);
  await expect(dialog.getByText("คงเดิม", { exact: true })).toHaveCount(4);

  // Applied again and confirmed: exactly the pairing that was shown is saved, as a geometric one.
  await dialog.getByRole("button", { name: auto, exact: true }).click();
  await expect(dialog).toContainText("กรอบตำแหน่งไม่ตรง 0");
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(dialog).toContainText("บันทึก Field ID แล้ว");
  expect(confirmations).toHaveLength(1);
  expect(confirmations[0].run_id).toBe(runId);
  expect(confirmations[0].overrides).toEqual(byPosition);
  expect(confirmations[0].text_only).toBe(false);
});

test("a box that covers two GT Fields is not guessed: the rest is paired and the user assigns that box", async ({ page }) => {
  // Lines B and C come back as one region; D and A are swapped; one region is not a line at all.
  const merged = { bbox: [20, 80, 320, 170], text: "B C" };
  const detections = [{ bbox: boxOf(references[3].roi), text: "D" }, merged, { bbox: boxOf(references[0].roi), text: "A" }, { bbox: [400, 300, 500, 330], text: "x" }];
  const { dialog, fid, inspections, confirmations } = await open(page, detections);
  await expect(dialog).toContainText("กรอบตำแหน่งไม่ตรง 3");
  const confirm = dialog.getByRole("button", { name: "ยืนยัน Field ID สำหรับ Pipeline นี้", exact: true });
  const choice = dialog.getByLabel("เลือก Field ให้กรอบ DET 2", { exact: true });
  const paired = [{ box_id: `${fid}:0`, reference_id: "gt-3" }, { box_id: `${fid}:2`, reference_id: "gt-0" }, { box_id: `${fid}:3`, reference_id: null }];

  await dialog.getByRole("button", { name: auto, exact: true }).click();
  await expect(dialog.getByTestId("alignment-auto-note")).toHaveText("จับคู่ตามตำแหน่งแล้ว เปลี่ยน Field ID 4 กรอบ · 1 กรอบไม่ทับ GT ใดจึงไม่ถูกจับคู่ · เหลือ 1 กรอบที่ทับ GT มากกว่าหนึ่ง Field ต้องเลือก Field เอง — เลือก Field ให้ครบแล้วกดยืนยันเพื่อบันทึก");
  await page.screenshot({ path: "test-results/stage5/auto-match-pending.png", fullPage: true });
  // The merged region is sent without any assignment, so the server still reports it as undecided.
  expect(inspections.at(-1)!.overrides).toEqual(paired);
  await expect(dialog.getByTestId("alignment-unresolved")).toHaveText("มี 1 กรอบที่ทับ GT มากกว่าหนึ่ง Field — เลือก Field ให้กรอบนั้นในรายการด้านบนก่อนยืนยัน");
  await expect(dialog.getByText("รอเลือก Field", { exact: true })).toHaveCount(1);
  // Undecided is not unpaired, and neither carries a Field number of its own (S5-F6, S5-F8).
  await expect(dialog.getByLabel("Pipeline Field แรก").locator(`option[value="${fid}:1"]`)).toHaveText("รอเลือก Field · กรอบ DET 2");
  await dialog.getByLabel("Pipeline Field แรก").selectOption(`${fid}:1`);
  await expect(dialog.getByRole("region", { name: "กรอบ Pipeline คงที่" })).toContainText("รอเลือก Field · DET 2 · ");
  await dialog.getByLabel("Pipeline Field แรก").selectOption(`${fid}:3`);
  await expect(dialog.getByRole("region", { name: "กรอบ Pipeline คงที่" })).toContainText("ไม่จับคู่ · DET 4 · ");
  await dialog.getByLabel("Pipeline Field แรก").selectOption(`${fid}:0`);
  await expect(dialog.getByRole("region", { name: "กรอบ Pipeline คงที่" })).toContainText("Field 04 · ");
  await dialog.getByLabel("Pipeline Field แรก").selectOption("");
  await expect(confirm).toBeDisabled();
  await expect(choice).toHaveValue("");
  await expect(choice.locator("option")).toHaveText(["ยังไม่ได้เลือก", "Field 02", "Field 03", "ไม่จับคู่ (นับเป็นกรอบเกิน)"]);

  // Each choice is one ordinary override; the other line is then shown as a locked empty Field.
  await choice.selectOption("gt-2");
  await expect(dialog).toContainText("กรอบขาด 1 · กรอบเกิน 1 · กรอบตำแหน่งไม่ตรง 1");
  expect(inspections.at(-1)!.overrides).toEqual([paired[0], { box_id: `${fid}:1`, reference_id: "gt-2" }, paired[1], paired[2]]);
  await expect(dialog.getByTestId("placeholder-gt-1")).toBeVisible();
  await expect(dialog.getByTestId("alignment-unresolved")).toHaveCount(0);
  await choice.selectOption("none");
  await expect(dialog).toContainText("กรอบขาด 2 · กรอบเกิน 2 · กรอบตำแหน่งไม่ตรง 2");
  await choice.selectOption("gt-1");
  await expect(dialog).toContainText("กรอบขาด 1 · กรอบเกิน 1 · กรอบตำแหน่งไม่ตรง 1");
  await expect(dialog.getByTestId("placeholder-gt-2")).toBeVisible();
  await expect(choice.locator("option")).toHaveText(["Field 02", "Field 03", "ไม่จับคู่ (นับเป็นกรอบเกิน)"]);
  await page.screenshot({ path: "test-results/stage5/auto-match-assigned.png", fullPage: true });
  expect(confirmations).toHaveLength(0);

  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(dialog).toContainText("บันทึก Field ID แล้ว");
  expect(confirmations).toHaveLength(1);
  expect(confirmations[0].overrides).toEqual([paired[0], { box_id: `${fid}:1`, reference_id: "gt-1" }, paired[1], paired[2]]);
});

test("fewer boxes than GT lines with a merged region: a swap elsewhere no longer unpairs it silently", async ({ page }) => {
  // Three regions for four lines: A, one region over B and C, D. The server pairs A and D itself.
  const detections = [{ bbox: boxOf(references[0].roi), text: "A" }, { bbox: [20, 80, 320, 170], text: "B C" }, { bbox: boxOf(references[3].roi), text: "D" }];
  const { dialog, fid, inspections, confirmations } = await open(page, detections);
  const confirm = dialog.getByRole("button", { name: "ยืนยัน Field ID สำหรับ Pipeline นี้", exact: true });
  await expect(dialog.getByTestId("alignment-unresolved")).toContainText("มี 1 กรอบ");
  await expect(dialog).toContainText("กรอบขาด 0 · กรอบเกิน 0 · กรอบตำแหน่งไม่ตรง 1");
  expect(inspections.at(-1)!.overrides).toEqual([]);
  await expect(confirm).toBeDisabled();
  await expect(dialog.getByRole("button", { name: auto, exact: true })).toHaveCount(0); // the server's pairing is already in use

  // Swapping two other boxes used to turn the undecided region into an unpaired one without a word.
  await dialog.getByLabel("Pipeline Field แรก").selectOption(`${fid}:0`);
  await dialog.getByLabel("สลับกับ Pipeline Field").selectOption(`${fid}:2`);
  await dialog.getByRole("button", { name: "สลับ Pipeline Field ID", exact: true }).click();
  await expect(dialog).toContainText("กรอบตำแหน่งไม่ตรง 3");
  expect(inspections.at(-1)!.overrides).toEqual([{ box_id: `${fid}:0`, reference_id: "gt-3" }, { box_id: `${fid}:2`, reference_id: "gt-0" }]);
  await expect(dialog.getByTestId("alignment-unresolved")).toContainText("มี 1 กรอบ");
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("button", { name: "ยกเลิกการสลับ", exact: true }).click();
  await expect(dialog).toContainText("กรอบตำแหน่งไม่ตรง 1");

  await dialog.getByLabel("เลือก Field ให้กรอบ DET 2", { exact: true }).selectOption("gt-2");
  await expect(dialog).toContainText("กรอบขาด 1 · กรอบเกิน 0 · กรอบตำแหน่งไม่ตรง 0");
  await expect(dialog.getByTestId("placeholder-gt-1")).toBeVisible();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(dialog).toContainText("บันทึก Field ID แล้ว");
  expect(confirmations).toHaveLength(1);
  expect(confirmations[0].overrides).toEqual([{ box_id: `${fid}:0`, reference_id: "gt-0" }, { box_id: `${fid}:1`, reference_id: "gt-2" }, { box_id: `${fid}:2`, reference_id: "gt-3" }]);
});

test("a box that covers no GT Field is left unpaired, and the note says so before anything is saved", async ({ page }) => {
  // A and B are swapped; the fourth region sits below every GT box, so line D has no region.
  const stray = { bbox: [20, 320, 320, 350], text: "D" };
  const detections = [{ bbox: boxOf(references[1].roi), text: "B" }, { bbox: boxOf(references[0].roi), text: "A" }, { bbox: boxOf(references[2].roi), text: "C" }, stray];
  const { dialog, fid, confirmations } = await open(page, detections);
  await expect(dialog).toContainText("กรอบตำแหน่งไม่ตรง 3");
  const confirm = dialog.getByRole("button", { name: "ยืนยัน Field ID สำหรับ Pipeline นี้", exact: true });
  await expect(confirm).toBeDisabled();

  await dialog.getByRole("button", { name: auto, exact: true }).click();
  await expect(dialog.getByTestId("alignment-auto-note")).toHaveText("จับคู่ตามตำแหน่งแล้ว เปลี่ยน Field ID 3 กรอบ · 1 กรอบไม่ทับ GT ใดจึงไม่ถูกจับคู่ · GT 1 Field ไม่มีกรอบ — ตรวจผลแล้วกดยืนยันเพื่อบันทึก");
  // The stray region and the uncovered line both stay visible and both stay in the count.
  await expect(dialog).toContainText("กรอบขาด 1 · กรอบเกิน 1 · กรอบตำแหน่งไม่ตรง 1");
  await expect(dialog.getByLabel("Pipeline Field แรก").locator(`option[value="${fid}:3"]`)).toHaveText("ไม่จับคู่ · กรอบ DET 4");
  await expect(dialog.getByTestId("placeholder-gt-3")).toBeVisible();
  expect(confirmations).toHaveLength(0);

  await page.screenshot({ path: "test-results/stage5/auto-match-unpaired.png", fullPage: true });

  // Asking again changes nothing and says why.
  await dialog.getByRole("button", { name: auto, exact: true }).click();
  await expect(dialog.getByTestId("alignment-auto-note")).toHaveText("การจับคู่ปัจจุบันตรงตามตำแหน่งอยู่แล้ว");
  await expect(dialog).toContainText("กรอบขาด 1 · กรอบเกิน 1 · กรอบตำแหน่งไม่ตรง 1");

  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(dialog).toContainText("บันทึก Field ID แล้ว");
  expect(confirmations).toHaveLength(1);
  expect(confirmations[0].overrides).toEqual([
    { box_id: `${fid}:0`, reference_id: "gt-1" }, { box_id: `${fid}:1`, reference_id: "gt-0" },
    { box_id: `${fid}:2`, reference_id: "gt-2" }, { box_id: `${fid}:3`, reference_id: null },
  ]);
});

test("the action is not offered when the detector order already matches the positions", async ({ page }) => {
  const { dialog } = await open(page, references.map((r, i) => ({ bbox: boxOf(r.roi), text: lines[i] })));
  await expect(dialog).toContainText("กรอบตำแหน่งไม่ตรง 0");
  await expect(dialog.getByRole("button", { name: auto, exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "ยืนยัน Field ID สำหรับ Pipeline นี้", exact: true })).toBeEnabled();
});

test("viewers that open the same page together share one image request", async ({ page }) => {
  // The backend renders one image at a time and answers 429 to the rest. The dialog shows the page in
  // two viewers over the page's own viewer: they must not race each other for the same image.
  const requests = new Map<string, number>();
  const { dialog } = await open(page, references.map((r, i) => ({ bbox: boxOf(r.roi), text: lines[i] })), async () => {
    await page.route((url) => url.pathname.endsWith("/image") || url.pathname.endsWith("ux-preview.svg"), async (route) => {
      const url = route.request().url();
      requests.set(url, (requests.get(url) ?? 0) + 1);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await route.fallback();
    });
  });
  await expect(dialog).toContainText("กรอบตำแหน่งไม่ตรง 0");
  await expect(dialog.getByText("กำลังแสดงเอกสาร", { exact: false })).toHaveCount(0);
  await expect(dialog.locator("canvas").first()).toBeVisible();
  // At most one request for the page viewer and one shared by both dialog viewers (three without sharing).
  expect([...requests.values()].length).toBeGreaterThan(0);
  for (const count of requests.values()) expect(count).toBeLessThanOrEqual(2);
});
