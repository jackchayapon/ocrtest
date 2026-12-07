import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { waitForJobResults } from "./job-results";

// Journey C on the real stack: browser, backend and PostgreSQL, with the test-only upstream of
// backend/tests/journey_fixture.py answering for one known page. Each pipeline below asks for a
// different model and gets a detector with a different, known behaviour. Nothing in this file
// stubs an application endpoint. Expected scores are worked out here from the page's five lines,
// not read back from the application.
const api = process.env.E2E_API_URL || "http://127.0.0.1:8100";
const LINES = ["บริษัท ซีดีจี จำกัด", "Invoice No. INV-2569-0042", "Total amount 1,250.00 THB", "วันที่ 7 ธันวาคม 2569", "Tax ID 0105537000001"];
const length = (text: string) => [...text.normalize("NFC")].length;
const GT_CHARACTERS = LINES.reduce((sum, line) => sum + length(line), 0) + LINES.length - 1; // lines joined by one space
const percent = (edits: number) => `${((edits / GT_CHARACTERS) * 100).toFixed(2)}%`;
const tag = randomUUID().slice(0, 8);
const custom = (name: string, det_weight: string, rec_weight: string) => ({ name: `Journey ${name} ${tag}`, source: "custom", execution_mode: "integrated", version: "5", det_weight, rec_weight });
type Definition = ReturnType<typeof custom>;
type Run = { id: string; pipeline_id: string; status: string; final_text: string; document_evaluation?: { character_edits: number; cer: number; exact_match: boolean; line_evaluations?: { character_edits: number }[] } };

async function start(page: Page, request: APIRequestContext, definitions: Definition[]) {
  const ids: string[] = [];
  for (const definition of definitions) {
    const response = await request.post(`${api}/api/pipelines`, { data: definition });
    expect(response.status()).toBe(201);
    ids.push((await response.json()).pipeline_id);
  }
  await page.goto("/");
  await expect(page.locator("input[type=file]")).toBeEnabled();
  await page.locator("input[type=file]").setInputFiles(path.resolve("tests/fixtures/journey-full-image.png"));
  await expect(page.getByAltText("เอกสารที่อัปโหลด")).toBeVisible();
  await page.getByRole("button", { name: "ถัดไป: จัดการ Layout", exact: true }).click();
  await page.getByRole("radio", { name: "ส่งรูปเต็ม", exact: true }).check();
  const confirmed = page.waitForResponse((r) => r.url().endsWith("/global-fields") && r.request().method() === "PUT");
  await page.getByRole("button", { name: "ยืนยัน ROI", exact: true }).click();
  const testCase = await (await confirmed).json();
  expect(testCase.global_fields).toHaveLength(1);
  expect(testCase.global_fields[0].roi).toEqual({ x1: 0, y1: 0, x2: 812, y2: 532 });
  const options = page.getByTestId("pipeline-options");
  await expect(options.getByRole("checkbox").first()).toBeVisible();
  for (const checkbox of await options.getByRole("checkbox").all()) if (await checkbox.isEnabled()) await checkbox.uncheck();
  for (const definition of definitions) await options.getByRole("checkbox", { name: `เลือก ${definition.name}`, exact: true }).check();
  const resultPromise = waitForJobResults(page);
  await page.getByRole("button", { name: "Run OCR", exact: true }).click();
  const result = await (await resultPromise).json();
  expect(result.runs.map((r: Run) => r.status)).toEqual(["success", "success", "success"]);
  await expect(page).toHaveURL(/\/ground-truth\?edit=1$/);
  const runs = Object.fromEntries(definitions.map((definition, index) => [definition.name, result.runs.find((r: Run) => r.pipeline_id === ids[index]) as Run]));
  return { ids, caseId: testCase.id as string, runs };
}

// The GT draft comes from the assistance pipeline, never from a pipeline under test. The user
// reads it against the page and confirms it; here it is checked against the page's known lines.
async function reviewDraftAndAskForScores(page: Page) {
  // The notice names the models the backend actually used for this draft (gt_prefill_service).
  await expect(page.getByTestId("gt-prefill-notice")).toContainText("ฉบับร่างจาก Custom DET v6 (thai_ft_v1) + REC v5 (thai_ft_v6)");
  await expect(page.getByLabel("Ground Truth ทั้งเอกสาร", { exact: true })).toHaveValue(LINES.join("\n"));
  await page.getByRole("button", { name: "ยืนยันเพื่อคำนวณ", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "จัดตำแหน่ง Ground Truth สำหรับรูปเต็ม", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function choose(dialog: Locator, run: Run, status: string) {
  await dialog.getByLabel("Pipeline จัดตำแหน่ง").selectOption(run.id);
  await expect(dialog.locator("fieldset")).toContainText(status);
  await expect(dialog.getByText("กำลังแสดงเอกสาร")).toHaveCount(0); // both viewers have drawn the page
  return dialog.getByRole("button", { name: "ยืนยัน Field ID สำหรับ Pipeline นี้", exact: true });
}

async function calculate(page: Page) {
  const prompt = page.getByRole("dialog", { name: "ตรวจครบทุก Pipeline แล้ว", exact: true });
  await expect(prompt).toBeVisible();
  const evaluation = page.waitForResponse((r) => r.url().endsWith("/evaluate") && r.request().method() === "POST");
  await prompt.getByRole("button", { name: "ตรวจครบแล้ว คำนวณ CER/WER" }).click();
  const response = await evaluation;
  expect(response.status()).toBe(200);
  await expect(page.getByTestId("comparison-scroll")).toBeVisible();
  return (await response.json()).runs as Run[];
}

// Unexpected failures fail the journey. One kind of refusal is part of the product's design and is
// counted instead: the backend renders one page image at a time and answers 429 while it is busy,
// and each viewer retries. The dialog shows the same page in two viewers on top of the page's own.
function watch(page: Page) {
  const problems: string[] = [], busy: string[] = [];
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
  page.on("response", (response) => {
    if (!response.url().startsWith(api) || response.status() < 400) return;
    const entry = `${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`;
    (/^429 GET \/api\/documents\/[0-9a-f-]+\/image$/.test(entry) ? busy : problems).push(entry);
  });
  return { problems, busy };
}

async function summaryRow(page: Page, name: string) {
  const row = page.getByRole("table", { name: "สรุปผลราย Pipeline" }).locator("tbody tr").filter({ hasText: name });
  await expect(row).toHaveCount(1);
  return row;
}

test("Journey C (1/2): a missing region, a misread character, a split line and a stray region", async ({ page, request }) => {
  test.setTimeout(150_000);
  const control = custom("in order", "baseline", "baseline"), missing = custom("missing", "thai_ft_v1", "baseline"), split = custom("split", "thai_ft_v2", "baseline");
  const { problems, busy } = watch(page);
  let ids: string[] = [];
  try {
    const started = await start(page, request, [control, missing, split]);
    ids = started.ids;
    const { runs, caseId } = started;
    // What each model returned is stored as returned (in visual row order).
    expect(runs[control.name].final_text).toBe(LINES.join("\n"));
    expect(runs[missing.name].final_text).toBe([LINES[0], "Invoice No. INV-2569-0043", LINES[2], LINES[4]].join("\n"));
    expect(runs[split.name].final_text).toBe([LINES[0], LINES[1], "Total amount", "1,250.00 THB", LINES[3], LINES[4], "###"].join("\n"));
    await page.screenshot({ path: "test-results/journey/c1-ground-truth-draft.png", fullPage: true });

    const dialog = await reviewDraftAndAskForScores(page);
    // The pipeline that found the same five regions needs nothing.
    await expect(dialog.getByTestId(`alignment-status-${runs[control.name].id}`)).toContainText("✓");
    await expect(dialog.getByTestId(`alignment-status-${runs[missing.name].id}`)).toContainText("✕");
    await expect(dialog.getByTestId(`alignment-status-${runs[split.name].id}`)).toContainText("✕");

    // Four regions for five lines: the gap is located by position and has to be acknowledged.
    let confirm = await choose(dialog, runs[missing.name], "กรอบขาด 1 · กรอบเกิน 0 · กรอบตำแหน่งไม่ตรง 0");
    await expect(dialog.getByTestId("placeholder-gt-3")).toContainText("Field 04 · Field ว่าง · ล็อก");
    await page.screenshot({ path: "test-results/journey/c1-missing-region.png", fullPage: true });
    await confirm.click();
    await expect(dialog.getByTestId(`alignment-status-${runs[missing.name].id}`)).toContainText("✓");

    // Seven regions for five lines. Paired by index everything after the split is off by one,
    // and no sequence of swaps can give two regions the same Field.
    confirm = await choose(dialog, runs[split.name], "กรอบขาด 0 · กรอบเกิน 2 · กรอบตำแหน่งไม่ตรง 4");
    await expect(confirm).toBeDisabled();
    await page.screenshot({ path: "test-results/journey/c1-split-by-index.png", fullPage: true });
    await dialog.getByRole("button", { name: "จับคู่ตามตำแหน่งให้อัตโนมัติ", exact: true }).click();
    await expect(dialog.getByTestId("alignment-auto-note")).toHaveText("จับคู่ตามตำแหน่งแล้ว เปลี่ยน Field ID 3 กรอบ · 1 กรอบไม่ทับ GT ใดจึงไม่ถูกจับคู่ — ตรวจผลแล้วกดยืนยันเพื่อบันทึก");
    await expect(dialog.locator("fieldset")).toContainText("กรอบขาด 0 · กรอบเกิน 1 · กรอบตำแหน่งไม่ตรง 1");
    await page.screenshot({ path: "test-results/journey/c1-split-by-position.png", fullPage: true });
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(dialog.getByTestId(`alignment-status-${runs[split.name].id}`)).toContainText("✓");

    const scored = await calculate(page);
    const score = (definition: Definition) => scored.find((r) => r.id === runs[definition.name].id)!.document_evaluation!;
    // Same regions, same text.
    expect(score(control)).toMatchObject({ character_edits: 0, cer: 0, exact_match: true });
    // One substitution, plus the undetected line and the space that joined it.
    const missingEdits = 1 + length(LINES[3]) + 1;
    expect(missingEdits).toBe(23);
    expect(score(missing).character_edits).toBe(missingEdits);
    expect(score(missing).cer).toBeCloseTo(missingEdits / GT_CHARACTERS, 6);
    expect(score(missing).line_evaluations!.map((l) => l.character_edits)).toEqual([0, 1, 0, length(LINES[3]), 0]);
    // The two parts read as one line; the stray region is three insertions and a separator.
    expect(score(split).character_edits).toBe(4);
    expect(score(split).cer).toBeCloseTo(4 / GT_CHARACTERS, 6);
    expect(score(split).line_evaluations!.map((l) => l.character_edits)).toEqual([0, 0, 0, 0, 0, 3]);
    // The evaluation screen shows the same three error rates, one column per pipeline.
    const table = page.getByTestId("comparison-scroll");
    for (const [definition, edits] of [[control, 0], [missing, missingEdits], [split, 4]] as const) {
      await expect(table).toContainText(definition.name);
      await expect(table).toContainText(percent(edits));
    }
    await page.screenshot({ path: "test-results/journey/c1-evaluation.png", fullPage: true });

    // Stored, not only returned: a fresh read has the same scores and the untouched model text.
    const saved = await (await request.get(`${api}/api/test-cases/${caseId}`)).json();
    for (const definition of [control, missing, split]) {
      const run = saved.runs.find((r: Run) => r.id === runs[definition.name].id) as Run;
      expect(run.document_evaluation!.character_edits).toBe(score(definition).character_edits);
      expect(run.final_text).toBe(runs[definition.name].final_text);
    }
    expect(saved.ground_truth_raw).toBe(LINES.join("\n"));

    // Compare results: the Summary shows these three pipelines with exactly these error rates.
    await page.goto("/matrix");
    for (const [definition, edits] of [[control, 0], [missing, missingEdits], [split, 4]] as const) {
      const row = await summaryRow(page, definition.name);
      await expect(row.locator('[data-label="CER เฉลี่ย"]')).toHaveText(percent(edits));
      await expect(row.locator('[data-label="ประเมินแล้ว / ทดสอบ"]')).toHaveText("1 / 1 ชุด");
      await expect(row).toHaveAttribute("data-status", "complete");
    }
    expect(percent(missingEdits)).toBe("20.18%");
    await page.screenshot({ path: "test-results/journey/c1-summary.png", fullPage: true });
    expect(problems).toEqual([]);
    test.info().annotations.push({ type: "image requests answered 429 and retried", description: String(busy.length) });
    expect(busy.length).toBeLessThanOrEqual(8);
  } finally {
    for (const id of ids) expect((await request.delete(`${api}/api/pipelines/${id}`)).status()).toBe(204);
  }
});

test("Journey C (2/2): two lines in one region, a split line reported right part first, a failed recognition", async ({ page, request }) => {
  test.setTimeout(150_000);
  const merged = custom("merged", "baseline", "thai_ft_v1"), rightFirst = custom("right part first", "baseline", "thai_ft_v2"), empty = custom("empty line", "thai_ft_v1", "thai_ft_v1");
  const { problems, busy } = watch(page);
  let ids: string[] = [];
  try {
    const started = await start(page, request, [merged, rightFirst, empty]);
    ids = started.ids;
    const { runs } = started;
    expect(runs[merged.name].final_text).toBe([LINES[0], LINES[1], LINES[2], `${LINES[3]} ${LINES[4]}`].join("\n"));
    // The upstream listed "1,250.00 THB" before "Total amount"; the stored order is the visual one.
    expect(runs[rightFirst.name].final_text).toBe([LINES[0], LINES[1], "Total amount", "1,250.00 THB", LINES[3], LINES[4]].join("\n"));
    expect(runs[empty.name].final_text).toBe([LINES[0], LINES[1], "", LINES[3], LINES[4]].join("\n"));

    const dialog = await reviewDraftAndAskForScores(page);
    // A region that exists but read nothing is still five regions in place: nothing to align.
    await expect(dialog.getByTestId(`alignment-status-${runs[empty.name].id}`)).toContainText("✓");

    // One region over two lines: it is not guessed, and until the user decides nothing can be saved.
    let confirm = await choose(dialog, runs[merged.name], "กรอบขาด 0 · กรอบเกิน 0 · กรอบตำแหน่งไม่ตรง 1");
    await expect(dialog.getByTestId("alignment-unresolved")).toContainText("มี 1 กรอบที่ทับ GT มากกว่าหนึ่ง Field");
    await expect(confirm).toBeDisabled();
    const choice = dialog.getByLabel("เลือก Field ให้กรอบ DET 4", { exact: true });
    await choice.scrollIntoViewIfNeeded();
    await expect(choice.locator("option")).toHaveText(["ยังไม่ได้เลือก", "Field 04", "Field 05", "ไม่จับคู่ (นับเป็นกรอบเกิน)"]);
    await page.screenshot({ path: "test-results/journey/c2-merged-undecided.png", fullPage: true });
    await choice.selectOption({ label: "Field 04" });
    await expect(dialog.locator("fieldset")).toContainText("กรอบขาด 1 · กรอบเกิน 0 · กรอบตำแหน่งไม่ตรง 0");
    await expect(dialog.getByTestId("placeholder-gt-4")).toContainText("Field 05 · Field ว่าง · ล็อก");
    await page.screenshot({ path: "test-results/journey/c2-merged-assigned.png", fullPage: true });
    await confirm.click();
    await expect(dialog.getByTestId(`alignment-status-${runs[merged.name].id}`)).toContainText("✓");

    // Six regions for five lines.
    confirm = await choose(dialog, runs[rightFirst.name], "กรอบขาด 0 · กรอบเกิน 1 · กรอบตำแหน่งไม่ตรง 3");
    await expect(confirm).toBeDisabled();
    await dialog.getByRole("button", { name: "จับคู่ตามตำแหน่งให้อัตโนมัติ", exact: true }).click();
    await expect(dialog.getByTestId("alignment-auto-note")).toHaveText("จับคู่ตามตำแหน่งแล้ว เปลี่ยน Field ID 3 กรอบ — ตรวจผลแล้วกดยืนยันเพื่อบันทึก");
    await expect(dialog.locator("fieldset")).toContainText("กรอบขาด 0 · กรอบเกิน 0 · กรอบตำแหน่งไม่ตรง 0");
    await confirm.click();
    await expect(dialog.getByTestId(`alignment-status-${runs[rightFirst.name].id}`)).toContainText("✓");

    const scored = await calculate(page);
    const score = (definition: Definition) => scored.find((r) => r.id === runs[definition.name].id)!.document_evaluation!;
    // Whole page: every character is there in reading order. Per line the current contract pairs
    // one region with one line, so the fourth line carries the fifth as insertions and the fifth
    // counts as missing. Known limit (Stage 5 proposal C2-2), pinned here so it cannot drift.
    expect(score(merged)).toMatchObject({ character_edits: 0, exact_match: true });
    expect(score(merged).line_evaluations!.map((l) => l.character_edits)).toEqual([0, 0, 0, 1 + length(LINES[4]), length(LINES[4])]);
    // Stored in visual order, the two parts join left to right whatever order the upstream used.
    expect(score(rightFirst)).toMatchObject({ character_edits: 0, exact_match: true });
    expect(score(rightFirst).line_evaluations!.map((l) => l.character_edits)).toEqual([0, 0, 0, 0, 0]);
    // The region that read nothing stays in the score: its whole line and the joining space.
    const emptyEdits = length(LINES[2]) + 1;
    expect(emptyEdits).toBe(26);
    expect(score(empty).character_edits).toBe(emptyEdits);
    expect(score(empty).exact_match).toBe(false);
    expect(score(empty).line_evaluations!.map((l) => l.character_edits)).toEqual([0, 0, length(LINES[2]), 0, 0]);
    await expect(page.getByTestId("comparison-scroll")).toContainText(percent(emptyEdits));
    await page.screenshot({ path: "test-results/journey/c2-evaluation.png", fullPage: true });

    await page.goto("/matrix");
    for (const [definition, edits] of [[merged, 0], [rightFirst, 0], [empty, emptyEdits]] as const) {
      const row = await summaryRow(page, definition.name);
      await expect(row.locator('[data-label="CER เฉลี่ย"]')).toHaveText(percent(edits));
      await expect(row.locator('[data-label="รันไม่สำเร็จ"]')).toHaveText("0");
    }
    expect(percent(emptyEdits)).toBe("22.81%");
    await page.screenshot({ path: "test-results/journey/c2-summary.png", fullPage: true });
    expect(problems).toEqual([]);
    test.info().annotations.push({ type: "image requests answered 429 and retried", description: String(busy.length) });
    expect(busy.length).toBeLessThanOrEqual(8);
  } finally {
    for (const id of ids) expect((await request.delete(`${api}/api/pipelines/${id}`)).status()).toBe(204);
  }
});
