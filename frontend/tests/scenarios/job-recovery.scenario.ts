import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

// Journey D on the real stack, run by scripts/e2e-scenarios.sh: the backend process is killed while
// an OCR job is running (POST /__scenario__/crash ends it with os._exit, like a killed container: no
// shutdown, no lease release) and the runner's supervisor starts a new process on the same database.
// The upstream is the test-only fixture; scenario/plan.json slows it down or fails one model, and
// scenario/requests.jsonl records which crop images each process sent.
const api = process.env.E2E_API_URL || "http://127.0.0.1:8100";
const state = path.resolve("../backend/.pytest_e2e/scenario");
const tag = randomUUID().slice(0, 8);
type Job = { job_id: string; status: string; attempt_count: number; completed_units: number; failed_units: number; total_fields: number; total_pipelines: number; error_code: string | null; safe_error_message: string | null };
type Logged = { pid: number; path: string; params: Record<string, string>; images: string[] };

const plan = (value: object) => fs.writeFileSync(path.join(state, "plan.json"), JSON.stringify(value));
const logged = (): Logged[] => fs.existsSync(path.join(state, "requests.jsonl"))
  ? fs.readFileSync(path.join(state, "requests.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

async function pid(request: APIRequestContext) {
  return (await (await request.get(`${api}/__scenario__/process`)).json()).pid as number;
}

/** Kills the backend and waits until the supervisor has started a different process. */
async function kill(request: APIRequestContext) {
  const before = await pid(request);
  expect((await request.post(`${api}/__scenario__/crash`)).ok()).toBe(true);
  await expect.poll(async () => { try { return await pid(request); } catch { return null; } }, { timeout: 60_000, intervals: [500] }).not.toBe(before);
  await expect.poll(async () => { try { return (await request.get(`${api}/api/health`)).status(); } catch { return 0; } }, { timeout: 60_000 }).toBe(200);
  return before;
}

async function job(request: APIRequestContext, caseId: string) {
  return (await (await request.get(`${api}/api/test-cases/${caseId}/jobs`)).json()) as Job;
}

async function pipeline(request: APIRequestContext, name: string, rec_weight: string) {
  const response = await request.post(`${api}/api/pipelines`, { data: { name, source: "custom", execution_mode: "integrated", version: "5", det_weight: "thai_ft_v1", rec_weight } });
  expect(response.status()).toBe(201);
  return (await response.json()).pipeline_id as string;
}

/** Upload, three Auto Layout Fields, the two given pipelines, Run OCR — all in the browser. */
async function startJob(page: Page, names: string[], beforeRun?: () => void) {
  await page.goto("/");
  // The file input is disabled until the upload limits have loaded (slow while the backend is busy).
  await expect(page.getByTestId("workload-limits")).toBeVisible({ timeout: 60_000 });
  await page.locator("input[type=file]").setInputFiles(path.resolve("public/sample-document.png"));
  await expect(page.getByAltText("เอกสารที่อัปโหลด")).toBeVisible();
  await page.getByRole("button", { name: "ถัดไป: จัดการ Layout", exact: true }).click();
  await page.getByRole("button", { name: "Auto Layout", exact: true }).click();
  await expect(page.getByTestId("global-field-nav")).toHaveCount(3);
  const confirmed = page.waitForResponse((r) => r.url().endsWith("/global-fields") && r.request().method() === "PUT");
  await page.getByRole("button", { name: "ยืนยัน ROI", exact: true }).click();
  const testCase = await (await confirmed).json();
  const options = page.getByTestId("pipeline-options");
  // Wait for the full list (the pipelines created for this scenario come last) before changing it.
  for (const name of names) await expect(options.getByRole("checkbox", { name: `เลือก ${name}`, exact: true })).toBeVisible();
  // While the layout confirmation is still in progress every checkbox is disabled (aria-busy).
  await expect(options).toHaveAttribute("aria-busy", "false");
  for (const checkbox of await options.getByRole("checkbox").all()) if (await checkbox.isEnabled()) await checkbox.uncheck();
  for (const name of names) await options.getByRole("checkbox", { name: `เลือก ${name}`, exact: true }).check();
  // Exactly the scenario's pipelines run; a default selection left checked would change every count.
  await expect(options.getByRole("checkbox", { checked: true })).toHaveCount(names.length);
  beforeRun?.(); // the scenario plan delays every upstream call, Auto Layout included
  const submitted = page.waitForResponse((r) => r.url().endsWith("/jobs") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Run OCR", exact: true }).click();
  expect((await submitted).status()).toBe(202);
  return testCase.id as string;
}

test.beforeEach(() => { fs.mkdirSync(state, { recursive: true }); plan({}); });
test.afterEach(() => plan({}));

test("Journey D: a job interrupted by a killed backend resumes from its checkpoint and ends partly successful", async ({ page, request }) => {
  const good = `Scenario good ${tag}`, failing = `Scenario failing ${tag}`;
  const goodId = await pipeline(request, good, "thai_ft_v1");
  const failingId = await pipeline(request, failing, "baseline");
  plan({ delay_seconds: 2.5, fail_rec_model: "baseline" });
  const caseId = await startJob(page, [good, failing]);
  await expect(page.getByText(/กำลัง|รอคิว|ประมวลผล/).first()).toBeVisible();

  // Kill the process once at least one Field is checkpointed and the job is not finished.
  await expect.poll(async () => { const j = await job(request, caseId); return j.status === "running" && j.completed_units >= 2 && j.completed_units < j.total_fields * j.total_pipelines; }, { timeout: 120_000, intervals: [250] }).toBe(true);
  const before = await job(request, caseId);
  expect(before.attempt_count).toBe(1);
  const firstPid = await kill(request);
  const atKill = logged();

  // The browser keeps following the same job; the new process claims it after the lease expires
  // (90 s) and finishes only the Fields that were not saved.
  await expect(page).toHaveURL(/\/ground-truth\?edit=1&partial=1$|\/ground-truth\?partial=1/, { timeout: 240_000 });
  const after = await job(request, caseId);
  expect(after.job_id).toBe(before.job_id);
  expect(after.attempt_count).toBe(2);
  expect(after.status).toBe("partial_success");
  expect([after.completed_units, after.failed_units]).toEqual([6, 3]);
  await expect(page.getByRole("alert").filter({ hasText: "OCR สำเร็จบางส่วน" })).toBeVisible();

  // Checkpoint: Fields saved before the kill were never sent again; the good pipeline has each Field once.
  const saved = (await (await request.get(`${api}/api/test-cases/${caseId}`)).json()) as { runs: { pipeline_id: string; status: string; fields: { global_field_id: string; status: string; ocr_text: string }[] }[] };
  const goodRun = saved.runs.find((r) => r.pipeline_id === goodId)!, failingRun = saved.runs.find((r) => r.pipeline_id === failingId)!;
  expect(goodRun.fields.map((f) => f.status)).toEqual(["success", "success", "success"]);
  expect(new Set(goodRun.fields.map((f) => f.global_field_id)).size).toBe(3);
  expect(failingRun.fields.map((f) => f.status)).toEqual(["error", "error", "error"]);
  const goodRequests = logged().filter((r) => r.path.endsWith("ocr-results") && r.params.rec_model === "thai_ft_v1" && r.params.engine === "custom");
  const firstProcess = goodRequests.filter((r) => r.pid === firstPid).flatMap((r) => r.images);
  const secondProcess = goodRequests.filter((r) => r.pid !== firstPid).flatMap((r) => r.images);
  const checkpointed = before.completed_units / 2; // both pipelines save each Field together
  expect(new Set([...firstProcess, ...secondProcess]).size).toBe(3);
  expect(secondProcess.length).toBeLessThanOrEqual(3 - checkpointed);
  for (const image of firstProcess.slice(0, checkpointed)) expect(secondProcess).not.toContain(image);
  expect(atKill.length).toBeGreaterThan(0);

  // The browser shows the saved results of the good pipeline after reload.
  await page.reload();
  await expect(page.getByTestId("field-gt-input").first()).toBeVisible();
  await page.screenshot({ path: "test-results/scenario-d-resumed.png", fullPage: true });
});

test("Journey D: a job whose backend is killed on every attempt stops after three and says so", async ({ page, request }) => {
  test.setTimeout(900_000);
  const name = `Scenario slow ${tag}`;
  await pipeline(request, name, "thai_ft_v1");
  const caseId = await startJob(page, [name], () => plan({ delay_seconds: 600 }));
  const pids: number[] = [];
  for (const attempt of [1, 2, 3]) {
    await expect.poll(async () => { const j = await job(request, caseId); return j.status === "running" && j.attempt_count === attempt; }, { timeout: 180_000, intervals: [1000] }).toBe(true);
    await expect.poll(() => logged().filter((r) => r.path.endsWith("ocr-results")).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(attempt);
    pids.push(await kill(request));
  }
  expect(new Set(pids).size).toBe(3);
  await expect.poll(async () => (await job(request, caseId)).status, { timeout: 240_000, intervals: [2000] }).toBe("failed");
  const final = await job(request, caseId);
  expect(final.error_code).toBe("OCR_JOB_RETRY_EXHAUSTED");
  expect(final.attempt_count).toBe(3);
  await expect(page.getByText("งาน OCR หยุดหลังเริ่มประมวลผลอัตโนมัติครบ 3 ครั้ง", { exact: false })).toBeVisible({ timeout: 30_000 });
  // The user can start again: after a stopped job the action is labelled as a re-run.
  await expect(page.getByRole("button", { name: "รัน OCR ใหม่ (ประมวลผลซ้ำ)", exact: true })).toBeEnabled();
  await page.screenshot({ path: "test-results/scenario-d-exhausted.png", fullPage: true });
});
