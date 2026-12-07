import { expect, test, type Page } from "@playwright/test";

// REQ-12: the confidence-vs-correctness view shows each population on its own, says when the
// data cannot support a conclusion, shows missing confidence as missing, and only reads.
const bins = (filled: Record<number, [number, number, number]>) => Array.from({ length: 10 }, (_, i) => ({
  lower: i / 10, upper: (i + 1) / 10, count: filled[i]?.[0] ?? 0, mean_confidence: filled[i]?.[1] ?? null, accuracy: filled[i]?.[2] ?? null,
}));
const population = (over: Record<string, unknown>) => ({
  pipeline_id: "alpha", pipeline_name: "Alpha", level: "field", confidence_kind: "คะแนน recognition ของ Field (ค่าเฉลี่ยคะแนนบรรทัดที่ pipeline ส่งมา)",
  document_type_id: "type-1", samples: 140, with_confidence: 130, without_confidence: 10, correct: 100, incorrect: 30, mean_confidence: 0.88, accuracy: 100 / 130,
  quadrants: { hc_correct: 80, hc_incorrect: 6, lc_correct: 20, lc_incorrect: 24 }, auto_accepted: 86, high_confidence_error_rate: 6 / 86,
  review_workload: 44, review_coverage: 44 / 130, bins: bins({ 6: [20, 0.65, 0.4], 8: [24, 0.85, 0.7], 9: [86, 0.96, 0.93] }),
  risk_coverage: Array.from({ length: 21 }, (_, i) => ({ threshold: i / 20, accepted: 130 - i * 4, coverage: (130 - i * 4) / 130, risk: 0.3 - i * 0.01 })),
  established: true, not_established_reasons: [], held_out_policy: null, ...over,
});
const report = (populations: unknown[], threshold = 0.9) => ({
  contract_version: 1, threshold, correctness: { definition: "exact", max_cer: null }, probabilistic: false,
  calibration_metrics_note: "ไม่คำนวณ ECE/Brier: ไม่มี pipeline ใดระบุว่าคะแนนเป็นความน่าจะเป็นที่ calibrate แล้ว",
  minimums: { samples: 100, per_class: 10, per_half: 50 }, populations,
});

async function mock(page: Page, body: (url: URL) => unknown) {
  const seen = { calibration: [] as URLSearchParams[], writes: 0 };
  await page.route("**/api/**", async (route) => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() !== "GET") seen.writes++;
    if (url.pathname.endsWith("/analytics/calibration")) { seen.calibration.push(url.searchParams); return route.fulfill({ json: body(url) }); }
    if (url.pathname.endsWith("/pipelines")) return route.fulfill({ json: [{ pipeline_id: "alpha", name: "Alpha", enabled: true }, { pipeline_id: "beta", name: "Beta", enabled: true }] });
    if (url.pathname.endsWith("/document-types")) return route.fulfill({ json: [{ id: "type-1", name: "ใบแจ้งหนี้", active: true, system: false }] });
    return route.fulfill({ json: [] });
  });
  return seen;
}

test("each population on its own: counts, missing confidence, quadrants, diagram, honest status", async ({ page }) => {
  const seen = await mock(page, () => report([
    population({}),
    population({ pipeline_id: "beta", pipeline_name: "Beta", level: "result", document_type_id: null, samples: 12, with_confidence: 9, without_confidence: 3,
      correct: 8, incorrect: 1, established: false, not_established_reasons: ["มีตัวอย่างที่มีคะแนน 9 รายการ (ต้องมีอย่างน้อย 100)"],
      quadrants: { hc_correct: 7, hc_incorrect: 1, lc_correct: 1, lc_incorrect: 0 }, auto_accepted: 8, high_confidence_error_rate: 1 / 8, review_workload: 1, review_coverage: 1 / 9 }),
  ]));
  await page.goto("/analytics/calibration");
  await expect(page.getByRole("heading", { level: 1, name: "ความเชื่อมั่นเทียบความถูกต้อง" })).toBeVisible();
  const cards = page.getByTestId("calibration-population");
  await expect(cards).toHaveCount(2);
  const [alpha, beta] = [cards.nth(0), cards.nth(1)];
  await expect(alpha.getByRole("heading", { level: 2 })).toHaveText(/Alpha · ราย Field · ใบแจ้งหนี้/);
  await expect(alpha.getByTestId("calibration-status")).toHaveText("ข้อมูลพอสำหรับดูรูปแบบ");
  await expect(alpha.getByTestId("calibration-counts")).toContainText("ไม่มีคะแนน 10");
  await expect(alpha.getByTestId("hc-error-rate")).toHaveText("7.0% (6/86)");
  await expect(alpha.getByTestId("calibration-quadrants").getByRole("row", { name: /ความเชื่อมั่นสูง/ })).toHaveText(/80\s*6/);
  await expect(alpha.getByTestId("reliability-diagram").locator("circle")).toHaveCount(3);
  await expect(beta.getByRole("heading", { level: 2 })).toHaveText(/Beta · ทั้งผลลัพธ์ · ไม่ระบุประเภท/);
  await expect(beta.getByTestId("calibration-status")).toHaveText("เชิงพรรณนาเท่านั้น — ยังสรุปการ calibrate ไม่ได้");
  await expect(beta).toContainText("ต้องมีอย่างน้อย 100");
  const notes = page.getByTestId("calibration-notes");
  await expect(notes).toContainText("คะแนนนี้ไม่ใช่ความน่าจะเป็น");
  await expect(notes).toContainText("ไม่อนุมัติผล OCR และไม่แก้ Ground Truth");
  await alpha.getByText("ความเสี่ยงเทียบสัดส่วนที่ยอมรับอัตโนมัติ").click();
  await expect(alpha.getByTestId("risk-coverage").locator("tbody tr")).toHaveCount(21);
  expect(seen.writes).toBe(0);
  await page.screenshot({ path: "test-results/calibration/desktop.png", fullPage: true });
});

test("threshold, correctness and held-out target are sent as typed; one request per change", async ({ page }) => {
  const seen = await mock(page, (url) => report([population({
    held_out_policy: url.searchParams.get("target_risk") ? { target_risk: 0.05, selection_count: 64, evaluation_count: 66, threshold: 0.85, evaluation_coverage: 0.6, evaluation_risk: 0.07, evaluation_accepted: 40 } : null,
  })], Number(url.searchParams.get("threshold") ?? 0.9)));
  await page.goto("/analytics/calibration");
  await expect(page.getByTestId("calibration-population")).toHaveCount(1);
  const before = seen.calibration.length;
  await page.getByLabel("เกณฑ์ความเชื่อมั่นสูง").fill("0.85");
  await expect(page.getByTestId("calibration-quadrants").locator("caption")).toContainText("เกณฑ์ 0.85");
  expect(seen.calibration.length - before).toBe(1);
  expect(seen.calibration.at(-1)!.get("threshold")).toBe("0.85");
  expect(seen.calibration.at(-1)!.has("max_cer")).toBe(false);
  await page.getByLabel("นิยาม “ถูก”").selectOption("cer_at_most");
  await expect.poll(() => seen.calibration.at(-1)!.get("max_cer")).toBe("0.05");
  await page.getByLabel("เป้าหมายความเสี่ยง (ไม่บังคับ)").fill("0.05");
  const policy = page.getByTestId("held-out-policy");
  await expect(policy).toContainText("เกณฑ์ 0.85");
  await expect(policy).toContainText("ยอมรับ 40/66 (60.0%), ผิด 7.0%");
  expect(seen.writes).toBe(0);
});

test("no scored results with confidence: a plain empty state", async ({ page }) => {
  await mock(page, () => report([]));
  await page.goto("/analytics/calibration");
  await expect(page.getByText("ยังไม่มีผลที่มีทั้งคะแนนและผลประเมิน")).toBeVisible();
});

test("phone width: no sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mock(page, () => report([population({})]));
  await page.goto("/analytics/calibration");
  await expect(page.getByTestId("calibration-population")).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: "test-results/calibration/phone.png", fullPage: true });
});

test("an answer in an unexpected shape shows an error instead of breaking the page", async ({ page }) => {
  await mock(page, () => []);
  await page.goto("/analytics/calibration");
  await expect(page.getByRole("alert").filter({ hasText: "ข้อมูลจาก server" })).toHaveText("ข้อมูลจาก server ไม่อยู่ในรูปแบบที่หน้านี้รู้จัก");
  await expect(page.getByRole("heading", { level: 1, name: "ความเชื่อมั่นเทียบความถูกต้อง" })).toBeVisible();
});

// CAL-1: one population holds one unit of observation. Two populations of the same pipeline, level
// and document type that differ only in what one sample is are two cards, each named by its unit.
test("populations are separated and named by their unit of observation", async ({ page }) => {
  const small = { samples: 5, with_confidence: 3, without_confidence: 2, correct: 3, incorrect: 0, established: false, not_established_reasons: ["มีตัวอย่างที่มีคะแนน 3 รายการ (ต้องมีอย่างน้อย 100)"] };
  const seen = await mock(page, (url) => report([
    population({ level: "result", unit: "document", unit_label: "1 ตัวอย่าง = ผลทั้งเอกสารของ 1 ชุดทดสอบ", ...small, correct: 0, incorrect: 3 }),
    population({ level: "result", unit: "roi", unit_label: "1 ตัวอย่าง = ROI เดียวของ 1 ชุดทดสอบแบบเดิม", ...small, without_confidence_reasons: { missing: 1, invalid: 1 } }),
    population({ level: "field", unit: "full_image_field", unit_label: "1 ตัวอย่าง = 1 หน้าที่ส่งเป็น Field เดียว (ส่งรูปเต็ม)", ...small }),
    population({ level: "field", unit: "field", unit_label: "1 ตัวอย่าง = 1 Field ที่ครอปจากเอกสาร" }),
  ].filter((p) => !url.searchParams.get("unit") || (p as { unit?: string }).unit === url.searchParams.get("unit"))));
  await page.goto("/analytics/calibration");
  const cards = page.getByTestId("calibration-population");
  await expect(cards).toHaveCount(4);
  await expect(cards.getByRole("heading", { level: 2 })).toHaveText([
    /Alpha · ทั้งเอกสาร · ใบแจ้งหนี้/, /Alpha · ROI เดียว \(แบบเดิม\) · ใบแจ้งหนี้/, /Alpha · Field เดียวทั้งหน้า \(ส่งรูปเต็ม\) · ใบแจ้งหนี้/, /Alpha · ราย Field · ใบแจ้งหนี้/]);
  expect(await cards.evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-unit")))).toEqual(["document", "roi", "full_image_field", "field"]);
  await expect(cards.nth(1).getByTestId("calibration-unit")).toHaveText("1 ตัวอย่าง = ROI เดียวของ 1 ชุดทดสอบแบบเดิม");
  // Why a sample has no score is shown only when some stored value was unusable.
  await expect(cards.nth(1).getByTestId("calibration-invalid")).toHaveText(/ไม่ได้ส่งมา 1 · ค่าไม่อยู่ในช่วง 0–1 1/);
  await expect(cards.nth(0).getByTestId("calibration-invalid")).toHaveCount(0);
  // The unit is a filter of its own and is sent as chosen.
  await page.getByLabel("หน่วยตัวอย่าง").selectOption("roi");
  await expect(cards).toHaveCount(1);
  expect(seen.calibration.at(-1)!.get("unit")).toBe("roi");
  await expect(cards.getByRole("heading", { level: 2 })).toHaveText(/ROI เดียว \(แบบเดิม\)/);
  expect(seen.writes).toBe(0);
  await page.getByLabel("หน่วยตัวอย่าง").selectOption("");
  await expect(cards).toHaveCount(4);
  await page.screenshot({ path: "test-results/calibration/units.png", fullPage: true });
});
