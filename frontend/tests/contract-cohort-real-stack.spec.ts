import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

// Contract V2 cohort on the real stack (browser -> Next.js -> FastAPI -> PostgreSQL, real OCR job;
// only the model gateway's HTTP is replaced). A result evaluated now is a v1 result. The v2 view
// of the dashboard must leave it out and say how many v1 results it left out, with the count the
// server computed, and the v1 view must count it.
const api = process.env.E2E_API_URL || "http://127.0.0.1:8100";

test("dashboard cohort selector: v1 results are counted in v1 and reported as left out in v2", async ({ page, request }) => {
  test.setTimeout(120000);
  const config = await (await request.post(`${api}/api/pipelines`, { data: {
    name: `Cohort ${randomUUID()}`, source: "custom", execution_mode: "integrated", version: "6", det_weight: "baseline", rec_weight: "baseline",
  } })).json();
  try {
    const doc = await (await request.post(`${api}/api/documents`, { multipart: { file: {
      name: "cohort.png", mimeType: "image/png", buffer: readFileSync("public/sample-document.png"),
    } } })).json();
    const created = await (await request.post(`${api}/api/test-cases`, { data: { document_id: doc.id, workflow: "global", ground_truth_raw: "synthetic disables prefill" } })).json();
    const fields = [{ id: randomUUID(), field_index: 1, source: "manual", ground_truth_raw: "บริษัท ซีดีจี จำกัด", roi: { x1: 20, y1: 20, x2: 600, y2: 160 } }];
    expect((await request.put(`${api}/api/test-cases/${created.id}/global-fields`, { data: { fields, confirmed: true } })).status()).toBe(200);
    const job = await (await request.post(`${api}/api/test-cases/${created.id}/jobs`, { data: { pipelines: [config.pipeline_id], idempotency_key: randomUUID() } })).json();
    await expect.poll(async () => (await (await request.get(`${api}/api/ocr-jobs/${job.job_id}`)).json()).status, { timeout: 45000 }).toBe("completed");
    expect((await request.post(`${api}/api/test-cases/${created.id}/evaluate`, { data: { mode: "per_field", global_field_ids: fields.map((f) => f.id), require_complete_gt: false, require_spatial_review: false } })).status()).toBe(200);

    const summary = async (version: 1 | 2) => (await (await request.get(`${api}/api/analytics/summary?contract_version=${version}`)).json()) as { contract_version: number; evaluated_results: number; other_contract_results: number };
    const [v1, v2] = [await summary(1), await summary(2)];
    expect(v1.contract_version).toBe(1);
    expect(v1.evaluated_results).toBeGreaterThanOrEqual(1); // includes the result just evaluated
    expect(v2.contract_version).toBe(2);
    expect(v2.other_contract_results).toBeGreaterThanOrEqual(1); // the same result, left out of v2

    const sent: URL[] = [];
    page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname === "/api/analytics/summary") sent.push(u); });
    await page.goto("/matrix?mode=detailed");
    const select = page.getByRole("combobox", { name: "สัญญาการประเมิน", exact: true });
    await expect(select).toHaveValue("1");
    // Compare with the answer to the page's own v2 request: other workers may add results meanwhile.
    const answer = page.waitForResponse((r) => { const u = new URL(r.url()); return u.pathname === "/api/analytics/summary" && u.searchParams.get("contract_version") === "2"; });
    await select.selectOption("2");
    const served = (await (await answer).json()) as { contract_version: number; other_contract_results: number };
    expect(served.contract_version).toBe(2);
    expect(served.other_contract_results).toBeGreaterThanOrEqual(v2.other_contract_results);
    const notice = page.getByTestId("contract-cohort-notice");
    await expect(notice).toHaveText(new RegExp(`มี ${served.other_contract_results} ผล.*Evaluation Contract v1.*ไม่นำมาเฉลี่ยรวม.*แสดงเฉพาะ v2`));
    expect(sent.some((u) => u.searchParams.get("contract_version") === "2")).toBe(true);
  } finally {
    await request.delete(`${api}/api/pipelines/${config.pipeline_id}`);
  }
});
