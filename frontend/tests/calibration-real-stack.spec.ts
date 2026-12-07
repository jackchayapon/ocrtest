import { expect, test, type APIRequestContext } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

// REQ-12 on the real stack: browser -> Next.js -> FastAPI -> PostgreSQL, with real OCR jobs.
// Only the model gateway's HTTP is replaced (tests/upstream_fixture.py): the integrated pipeline
// gets the fixture's "custom" engine answer, so every Field reads two lines ("บริษัท ซีดีจี จำกัด"
// and "ABCD") with the score the fixture returns. The counts below follow from how the data is built, not from the endpoint, so
// the test checks the endpoint as well as the page. The expected mean score is read from the
// stored Field scores (provenance: the pipeline's own score), not assumed.
//
// Not covered here: a sample without confidence. No pipeline reachable in this stack returns a
// result without a score; backend/tests/test_calibration.py covers that case on PostgreSQL rows.
const api = process.env.E2E_API_URL || "http://127.0.0.1:8100";
const OCR = "บริษัท ซีดีจี จำกัด\nABCD"; // what the fixture upstream reads; 24 code points once normalised
const CASES = 4;
// Per case: exact GT (correct), GT with one extra code point (CER 1/25 = 0.04, correct only under
// "CER at most 0.05"), unrelated GT (wrong under both definitions).
const GT = [OCR, `${OCR}x`, "ABCDEFGHIJ"];

async function build(request: APIRequestContext) {
  const config = await (await request.post(`${api}/api/pipelines`, { data: {
    name: `Calibration ${randomUUID()}`, source: "custom", execution_mode: "integrated", version: "6", det_weight: "baseline", rec_weight: "baseline",
  } })).json();
  const cases: string[] = [];
  for (let index = 0; index < CASES; index++) {
    const doc = await (await request.post(`${api}/api/documents`, { multipart: { file: {
      name: `calibration-${index}.png`, mimeType: "image/png", buffer: readFileSync("public/sample-document.png"),
    } } })).json();
    const created = await (await request.post(`${api}/api/test-cases`, { data: {
      document_id: doc.id, workflow: "global", ground_truth_raw: "synthetic disables prefill",
    } })).json();
    const fields = GT.map((gt, i) => ({ id: randomUUID(), field_index: i + 1, source: "manual", ground_truth_raw: gt,
      roi: { x1: 20, y1: 20 + i * 200, x2: 600, y2: 160 + i * 200 } }));
    const saved = await request.put(`${api}/api/test-cases/${created.id}/global-fields`, { data: { fields, confirmed: true } });
    expect(saved.status(), await saved.text()).toBe(200);
    const job = await (await request.post(`${api}/api/test-cases/${created.id}/jobs`, { data: { pipelines: [config.pipeline_id], idempotency_key: randomUUID() } })).json();
    await expect.poll(async () => (await (await request.get(`${api}/api/ocr-jobs/${job.job_id}`)).json()).status, { timeout: 45000 }).toBe("completed");
    const evaluated = await request.post(`${api}/api/test-cases/${created.id}/evaluate`, { data: { mode: "per_field", global_field_ids: fields.map((f) => f.id), require_complete_gt: false, require_spatial_review: false } });
    expect(evaluated.status(), await evaluated.text()).toBe(200);
    cases.push(created.id);
  }
  return { pipelineId: config.pipeline_id as string, pipelineName: config.name as string, cases };
}

type Population = { pipeline_id: string; pipeline_name: string; level: string; samples: number; with_confidence: number; without_confidence: number;
  correct: number; incorrect: number; mean_confidence: number | null; established: boolean; quadrants: Record<string, number> };
async function report(request: APIRequestContext, query: Record<string, string>) {
  const response = await request.get(`${api}/api/analytics/calibration?${new URLSearchParams(query)}`);
  expect(response.status()).toBe(200);
  return response.json() as Promise<{ contract_version: number; probabilistic: boolean; populations: Population[] }>;
}

test("confidence vs correctness on real OCR results: counts, definitions, provenance, contract cohort", async ({ page, request }) => {
  test.setTimeout(240000);
  const { pipelineId, pipelineName, cases } = await build(request);
  const before = await Promise.all(cases.map(async (id) => (await (await request.get(`${api}/api/test-cases/${id}`)).json()).global_fields));
  type Run = { pipeline_id: string; fields: { ocr_text: string; confidence: number | null }[] };
  const stored = (await Promise.all(cases.map(async (id) => ((await (await request.get(`${api}/api/test-cases/${id}`)).json()).runs as Run[])
    .filter((run) => run.pipeline_id === pipelineId).flatMap((run) => run.fields)))).flat();
  expect(stored).toHaveLength(CASES * 3);
  expect(new Set(stored.map((f) => f.ocr_text))).toEqual(new Set([OCR])); // the construction holds
  const scores = stored.map((f) => f.confidence!);
  expect(scores.every((score) => typeof score === "number" && score >= 0.9)).toBe(true); // all above the 0.90 threshold

  // Endpoint: one Field population of this pipeline, built from the data above.
  const exact = await report(request, { pipeline: pipelineId, level: "field" });
  expect(exact.probabilistic).toBe(false); // no pipeline declares its score a calibrated probability
  expect(exact.populations).toHaveLength(1);
  const field = exact.populations[0];
  expect(field).toMatchObject({ pipeline_id: pipelineId, pipeline_name: pipelineName, level: "field", samples: CASES * 3,
    with_confidence: CASES * 3, without_confidence: 0, correct: CASES, incorrect: CASES * 2, established: false });
  expect(field.mean_confidence).toBeCloseTo(scores.reduce((a, b) => a + b, 0) / scores.length, 6);
  expect(field.quadrants).toEqual({ hc_correct: CASES, hc_incorrect: CASES * 2, lc_correct: 0, lc_incorrect: 0 });
  // "CER at most 0.05" also accepts the one-extra-character GT; the unrelated GT stays wrong.
  const lenient = (await report(request, { pipeline: pipelineId, level: "field", correctness: "cer_at_most", max_cer: "0.05" })).populations[0];
  expect([lenient.correct, lenient.incorrect]).toEqual([CASES * 2, CASES]);
  // These results were evaluated under contract v1: the v2 cohort does not see them.
  expect((await report(request, { pipeline: pipelineId, contract_version: "2" })).populations).toEqual([]);
  // A per-Field case gives Field samples only. It is not counted again at result level (one
  // document is never two samples of the same pipeline), so there is no result population.
  expect((await report(request, { pipeline: pipelineId, level: "result" })).populations).toEqual([]);

  // Page: the same numbers through the browser, and it only reads.
  let writes = 0;
  page.on("request", (r) => { if (r.url().startsWith(api) && r.method() !== "GET") writes++; });
  await page.goto("/analytics/calibration");
  await page.getByLabel("Pipeline").selectOption(pipelineId);
  await page.getByLabel("ระดับคะแนน").selectOption("field");
  const card = page.getByTestId("calibration-population");
  await expect(card).toHaveCount(1);
  await expect(card.getByRole("heading", { level: 2 })).toContainText(pipelineName.slice(0, 20));
  await expect(card.getByTestId("calibration-counts")).toContainText(`ตัวอย่าง ${CASES * 3}`);
  await expect(card.getByTestId("calibration-counts")).toContainText("ไม่มีคะแนน 0");
  await expect(card.getByTestId("calibration-status")).toHaveText("เชิงพรรณนาเท่านั้น — ยังสรุปการ calibrate ไม่ได้");
  await expect(card.getByTestId("hc-error-rate")).toHaveText(`66.7% (${CASES * 2}/${CASES * 3})`);
  await expect(page.getByTestId("calibration-notes")).toContainText("คะแนนนี้ไม่ใช่ความน่าจะเป็น");
  await page.getByLabel("นิยาม “ถูก”").selectOption("cer_at_most");
  await expect(card.getByTestId("hc-error-rate")).toHaveText(`33.3% (${CASES}/${CASES * 3})`);
  await page.getByLabel("สัญญาการประเมิน").selectOption("2");
  await expect(card).toHaveCount(0);
  await expect(page.getByText("ยังไม่มีผลที่มีทั้งคะแนนและผลประเมิน")).toBeVisible();
  expect(writes).toBe(0);

  // Read-only: Fields and Ground Truth are unchanged.
  const after = await Promise.all(cases.map(async (id) => (await (await request.get(`${api}/api/test-cases/${id}`)).json()).global_fields));
  expect(after).toEqual(before);
  await request.delete(`${api}/api/pipelines/${pipelineId}`);
});
