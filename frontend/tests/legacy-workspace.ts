import { expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { t } from "../lib/i18n/th";

/** Existing workflow regressions now enter via a legacy record, not the redesigned home. */
export async function openLegacyWorkspace(page: Page) {
 const api=process.env.E2E_API_URL||"http://127.0.0.1:8100";
 const uploaded=await page.request.post(`${api}/api/documents`,{multipart:{file:{name:"legacy-compatibility.png",mimeType:"image/png",buffer:fs.readFileSync(path.resolve("public/sample-document.png"))}}});
 expect(uploaded.ok()).toBeTruthy();const document=await uploaded.json();
 const response=await page.request.post(`${api}/api/test-cases`,{data:{document_id:document.id,workflow:"legacy"}});
 expect(response.ok()).toBeTruthy();const saved=await response.json();
 await page.goto(`/?testCase=${saved.id}`);
 await expect(page.getByText("ประวัติแบบเดิม — คง ROI, ข้อความ และผลประเมินตามที่บันทึกไว้")).toBeVisible();
 await expect(page.getByTestId("document-viewer")).toBeVisible();
}

/** Resolves once the viewer shows the document just uploaded into the open legacy workspace
 * and its page image accepts pointer input.
 * The workspace is opened on a saved record, so a viewer with a loaded image is on screen
 * already: "visible", "not loading" and aria-busy="false" all hold before the upload has even
 * finished, and a drag started then lands on a canvas whose new image is not decoded yet and
 * draws nothing. The upload notice is rendered together with the new document; from then on
 * aria-busy describes the new page image. */
export async function uploadedDocumentReady(page: Page) {
 await expect(page.getByText(t("Document uploaded. Draw a test region or run the full page."),{exact:true})).toBeVisible();
 await expect(page.getByTestId("document-viewer")).toHaveAttribute("aria-busy","false");
}
