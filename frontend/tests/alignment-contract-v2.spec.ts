import { expect, test, type Page } from "@playwright/test";
import { mockUX } from "./ux-stability-fixture";

// Evaluation Contract v2 editor. The routes below stand in for POST /spatial-comparison and
// PUT /full-image-alignment with a fixed scenario (three boxes on their GT lines, one displaced
// box proposed for line 4). What the server computes is covered by
// backend/tests/test_evaluation_contract_v2.py and test_evaluation_contract_v2_api.py; this file
// checks what the editor shows, sends and saves, and that v1 stays the default.
type Roi = { x1: number; y1: number; x2: number; y2: number };
type Link = { box_ids: string[]; reference_ids: string[] };
const lines = ["A", "B", "C", "D"];
const references = lines.map((text, i) => ({ id: `gt-${i}`, text, roi: { x1: 20, y1: 20 + i * 60, x2: 320, y2: 50 + i * 60 } as Roi }));
const boxOf = (roi: Roi) => [roi.x1, roi.y1, roi.x2, roi.y2];
const detections = [0, 1, 2].map((i) => ({ bbox: boxOf(references[i].roi), text: lines[i] })).concat([{ bbox: [20, 220, 320, 250], text: "D" }]);

async function open(page: Page) {
  const state = await mockUX(page, 1, { groundTruth: true }), record = state.record;
  record.global_fields[0].roi = { x1: 0, y1: 0, x2: 600, y2: 400 };
  record.ground_truth_raw = lines.join("\n");
  record.global_fields[0].ground_truth_raw = record.ground_truth_raw;
  for (const run of record.runs) {
    run.final_text = detections.map((d) => d.text).join("\n");
    run.fields[0].diagnostics = { boxes: detections };
  }
  const fid = record.runs[0].fields[0].id as string, ids = detections.map((_, i) => `${fid}:${i}`);
  const geometry = [0, 1, 2].map((i) => ({ box_ids: [ids[i]], reference_ids: [`gt-${i}`], kind: "one_to_one", basis: "geometry" }));
  const proposal = { box_ids: [ids[3]], reference_ids: ["gt-3"], kind: "one_to_one", basis: "proposal_geometry", reason: "displaced", evidence: { text_similarity: 1 } };
  const previews: { links: Link[] | null; extra_box_ids: string[] }[] = [], saves: Record<string, unknown>[] = [];
  await page.route("**/api/test-cases/ux-case/spatial-comparison", async (route) => {
    const data = route.request().postDataJSON();
    if (data.contract_version !== 2) {
      // v1 editor (shown first): every box on its own line, the displaced one unpaired.
      const matches = detections.map((d, i) => ({ id: ids[i], order: i + 1, bbox: d.bbox, text: d.text, reference_id: i < 3 ? `gt-${i}` : null, status: i < 3 ? "matched" : "extra", candidates: i < 3 ? [{ reference_id: `gt-${i}`, overlap: 1 }] : [] }));
      const rows = references.map((r, i) => ({ id: r.id, order: i + 1, ground_truth: r.text, prediction: i < 3 ? r.text : "", model_orders: i < 3 ? [i + 1] : [], status: i < 3 ? "matched" : "missing", metrics: null }));
      return route.fulfill({ json: { run_id: data.run_id, geometry_available: true, gt_confirmed: false, order_complete: false, inversions: [], matches, rows, missing: 1, extra: 1, ambiguous: 0 } });
    }
    previews.push({ links: data.links, extra_box_ids: data.extra_box_ids });
    const same = (a: Link, b: Link) => a.box_ids.join() === b.box_ids.join() && a.reference_ids.join() === b.reference_ids.join();
    const links = data.links === null ? geometry : (data.links as Link[]).map((l) => ({ ...l, kind: "one_to_one", basis: geometry.some((g) => same(g, l)) ? "geometry" : same(proposal, l) ? "proposal_geometry" : "manual" }));
    const decided = new Set([...links.flatMap((l) => l.box_ids), ...data.extra_box_ids]);
    const pending = decided.has(ids[3]) ? [] : [proposal];
    type Row = { kind: string; reference_ids: string[]; box_ids: string[]; basis: string | null; ground_truth: string; prediction: string; metrics: null };
    const rows: Row[] = references.map((r): Row => {
      const link = links.find((l) => l.reference_ids.includes(r.id));
      return link ? { kind: "one_to_one", reference_ids: [r.id], box_ids: link.box_ids, basis: link.basis, ground_truth: r.text, prediction: link.box_ids.map((b) => detections[ids.indexOf(b)].text).join(" "), metrics: null }
        : { kind: "missing", reference_ids: [r.id], box_ids: [], basis: null, ground_truth: r.text, prediction: "", metrics: null };
    });
    for (const id of ids) if (!links.some((l) => l.box_ids.includes(id))) rows.push({ kind: "extra", reference_ids: [], box_ids: [id], basis: null, ground_truth: "", prediction: detections[ids.indexOf(id)].text, metrics: null });
    const basis_counts: Record<string, number> = {};
    for (const l of links) basis_counts[l.basis] = (basis_counts[l.basis] ?? 0) + 1;
    await route.fulfill({ json: { run_id: data.run_id, contract_version: 2, geometry_available: true, gt_confirmed: false, complete: !pending.length,
      boxes: detections.map((d, i) => ({ id: ids[i], bbox: d.bbox, text: d.text, order: i + 1 })), links, proposals: [proposal], pending, unresolved: [],
      declared_extra: data.extra_box_ids, rows, basis_counts, document_metrics: null, overlap_threshold: 0.5,
      missing: rows.filter((r) => r.kind === "missing").length, extra: rows.filter((r) => r.kind === "extra").length } });
  });
  await page.route("**/api/test-cases/ux-case/full-image-alignment", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { references, geometry_available: true } });
    const data = route.request().postDataJSON();
    saves.push(data);
    Object.assign(record, { full_image_alignment: { [data.run_id]: { contract_version: 2, references: data.references, links: data.links, declared_extra: data.extra_box_ids, fixed_gt: true, overrides: [], source_ground_truth: record.ground_truth_raw, ground_truth_raw: record.ground_truth_raw, prediction: "", confirmed_at: "2026-12-07T00:00:00Z" } } });
    await route.fulfill({ json: record });
  });
  await page.goto("/workflow/ux-case/ground-truth?edit=1");
  await page.getByRole("button", { name: "ตรวจและจัดตำแหน่ง GT เทียบ DET แต่ละ Pipeline" }).click();
  const dialog = page.getByRole("dialog");
  return { dialog, ids, previews, saves, runId: record.runs[0].id as string };
}

test("v1 stays the default; v2 shows a geometric proposal that must be accepted before saving", async ({ page }) => {
  const { dialog, ids, previews, saves, runId } = await open(page);
  await expect(dialog.getByRole("radio", { name: /^v1/ })).toBeChecked();
  await expect(dialog.getByRole("button", { name: "ยืนยัน Field ID สำหรับ Pipeline นี้", exact: true })).toBeVisible();

  await dialog.getByRole("radio", { name: /^v2/ }).check();
  const editor = dialog.getByTestId("alignment-v2");
  await expect(editor.getByTestId("alignment-v2-summary")).toContainText("รอยืนยัน 1");
  expect(previews[0].links).toBeNull(); // first preview asks for the geometry-certain links only
  const card = editor.getByTestId(`v2-proposal-${ids[3]}`);
  await expect(card).toContainText("DET 4 → GT บรรทัด 4");
  await expect(card).toContainText("กรอบเลื่อนจากตำแหน่ง GT");
  await expect(card).toContainText("ข้อมูลประกอบเท่านั้น ระบบไม่ใช้ตัดสินการจับคู่");
  const confirm = editor.getByRole("button", { name: "ยืนยันการจับคู่ (สัญญา v2)", exact: true });
  await expect(confirm).toBeDisabled();
  await expect(editor.getByRole("region", { name: "กรอบ DET ของ Pipeline" }).locator("canvas").first()).toBeVisible();
  // REQ-03: the names toggle works here as on every other viewer (it used to be stuck on).
  const detViewer = editor.getByRole("region", { name: "กรอบ DET ของ Pipeline" }).getByTestId("document-viewer");
  const names = detViewer.getByRole("button", { name: "แสดงชื่อ Field", exact: true });
  await expect(names).toHaveAttribute("aria-pressed", "true");
  await names.click();
  await expect(names).toHaveAttribute("aria-pressed", "false");
  await expect(detViewer).toHaveAttribute("data-show-field-labels", "false");
  await names.click();
  await expect(names).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: "test-results/v2/proposal-pending.png", fullPage: true });

  await card.getByRole("button", { name: "ยอมรับข้อเสนอ", exact: true }).click();
  await expect(editor.getByTestId("alignment-v2-summary")).toContainText("รอยืนยัน 0");
  await expect(editor.getByTestId("alignment-v2-summary")).toContainText("ยืนยันข้อเสนอจากตำแหน่ง 1");
  expect(previews.at(-1)!.links).toEqual(ids.map((id, i) => ({ box_ids: [id], reference_ids: [`gt-${i}`] })));
  await expect(dialog.getByRole("radio", { name: /^v1/ })).toBeDisabled(); // unsaved decision
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(editor).toContainText("บันทึกการจับคู่ v2 แล้ว");
  expect(saves).toHaveLength(1);
  expect(saves[0]).toMatchObject({ run_id: runId, contract_version: 2, overrides: [], extra_box_ids: [], confirmed_gt: true });
  expect(saves[0].links).toEqual(ids.map((id, i) => ({ box_ids: [id], reference_ids: [`gt-${i}`] })));
  await page.setViewportSize({ width: 390, height: 844 });
  await editor.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: "test-results/v2/saved-390x844.png", fullPage: true });
});

test("rejecting a proposal saves the box as extra and its GT line as missing", async ({ page }) => {
  const { dialog, ids, saves } = await open(page);
  await dialog.getByRole("radio", { name: /^v2/ }).check();
  const editor = dialog.getByTestId("alignment-v2");
  await editor.getByTestId(`v2-proposal-${ids[3]}`).getByRole("button", { name: "ไม่จับคู่ (นับเป็นกรอบเกิน)", exact: true }).click();
  await expect(editor.getByTestId("alignment-v2-summary")).toContainText("GT ขาด 1 · กรอบเกิน 1");
  await expect(editor.getByLabel("จับคู่กรอบ DET 4", { exact: true })).toHaveValue("extra");
  await editor.getByRole("button", { name: "ยืนยันการจับคู่ (สัญญา v2)", exact: true }).click();
  await expect(editor).toContainText("บันทึกการจับคู่ v2 แล้ว");
  expect(saves[0]).toMatchObject({ contract_version: 2, extra_box_ids: [ids[3]] });
  expect(saves[0].links).toEqual([0, 1, 2].map((i) => ({ box_ids: [ids[i]], reference_ids: [`gt-${i}`] })));
});

test("a manual choice is sent as a link and the server decides its basis", async ({ page }) => {
  const { dialog, ids, previews } = await open(page);
  await dialog.getByRole("radio", { name: /^v2/ }).check();
  const editor = dialog.getByTestId("alignment-v2");
  await expect(editor.getByTestId("alignment-v2-summary")).toContainText("รอยืนยัน 1");
  await editor.getByLabel("จับคู่กรอบ DET 4", { exact: true }).selectOption("gt-3");
  await expect(editor.getByTestId("alignment-v2-summary")).toContainText("รอยืนยัน 0");
  expect(previews.at(-1)!.links!.at(-1)).toEqual({ box_ids: [ids[3]], reference_ids: ["gt-3"] });
  // Undo restores the server's geometry-only preview.
  await editor.getByRole("button", { name: "ยกเลิกการเปลี่ยนแปลง", exact: true }).click();
  await expect(editor.getByTestId("alignment-v2-summary")).toContainText("รอยืนยัน 1");
  expect(previews.at(-1)!.links).toBeNull();
});
