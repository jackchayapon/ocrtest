import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// The app served under a context root (company server: /iocrapp) through deploy/nginx/ocrlab.conf.
// Runs only against such a stack, e.g. the production compose stack with a test-only gateway:
//   E2E_CONTEXT_ROOT_URL=http://127.0.0.1:18080/iocrapp npx playwright test context-root
const app = process.env.E2E_CONTEXT_ROOT_URL?.replace(/\/$/, "") ?? "";
const origin = app ? new URL(app).origin : "";
const root = app ? new URL(app).pathname : "";
test.skip(!app || root === "/", "needs E2E_CONTEXT_ROOT_URL with a context root path");
test.describe.configure({ mode: "serial" });

const pages = ["", "/history", "/matrix", "/matrix?mode=detailed", "/dataset", "/settings/pipelines", "/logs",
  "/analytics/errors", "/analytics/calibration"];

/** Everything the browser does that the context root must hold: no request outside it, no failed
 * asset, no console error. */
function watch(page: Page) {
  const outside: string[] = [], bad: string[] = [], errors: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.protocol === "data:" || url.protocol === "blob:") return;
    if (url.origin !== origin || !(url.pathname === root || url.pathname.startsWith(`${root}/`))) outside.push(`${r.method()} ${r.url()}`);
  });
  page.on("response", (r) => {
    if (r.url().includes(`${root}/_next/`) && r.status() !== 200) bad.push(`${r.status()} ${r.url()}`);
  });
  page.on("requestfailed", (r) => {
    if (r.failure()?.errorText !== "net::ERR_ABORTED") bad.push(`failed ${r.url()} ${r.failure()?.errorText}`);
  });
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(e.message));
  return { outside, bad, errors };
}

async function pipeline(request: import("@playwright/test").APIRequestContext) {
  const name = `Context root ${randomUUID().slice(0, 8)}`;
  const created = await request.post(`${app}/api/pipelines`, { data: { name, source: "custom", execution_mode: "integrated", version: "6", det_weight: "baseline", rec_weight: "thai_ft_v1" } });
  expect(created.status()).toBe(201);
  return { name, id: (await created.json()).pipeline_id as string };
}

test("the domain root redirects into the context root; /iocrapp and /iocrapp/ open the app", async ({ page, request }) => {
  const rootResponse = await request.get(`${origin}/`, { maxRedirects: 0 });
  expect(rootResponse.status()).toBe(302);
  expect(rootResponse.headers().location).toBe(root); // a path only: right behind any proxy or port
  const slash = await request.get(`${app}/`, { maxRedirects: 0 });
  expect([200, 308]).toContain(slash.status());
  if (slash.status() === 308) expect(slash.headers().location).toBe(root);
  await page.goto(`${origin}/`); // the one request meant to start outside the context root
  await expect(page).toHaveURL(app);
  const seen = watch(page);
  for (const start of [app, `${app}/`]) {
    await page.goto(start);
    await expect(page).toHaveURL(app);
    await expect(page.getByRole("navigation", { name: "เมนูหลัก" })).toBeVisible();
  }
  expect(seen).toEqual({ outside: [], bad: [], errors: [] });
});

test("every page by direct URL and after a browser refresh: assets load, no console error, nothing leaves the context root", async ({ page }) => {
  const seen = watch(page);
  for (const p of pages) {
    const response = await page.goto(`${app}${p}`);
    expect(response?.status(), p).toBe(200);
    await expect(page).toHaveURL(`${app}${p}`);
    await expect(page.getByRole("main")).toBeVisible();
    await page.waitForLoadState("networkidle");
    await page.reload();
    await expect(page).toHaveURL(`${app}${p}`);
    await page.waitForLoadState("networkidle");
    // CSS applied (not just downloaded): the menu uses the app's stylesheet layout.
    expect(await page.evaluate(() => document.styleSheets.length), p).toBeGreaterThan(0);
    expect(await page.locator("#console-navigation").evaluate((el) => getComputedStyle(el).display), p).not.toBe("inline");
  }
  const icon = await page.locator('link[rel="icon"]').first().getAttribute("href");
  expect(icon?.startsWith(`${root}/`)).toBe(true);
  expect((await page.request.get(`${origin}${icon}`)).status()).toBe(200);
  expect((await page.request.get(`${app}/cursors/draw-crosshair.png`)).status()).toBe(200);
  expect(seen).toEqual({ outside: [], bad: [], errors: [] });
});

test("menu and breadcrumb navigation stay inside the context root, query parameters survive", async ({ page }) => {
  const seen = watch(page);
  await page.goto(app);
  const menu = page.getByRole("navigation", { name: "เมนูหลัก" });
  for (const [label, target] of [["ประวัติ", "/history"], ["เปรียบเทียบ", "/matrix"], ["Dataset", "/dataset"], ["Pipeline", "/settings/pipelines"], ["ทดสอบ OCR", ""]] as const) {
    await menu.getByRole("link", { name: label, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`^${app.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${target}(\\?.*)?$`));
    await expect(page.getByRole("main")).toBeVisible();
  }
  await page.goto(`${app}/matrix?mode=detailed`);
  await page.getByRole("link", { name: "ความเชื่อมั่นเทียบความถูกต้อง" }).click();
  await expect(page).toHaveURL(`${app}/analytics/calibration`);
  await page.getByRole("link", { name: "กลับไปหน้าเปรียบเทียบ" }).click();
  await expect(page).toHaveURL(`${app}/matrix?mode=detailed`);
  // A server-side redirect() keeps the context root and the query.
  const legacy = await page.request.get(`${app}/analytics/categories?include_archived=1&pipeline=p%201`, { maxRedirects: 0 });
  expect(legacy.status()).toBe(307);
  expect(legacy.headers().location).toBe(`${root}/matrix?view=by-type&pipeline=p+1&include_archived=1`);
  await page.goto(`${app}/analytics/categories?include_archived=1`);
  await expect(page).toHaveURL(new RegExp(`^${app.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/matrix\\?`));
  expect(new URL(page.url()).searchParams.get("view")).toBe("by-type");
  await page.goBack();
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`${root}/matrix`));
  expect(seen).toEqual({ outside: [], bad: [], errors: [] });
});

test("unknown pages and API routes answer 404; nothing is served outside the context root but /healthz", async ({ page, request }) => {
  const missing = await page.goto(`${app}/no-such-page`);
  expect(missing?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1, name: "ไม่พบหน้านี้", exact: true })).toBeVisible();
  await expect(page.getByRole("main").getByRole("link", { name: "ไปที่ประวัติ", exact: true })).toHaveAttribute("href", `${root}/history`);
  const api404 = await request.get(`${app}/api/does-not-exist`);
  expect(api404.status()).toBe(404);
  expect(await api404.json()).toEqual({ detail: "Not Found" });
  expect((await request.get(`${app}/api/health`)).status()).toBe(200);
  expect((await request.get(`${origin}/healthz`)).status()).toBe(200);
  for (const outside of ["/api/health", "/api/pipelines", "/history", "/_next/static/chunks/x.js", "/sample-document.png", `${root}-other`, "/docs", "/openapi.json"]) {
    expect((await request.get(`${origin}${outside}`, { maxRedirects: 0 })).status(), outside).toBe(404);
  }
  // A folded or doubled path never reaches FastAPI under another name.
  expect((await request.get(`${origin}${root}//api/health`, { maxRedirects: 0 })).status()).not.toBe(200);
  // FastAPI's trailing-slash redirect comes back inside the context root.
  const slash = await request.get(`${app}/api/pipelines/`, { maxRedirects: 0 });
  if (slash.status() >= 300 && slash.status() < 400) expect(slash.headers().location).toMatch(new RegExp(`^${root}/api/pipelines`));
});

test("the sample document (a public file fetched by hand) loads from inside the context root", async ({ page }) => {
  const seen = watch(page);
  await page.goto(app);
  await expect(page.getByTestId("workload-limits")).toBeVisible();
  const sample = page.waitForResponse((r) => r.url() === `${app}/sample-document.png`);
  const uploaded = page.waitForResponse((r) => r.url() === `${app}/api/documents` && r.request().method() === "POST");
  await page.getByRole("button", { name: "ใช้เอกสารตัวอย่าง", exact: true }).click();
  expect((await sample).status()).toBe(200);
  expect((await uploaded).status()).toBe(201);
  await expect(page.getByAltText("เอกสารที่อัปโหลด")).toBeVisible();
  expect(seen).toEqual({ outside: [], bad: [], errors: [] });
});

test("methods, query strings, headers and bodies reach FastAPI unchanged", async ({ request }) => {
  const created = await pipeline(request);
  const listed = await request.get(`${app}/api/pipelines?available=true`);
  expect(listed.status()).toBe(200);
  expect((await listed.json()).some((p: { pipeline_id: string }) => p.pipeline_id === created.id)).toBe(true);
  const history = await request.get(`${app}/api/history?compact=true&latest=true&limit=1&offset=0&view=summary`);
  expect(history.status()).toBe(200);
  expect(((await history.json()).items ?? []).length).toBeLessThanOrEqual(1);
  const invalid = await request.get(`${app}/api/history?limit=not-a-number`);
  expect(invalid.status()).toBe(422); // FastAPI saw the query string
  expect((await request.delete(`${app}/api/pipelines/${encodeURIComponent(created.id)}`)).status()).toBe(204);
  expect((await request.get(`${app}/api/pipelines`)).headers()["content-type"]).toContain("application/json");
});

test("image upload → Auto Layout → OCR job with progress polling, refresh resumes it → Ground Truth → evaluation → Excel → History and Matrix", async ({ page, request }) => {
  test.setTimeout(240_000);
  const seen = watch(page);
  const { name, id } = await pipeline(request);
  try {
    await page.goto(app);
    await expect(page.getByTestId("workload-limits")).toBeVisible();
    const uploaded = page.waitForResponse((r) => r.url() === `${app}/api/documents` && r.request().method() === "POST");
    await page.locator("input[type=file]").setInputFiles(path.resolve("tests/fixtures/sample-document.jpg"));
    const document = await (await uploaded).json();
    await expect(page).toHaveURL(`${app}?document=${document.id}`);
    await expect(page.getByAltText("เอกสารที่อัปโหลด")).toBeVisible();
    expect(await page.getByAltText("เอกสารที่อัปโหลด").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await page.reload(); // the ?document= URL written by history.replaceState reopens the same upload
    await expect(page.getByAltText("เอกสารที่อัปโหลด")).toBeVisible();
    await page.getByRole("button", { name: "ถัดไป: จัดการ Layout", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`^${origin}${root}/workflow/[^/]+/layout`));
    await page.getByRole("button", { name: "Auto Layout", exact: true }).click();
    await expect(page.getByTestId("global-field-nav")).not.toHaveCount(0);
    const confirmed = page.waitForResponse((r) => r.url().endsWith("/global-fields") && r.request().method() === "PUT");
    await page.getByRole("button", { name: "ยืนยัน ROI", exact: true }).click();
    const testCase = await (await confirmed).json();
    const fields = [...testCase.global_fields].sort((a: { field_index: number }, b: { field_index: number }) => a.field_index - b.field_index);

    const options = page.getByTestId("pipeline-options");
    await expect(options.getByRole("checkbox", { name: `เลือก ${name}`, exact: true })).toBeVisible();
    await expect(options).toHaveAttribute("aria-busy", "false");
    for (const checkbox of await options.getByRole("checkbox").all()) if (await checkbox.isEnabled()) await checkbox.uncheck();
    await options.getByRole("checkbox", { name: `เลือก ${name}`, exact: true }).check();
    let submissions = 0, polls = 0;
    page.on("request", (r) => {
      if (r.url().endsWith("/jobs") && r.method() === "POST") submissions++;
      if (/\/api\/ocr-jobs\/[^/]+$/.test(new URL(r.url()).pathname)) polls++;
    });
    const accepted = page.waitForResponse((r) => r.url() === `${app}/api/test-cases/${testCase.id}/jobs` && r.request().method() === "POST");
    await page.getByRole("button", { name: "Run OCR", exact: true }).click();
    const job = await (await accepted).json();
    expect(job.job_id).toBeTruthy();
    await expect(page.getByTestId("ocr-job-progress")).toBeVisible();
    await expect.poll(() => page.evaluate((caseId) => localStorage.getItem(`ocrlab-job:${caseId}`), testCase.id)).toBe(job.job_id);
    await page.reload(); // resume the accepted job, do not submit another
    await expect(page).toHaveURL(new RegExp(`^${origin}${root}/workflow/${testCase.id}/ground-truth\\?edit=1$`), { timeout: 120_000 });
    expect(submissions).toBe(1);
    expect(polls).toBeGreaterThan(0);
    const result = await (await request.get(`${app}/api/ocr-jobs/${job.job_id}/results`)).json();
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0].status).toBe("success");

    const ocr = new Map((result.runs[0].fields as { global_field_id: string; ocr_text: string }[]).map((f) => [f.global_field_id, f.ocr_text]));
    for (const field of fields) {
      await page.getByLabel(`Ground Truth Field ${String(field.field_index).padStart(2, "0")}`, { exact: true }).fill(ocr.get(field.id) || "synthetic");
    }
    const evaluated = page.waitForResponse((r) => r.url().endsWith("/evaluate"));
    await page.getByRole("button", { name: "ยืนยันเพื่อคำนวณ", exact: true }).click();
    expect((await evaluated).status()).toBe(200);

    await page.getByText("ส่งออก Excel ▾", { exact: true }).click();
    const exportButton = page.getByRole("button", { name: "เอกสารนี้ — Excel (.xlsx)", exact: true });
    await expect(exportButton).toBeEnabled();
    const [workbook] = await Promise.all([page.waitForEvent("download"), exportButton.click()]);
    expect(workbook.suggestedFilename()).toBe("OCRLab_Evaluation.xlsx");
    const saved = test.info().outputPath("context-root.xlsx");
    await workbook.saveAs(saved);
    expect(fs.readFileSync(saved).subarray(0, 2).toString()).toBe("PK"); // a real xlsx (zip)
    await page.keyboard.press("Escape");

    await page.goto(`${app}/history`);
    await expect(page.getByText(document.filename).first()).toBeVisible();
    await page.goto(`${app}/matrix`);
    await expect(page.getByRole("main")).toBeVisible();
    await page.goto(`${app}/logs?test_case_id=${testCase.id}`);
    await expect(page.getByRole("main")).toBeVisible();
    await page.goto(`${app}/test/${testCase.id}`);
    await expect(page.getByRole("main")).toBeVisible();
    expect(seen.outside).toEqual([]);
    expect(seen.bad).toEqual([]);
    expect(seen.errors).toEqual([]);
  } finally {
    await request.delete(`${app}/api/pipelines/${id}`);
  }
});

test("PDF upload, page choice, streamed page run (NDJSON) and Dataset ZIP download", async ({ page, request }) => {
  test.setTimeout(240_000);
  const seen = watch(page);
  const { id } = await pipeline(request);
  try {
    await page.goto(app);
    await expect(page.getByTestId("workload-limits")).toBeVisible();
    const uploaded = page.waitForResponse((r) => r.url() === `${app}/api/documents` && r.request().method() === "POST");
    await page.locator("input[type=file]").setInputFiles(path.resolve("tests/fixtures/two-pages.pdf"));
    const document = await (await uploaded).json();
    expect(document.page_count).toBe(2);
    await page.getByLabel("เลือกหน้า PDF").selectOption("2");
    await expect(page.getByAltText("เอกสารที่อัปโหลด")).toBeVisible();
    await expect(page).toHaveURL(`${app}?document=${document.id}&page=2`);
    expect((await request.get(`${app}/api/documents/${document.id}/pages/2/image`)).status()).toBe(200);

    // The same streamed request the PDF batch panel makes, read in the browser: events arrive one by one.
    const events = await page.evaluate(async ({ base, documentId, pipelineId }) => {
      const response = await fetch(`${base}/api/documents/${documentId}/run-pages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pages: [1, 2], pipelines: [pipelineId], category_codes: [] }) });
      const reader = response.body!.getReader(), decoder = new TextDecoder(), seenAt: { event: string; at: number }[] = [];
      let buffer = "";
      const start = performance.now();
      for (;;) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const lines = buffer.split("\n"); buffer = lines.pop() ?? "";
        for (const line of lines) if (line.trim()) seenAt.push({ event: JSON.parse(line).event, at: performance.now() - start });
        if (done) break;
      }
      return { status: response.status, type: response.headers.get("content-type"), seenAt };
    }, { base: app, documentId: document.id, pipelineId: id });
    expect(events.status).toBe(200);
    expect(events.type).toContain("application/x-ndjson");
    expect(events.seenAt.at(-1)?.event).toBe("batch_finished");
    expect(events.seenAt.length).toBeGreaterThan(2);
    // Not buffered by the proxy: the first event came well before the last one.
    expect(events.seenAt.at(-1)!.at - events.seenAt[0].at).toBeGreaterThan(500);

    // Dataset ZIP of what this test made (synthetic Ground Truth), downloaded by the browser.
    const samples = (await (await request.get(`${app}/api/dataset/samples?limit=200`)).json()).items as { id: string; source_available: boolean }[];
    const ready = samples.filter((s) => s.source_available).slice(0, 1);
    expect(ready).toHaveLength(1); // the image journey above confirmed Ground Truth
    await page.goto(`${app}/dataset`);
    await page.getByRole("checkbox", { name: `เลือก ${ready[0].id}`, exact: true }).check();
    const exportZip = page.getByRole("button", { name: /^ส่งออก ZIP/ });
    await expect(exportZip).toBeEnabled();
    const [archive] = await Promise.all([page.waitForEvent("download"), exportZip.click()]);
    expect(archive.suggestedFilename()).toBe("dataset.zip");
    const zip = test.info().outputPath("context-root.zip");
    await archive.saveAs(zip);
    expect(fs.readFileSync(zip).subarray(0, 2).toString()).toBe("PK");
    expect(seen.outside).toEqual([]);
    expect(seen.bad).toEqual([]);
    expect(seen.errors).toEqual([]);
  } finally {
    await request.delete(`${app}/api/pipelines/${id}`);
  }
});

test("Pipeline Settings and External Providers work through the context root", async ({ page, request }) => {
  const seen = watch(page);
  const providerName = `Context root provider ${randomUUID().slice(0, 8)}`;
  const created = await request.post(`${app}/api/external-providers`, { data: { name: providerName, endpoint: "https://provider.example/api/v1/ocr-text", auth_mode: "none" } });
  expect(created.status()).toBe(201);
  const providerId = (await created.json()).id as string;
  const { name, id } = await pipeline(request);
  try {
    await page.goto(`${app}/settings/pipelines`);
    await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "จัดการ External Providers" }).getByRole("button", { name: `แก้ไข Provider ${providerName}`, exact: true })).toBeVisible();
    const card = page.locator("section").filter({ has: page.getByRole("heading", { name, exact: true }) });
    await card.getByRole("button", { name: "แก้ไข", exact: true }).click();
    await page.getByLabel("ชื่อ Pipeline", { exact: true }).fill(`${name} renamed`);
    const savedResponse = page.waitForResponse((r) => r.url().startsWith(`${app}/api/pipelines/`) && ["PUT", "PATCH"].includes(r.request().method()));
    await page.getByRole("button", { name: "บันทึก Pipeline", exact: true }).click();
    expect((await savedResponse).status()).toBe(200);
    await page.reload();
    await expect(page.getByRole("heading", { name: `${name} renamed`, exact: true })).toBeVisible();
    expect(seen.outside).toEqual([]);
    expect(seen.bad).toEqual([]);
    expect(seen.errors).toEqual([]);
  } finally {
    await request.delete(`${app}/api/pipelines/${id}`);
    await request.delete(`${app}/api/external-providers/${providerId}`);
  }
});
