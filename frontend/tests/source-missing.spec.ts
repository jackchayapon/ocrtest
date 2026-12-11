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

// ARC-5: only the request that opens the test case says whether the source file exists. The
// answer to a save does not carry that fact (as the real server's does not); the notice and the
// disabled controls must outlive the save.
test("the missing-source notice and the disabled Auto Layout outlive a saved change", async ({ page }) => {
  const s = await mockUX(page, 2);
  Object.assign(s.record, { source_available: false });
  s.imageStatuses = [404];
  let saves = 0;
  await page.route("**/api/test-cases/ux-case/global-fields", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    saves++;
    const answer: Record<string, unknown> = { ...s.record, global_fields: route.request().postDataJSON().fields };
    delete answer.source_available; // PUT /global-fields answers without it
    return route.fulfill({ json: answer });
  });
  await page.goto("/workflow/ux-case/layout");
  await expect(page.getByTestId("source-missing")).toBeVisible();
  await expect(page.getByRole("button", { name: "Auto Layout", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "ลบ Field 02", exact: true }).click();
  await page.getByRole("button", { name: "บันทึก Layout ฉบับร่าง", exact: true }).click();
  await expect(page.getByText("บันทึก Layout ฉบับร่างแล้ว")).toBeVisible();
  expect(saves).toBe(1);
  await expect(page.getByTestId("global-field-nav")).toHaveCount(1);
  await expect(page.getByTestId("source-missing")).toBeVisible();
  await expect(page.getByRole("button", { name: "Auto Layout", exact: true })).toBeDisabled();
  expect(s.autoCalls).toBe(0);
});
