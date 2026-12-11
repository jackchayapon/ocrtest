import { expect, test, type Locator, type Page } from "@playwright/test";
import fs from "node:fs";
import type { Comparison, Identity, Pair } from "../types/comparison";
import type { MatrixRow } from "../types";

// Comparison Summary mode (/matrix). Numbers and the five data states are checked against the
// real backend; route fixtures are used only for verdicts and states the shared test database
// cannot be put into on demand (a clear winner, all runs failed, load failure).
const api = process.env.E2E_API_URL || "http://127.0.0.1:8100";
const suffix = `${Date.now()}-${process.pid}`;
const COLUMNS = ["Pipeline", "สถานะข้อมูล", "CER เฉลี่ย ↓", "WER เฉลี่ย ↓", "Exact Match ↑", "ประเมินแล้ว / ทดสอบ", "รันไม่สำเร็จ", "Confidence เฉลี่ย ↑", "เวลาเฉลี่ย ↓"];
const LABEL = { untested: "ยังไม่ทดสอบ", failed: "รันไม่สำเร็จทั้งหมด", unevaluated: "ยังไม่ประเมิน (รอ Ground Truth)", partial: "ประเมินบางส่วน", complete: "ประเมินครบ" };
type Status = keyof typeof LABEL;

// Independent of the component: what the page must show for one /api/matrix row.
const pct = (value: number | null | undefined, digits: number) => value == null ? "—" : `${(value * 100).toFixed(digits)}%`;
function expected(row?: MatrixRow): { status: Status; cells: string[] } {
  const status: Status = !row || row.tests === 0 ? "untested" : row.successful_runs === 0 ? "failed"
    : row.evaluated_runs === 0 ? "unevaluated" : row.evaluated_runs < row.tests ? "partial" : "complete";
  const tested = status !== "untested";
  return { status, cells: [
    LABEL[status], pct(row?.cer, 2), pct(row?.wer, 2), pct(row?.exact_match_rate, 1),
    tested ? `${row!.evaluated_runs} / ${row!.tests} ชุด` : "—", tested ? String(row!.failed_runs) : "—",
    pct(row?.avg_confidence, 1),
    row?.avg_time_ms == null ? "—" : `${(row.avg_time_ms / 1000).toLocaleString("en", { maximumFractionDigits: 2 })} วินาที`,
  ] };
}
const summaryTable = (page: Page) => page.getByRole("table", { name: "สรุปผลราย Pipeline", exact: true });
const modeTab = (page: Page, name: "สรุป" | "ละเอียด") => page.getByRole("tablist", { name: "ระดับรายละเอียด", exact: true }).getByRole("tab", { name, exact: true });
const search = (page: Page) => new URL(page.url()).search;
async function cells(row: Locator) { return (await row.locator("td").allInnerTexts()).map((text) => text.trim()); }

// ---------- real backend ----------
const created: Record<"untested" | "unevaluated" | "partial" | "complete", { id: string; name: string }> = {
  untested: { id: "", name: `Summary untested ${suffix}` }, unevaluated: { id: "", name: `Summary unevaluated ${suffix}` },
  partial: { id: "", name: `Summary partial ${suffix}` }, complete: { id: "", name: `Summary complete ${suffix}` },
};
test.beforeAll(async ({ request }) => {
  for (const entry of Object.values(created)) {
    const response = await request.post(`${api}/api/pipelines`, { data: { name: entry.name, source: "custom", execution_mode: "integrated", version: "6", det_weight: "baseline", rec_weight: "baseline" } });
    expect(response.ok(), await response.text()).toBeTruthy();
    entry.id = (await response.json()).pipeline_id;
  }
  const doc = await (await request.post(`${api}/api/documents`, { multipart: { file: { name: `summary-${suffix}.png`, mimeType: "image/png", buffer: fs.readFileSync("public/sample-document.png") } } })).json();
  const make = async (ground_truth_raw: string | null, pipelines: string[]) => {
    const saved = await request.post(`${api}/api/test-cases`, { data: { document_id: doc.id, roi: { x1: 50, y1: 100, x2: 800, y2: 600 }, ground_truth_raw: null, category_codes: [] } });
    expect(saved.ok(), await saved.text()).toBeTruthy();
    const root = `${api}/api/test-cases/${(await saved.json()).id}`;
    const run = await request.post(`${root}/run`, { data: { pipelines } });
    expect(run.ok(), await run.text()).toBeTruthy();
    if (ground_truth_raw === null) return;
    // Only a confirmed Ground Truth makes a result count as evaluated.
    const confirmed = await request.put(`${root}/ground-truth`, { data: { ground_truth_raw, confirmed: true } });
    expect(confirmed.ok(), await confirmed.text()).toBeTruthy();
  };
  await make("บริษัท ซีดีจี จำกัด", [created.partial.id, created.complete.id]);
  await make(null, [created.partial.id, created.unevaluated.id]);
});
test.afterAll(async ({ request }) => {
  // Deleting a definition keeps its historical results; it only stops leaking enabled
  // configurations into later Run-all tests.
  for (const entry of Object.values(created)) if (entry.id) expect((await request.delete(`${api}/api/pipelines/${entry.id}`)).status()).toBe(204);
});

test("Summary is the default, shows /api/matrix exactly and loads no history", async ({ page, request }) => {
  const requests: URL[] = [];
  page.on("request", (r) => { const url = new URL(r.url()); if (url.pathname.startsWith("/api/")) requests.push(url); });
  await page.goto("/matrix");
  await expect(modeTab(page, "สรุป")).toHaveAttribute("aria-selected", "true");
  await expect(modeTab(page, "ละเอียด")).toHaveAttribute("aria-selected", "false");
  const table = summaryTable(page);
  await expect(table).toBeVisible();
  await expect(page.locator("main .loading-state")).toHaveCount(0);
  expect(search(page)).toBe("");
  // Detailed-only elements are not rendered in Summary.
  await expect(page.getByTestId("comparison-hero")).toHaveCount(0);
  await expect(page.getByRole("table", { name: "Pipeline ทั้งหมด", exact: true })).toHaveCount(0);
  await expect(page.getByRole("tablist", { name: "มุมมองการเปรียบเทียบ", exact: true })).toHaveCount(0);

  // AC-11: a labelled table with column headers in the Excel summary order.
  const headers = table.locator("thead th");
  await expect(headers).toHaveText(COLUMNS);
  expect(await headers.evaluateAll((list) => list.every((th) => th.getAttribute("scope") === "col"))).toBe(true);

  // AC-3: every value equals GET /api/matrix for the same (unfiltered) scope.
  const matrix: MatrixRow[] = await (await request.get(`${api}/api/matrix`)).json();
  const rows = table.locator("tbody tr");
  const shown = await rows.evaluateAll((list) => list.map((tr) => tr.getAttribute("data-pipeline")!));
  expect(shown.length).toBeGreaterThanOrEqual(4);
  expect(new Set(shown).size).toBe(shown.length); // one row per pipeline
  for (const [index, id] of shown.entries()) {
    const want = expected(matrix.find((r) => r.pipeline_id === id)), row = rows.nth(index);
    await expect(row, id).toHaveAttribute("data-status", want.status);
    expect((await cells(row)).slice(1), id).toEqual(want.cells);
  }

  // AC-4: four of the five states from real results created through the API.
  const rowOf = (key: keyof typeof created) => table.locator(`tbody tr[data-pipeline="${created[key].id}"]`);
  const dash = "—";
  expect(await cells(rowOf("untested"))).toEqual([created.untested.name, LABEL.untested, dash, dash, dash, dash, dash, dash, dash]);
  const unevaluated = await cells(rowOf("unevaluated"));
  expect(unevaluated.slice(0, 7)).toEqual([created.unevaluated.name, LABEL.unevaluated, dash, dash, dash, "0 / 1 ชุด", "0"]);
  expect(unevaluated[7]).toMatch(/^\d+\.\d%$/); // Confidence does not depend on Ground Truth
  const partial = await cells(rowOf("partial"));
  expect(partial.slice(0, 2)).toEqual([created.partial.name, LABEL.partial]);
  expect(partial[2]).toMatch(/^\d+\.\d\d%$/);
  expect(partial.slice(5, 7)).toEqual(["1 / 2 ชุด", "0"]);
  const complete = await cells(rowOf("complete"));
  expect(complete.slice(0, 2)).toEqual([created.complete.name, LABEL.complete]);
  expect(complete[2]).toMatch(/^\d+\.\d\d%$/);
  expect(complete.slice(5, 7)).toEqual(["1 / 1 ชุด", "0"]);
  // A missing value is never rendered as a number.
  for (const key of ["untested", "unevaluated"] as const) await expect(rowOf(key)).not.toContainText(/0\.0+%|NaN|undefined|null/);

  // AC-5 on real data: the label appears only when the engine recommends a pipeline.
  const bundle = await (await request.get(`${api}/api/analytics/summary?dashboard=true`)).json();
  const recommendation: string | null = bundle.comparison.overall.recommendation;
  await expect(page.locator(".comparison-recommended")).toHaveCount(recommendation ? 2 : 0);
  await expect(page.getByTestId("summary-conclusion")).toHaveAttribute("data-state", recommendation ? "recommended" : /^(inconclusive|insufficient)$/);

  // AC-6: bounded reads only; no history, no per-case reads, no filter parameters.
  const paths = requests.map((url) => url.pathname);
  expect(paths).toContain("/api/analytics/summary");
  expect(paths).toContain("/api/pipelines");
  expect(paths.filter((p) => p === "/api/history" || p.startsWith("/api/test-cases") || p === "/api/analytics/errors")).toEqual([]);
  for (const url of requests) for (const key of ["document_type_id", "pipeline", "date_from", "date_to", "category", "document", "search", "include_archived"]) expect(url.searchParams.has(key), `${url.pathname} ${key}`).toBe(false);
  expect(requests.filter((url) => url.pathname === "/api/analytics/summary").every((url) => url.search === "?dashboard=true")).toBe(true);

  // AC-2: the same pipelines, in the same order, as "Pipeline ทั้งหมด" in Detailed mode.
  const names = await rows.locator("td:first-child > strong").allInnerTexts();
  await page.getByRole("button", { name: "ดูรายละเอียดทั้งหมด", exact: true }).click();
  const ranking = page.getByRole("table", { name: "Pipeline ทั้งหมด", exact: true });
  await expect(ranking).toBeVisible();
  expect(await ranking.locator("tbody tr td:nth-child(2) > strong").allInnerTexts()).toEqual(names);
  // Detailed mode reads one bounded page of history, exactly as before.
  const history = requests.filter((url) => url.pathname === "/api/history");
  expect(history.length).toBeGreaterThanOrEqual(1);
  expect(history.every((url) => url.searchParams.get("limit") === "21" && url.searchParams.get("offset") === "0")).toBe(true);
});

test("mode lives in the URL: switch without reload, refresh, Back and legacy links", async ({ page }) => {
  await page.goto("/matrix");
  await expect(summaryTable(page)).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __sameDocument: boolean }).__sameDocument = true; });
  const sameDocument = () => page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument === true);

  // Keyboard only (AC-11): the switch is reachable and operable without a pointer.
  await modeTab(page, "สรุป").focus();
  await page.keyboard.press("Tab");
  await expect(modeTab(page, "ละเอียด")).toBeFocused();
  expect(await modeTab(page, "ละเอียด").evaluate((el) => getComputedStyle(el).outlineStyle !== "none" || getComputedStyle(el).boxShadow !== "none")).toBe(true);
  await page.keyboard.press("Enter");
  await expect(modeTab(page, "ละเอียด")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("comparison-hero")).toBeVisible();
  await expect(page.getByRole("tab", { name: "สรุปผล", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(summaryTable(page)).toHaveCount(0);
  expect(search(page)).toBe("?mode=detailed");
  expect(await sameDocument()).toBe(true);

  await page.getByRole("tab", { name: "ตามประเภทเอกสาร", exact: true }).click();
  await expect.poll(() => search(page)).toBe("?mode=detailed&view=by-type");
  await page.reload();
  await expect(modeTab(page, "ละเอียด")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "ตามประเภทเอกสาร", exact: true })).toHaveAttribute("aria-selected", "true");

  // Leaving and coming Back restores the mode that was in the URL.
  await page.goto("/history");
  await expect(page.locator("main h1")).toBeVisible();
  await page.goBack();
  await expect.poll(() => search(page)).toBe("?mode=detailed&view=by-type");
  await expect(modeTab(page, "ละเอียด")).toHaveAttribute("aria-selected", "true");

  // Back to Summary drops both parameters, again without a document load.
  await page.evaluate(() => { (window as unknown as { __sameDocument: boolean }).__sameDocument = true; });
  await modeTab(page, "สรุป").focus();
  await page.keyboard.press("Space");
  await expect(summaryTable(page)).toBeVisible();
  expect(search(page)).toBe("");
  expect(await sameDocument()).toBe(true);
  await page.reload();
  await expect(modeTab(page, "สรุป")).toHaveAttribute("aria-selected", "true");
  await expect(summaryTable(page)).toBeVisible();

  // A link saved before Summary existed still opens the tab it named.
  await page.goto("/matrix?view=by-type");
  await expect(modeTab(page, "ละเอียด")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "ตามประเภทเอกสาร", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("คำแนะนำตามประเภทเอกสาร")).toBeVisible();

  // Obsolete filter parameters are still removed on the default route.
  await page.goto("/matrix?document_type_id=old&pipeline=disabled_old&date_from=2020-01-01&date_to=2020-02-01&include_archived=1&search=hidden");
  await expect(summaryTable(page)).toBeVisible();
  await expect.poll(() => search(page)).toBe("");
});

// ---------- route fixtures: verdicts and edge states ----------
const identity = (pipeline_id: string, pipeline_name: string, active = true): Identity => ({ pipeline_id, pipeline_name, active, retired: !active });
const people = [identity("a", "Alpha OCR"), identity("b", "Beta OCR · ชื่อ Pipeline ที่ยาวมากเพื่อทดสอบการตัดบรรทัดบนจอแคบ"), identity("c", "Gamma OCR"), identity("d", "Delta OCR"), identity("e", "Epsilon OCR"), identity("old", "Retired OCR", false)];
const rowsFixture: MatrixRow[] = [
  { pipeline_id: "a", pipeline_name: "Alpha OCR", tests: 12, successful_runs: 12, failed_runs: 0, evaluated_runs: 12, cer: 0.0312, wer: 0.105, exact_match_rate: 0.75, min_cer: 0, max_cer: 0.2, timed_runs: 12, avg_time_ms: 1234, avg_confidence: 0.912 },
  { pipeline_id: "b", pipeline_name: "Beta OCR", tests: 15, successful_runs: 14, failed_runs: 1, evaluated_runs: 12, cer: 0.0875, wer: 0.2, exact_match_rate: 0.5, min_cer: 0, max_cer: 0.4, timed_runs: 14, avg_time_ms: 15620, avg_confidence: 0.8 },
  { pipeline_id: "c", pipeline_name: "Gamma OCR", tests: 2, successful_runs: 0, failed_runs: 2, evaluated_runs: 0, cer: null, wer: null, exact_match_rate: null, timed_runs: 0, avg_time_ms: null, avg_confidence: null },
  { pipeline_id: "e", pipeline_name: "Epsilon OCR", tests: 3, successful_runs: 3, failed_runs: 0, evaluated_runs: 0, cer: null, wer: null, exact_match_rate: null, timed_runs: 3, avg_time_ms: 900, avg_confidence: 0.66 },
  // A perfect score is a real value and must stay "0.00%", not "—".
  { pipeline_id: "old", pipeline_name: "Retired OCR", tests: 1, successful_runs: 1, failed_runs: 0, evaluated_runs: 1, cer: 0, wer: 0, exact_match_rate: 1, min_cer: 0, max_cer: 0, timed_runs: 1, avg_time_ms: 500, avg_confidence: 1 },
];
type Verdict = "clear" | "inconclusive" | "insufficient";
function comparison(verdict: Verdict, pipelines = people): Comparison {
  const documents = verdict === "insufficient" ? 2 : 6, winner = verdict === "clear" ? "a" : null;
  const pair: Pair = { a: "a", b: "b", documents, test_cases: documents * 2, mean_cer_a: 0.03, mean_cer_b: 0.09, mean_dcer_pp: -6.25, ci95_pp: verdict === "insufficient" ? null : [-8, verdict === "clear" ? -4 : 1], wins: documents, ties: 0, losses: 0, winner, verdict };
  const ranked = pipelines.filter((p) => p.active && ["a", "b"].includes(p.pipeline_id));
  const overall: Comparison["overall"] = {
    recommendation: winner, ranking: ranked.map((p, i) => ({ ...p, score: winner ? 1 - 2 * i : 0, mean_pair_dcer_pp: i ? 6.25 : -6.25 })),
    featured_pair: ranked.length === 2 ? pair : null, pairs: ranked.length === 2 ? [pair] : [], historical_pairs: [], documents: 9,
    cells: pipelines.map((p) => ({ ...p, cer: 0.05, documents, timed_runs: 3, time_seconds: 1.2 })),
    readiness: { x: documents * 2, y: 20, documents, valid_pair: ranked.length === 2, reason: ranked.length === 2 ? null : "ต้องมี Pipeline ที่ใช้งานอยู่อย่างน้อยสองตัวในขอบเขตนี้", reasons: verdict === "insufficient" ? { missing_gt: 3, not_run: 1, failed: 2, other: 0 } : { missing_gt: 0, not_run: 0, failed: 0, other: 0 } },
    scatter: { points: [], common_documents: documents, common_test_cases: documents * 2, cohort_mode: "own", pareto_valid: false },
  };
  return { scope: {}, include_archived: false, pipelines, overall, by_type: [], latest_results: 33, minimum_documents: 5, tie_pp: 0.05, bootstrap_samples: 2000, statistical_unit: "document", computation_ms: 1, actions: { missing_gt: 0, missing_runs: [], failed_runs: [], short_types: [], largest_spread: [], hardest: [] } };
}
async function serve(page: Page, data: Comparison, matrix = rowsFixture) {
  await page.route("**/api/pipelines", (r) => r.fulfill({ json: data.pipelines.filter((p) => p.active).map((p) => ({ pipeline_id: p.pipeline_id, name: p.pipeline_name, enabled: true, source: "custom", execution_mode: "integrated" })) }));
  await page.route("**/api/analytics/summary*", (r) => r.fulfill({ json: { history_cases: 20, latest_results: data.latest_results, matrix, comparison: data } }));
}

test("a clear verdict is the only state that names a winner; five data states and a retired pipeline", async ({ page }) => {
  await serve(page, comparison("clear"));
  await page.goto("/matrix");
  const strip = page.getByTestId("summary-conclusion"), table = summaryTable(page);
  await expect(strip).toHaveAttribute("data-state", "recommended");
  await expect(strip.getByRole("heading", { level: 2 })).toHaveText("แนะนำ: Alpha OCR");
  await expect(strip).toContainText("บนเอกสารชุดเดียวกัน 6 ฉบับ");
  await expect(strip).toContainText("6.25 จุดเปอร์เซ็นต์");
  // Exactly two winner marks: the strip and the winner's own row.
  await expect(page.locator(".comparison-recommended")).toHaveCount(2);
  await expect(table.locator('tr[data-pipeline="a"] .comparison-recommended')).toHaveText("แนะนำ");
  // Ranking first (a, b), then pipelines without a rank in the order the API lists them.
  expect(await table.locator("tbody tr").evaluateAll((list) => list.map((tr) => `${tr.getAttribute("data-pipeline")}:${tr.getAttribute("data-status")}`)))
    .toEqual(["a:complete", "b:partial", "c:failed", "d:untested", "e:unevaluated", "old:complete"]);
  const row = (id: string) => table.locator(`tr[data-pipeline="${id}"]`);
  expect((await cells(row("a"))).slice(1)).toEqual([LABEL.complete, "3.12%", "10.50%", "75.0%", "12 / 12 ชุด", "0", "91.2%", "1.23 วินาที"]);
  expect((await cells(row("b"))).slice(1)).toEqual([LABEL.partial, "8.75%", "20.00%", "50.0%", "12 / 15 ชุด", "1", "80.0%", "15.62 วินาที"]);
  expect((await cells(row("c"))).slice(1)).toEqual([LABEL.failed, "—", "—", "—", "0 / 2 ชุด", "2", "—", "—"]);
  expect((await cells(row("d"))).slice(1)).toEqual([LABEL.untested, "—", "—", "—", "—", "—", "—", "—"]);
  expect((await cells(row("e"))).slice(1)).toEqual([LABEL.unevaluated, "—", "—", "—", "0 / 3 ชุด", "0", "66.0%", "0.9 วินาที"]);
  expect((await cells(row("old"))).slice(1)).toEqual([LABEL.complete, "0.00%", "0.00%", "100.0%", "1 / 1 ชุด", "0", "100.0%", "0.5 วินาที"]);
  await expect(row("old")).toContainText("เก็บถาวร / ปิดใช้งาน");
  await expect(row("a")).not.toContainText("เก็บถาวร");
  // The lowest average is not highlighted as a winner: only the engine's verdict marks a row.
  await expect(table.locator(".comparison-cer-best, .comparison-winner, .comparison-good")).toHaveCount(0);
  // The definitions that keep this table from being read as the paired verdict.
  const notes = page.getByRole("list", { name: "นิยามของตัวเลขในตาราง", exact: true });
  await expect(notes).toContainText("ผลล่าสุดต่อชุดทดสอบ");
  await expect(notes).toContainText("เทียบเป็นคู่บนเอกสารชุดเดียวกัน (ขั้นต่ำ 5 เอกสาร)");
  await expect(notes).toContainText("Excel ของแต่ละชุดทดสอบ");
});

test("inconclusive and insufficient verdicts show no winner and say why", async ({ page }) => {
  await serve(page, comparison("inconclusive"));
  await page.goto("/matrix");
  const strip = page.getByTestId("summary-conclusion");
  await expect(strip).toHaveAttribute("data-state", "inconclusive");
  await expect(strip.getByRole("heading", { level: 2 })).toHaveText("ยังไม่มี Pipeline ที่ชนะชัดเจน");
  await expect(strip).toContainText("ครบ 6 ฉบับแล้ว แต่ผลการเทียบเป็นคู่ยังไม่ชี้ผู้ชนะที่ชัดเจน");
  await expect(page.locator(".comparison-recommended, .comparison-winner, .comparison-good")).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("แนะนำ:");
  await expect(summaryTable(page).locator("tbody tr")).toHaveCount(6);

  await page.unrouteAll({ behavior: "wait" });
  await serve(page, comparison("insufficient"));
  await page.getByRole("button", { name: "รีเฟรช", exact: true }).click();
  await expect(strip).toHaveAttribute("data-state", "insufficient");
  await expect(strip.getByRole("heading", { level: 2 })).toHaveText("ข้อมูลยังไม่พอสรุป");
  await expect(strip).toContainText("คู่หลักมีเอกสารที่เทียบตรงกัน 2 จากขั้นต่ำ 5 ฉบับ — ต้องเพิ่มอีก 3 ฉบับ");
  await expect(strip.getByRole("list", { name: "ชุดทดสอบที่ยังเทียบไม่ได้", exact: true }).getByRole("listitem")).toHaveText(["ยังไม่ยืนยัน Ground Truth 3 ชุด", "ยังไม่รันครบทั้งสอง Pipeline 1 ชุด", "รันไม่สำเร็จ 2 ชุด"]);
  await expect(page.locator(".comparison-recommended, .comparison-winner, .comparison-good")).toHaveCount(0);

  // One active pipeline: there is no pair, and the engine's own reason is shown.
  await page.unrouteAll({ behavior: "wait" });
  await serve(page, comparison("insufficient", [people[0], people[5]]));
  await page.getByRole("button", { name: "รีเฟรช", exact: true }).click();
  await expect(strip).toContainText("ต้องมี Pipeline ที่ใช้งานอยู่อย่างน้อยสองตัวในขอบเขตนี้");
  await expect(strip).toHaveAttribute("data-state", "insufficient");
  await expect(page.locator(".comparison-recommended")).toHaveCount(0);
});

test("loading, load failure with retry, and both empty states", async ({ page }) => {
  // Loading: the mode switch and navigation stay available while the bundle is pending.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/analytics/summary*", async (r) => { await gate; await r.fulfill({ status: 503, json: { detail: "Service unavailable" } }); });
  await page.goto("/matrix");
  await expect(page.locator("main").getByRole("status")).toHaveText("กำลังโหลดผลเปรียบเทียบ…");
  await expect(modeTab(page, "สรุป")).toBeVisible();
  await expect(page.getByRole("button", { name: "รีเฟรช", exact: true })).toBeDisabled();
  release();
  // Failure: a readable message and a way to recover, no stale or partial table.
  const alert = page.locator("main").getByRole("alert");
  await expect(alert).toContainText("ไม่สามารถโหลดผลเปรียบเทียบได้");
  await expect(summaryTable(page)).toHaveCount(0);
  await page.unrouteAll({ behavior: "wait" });
  const empty = comparison("insufficient");
  empty.latest_results = 0;
  await serve(page, empty, []);
  let open!: () => void;
  const hold = new Promise<void>((resolve) => { open = resolve; });
  await page.route("**/api/analytics/summary*", async (r) => { await hold; await r.fallback(); });
  await alert.getByRole("button", { name: "ลองใหม่", exact: true }).click();
  // While the retry is running the old failure is not shown next to the loading state.
  await expect(page.locator("main").getByRole("status")).toHaveText("กำลังโหลดผลเปรียบเทียบ…");
  await expect(page.locator("main").getByRole("alert")).toHaveCount(0);
  open();
  // No results yet: every pipeline is listed as untested and the next step is offered.
  const strip = page.getByTestId("summary-conclusion");
  await expect(strip).toHaveAttribute("data-state", "empty");
  await expect(strip.getByRole("heading", { level: 2 })).toHaveText("ยังไม่มีผลทดสอบ OCR");
  await expect(strip.getByRole("link", { name: "เริ่มทดสอบ OCR", exact: true })).toHaveAttribute("href", "/");
  await expect(page.locator("main").getByRole("alert")).toHaveCount(0);
  await expect(summaryTable(page).locator('tbody tr[data-status="untested"]')).toHaveCount(6);
  await expect(page.locator("main")).not.toContainText(/NaN|undefined|0\/0|0\.0+%/);
  // No pipelines at all: no table, and the way forward is Pipeline settings.
  await page.unrouteAll({ behavior: "wait" });
  const none = comparison("insufficient", []);
  none.latest_results = 0;
  await serve(page, none, []);
  await page.getByRole("button", { name: "รีเฟรช", exact: true }).click();
  await expect(strip).toHaveAttribute("data-state", "no-pipelines");
  await expect(strip.getByRole("link", { name: "ไปที่ตั้งค่า Pipeline", exact: true })).toHaveAttribute("href", "/settings/pipelines");
  await expect(summaryTable(page)).toHaveCount(0);
});

for (const [width, height] of [[1920, 1080], [1440, 900], [1280, 720], [768, 1024], [390, 844], [360, 800]] as const)
  test(`Summary layout ${width}x${height}: no page overflow, table scrolls in its frame or becomes cards`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await serve(page, comparison("clear"));
    await page.goto("/matrix");
    const table = summaryTable(page), wrap = page.locator(".comparison-summary-table .table-wrap");
    await expect(table.locator("tbody tr")).toHaveCount(6);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const cards = width < 1024;
    await expect(table.locator("thead")).toBeVisible({ visible: !cards });
    if (cards) {
      // Every value keeps its column name and stays inside the viewport.
      expect(await table.locator('tr[data-pipeline="b"] td').evaluateAll((list) => list.slice(1).map((td) => getComputedStyle(td, "::before").content.replaceAll('"', "")))).toEqual(COLUMNS.slice(1).map((name) => name.replace(/ [↓↑]$/, "")));
      const edges = await table.locator("tbody td").evaluateAll((list) => list.map((td) => { const box = td.getBoundingClientRect(); return [box.left, box.right, td.scrollWidth - td.clientWidth]; }));
      for (const [left, right, clipped] of edges) { expect(left).toBeGreaterThanOrEqual(0); expect(right).toBeLessThanOrEqual(width); expect(clipped).toBeLessThanOrEqual(1); }
    } else {
      // The frame, not the page, takes any horizontal scroll, and the last column is reachable.
      const box = await wrap.boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      // On the desktop sizes every column is visible without scrolling, on one line per value.
      expect(await wrap.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const wrapped = await table.locator("tbody td.numeric").evaluateAll((list) => list.filter((td) => {
        const range = document.createRange();
        range.selectNodeContents(td);
        return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size > 1;
      }).map((td) => td.textContent));
      expect(wrapped).toEqual([]);
      await wrap.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
      await expect(table.locator('tr[data-pipeline="a"] td').last()).toBeInViewport();
      await wrap.evaluate((el) => { el.scrollLeft = 0; });
    }
    // Nothing overlaps the conclusion strip's action.
    const action = page.getByRole("button", { name: "ดูรายละเอียดทั้งหมด", exact: true });
    await expect(action).toBeInViewport();
    const heading = await page.getByTestId("summary-conclusion").getByRole("heading", { level: 2 }).boundingBox(), button = await action.boundingBox();
    expect(heading!.y + heading!.height <= button!.y || heading!.x + heading!.width <= button!.x).toBe(true);
    await page.screenshot({ path: `test-results/stage4/summary-${width}x${height}.png`, fullPage: true });
  });
