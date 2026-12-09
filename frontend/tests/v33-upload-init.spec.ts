import {test,expect} from "@playwright/test";
import {readFileSync} from "node:fs";

// BUG-01: a refresh while the backend is cold-starting (Railway sleep: first reads took 32-36 s)
// or briefly unreachable must not show a false "upload unavailable" error.

test("transient init failures are retried quietly; upload becomes ready without a false error",async({page})=>{
 const failures={"upload-config":2,"document-types":2};
 for(const path of Object.keys(failures) as (keyof typeof failures)[])
  await page.route(`**/api/${path}*`,async route=>{if(failures[path]-->0)return route.abort("connectionrefused");await route.continue();});
 await page.goto("/");
 await expect(page.getByTestId("upload-config-loading")).toBeVisible();
 await expect(page.locator("input[type=file]")).toBeDisabled();
 await expect(page.getByTestId("workload-limits")).toBeVisible({timeout:20_000});
 await expect(page.locator("input[type=file]")).toBeEnabled();
 await expect(page.getByTestId("workflow-upload").getByRole("alert")).toHaveCount(0);
 await expect(page.getByRole("combobox",{name:"ประเภทเอกสาร"})).toBeEnabled();
});

test("a slow (cold-start) config response shows loading, never an error",async({page})=>{
 await page.route("**/api/upload-config*",async route=>{await new Promise(r=>setTimeout(r,4000));await route.continue();});
 await page.goto("/");
 await expect(page.getByTestId("upload-config-loading")).toBeVisible();
 await page.waitForTimeout(2500);
 await expect(page.getByTestId("workflow-upload").getByRole("alert")).toHaveCount(0);
 await expect(page.getByTestId("workload-limits")).toBeVisible();
});

test("a real outage is reported accurately and recovery clears the error",async({page})=>{
 let down=true;
 await page.route("**/api/upload-config*",route=>down?route.fulfill({status:503,json:{detail:"Service unavailable"}}):route.continue());
 await page.goto("/");
 const error=page.getByTestId("upload-config-error");
 await expect(error).toBeVisible({timeout:30_000});
 await expect(error).toContainText("ยังอัปโหลดไม่ได้");
 await expect(page.locator("input[type=file]")).toBeDisabled();
 down=false;
 await error.getByRole("button",{name:"ลองใหม่"}).click();
 await expect(page.getByTestId("workload-limits")).toBeVisible();
 await expect(error).toHaveCount(0);
 await expect(page.locator("input[type=file]")).toBeEnabled();
});

test("a successful upload leaves no stale error and limits are unchanged",async({page,request})=>{
 const api=process.env.E2E_API_URL||"http://127.0.0.1:8100";
 const limits=await(await request.get(api+"/api/upload-config")).json();
 expect([limits.max_upload_mb,limits.max_image_pixels,limits.max_pdf_pages]).toEqual([10,2_000_000,20]);
 await page.goto("/");
 // First attempt fails (too large, client-side limit), then a valid upload succeeds.
 await page.locator("input[type=file]").setInputFiles({name:"too-large.png",mimeType:"image/png",buffer:Buffer.alloc(11*1024*1024)});
 await expect(page.getByTestId("upload-action-error")).toContainText("10 MiB");
 await page.locator("input[type=file]").setInputFiles({name:"synthetic.png",mimeType:"image/png",buffer:readFileSync("public/sample-document.png")});
 await expect(page.getByAltText("เอกสารที่อัปโหลด")).toBeVisible();
 await expect(page.getByTestId("upload-action-error")).toHaveCount(0);
 await page.reload();
 await expect(page.getByAltText("เอกสารที่อัปโหลด")).toBeVisible();
 await expect(page.getByTestId("workflow-upload").getByRole("alert")).toHaveCount(0);
});
