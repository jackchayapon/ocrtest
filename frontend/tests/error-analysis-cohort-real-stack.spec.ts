import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

// ARC-2 on the real stack (browser -> Next.js -> FastAPI -> PostgreSQL, real OCR job; only the
// model gateway's HTTP is replaced, by backend/tests/journey_fixture.py). The pipeline below gets
// a detector that misses line 4 of the known page and misreads one character of line 2. Its run is
// confirmed and scored under Evaluation Contract v2 through the API, then read in the browser.
//
// Expected numbers are worked out here from the page's five lines, not read from the application:
//   line 2 "…0042" read as "…0043"  -> 1 substitution (2 -> 3)
//   line 4 not detected             -> every character of the line is a deletion (21)
//   Ground Truth characters         -> the five lines without separators (110)
const api = process.env.E2E_API_URL || "http://127.0.0.1:8100";
const LINES = ["บริษัท ซีดีจี จำกัด", "Invoice No. INV-2569-0042", "Total amount 1,250.00 THB", "วันที่ 7 ธันวาคม 2569", "Tax ID 0105537000001"];
const units = (text: string) => [...text.normalize("NFC")];
const MISSING = units(LINES[3]);
const EDITS = 1 + MISSING.length, GT_CHARACTERS = LINES.reduce((sum, line) => sum + units(line).length, 0);

test("Error Analysis reads one Evaluation Contract cohort at a time and says what it left out", async ({ page, request }) => {
  test.setTimeout(150_000);
  expect([MISSING.length, EDITS, GT_CHARACTERS]).toEqual([21, 22, 110]); // counted by hand as well
  const config = await (await request.post(`${api}/api/pipelines`, { data: {
    name: `Cohort errors ${randomUUID().slice(0, 8)}`, source: "custom", execution_mode: "integrated", version: "5", det_weight: "thai_ft_v1", rec_weight: "baseline",
  } })).json();
  try {
    const doc = await (await request.post(`${api}/api/documents`, { multipart: { file: {
      name: "journey-full-image.png", mimeType: "image/png", buffer: readFileSync("tests/fixtures/journey-full-image.png"),
    } } })).json();
    const created = await (await request.post(`${api}/api/test-cases`, { data: { document_id: doc.id, workflow: "global" } })).json();
    const root = `${api}/api/test-cases/${created.id}`;
    // No Ground Truth yet: the job drafts it with the assistance pipeline, which also gives the GT geometry.
    const field = { id: randomUUID(), field_index: 1, source: "manual", ground_truth_raw: null, roi: { x1: 0, y1: 0, x2: 812, y2: 532 } };
    expect((await request.put(`${root}/global-fields`, { data: { fields: [field], confirmed: true } })).status()).toBe(200);
    const job = await (await request.post(`${root}/jobs`, { data: { pipelines: [config.pipeline_id], idempotency_key: randomUUID() } })).json();
    await expect.poll(async () => (await (await request.get(`${api}/api/ocr-jobs/${job.job_id}`)).json()).status, { timeout: 60_000 }).toBe("completed");
    const run = (await (await request.get(root)).json()).runs.find((r: { pipeline_id: string }) => r.pipeline_id === config.pipeline_id);
    expect(run.status).toBe("success");
    expect(run.final_text).toBe([LINES[0], "Invoice No. INV-2569-0043", LINES[2], LINES[4]].join("\n")); // what the detector returned

    // The user's Ground Truth, then the v2 correspondence (the server's geometry proposal, line 4 missing).
    const text = LINES.join("\n");
    expect((await request.put(`${root}/global-ground-truth`, { data: { fields: [{ id: field.id, ground_truth_raw: text }], ground_truth_raw: text, evaluation_mode: "whole_document" } })).status()).toBe(200);
    const references = (await (await request.get(`${root}/full-image-alignment`)).json()).references as { id: string; text: string; roi: unknown }[];
    expect(references.map((r) => r.text)).toEqual(LINES);
    expect(references.every((r) => r.roi)).toBe(true); // GT geometry from the assistance detector, not from the run under test
    const saved = await request.put(`${root}/full-image-alignment`, { data: { run_id: run.id, references, confirmed_gt: true, contract_version: 2, links: null, extra_box_ids: [] } });
    expect(saved.status(), await saved.text()).toBe(200);
    const evaluated = await request.post(`${root}/evaluate`, { data: { mode: "whole_document" } });
    expect(evaluated.status(), await evaluated.text()).toBe(200);
    const score = (await evaluated.json()).runs.find((r: { id: string }) => r.id === run.id).document_evaluation;
    expect([score.contract_version, score.contract_revision, score.character_edits, score.gt_characters]).toEqual([2, 2, EDITS, GT_CHARACTERS]);

    // ---- Error Analysis page: the link of a test case carries no contract, so v1 is read.
    const sent: URL[] = [];
    page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname === "/api/analytics/errors") sent.push(u); });
    await page.goto(`/analytics/errors?test_case_id=${created.id}`);
    const select = page.getByRole("combobox", { name: "สัญญาการประเมิน", exact: true });
    await expect(select).toHaveValue("1");
    const notice = page.getByTestId("contract-cohort-notice");
    // Scoped to this test case: exactly its one v2 result is reported as left out.
    await expect(notice).toHaveText(/มี 1 ผล.*Evaluation Contract v2.*ไม่นำมาเฉลี่ยรวม.*แสดงเฉพาะ v1/);
    await expect(page.getByText("ยังไม่มีรายละเอียดข้อผิดพลาด")).toBeVisible();
    await expect(page.locator("table.data-table")).toHaveCount(0);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((u) => u.searchParams.get("contract_version") === "1")).toBe(true); // always explicit
    await page.screenshot({ path: "test-results/arc2/errors-v1-cohort.png", fullPage: true });

    // ---- The other cohort, one click away.
    const answer = page.waitForResponse((r) => { const u = new URL(r.url()); return u.pathname === "/api/analytics/errors" && u.searchParams.get("contract_version") === "2"; });
    await page.getByTestId("show-other-contract").click();
    const served = await (await answer).json();
    expect([served.contract_version, served.other_contract_results, served.superseded_results]).toEqual([2, 0, 0]);
    await expect(select).toHaveValue("2");
    await expect(notice).toHaveCount(0); // nothing of this test case is left out of v2
    const expected = new Map<string, number>([["substitution|2|3", 1]]);
    for (const unit of MISSING) expected.set(`deletion|${unit}|`, (expected.get(`deletion|${unit}|`) ?? 0) + 1);
    await expect(page.getByRole("heading", { name: `${expected.size} รูปแบบข้อผิดพลาด · Evaluation Contract v2`, exact: true })).toBeVisible();
    const shown = new Map<string, number>();
    for (const item of served.items as { error_type: string; ground_truth_unit: string | null; ocr_unit: string | null; count: number }[])
      shown.set(`${item.error_type}|${item.ground_truth_unit ?? ""}|${item.ocr_unit ?? ""}`, item.count);
    expect(Object.fromEntries(shown)).toEqual(Object.fromEntries(expected));
    const rows = page.locator("table.data-table tbody tr");
    await expect(rows).toHaveCount(expected.size);
    const counts = (await rows.locator("td:nth-child(5)").allTextContents()).map(Number);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(EDITS); // the events add up to the stored score
    await expect(rows.filter({ hasText: "substitution" })).toHaveCount(1);
    await page.screenshot({ path: "test-results/arc2/errors-v2-cohort.png", fullPage: true });

    // Clearing the filters keeps the cohort being read; a link can name the cohort.
    await page.getByRole("button", { name: "ล้างตัวกรอง", exact: true }).click();
    await expect(select).toHaveValue("2");
    await page.goto(`/analytics/errors?test_case_id=${created.id}&contract_version=2`);
    await expect(page.getByRole("combobox", { name: "สัญญาการประเมิน", exact: true })).toHaveValue("2");
    await expect(page.locator("table.data-table tbody tr")).toHaveCount(expected.size);

    // ---- Evaluation UI: the v2 score is shown with what it is, the sequence comparison apart.
    await page.goto(`/workflow/${created.id}/ground-truth`);
    const note = page.getByTestId("v2-score-note");
    await expect(note).toContainText(`Evaluation Contract v2 · คะแนนรวมตามกลุ่มที่จับคู่ (${EDITS} ข้อผิดพลาด ÷ ${GT_CHARACTERS} อักขระ GT)`);
    await expect(page.getByTestId("v2-sequence-metrics")).toContainText("ไม่ใช่คะแนนหลัก");
    await expect(page.getByTestId("comparison-scroll")).toContainText(`${((EDITS / GT_CHARACTERS) * 100).toFixed(2)}%`);
    await page.screenshot({ path: "test-results/arc2/evaluation-v2-score.png", fullPage: true });
  } finally {
    await request.delete(`${api}/api/pipelines/${config.pipeline_id}`);
  }
});
