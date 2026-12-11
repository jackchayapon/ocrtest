import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

// Journey E on the real stack, run by scripts/e2e-scenarios.sh with the seed module
// tests.historical_seed: the database was created at Alembic revision 0003_pdf_pages and holds a
// confirmed single-ROI test case written the way that version stored it (three runs, one of them
// flagged as mock output). The backend upgraded it to head when it started. Nothing here writes to
// the record before it is checked.
const api = process.env.E2E_API_URL || "http://127.0.0.1:8100";
type Seeded = { revision: string; document_id: string; test_case_id: string; ground_truth: string; runs: { id: string; pipeline_id: string; name: string; prediction: string; cer: number; mock: boolean }[] };
const seeded = JSON.parse(fs.readFileSync(path.resolve("../backend/.pytest_e2e/scenario/historical.json"), "utf8")) as Seeded;

test("Journey E: a record stored by schema 0003 is upgraded and shown with its results unchanged", async ({ page, request }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  expect(seeded.revision).toBe("0003_pdf_pages");

  // The API after the upgrade: same Ground Truth, same predictions and scores; the mock-flagged run is archived.
  const record = await (await request.get(`${api}/api/test-cases/${seeded.test_case_id}`)).json();
  expect(record.ground_truth_raw).toBe(seeded.ground_truth);
  // The API never returns archived runs, so the archived mock run is absent and every real run is present unchanged.
  for (const run of seeded.runs) {
    const stored = record.runs.find((r: { id: string }) => r.id === run.id);
    if (run.mock) { expect(stored, run.name).toBeUndefined(); continue; }
    expect(stored, run.name).toBeTruthy();
    expect(stored.final_text).toBe(run.prediction);
  }
  expect(record.runs).toHaveLength(seeded.runs.filter((r) => !r.mock).length);

  // History lists it; opening it shows the legacy workspace with the stored ROI image, GT and results.
  await page.goto("/history");
  const link = page.locator(`a[href="/test/${seeded.test_case_id}"]`).first();
  await expect(link).toBeVisible();
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/test/${seeded.test_case_id}$`));
  await expect(page.getByText("ประวัติแบบเดิม", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("historical-0003.png").first()).toBeVisible();
  const real = seeded.runs.filter((r) => !r.mock);
  // Results are shown one Pipeline tab at a time.
  const tabs = page.getByRole("tablist", { name: "เลือกผล Pipeline" });
  for (const run of real) {
    await tabs.getByRole("tab", { name: new RegExp(`^${run.name}`) }).click();
    await expect(page.getByText(run.prediction, { exact: true }).first()).toBeVisible();
  }
  for (const run of seeded.runs.filter((r) => r.mock)) {
    await tabs.getByRole("tab", { name: new RegExp(`^${run.name}`) }).click();
    await expect(page.getByText(run.prediction, { exact: true })).toHaveCount(0);
  }
  // The stored single-ROI Ground Truth is under "ทั้งเอกสาร / ROI" (the page opens on "ราย Field",
  // as it did before this change — recorded in the UX register).
  await page.getByRole("button", { name: "ทั้งเอกสาร / ROI", exact: true }).click();
  await expect(page.locator("body")).toContainText(seeded.ground_truth);
  await expect(page.locator("body")).not.toContainText("mock output");
  await expect(page.locator("main").getByRole("alert")).toHaveCount(0); // outside main: the Next.js route announcer
  await page.screenshot({ path: "test-results/scenario-e-historical.png", fullPage: true });
  expect(errors).toEqual([]);
});
