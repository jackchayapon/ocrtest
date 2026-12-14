import { expect, test, type Page } from "@playwright/test";
import { mockUX } from "./ux-stability-fixture";

// REQ-05/06: every job state the server can report is shown with its own text label (not colour
// only), the numbers come from the server, and nothing estimates the remaining time.
type Job = Record<string, unknown>;
const base = { job_id: "ux-job", test_case_id: "ux-case", pipeline_ids: ["p1", "p2", "p3"], total_fields: 4, total_pipelines: 3,
  completed_pipelines: 1, current_pipeline_id: null, current_field_index: null, started_at: "2026-12-07T05:00:00Z",
  finished_at: null, created_at: "2026-12-07T04:59:58Z", updated_at: "2026-12-07T05:01:05Z", safe_error_message: null,
  run_ids: [], attempt_count: 1, max_attempts: 3, error_code: null };

const states: { name: string; job: Job; badge: string; sentence: string }[] = [
  { name: "queued", job: { status: "queued", completed_units: 0, failed_units: 0, progress_percent: 0, started_at: null, completed_pipelines: 0 }, badge: "รอคิว", sentence: "ส่งงานแล้ว — รอ worker รับงาน" },
  { name: "running", job: { status: "running", completed_units: 5, failed_units: 0, progress_percent: 41.7, current_pipeline_id: "p2", current_field_index: 2 }, badge: "กำลังทำงาน", sentence: "กำลังประมวลผล OCR" },
  { name: "recovering", job: { status: "running", completed_units: 5, failed_units: 1, progress_percent: 41.7, attempt_count: 2, current_pipeline_id: "p2", current_field_index: 3 }, badge: "กำลังกู้คืน · รอบ 2/3", sentence: "กำลังประมวลผล OCR" },
  { name: "completed", job: { status: "completed", completed_units: 12, failed_units: 0, progress_percent: 100, completed_pipelines: 3, finished_at: "2026-12-07T05:02:00Z" }, badge: "✓ เสร็จสิ้น", sentence: "เสร็จสิ้น — OCR และขั้นตอนเตรียมข้อมูลจบแล้ว" },
  { name: "partial_success", job: { status: "partial_success", completed_units: 12, failed_units: 4, progress_percent: 100, completed_pipelines: 3, finished_at: "2026-12-07T05:02:00Z" }, badge: "⚠ สำเร็จบางส่วน", sentence: "งานเสร็จสิ้นบางส่วน" },
  { name: "failed", job: { status: "failed", completed_units: 3, failed_units: 3, progress_percent: 25, finished_at: "2026-12-07T05:02:00Z", safe_error_message: "Pipeline ทั้งหมดล้มเหลว" }, badge: "✕ ล้มเหลว", sentence: "งาน OCR ไม่สำเร็จ" },
  { name: "retry_exhausted", job: { status: "failed", completed_units: 5, failed_units: 0, progress_percent: 41.7, attempt_count: 3, error_code: "OCR_JOB_RETRY_EXHAUSTED", finished_at: "2026-12-07T05:09:00Z", safe_error_message: "งาน OCR หยุดหลังเริ่มประมวลผลอัตโนมัติครบ 3 ครั้ง ผลที่บันทึกแล้วยังอยู่ครบ" }, badge: "✕ หยุดหลังลองครบ 3 รอบ", sentence: "งาน OCR ไม่สำเร็จ" },
  { name: "cancelled", job: { status: "cancelled", completed_units: 2, failed_units: 0, progress_percent: 16.7, finished_at: "2026-12-07T05:01:30Z" }, badge: "ยกเลิกแล้ว", sentence: "งาน OCR ถูกยกเลิก" },
];

async function show(page: Page, job: Job) {
  const s = await mockUX(page, 4, { groundTruth: true });
  const full = { ...base, ...job };
  await page.route("**/api/test-cases/ux-case/jobs", (route) => route.fulfill({ json: full, status: route.request().method() === "POST" ? 202 : 200 }));
  await page.route("**/api/ocr-jobs/ux-job", (route) => route.fulfill({ json: full }));
  await page.route("**/api/ocr-jobs/ux-job/results", (route) => route.fulfill({ json: { test_case_id: "ux-case", runs: [] } }));
  await page.goto("/workflow/ux-case/pipelines");
  return s;
}

test("a job status the page does not know is labelled as unknown and the page keeps working", async ({ page }) => {
  // Also without run_ids: an incomplete answer must not break the page (it did, in the debug entries).
  await show(page, { status: "paused_by_newer_server", completed_units: 0, failed_units: 0, progress_percent: 0, run_ids: undefined });
  const progress = page.getByTestId("ocr-job-progress");
  await expect(progress).toHaveAttribute("data-job-state", "unknown");
  await expect(progress.getByTestId("ocr-job-state")).toHaveText("ไม่ทราบสถานะ");
  await expect(page.getByRole("link", { name: /2\. Global Layout/ })).toBeVisible();
});

for (const { name, job, badge, sentence } of states) {
  test(`job state ${name}: text label, server numbers, no estimate`, async ({ page }) => {
    const s = await show(page, job);
    const progress = page.getByTestId("ocr-job-progress");
    await expect(progress).toHaveAttribute("data-job-state", name);
    await expect(progress.getByTestId("ocr-job-state")).toHaveText(badge);
    // A finished job first re-reads its saved results, which has its own sentence.
    if (["completed", "partial_success"].includes(name)) await expect(progress).toContainText(new RegExp(`${sentence}|กำลังเปิดผลลัพธ์ — ตรวจข้อมูลที่บันทึก`));
    else await expect(progress).toContainText(sentence);
    const done = job.completed_units as number;
    if (done < 12) await expect(progress).toContainText(`${job.progress_percent}% · ประมวลผลแล้ว: ${done} / 12 รายการ`);
    else await expect(progress).toContainText("อ่าน OCR ครบแล้ว 12/12 รายการ");
    await expect(progress).toContainText(`ล้มเหลว: ${job.failed_units}`);
    await expect(progress.getByTestId("ocr-job-recovery")).toHaveCount(name === "recovering" ? 1 : 0);
    if (name === "recovering") await expect(progress.getByTestId("ocr-job-recovery")).toContainText("รอบที่ 2 จากสูงสุด 3 รอบ");
    const text = await progress.innerText();
    for (const estimate of ["เหลืออีก", "ETA", "ประมาณ", "คาดว่า"]) expect(text).not.toContain(estimate);
    await progress.getByText("ตัวเลขเหล่านี้หมายถึงอะไร").click();
    await expect(progress).toContainText("ระบบไม่ประมาณเวลาที่เหลือ");
    await expect(progress).toContainText("4 Field × 3 Pipeline = 12 รายการ");
    // Looking at a job never starts another one. ARC-12: once its results were opened in this tab
    // (lib/job-navigation acknowledgeJob; this fixture has no usable result, so the test records it
    // directly), a finished job is not re-read on reload and every state shows its own sentence.
    await page.evaluate(() => sessionStorage.setItem("ocrlab-job:ux-case:opened", "ux-job"));
    await page.reload();
    await expect(page.getByTestId("ocr-job-progress")).toHaveAttribute("data-job-state", name);
    const headline = page.getByTestId("ocr-job-progress").locator("p.font-semibold").first();
    await expect(headline).toContainText(sentence);
    await expect(headline).not.toContainText("กำลังเปิดผลลัพธ์");
    expect(s.jobPosts).toBe(0);
    if (["recovering", "partial_success", "retry_exhausted"].includes(name)) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByTestId("ocr-job-progress").scrollIntoViewIfNeeded();
      await page.getByTestId("ocr-job-progress").screenshot({ path: `test-results/job-progress/${name}-390.png` });
    }
  });
}

test("a job still running when the page opens is brought into view once", async ({ page }) => {
  // The progress panel sits below the locked Pipeline list (far below the fold on a phone).
  await page.setViewportSize({ width: 390, height: 844 });
  await show(page, states.find((s) => s.name === "running")!.job);
  await expect(page.getByTestId("ocr-job-progress")).toBeInViewport();
  const settled = await page.evaluate(() => window.scrollY);
  expect(settled).toBeGreaterThan(0);
  // Polling updates must not keep pulling the page back.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(2500);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test("a finished job does not move the page", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => sessionStorage.setItem("ocrlab-job:ux-case:opened", "ux-job"));
  await show(page, states.find((s) => s.name === "failed")!.job);
  await expect(page.getByTestId("ocr-job-progress")).toHaveAttribute("data-job-state", "failed");
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});
