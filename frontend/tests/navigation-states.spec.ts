import { expect, test } from "@playwright/test";

// Stage 7 visual audit findings on the real stack: page names in the breadcrumb, a Thai page for
// unknown addresses, a clear message for a test case that no longer exists, and the document type
// picker on a phone-width screen.
const missing = "00000000-0000-4000-8000-000000000000";
const crumb = (page: import("@playwright/test").Page) => page.getByRole("navigation", { name: "ตำแหน่งปัจจุบัน" }).locator("strong");

test("the breadcrumb names the page that is open", async ({ page }) => {
  await page.goto("/analytics/errors");
  await expect(crumb(page)).toHaveText("วิเคราะห์ข้อผิดพลาด OCR");
  await page.goto("/settings/pipelines");
  await expect(crumb(page)).toHaveText("ตั้งค่า Pipeline");
  await page.goto("/logs");
  await expect(crumb(page)).toHaveText("บันทึกระบบ");
});

test("an unknown address shows a Thai not-found page with ways back", async ({ page }) => {
  const response = await page.goto("/no-such-page");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1, name: "ไม่พบหน้านี้", exact: true })).toBeVisible();
  await expect(crumb(page)).toHaveText("ไม่พบหน้า");
  await expect(page.getByRole("main").getByRole("link", { name: "ไปหน้าทดสอบ OCR", exact: true })).toHaveAttribute("href", "/");
  await expect(page.getByRole("main").getByRole("link", { name: "ไปที่ประวัติ", exact: true })).toHaveAttribute("href", "/history");
});

for (const [name, url] of [["test detail", `/test/${missing}`], ["workflow", `/workflow/${missing}/layout`]] as const) {
  test(`a ${name} link to a test case that does not exist says so and links to history`, async ({ page }) => {
    await page.goto(url);
    await expect(page.getByRole("main").getByRole("alert")).toHaveText("ไม่พบชุดทดสอบนี้ อาจถูกลบไปแล้วหรือลิงก์ไม่ถูกต้อง");
    await expect(page.getByRole("main").getByRole("link", { name: "กลับไปประวัติ", exact: true })).toHaveAttribute("href", "/history");
  });
}

test("a failed test case request keeps the retry message", async ({ page }) => {
  await page.route(`**/api/test-cases/${missing}`, (route) => route.fulfill({ status: 503, json: { detail: "Service unavailable" } }));
  await page.goto(`/test/${missing}`);
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("โหลดชุดทดสอบไม่ได้ กรุณาลองเปิดอีกครั้ง");
  await expect(page.getByRole("main").getByRole("link", { name: "กลับไปประวัติ" })).toHaveCount(0);
});

test("the document type picker stays readable on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "ประเภทเอกสาร", exact: true });
  await expect(picker).toBeVisible();
  const box = await picker.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(190);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});
