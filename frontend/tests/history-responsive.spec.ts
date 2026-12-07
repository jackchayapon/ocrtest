import { expect, test, type Page } from "@playwright/test";

// V-08: History is a table on desktop and labelled cards on phones and narrow tablets.
// Every row action (Open, status, results, delete, selection) stays reachable without
// sideways scrolling, and nothing is written to the server by these checks.
const pipeline = { pipeline_id: "p1", pipeline_name: "Paddle OCR", active: true, retired: false };
const record = (i: number) => ({
  id: `case-${i}`,
  created_at: "2026-09-29T00:00:00Z",
  page_number: 1,
  categories: [],
  ground_truth_raw: "ก",
  has_ground_truth: true,
  history_status: "success",
  document: { id: `doc-${i}`, filename: `เอกสารทดสอบชื่อยาวมาก-${i}-scan-final-version.png`, page_count: 1, document_type_name: "บัตรประชาชนไทย" },
  runs: [{ id: `run-${i}`, ...pipeline, status: "success", metrics: { cer: 0.125 }, processing_time_ms: 900 }],
});

async function fixtures(page: Page) {
  const writes: string[] = [];
  await page.route("**/api/**", (route) => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204 });
    if (req.method() !== "GET") { writes.push(`${req.method()} ${path}`); return route.fulfill({ status: 500 }); }
    if (path === "/api/history") return route.fulfill({ json: [1, 2, 3].map(record) });
    if (path === "/api/analytics/pipelines") return route.fulfill({ json: [pipeline] });
    return route.fulfill({ json: [] });
  });
  return writes;
}

const noSidewaysScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const inViewport = async (page: Page, locator: ReturnType<Page["locator"]>) => {
  const box = await locator.boundingBox(), width = page.viewportSize()!.width;
  return !!box && box.x >= 0 && box.x + box.width <= width;
};

for (const width of [390, 768]) {
  test(`history rows become cards at ${width}px`, async ({ page }) => {
    const writes = await fixtures(page);
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/history");
    const rows = page.locator(".history-table tbody tr");
    await expect(rows).toHaveCount(3);
    await expect(page.locator(".history-table thead")).toBeHidden();
    expect(await noSidewaysScroll(page)).toBe(true);
    // The table region itself does not need horizontal scrolling either.
    expect(await page.locator(".table-wrap").evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
    // ...nor a nested vertical scroll box: every card flows with the page.
    expect(await page.locator(".table-wrap").evaluate((e) => e.scrollHeight <= e.clientHeight + 1)).toBe(true);
    await rows.last().scrollIntoViewIfNeeded();
    await expect(rows.last().getByRole("link", { name: "เปิด", exact: true })).toBeInViewport();

    const card = rows.first();
    for (const label of ["วันที่สร้าง", "ประเภทเอกสาร", "สถานะ", "ผลล่าสุดตาม Pipeline"]) {
      expect(await card.locator(`td[data-label="${label}"]`).evaluate((e) => getComputedStyle(e, "::before").content)).toBe(`"${label}"`);
    }
    await expect(card).toContainText("CER 12.5%");
    for (const control of [
      card.getByRole("link", { name: "เปิด", exact: true }),
      card.getByRole("button", { name: "ลบประวัติ", exact: true }),
      card.getByRole("checkbox", { name: "เลือกประวัติ case-1" }),
      card.getByRole("link", { name: /เอกสารทดสอบชื่อยาวมาก-1/ }),
    ]) {
      await expect(control).toBeVisible();
      expect(await inViewport(page, control)).toBe(true);
    }

    // A-6: touch targets are at least 24 x 24 px (checkboxes, file-name link, the error button).
    for (const target of [
      card.getByRole("checkbox", { name: "เลือกประวัติ case-1" }),
      card.getByRole("link", { name: /เอกสารทดสอบชื่อยาวมาก-1/ }),
      card.getByRole("button", { name: "ดูข้อผิดพลาด" }),
      page.getByRole("checkbox", { name: "เลือกประวัติที่เห็นในหน้านี้ทั้งหมด" }),
    ]) {
      const box = (await target.boundingBox())!;
      expect(Math.min(box.width, box.height), await target.evaluate((e) => e.outerHTML.slice(0, 60))).toBeGreaterThanOrEqual(24);
    }

    // Select-all moves to the toolbar on cards and works.
    const selectPage = page.getByRole("checkbox", { name: "เลือกประวัติที่เห็นในหน้านี้ทั้งหมด" });
    await expect(selectPage).toHaveCount(1); // the hidden header box is not exposed
    await expect(selectPage).toBeVisible();
    await selectPage.check();
    await expect(page.getByText("เลือกแล้ว 3 รายการ")).toBeVisible();
    await expect(rows.getByRole("checkbox")).toHaveCount(3);
    for (const box of await rows.getByRole("checkbox").all()) await expect(box).toBeChecked();
    await selectPage.uncheck();
    await expect(page.getByText("เลือกแล้ว 0 รายการ")).toBeVisible();

    // Delete opens its confirmation inside the viewport; cancelling sends nothing.
    await card.getByRole("button", { name: "ลบประวัติ", exact: true }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    expect(await inViewport(page, dialog.getByRole("button", { name: "ยืนยันลบประวัติ" }))).toBe(true);
    await dialog.getByRole("button", { name: "ยกเลิก" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(card.getByRole("button", { name: "ลบประวัติ", exact: true })).toBeFocused();
    expect(await page.locator(".skip-link").evaluate((e) => e.getBoundingClientRect().bottom)).toBeLessThanOrEqual(0);

    // A full-page capture of a scrolled page paints fixed elements (the off-screen skip link) at the scroll offset.
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: `test-results/history-responsive/history-${width}.png`, fullPage: true });
    await card.getByRole("link", { name: "เปิด", exact: true }).click();
    await expect(page).toHaveURL(/\/test\/case-1$/);
    expect(writes).toEqual([]);
  });
}

test("history stays a table on desktop", async ({ page }) => {
  const writes = await fixtures(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/history");
  await expect(page.locator(".history-table tbody tr")).toHaveCount(3);
  await expect(page.locator(".history-table thead")).toBeVisible();
  expect(await page.locator(".history-table tbody tr").first().evaluate((e) => getComputedStyle(e).display)).toBe("table-row");
  expect(await page.locator(".history-table").evaluate((e) => e.getBoundingClientRect().width)).toBeGreaterThanOrEqual(960);
  // The header select-all is the one in use; the card-only toolbar box stays hidden.
  await expect(page.locator(".history-select-page")).toBeHidden();
  // Same name as the card-mode box: exactly one of the two is exposed at any width.
  await expect(page.getByRole("checkbox", { name: "เลือกประวัติที่เห็นในหน้านี้ทั้งหมด" })).toHaveCount(1);
  await page.getByRole("checkbox", { name: "เลือกประวัติที่เห็นในหน้านี้ทั้งหมด" }).check();
  await expect(page.getByText("เลือกแล้ว 3 รายการ")).toBeVisible();
  expect(await noSidewaysScroll(page)).toBe(true);
  await page.screenshot({ path: "test-results/history-responsive/history-1440.png", fullPage: true });
  expect(writes).toEqual([]);
});

// MET-10: a CER in the History list that was not calculated under Evaluation Contract v1 says so;
// a v1 score (every older record) is shown exactly as before.
test("history names the Evaluation Contract of a score that is not v1", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await fixtures(page);
  const v2 = { cer: 0.5, contract_version: 2, contract_revision: 2 }, old = { cer: 0.5, contract_version: 2 };
  const whole = (i: number, evaluation: object | null) => ({ ...record(i), workflow: "global", evaluation_mode: "whole_document",
    runs: [{ ...record(i).runs[0], document_evaluation: evaluation }] });
  await page.route("**/api/history*", (route) => route.fulfill({ json: [record(1), whole(2, v2), whole(3, old), whole(4, { cer: 0.125 })] }));
  await page.goto("/history");
  const row = (i: number) => page.locator("tr, article, li").filter({ hasText: `เอกสารทดสอบชื่อยาวมาก-${i}-scan` }).last();
  await expect(row(2)).toContainText("CER 12.5%");
  await expect(row(2).getByTestId("history-contract")).toHaveText("· Evaluation Contract v2");
  await expect(row(3).getByTestId("history-contract")).toContainText("v2 สูตรเดิม (revision 1)");
  await expect(row(1)).toContainText("CER 12.5%");
  await expect(row(1).getByTestId("history-contract")).toHaveCount(0);
  await expect(row(4).getByTestId("history-contract")).toHaveCount(0);
  await expect(page.getByTestId("history-contract")).toHaveCount(2);
});
