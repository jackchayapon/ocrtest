import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";

// The backend renders one image at a time, lets one more wait and answers 429 to the rest
// (backend/app/core/workload.py). The mock below copies that admission rule, so a page that asks for
// every thumbnail at once loses most of them, as the Stage 7 visual audit saw on the real stack.
const png = fs.readFileSync("public/sample-document.png");
const samples = Array.from({ length: 8 }, (_, i) => ({
  id: `00000000-0000-4000-8000-00000000000${i}`, document_id: `doc-${i}`, filename: `thumb-${i}.png`, page_number: null,
  roi: { x1: 10, y1: 10, x2: 200, y2: 80 }, ground_truth_raw: `GT ${i}`, updated_at: "2026-12-07T00:00:00Z", source_sha256: null,
  categories: [], source_available: true, field_index: 1, global_field_id: null, test_case_id: `case-${i}`,
}));

async function backend(page: Page, outcome: (doc: string, attempt: number) => "ok" | "busy" | "missing" = () => "ok") {
  const state = { active: 0, waiting: 0, peak: 0, busy: 0, attempts: new Map<string, number>() };
  await page.route("**/api/dataset/samples?*", (route) => route.fulfill({ json: { total: samples.length, items: samples } }));
  await page.route("**/api/documents/*/crop?*", async (route) => {
    const doc = new URL(route.request().url()).pathname.split("/")[3];
    const attempt = (state.attempts.get(doc) ?? 0) + 1;
    state.attempts.set(doc, attempt);
    const planned = outcome(doc, attempt);
    if (planned === "missing") return route.fulfill({ status: 404, json: { detail: "Source file not found" } });
    if (planned === "busy" || (state.active && state.waiting)) {
      state.busy++;
      return route.fulfill({ status: 429, headers: { "Retry-After": "1", "Access-Control-Expose-Headers": "Retry-After" }, json: { detail: "busy" } });
    }
    if (state.active) state.waiting++;
    while (state.active) await new Promise((resolve) => setTimeout(resolve, 20));
    if (state.waiting) state.waiting--;
    state.active++;
    state.peak = Math.max(state.peak, state.active);
    await new Promise((resolve) => setTimeout(resolve, 120));
    state.active--;
    return route.fulfill({ contentType: "image/png", body: png });
  });
  return state;
}

const loaded = (page: Page) => page.locator("table img").evaluateAll((images) => images.filter((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0).length);

test("every Dataset thumbnail loads although the backend renders one image at a time", async ({ page }) => {
  const state = await backend(page);
  await page.goto("/dataset");
  await expect.poll(() => loaded(page), { timeout: 15_000 }).toBe(samples.length);
  expect(state.busy).toBe(0);
  expect(state.peak).toBe(1);
  await expect(page.getByRole("img", { name: "ROI thumb-0.png · Field 01", exact: true })).toBeVisible();
});

test("a thumbnail waits out Retry-After when another user keeps the backend busy", async ({ page }) => {
  const state = await backend(page, (doc, attempt) => (doc === "doc-2" && attempt === 1 ? "busy" : "ok"));
  await page.goto("/dataset");
  await expect.poll(() => loaded(page), { timeout: 15_000 }).toBe(samples.length);
  expect(state.attempts.get("doc-2")).toBe(2);
});

test("a thumbnail whose source is gone says so and can be retried", async ({ page }) => {
  let gone = true;
  await backend(page, (doc) => (doc === "doc-3" && gone ? "missing" : "ok"));
  await page.goto("/dataset");
  const row = page.locator("tbody tr").filter({ hasText: "thumb-3.png" });
  await expect(row.getByRole("alert")).toHaveText("ไม่พบไฟล์ต้นฉบับ ลองใหม่");
  await expect.poll(() => loaded(page), { timeout: 15_000 }).toBe(samples.length - 1);
  gone = false;
  await row.getByRole("button", { name: "ลองใหม่", exact: true }).click();
  await expect.poll(() => loaded(page), { timeout: 15_000 }).toBe(samples.length);
  await expect(row.getByRole("alert")).toHaveCount(0);
});
