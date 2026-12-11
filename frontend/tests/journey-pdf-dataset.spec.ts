import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { waitForJobResults } from "./job-results";

// Journey B and A/H end to end in the browser on the isolated real backend (test-only upstream):
// a multi-page PDF, page 2, Auto Layout, one OCR job, Ground Truth typed in the browser, evaluation,
// then the files the browser actually downloads — the evaluation workbook and the Dataset ZIP —
// are opened and checked against the API and against the page image the backend serves.
const api = process.env.E2E_API_URL || "http://127.0.0.1:8100";
const tag = randomUUID().slice(0, 8);
type Field = { global_field_id: string; status: string; ocr_text: string; evaluation?: { cer: number } | null };
type Run = { id: string; pipeline_id: string; status: string; fields: Field[] };

function python(script: string, ...args: string[]) {
  const executable = process.env.E2E_PYTHON;
  if (!executable) throw new Error("E2E_PYTHON is required to open the downloaded files");
  return JSON.parse(execFileSync(executable, ["-I", "-c", script, ...args], { encoding: "utf8" }));
}

const escapeLabel = (text: string) => text.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\n/g, "\\n");

test("Journey B + A/H: PDF page 2 → layout → OCR → GT → evaluation → Excel and Dataset ZIP downloaded by the browser", async ({ page, request }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const name = `Journey B ${tag}`;
  const created = await request.post(`${api}/api/pipelines`, { data: { name, source: "custom", execution_mode: "integrated", version: "5", det_weight: "thai_ft_v1", rec_weight: "thai_ft_v1" } });
  expect(created.status()).toBe(201);
  const pipelineId = (await created.json()).pipeline_id as string;
  try {
    // Upload the two-page PDF and choose page 2 in the browser.
    await page.goto("/");
    await expect(page.getByTestId("workload-limits")).toBeVisible(); // input is disabled until limits load
    const uploaded = page.waitForResponse((r) => r.url().endsWith("/api/documents") && r.request().method() === "POST");
    await page.locator("input[type=file]").setInputFiles(path.resolve("tests/fixtures/two-pages.pdf"));
    const document = await (await uploaded).json();
    expect(document.page_count).toBe(2);
    await page.getByLabel("เลือกหน้า PDF").selectOption("2");
    await expect(page.getByAltText("เอกสารที่อัปโหลด")).toBeVisible();
    await page.getByRole("button", { name: "ถัดไป: จัดการ Layout", exact: true }).click();
    await page.getByRole("button", { name: "Auto Layout", exact: true }).click();
    await expect(page.getByTestId("global-field-nav")).toHaveCount(3);
    const confirmed = page.waitForResponse((r) => r.url().endsWith("/global-fields") && r.request().method() === "PUT");
    await page.getByRole("button", { name: "ยืนยัน ROI", exact: true }).click();
    const testCase = await (await confirmed).json();
    expect(testCase.page_number).toBe(2);
    expect(testCase.document_id).toBe(document.id);
    const fields = [...testCase.global_fields].sort((a, b) => a.field_index - b.field_index) as { id: string; field_index: number; roi: { x1: number; y1: number; x2: number; y2: number } }[];
    expect(fields).toHaveLength(3);

    // OCR with exactly this pipeline.
    const options = page.getByTestId("pipeline-options");
    await expect(options.getByRole("checkbox", { name: `เลือก ${name}`, exact: true })).toBeVisible();
    await expect(options).toHaveAttribute("aria-busy", "false"); // checkboxes are disabled while busy
    for (const checkbox of await options.getByRole("checkbox").all()) if (await checkbox.isEnabled()) await checkbox.uncheck();
    await options.getByRole("checkbox", { name: `เลือก ${name}`, exact: true }).check();
    await expect(options.getByRole("checkbox", { checked: true })).toHaveCount(1);
    const resultPromise = waitForJobResults(page);
    await page.getByRole("button", { name: "Run OCR", exact: true }).click();
    const result = await (await resultPromise).json();
    expect(result.runs).toHaveLength(1);
    const run = result.runs[0] as Run;
    expect(run.status).toBe("success");
    await expect(page).toHaveURL(/\/ground-truth\?edit=1$/);

    // Ground Truth typed in the browser: one exact, one with a substituted character, one multi-line
    // with an inserted word, so the workbook and the label file carry known, different values.
    const ocr = new Map(run.fields.map((f) => [f.global_field_id, f.ocr_text]));
    const truths = fields.map((f, index) => {
      const text = ocr.get(f.id)!;
      expect(text, `OCR text of Field ${f.field_index}`).toBeTruthy();
      return index === 0 ? text : index === 1 ? text.replace("ABCD", "ABXD") : `${text}\nเพิ่ม`;
    });
    expect(truths[1]).not.toBe(ocr.get(fields[1].id));
    for (const [index, field] of fields.entries()) {
      await page.getByLabel(`Ground Truth Field ${String(field.field_index).padStart(2, "0")}`, { exact: true }).fill(truths[index]);
    }
    const evaluated = page.waitForResponse((r) => r.url().endsWith("/evaluate"));
    await page.getByRole("button", { name: "ยืนยันเพื่อคำนวณ", exact: true }).click();
    expect((await evaluated).status()).toBe(200);
    const saved = await (await request.get(`${api}/api/test-cases/${testCase.id}`)).json();
    const savedRun = saved.runs.find((r: Run) => r.id === run.id) as Run;
    const cer = new Map(savedRun.fields.map((f) => [f.global_field_id, f.evaluation!.cer]));
    expect(cer.get(fields[0].id)).toBe(0);
    expect(cer.get(fields[1].id)).toBeGreaterThan(0);
    expect(cer.get(fields[2].id)).toBeGreaterThan(0);

    // Excel downloaded from the evaluation screen.
    await page.getByText("ส่งออก Excel ▾", { exact: true }).click();
    const exportButton = page.getByRole("button", { name: "เอกสารนี้ — Excel (.xlsx)", exact: true });
    await expect(exportButton).toBeEnabled();
    const [workbook] = await Promise.all([page.waitForEvent("download"), exportButton.click()]);
    expect(workbook.suggestedFilename()).toBe("OCRLab_Evaluation.xlsx");
    const xlsx = test.info().outputPath("journey-b.xlsx");
    await workbook.saveAs(xlsx);
    const book = python("import json,sys;from openpyxl import load_workbook;wb=load_workbook(sys.argv[1],read_only=True);print(json.dumps({'sheets':wb.sheetnames,'rows':[list(r) for r in wb.active.iter_rows(values_only=True)]},default=str))", xlsx);
    expect(book.sheets).toEqual(["ผลการประเมิน OCR"]);
    const rows = book.rows as unknown[][];
    const meta = new Map(rows.filter((r) => typeof r[0] === "string" && r[1] != null).map((r) => [r[0] as string, r[1]]));
    expect(String(meta.get("ชื่อเอกสาร"))).toContain("two-pages.pdf");
    expect(String(meta.get("Test Case ID"))).toBe(testCase.id);
    expect(Number(meta.get("หมายเลขหน้า"))).toBe(2);
    expect(meta.get("โหมดการประเมิน")).toBe("ราย Field");
    const details = rows.filter((r) => typeof r[0] === "string" && (r[0] as string).startsWith("Field ") && r[2] === name);
    expect(details).toHaveLength(3);
    for (const [index, field] of fields.entries()) {
      const label = `Field ${field.field_index}`; // the workbook writes the plain Field number
      const row = details.find((r) => r[0] === label)!;
      expect(row, label).toBeTruthy();
      expect(row[1]).toBe(truths[index]);
      expect(row[3]).toBe(ocr.get(field.id));
      expect(row[8] as number).toBeCloseTo(cer.get(field.id)!, 9);
      expect(row[10]).toBe(index === 0); // Exact Match is stored as a boolean cell
    }
    await page.keyboard.press("Escape");

    // Dataset: select exactly these three Fields in the browser and download the ZIP.
    const samples = (await (await request.get(`${api}/api/dataset/samples?limit=200`)).json()).items as { id: string; test_case_id: string; global_field_id: string | null; field_index: number | null; ground_truth_raw: string; page_number: number; source_available: boolean }[];
    const ours = samples.filter((s) => s.test_case_id === testCase.id).sort((a, b) => a.field_index! - b.field_index!);
    expect(ours.map((s) => s.ground_truth_raw)).toEqual(truths);
    expect(ours.every((s) => s.page_number === 2 && s.source_available)).toBe(true);
    await page.goto("/dataset");
    for (const sample of ours) await page.getByRole("checkbox", { name: `เลือก ${sample.id}`, exact: true }).check();
    const exportZip = page.getByRole("button", { name: "ส่งออก ZIP (3 ที่พร้อม)", exact: true });
    await expect(exportZip).toBeEnabled();
    const [archive] = await Promise.all([page.waitForEvent("download"), exportZip.click()]);
    expect(archive.suggestedFilename()).toBe("dataset.zip");
    const zip = test.info().outputPath("journey-h.zip");
    await archive.saveAs(zip);
    await expect(page.getByText("ส่งออก 3 ตัวอย่างแล้ว")).toBeVisible();

    // Open the ZIP the browser saved: names, label.txt, counts, and every image equal (pixel for
    // pixel) to the ROI cut from the page-2 image the backend serves.
    const pageImage = test.info().outputPath("page-2.png");
    const served = await request.get(`${api}/api/documents/${document.id}/pages/2/image`);
    expect(served.status()).toBe(200);
    fs.writeFileSync(pageImage, await served.body());
    const opened = python([
      "import io,json,sys", "from zipfile import ZipFile", "from PIL import Image",
      "z=ZipFile(sys.argv[1]); assert z.testzip() is None", "rois=json.loads(sys.argv[3])",
      "page=Image.open(sys.argv[2]).convert('RGB')", "names=sorted(z.namelist())", "same=[]",
      "for i,roi in enumerate(rois):",
      "  img=Image.open(io.BytesIO(z.read(f'dataset/images/{i+1:06d}.png'))).convert('RGB')",
      "  ref=page.crop((roi['x1'],roi['y1'],roi['x2'],roi['y2']))",
      "  same.append([img.size==ref.size, img.tobytes()==ref.tobytes(), list(img.size)])",
      "print(json.dumps({'names':names,'label':z.read('dataset/label.txt').decode('utf-8'),'same':same}))",
    ].join("\n"), zip, pageImage, JSON.stringify(fields.map((f) => f.roi)));
    expect(opened.names).toEqual(["dataset/images/000001.png", "dataset/images/000002.png", "dataset/images/000003.png", "dataset/label.txt"]);
    expect(opened.label).toBe(truths.map((t, i) => `images/${String(i + 1).padStart(6, "0")}.png\t${escapeLabel(t)}\n`).join(""));
    for (const [index, [sizeMatches, pixelsMatch, size]] of (opened.same as [boolean, boolean, number[]][]).entries()) {
      const roi = fields[index].roi;
      expect(size, `image ${index + 1}`).toEqual([roi.x2 - roi.x1, roi.y2 - roi.y1]);
      expect(sizeMatches && pixelsMatch, `image ${index + 1} equals the ROI of page 2`).toBe(true);
    }
    expect(errors).toEqual([]);
  } finally {
    expect((await request.delete(`${api}/api/pipelines/${pipelineId}`)).status()).toBe(204);
  }
});
