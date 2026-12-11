import { expect, test, type Page } from "@playwright/test";
import { mockUX } from "./ux-stability-fixture";

// Global Debug Mode (REQ-14). The API is mocked so the test controls exactly which values reach
// the page, including values shaped like secrets that must never be drawn.
const SECRETS = ["sk-test-only-credential", "ghp_testonlytoken000000", "postgresql://user:pw@db.internal/ocr", "Bearer abc.def", "raw-provider-payload-marker", "/var/lib/private-path-marker"];

async function open(page: Page) {
  const state = await mockUX(page, 2, { groundTruth: true });
  const run = state.record.runs[0];
  Object.assign(run, { request_id: "req-123", gateway_request_id: "gw-456", processing_time_ms: 812, gateway_duration_ms: 640,
    raw_response: { api_key: SECRETS[0], text: SECRETS[4] } });
  run.fields[0].diagnostics = { request_id: SECRETS[0], gateway_request_id: SECRETS[2], failure_stage: "recognition", http_status: 502,
    api_key: SECRETS[1], authorization: SECRETS[3], attempts: SECRETS[5] };
  await page.route("**/api/analytics/errors**", (route) => route.fulfill({ json: { total: 0, items: [], limit: 50, offset: 0 } }));
  return state;
}

async function pageText(page: Page) {
  return (await page.locator("body").innerText()) + (await page.content());
}

test("Debug Mode is off by default, toggles by keyboard, persists and stays consistent across pages and tabs", async ({ page, context }) => {
  await open(page);
  await page.goto("/workflow/ux-case/ground-truth");
  const toggle = page.getByRole("switch", { name: /Debug Mode/ });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("debug-panel")).toHaveCount(0);
  await expect(page.getByTestId("debug-unavailable")).toHaveCount(0);

  await toggle.focus();
  await page.keyboard.press("Space");
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  const panel = page.getByTestId("debug-panel").first();
  await expect(panel).toContainText("ไม่ใช่การควบคุมสิทธิ์");
  await expect(panel).toContainText("rp1");
  await expect(panel).toContainText("req-123");
  await expect(panel).toContainText("812");
  // SEC-2: the note says what is true. The panel leaves raw responses out; the API does not.
  const note = page.getByTestId("debug-unavailable");
  await expect(note).toContainText("API ยังไม่มีการยืนยันตัวตนและตรวจสิทธิ์");
  await expect(note).toContainText("ยังส่ง raw response มากับข้อมูล Test Case เหมือนเดิม");
  await expect(note).not.toContainText("ยังปิดอยู่");
  expect(await page.evaluate(() => localStorage.getItem("ocrlab.debug-mode"))).toBe("on");

  await page.reload();
  await expect(page.getByRole("switch", { name: /Debug Mode/ })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("debug-panel").first()).toBeVisible();

  // Another page of the app: same preference, its own diagnostics.
  await page.goto("/analytics/errors");
  await expect(page.getByRole("switch", { name: /Debug Mode/ })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("debug-panel")).toContainText("GET /api/analytics/errors");
  await expect(page.getByTestId("debug-panel")).toContainText("ok");

  // A second tab follows a change made in the first one.
  const other = await context.newPage();
  await open(other);
  await other.goto("/history");
  await expect(other.getByRole("switch", { name: /Debug Mode/ })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("switch", { name: /Debug Mode/ }).click();
  await expect(page.getByRole("switch", { name: /Debug Mode/ })).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("debug-panel")).toHaveCount(0);
  await expect(other.getByRole("switch", { name: /Debug Mode/ })).toHaveAttribute("aria-checked", "false");
  expect(await page.evaluate(() => localStorage.getItem("ocrlab.debug-mode"))).toBeNull();
});

test("Debug Mode never draws credential-shaped values, raw responses or OCR text", async ({ page }) => {
  await open(page);
  await page.addInitScript(() => localStorage.setItem("ocrlab.debug-mode", "on"));
  await page.goto("/workflow/ux-case/ground-truth");
  const panel = page.getByTestId("debug-panel").first();
  await expect(panel).toContainText("recognition");
  await expect(panel).toContainText("502");
  await expect(panel).toContainText("2/2"); // derived counts are shown, not withheld
  // The field's request_id and gateway_request_id were credential/URL shaped: shown as withheld.
  await expect(panel.locator(".debug-withheld").first()).toContainText("ซ่อน");
  const text = await pageText(page);
  for (const secret of SECRETS) expect(text, secret).not.toContain(secret);
  await page.screenshot({ path: "test-results/debug-mode/ground-truth-debug-on.png", fullPage: true });
});

test("the toggle is reachable from the mobile menu and the panel does not overflow at 390 px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await page.goto("/workflow/ux-case/ground-truth");
  await page.getByRole("button", { name: "เปิดเมนู" }).click();
  await page.getByRole("switch", { name: /Debug Mode/ }).click();
  await page.getByRole("button", { name: "ปิดเมนู" }).click();
  await expect(page.getByTestId("debug-panel").first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await page.getByTestId("debug-panel").first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: "test-results/debug-mode/ground-truth-debug-390.png", fullPage: true });
});

// ARC-6: the allowlist name of a row repeats inside a group (one per Field, and a run and its
// Fields share names such as request_id), so it cannot be the React key of the row. React only
// warns about repeated keys in a development build; here the keys React holds for the rows are
// read from the page itself.
test("every row of a Debug group has its own React key, with two Fields carrying the same diagnostics", async ({ page }) => {
  const state = await open(page);
  const run = state.record.runs[0];
  run.fields[0].diagnostics = { request_id: "field-1-request", processing_time_ms: 11, http_status: 200 };
  run.fields[1].diagnostics = { request_id: "field-2-request", processing_time_ms: 22, http_status: 200 };
  await page.addInitScript(() => localStorage.setItem("ocrlab.debug-mode", "on"));
  await page.goto("/workflow/ux-case/ground-truth");
  const group = page.getByTestId("debug-panel").first().locator("details").filter({ hasText: "Pipeline p1" });
  await group.evaluate((element) => { (element as HTMLDetailsElement).open = true; });
  // Run request_id + the same name once per Field: three rows that share one allowlist name.
  await expect(group.locator(".debug-row").filter({ hasText: /Request ID|request_id/ })).toHaveCount(3);
  await expect(group).toContainText("field-1-request");
  await expect(group).toContainText("field-2-request");
  const keys = await group.locator(".debug-row").evaluateAll((rows) => rows.map((row) => {
    const fiber = Object.entries(row).find(([name]) => name.startsWith("__reactFiber$"))?.[1] as { key: string | null } | undefined;
    return fiber ? fiber.key : "no fiber";
  }));
  expect(keys.length).toBeGreaterThanOrEqual(9);
  expect(keys).not.toContain("no fiber");
  expect(keys).not.toContain(null);
  expect(new Set(keys).size).toBe(keys.length);
});
