import { expect, test } from "@playwright/test";
import { highlightUnits } from "../lib/highlight-units";
import { mockUX } from "./ux-stability-fixture";

// REQ-09..11. Part 1 checks the display segmentation against the V3 list of Thai/Unicode cases
// with two invariants: the highlighted text is exactly the OCR text (gaps aside), and every
// error span from the metric alignment is attached to exactly one unit. Part 2 checks the
// detail dialog's hierarchy and that GT/OCR text is not drawn twice.
type Span = { kind: "equal" | "substitution" | "deletion" | "insertion"; text: string; missing?: string };
const eq = (text: string): Span => ({ kind: "equal", text });
const sub = (text: string, missing: string): Span => ({ kind: "substitution", text, missing });
const del = (missing: string): Span => ({ kind: "deletion", text: "", missing });
const ins = (text: string): Span => ({ kind: "insertion", text });

const cases: Record<string, Span[]> = {
  "leading vowel substituted (เ→แ)": [sub("แ", "เ"), eq("ดง")],
  "above vowel substituted (ิ→ี)": [eq("ก"), sub("ี", "ิ"), eq("น")],
  "sara am split vs composed": [eq("น"), sub("ํา", "ำ"), eq("ไป")],
  "tone mark substituted (่→้)": [eq("ไม"), sub("้", "่"), eq("ใช่")],
  "missing tone mark": [eq("กา"), del("่"), eq("ย")],
  "stacked marks missing one": [eq("กี"), del("่"), eq("ยว")],
  "extra combining mark": [eq("ก"), ins("ั"), eq("น")],
  "extra base character": [eq("บ้าน"), ins("ๆ")],
  "missing space": [eq("Fax:"), del(" "), eq("123")],
  "extra space": [eq("ภาษา"), ins(" "), eq("ไทย")],
  "Thai-English mixed": [eq("บริษัท "), sub("O", "0"), eq("CR จำกัด")],
  "numbers and Thai digits": [eq("โทร "), sub("๐", "0"), eq("2-123")],
  "emoji ZWJ family kept whole": [eq("ok "), sub("👩‍👩‍👧", "👨‍👩‍👧"), eq(" ok")],
  "emoji with skin tone + missing": [eq("👍🏽"), del("!")],
  "leading error": [ins("x"), eq("ทดสอบ")],
  "trailing deletion": [eq("ทดสอบ"), del("ครับ")],
  "whole text missing": [del("ข้อความทั้งหมด")],
};

for (const [name, spans] of Object.entries(cases)) {
  test(`highlight: ${name}`, () => {
    const units = highlightUnits(spans);
    const ocr = spans.map((s) => s.text).join("");
    expect(units.filter((u) => u.text !== "▏").map((u) => u.text).join("")).toBe(ocr);
    const errors = spans.filter((s) => s.kind !== "equal");
    const attached = units.flatMap((u) => u.errors);
    // Each error span object attached once (an insertion/substitution spanning two clusters may
    // be attached to both; it must not be lost or turned into another error).
    for (const span of errors) expect(attached.filter((e) => e === span).length, JSON.stringify(span)).toBeGreaterThanOrEqual(1);
    expect(new Set(attached).size).toBe(errors.length);
    // A visible cluster is never split: every unit is a whole grapheme sequence.
    const segmenter = new Intl.Segmenter("th", { granularity: "grapheme" });
    for (const unit of units.filter((u) => u.text !== "▏")) {
      const graphemes = Array.from(segmenter.segment(unit.text), (s) => s.segment).join("");
      expect(graphemes).toBe(unit.text);
    }
  });
}

test("highlight: a long document stays fast and complete", () => {
  const line = "บริษัท ตัวอย่าง จำกัด เลขที่ 123/45 ถนนพระราม 9 ";
  const spans: Span[] = [];
  for (let i = 0; i < 400; i++) spans.push(eq(line), i % 7 ? sub("ข", "ค") : del("่"));
  const started = performance.now();
  const units = highlightUnits(spans);
  expect(performance.now() - started).toBeLessThan(2000);
  expect(units.flatMap((u) => u.errors).length).toBe(400);
});

test("detail dialog: metrics, then counts, then one GT/OCR block and an expandable error list", async ({ page }) => {
  await mockUX(page, 4, { groundTruth: true });
  await page.goto("/workflow/ux-case/ground-truth");
  const opener = page.getByTestId("comparison-row-f2").getByTestId("global-metrics-p1").getByRole("button", { name: "ดูสถิติอักขระ", exact: true });
  await opener.click();
  const dialog = page.getByRole("dialog");
  // 2. counts and categories
  const summary = dialog.getByRole("region", { name: "สรุปข้อผิดพลาดในการอ่านตัวอักษร" });
  await expect(summary.getByRole("button", { name: /ไม้โท: 1/ })).toBeVisible();
  await expect(summary.getByTestId("metric-unit-note")).toContainText("code point");
  // 3. GT and OCR once, 4. expandable list with the type as text (not colour only)
  await expect(dialog.getByTestId("field-error-ground-truth")).toHaveCount(1);
  await expect(dialog.getByTestId("field-error-raw-ocr")).toHaveCount(1);
  await expect(dialog.getByTestId("error-free-scope")).toHaveCount(0);
  const text = await dialog.innerText();
  expect(text.split("ก้😀").length - 1, "GT text drawn once").toBe(1);
  const list = dialog.getByTestId("field-error-list");
  await expect(list).toHaveAttribute("open", "");
  await expect(list.locator("summary")).toHaveText("ข้อผิดพลาดทีละตำแหน่ง (1) · อ่านขาดหาย 1");
  const item = list.locator("li").first();
  await expect(item).toContainText("อ่านขาดหาย");
  await expect(item).toContainText("ไม้โท");
  expect((await item.innerText()).match(/อ่านขาดหาย/g)).toHaveLength(1); // badge, not repeated in the explanation
  await expect(item.getByTestId("field-error-excerpt").locator("mark")).toHaveCount(1);
  expect(await dialog.innerText()).not.toContain("ข้อความที่ OCR อ่านได้: ก");
  // Collapsing keeps the counts visible; focus returns to the opener on Escape.
  await list.locator("summary").click();
  await expect(list).not.toHaveAttribute("open", "");
  await expect(list.locator("summary")).toContainText("อ่านขาดหาย 1");
  await page.screenshot({ path: "test-results/character-error-ui/dialog-1440.png", fullPage: false });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

// ARC-8 (reported as unconfirmed): a part of the result that could not be evaluated is named with
// its reason in the detail dialog as well, next to the parts that were.
test("detail dialog names the parts that were not evaluated, with the reason", async ({ page }) => {
  await mockUX(page, 4, { groundTruth: true });
  await page.route("**/api/test-cases/ux-case/error-summary**", (route) => {
    const pipeline = new URL(route.request().url()).searchParams.get("pipeline_id");
    const stats = { character_edits: 0, substitution: 0, deletion: 0, insertion: 0, characters: [], confusion_pairs: [] };
    const scope = (state: string, field_index: number) => ({ state, field_index, global_field_id: `f${field_index}`, roi: null, display_ground_truth: "ก", display_ocr_text: "ก", details: [] });
    return route.fulfill({ json: { document_id: "ux-doc", page_number: null, test_case_id: "ux-case", evaluation_mode: "per_field", pipelines: [{
      pipeline_id: pipeline, pipeline_name: `Pipeline ${pipeline}`, statistics: stats, evaluated_scopes: 1, total_scopes: 4,
      scopes: [scope("ready", 1), scope("outdated", 2), scope("no_confirmed_gt", 3), scope("alignment_unavailable", 4)] }] } });
  });
  await page.goto("/workflow/ux-case/ground-truth");
  await page.getByTestId("comparison-row-f2").getByTestId("global-metrics-p1").getByRole("button", { name: "ดูสถิติอักขระ", exact: true }).click();
  const summary = page.getByRole("dialog").getByRole("region", { name: "สรุปข้อผิดพลาดในการอ่านตัวอักษร" });
  await expect(summary).toContainText("ประเมิน 1/4 ส่วน");
  await expect(summary).toContainText("Field 2: ผลประเมินล้าสมัย — กรุณาคำนวณใหม่");
  await expect(summary).toContainText("Field 3: ยังไม่มี Ground Truth ที่ยืนยัน");
  await expect(summary).toContainText("Field 4: ไม่สามารถสร้าง alignment ที่ตรงกับผลประเมินเดิมได้");
  await expect(summary.getByTestId("error-free-scope")).toHaveCount(1); // only the part that was evaluated
});
