import { expect, test } from "@playwright/test";
import { mockUX } from "./ux-stability-fixture";

// V-09: OCR that cannot run (the server confirmed the stored source is gone) is disabled and
// explained; a temporary image error does not disable anything; saved results stay visible.
test("confirmed missing source: Run OCR and Auto Layout are off, with the reason", async ({ page }) => {
  const s = await mockUX(page, 2, { groundTruth: true });
  Object.assign(s.record, { source_available: false });
  s.imageStatuses = [404];
  await page.goto("/workflow/ux-case/pipelines");
  await expect(page.getByTestId("source-missing")).toContainText("ไฟล์ต้นฉบับของเอกสารนี้ไม่อยู่ใน storage แล้ว");
  await expect(page.getByTestId("source-missing")).toContainText("ผล OCR คะแนน และการส่งออกที่บันทึกไว้ยังใช้ได้ตามเดิม");
  await expect(page.getByRole("button", { name: "Run OCR", exact: true })).toBeDisabled();
  await page.goto("/workflow/ux-case/layout");
  await expect(page.getByRole("button", { name: "Auto Layout", exact: true })).toBeDisabled();
  await expect(page.getByTestId("source-missing")).toBeVisible();
  expect(s.jobPosts).toBe(0);
  expect(s.autoCalls).toBe(0);
});

test("a temporary image error does not disable OCR", async ({ page }) => {
  const s = await mockUX(page, 2, { groundTruth: true });
  Object.assign(s.record, { source_available: true });
  s.imageStatuses = [503, 503, 503, 503, 503];
  await page.goto("/workflow/ux-case/pipelines");
  await expect(page.getByTestId("document-viewer").getByRole("alert")).toContainText("ภาพยังไม่พร้อมใช้งาน");
  await expect(page.getByTestId("source-missing")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Run OCR", exact: true })).toBeEnabled();
});
