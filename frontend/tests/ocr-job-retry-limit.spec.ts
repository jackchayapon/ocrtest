import {test,expect,type APIRequestContext} from "@playwright/test";
import {readFileSync} from "node:fs";
import {randomUUID} from "node:crypto";

const api=process.env.E2E_API_URL||"http://127.0.0.1:8100";
const createdPipelines:string[]=[];
test.afterEach(async({request})=>{for(const id of createdPipelines.splice(0))expect((await request.delete(api+`/api/pipelines/${id}`)).status()).toBe(204);});
async function setup(request:APIRequestContext){
 const created=await request.post(api+"/api/pipelines",{data:{name:"Synthetic retry limit "+randomUUID(),source:"custom",execution_mode:"integrated",version:"6",det_weight:"baseline",rec_weight:"thai_ft_v1"}});
 expect(created.status()).toBe(201);const config=await created.json();
 createdPipelines.push(config.pipeline_id);
 const uploaded=await request.post(api+"/api/documents",{multipart:{file:{name:"synthetic-retry.png",mimeType:"image/png",buffer:readFileSync("public/sample-document.png")}}});
 expect(uploaded.status()).toBe(201);const doc=await uploaded.json();
 const caseResponse=await request.post(api+"/api/test-cases",{data:{document_id:doc.id,workflow:"global",ground_truth_raw:"synthetic"}});
 expect(caseResponse.status()).toBe(201);const c=await caseResponse.json();
 const fields=[1,2].map(index=>({id:randomUUID(),field_index:index,source:"manual",roi:{x1:20,y1:20+90*(index-1),x2:200,y2:100+90*(index-1)},ground_truth_raw:"synthetic"}));
 expect((await request.put(api+`/api/test-cases/${c.id}/global-fields`,{data:{fields,confirmed:true}})).status()).toBe(200);
 return {caseId:c.id,config};
}

// The fixed text the backend stores with error_code OCR_JOB_RETRY_EXHAUSTED
// (backend/app/services/ocr_jobs.py: exhaust). The server behaviour itself is covered by
// backend/tests/test_ocr_job_retry_limit.py on SQLite and PostgreSQL.
const EXHAUSTED="งาน OCR หยุดหลังเริ่มประมวลผลอัตโนมัติครบ 3 ครั้ง ผลที่บันทึกแล้วยังอยู่ครบ กด “รัน OCR ใหม่” เพื่อเริ่มงานใหม่ / OCR job stopped after 3 automatic attempts; saved results remain available";

test("a job stopped after three automatic attempts explains itself, keeps saved results reachable and a new run is a new job",async({page,request})=>{
 const {caseId,config}=await setup(request);
 const keys:string[]=[];let polls=0,results=0;
 const stamp=new Date().toISOString();
 const base={test_case_id:caseId,pipeline_ids:[config.pipeline_id],total_fields:2,total_pipelines:1,failed_units:0,completed_pipelines:0,created_at:stamp,updated_at:stamp,safe_error_message:null,error_code:null};
 const running={...base,job_id:randomUUID(),status:"running",attempt_count:3,completed_units:1,progress_percent:50,current_pipeline_id:config.pipeline_id,current_field_index:2,started_at:stamp,run_ids:[randomUUID()]};
 const exhausted={...running,status:"failed",error_code:"OCR_JOB_RETRY_EXHAUSTED",safe_error_message:EXHAUSTED,finished_at:stamp,current_pipeline_id:null,current_field_index:null};
 const fresh={...base,job_id:randomUUID(),status:"queued",attempt_count:0,completed_units:0,progress_percent:0,current_pipeline_id:null,current_field_index:null,started_at:null,run_ids:[]};
 await page.route(`**/api/test-cases/${caseId}/jobs`,route=>{
  if(route.request().method()!=="POST")return route.fulfill({json:null});
  keys.push(route.request().postDataJSON().idempotency_key);
  return route.fulfill({status:202,json:keys.length===1?running:fresh});
 });
 await page.route(`**/api/ocr-jobs/${running.job_id}`,route=>{polls++;return route.fulfill({json:polls<2?running:exhausted});});
 await page.route(`**/api/ocr-jobs/${fresh.job_id}`,route=>route.fulfill({json:fresh}));
 await page.route("**/api/ocr-jobs/*/results",route=>{results++;return route.fulfill({json:{runs:[]}});});

 await page.goto(`/workflow/${caseId}/pipelines`);
 await expect(page.getByRole("checkbox",{name:`เลือก ${config.name}`,exact:true})).toBeVisible();
 for(const checkbox of await page.getByTestId("pipeline-options").getByRole("checkbox").all())await checkbox.uncheck();
 await page.getByRole("checkbox",{name:`เลือก ${config.name}`,exact:true}).check();
 await page.getByRole("button",{name:"Run OCR",exact:true}).click();
 const progress=page.getByTestId("ocr-job-progress");
 await expect(progress).toContainText("กำลังประมวลผล OCR");

 // The third execution lost its lease: the server reports a terminal, explained failure.
 await expect(progress).toContainText("งาน OCR ไม่สำเร็จ");
 await expect(progress).toContainText(EXHAUSTED);
 await expect(progress).toContainText("ประมวลผลแล้ว: 1 / 2 รายการ");
 await expect(progress.getByRole("link",{name:"ดูผลลัพธ์และรายละเอียดข้อผิดพลาด"})).toBeVisible();
 await expect(page.getByTestId("ocr-spinner")).toHaveCount(0);
 await expect(page).toHaveURL(/\/pipelines$/);expect(results).toBe(0);
 const settled=polls;
 await page.waitForTimeout(3_200); // longer than one 2.5 s poll interval
 expect(polls,"a terminal job is no longer polled").toBe(settled);

 // Running again is an explicit user action and creates a new job, never a replay of the old key.
 const rerun=page.getByRole("button",{name:"รัน OCR ใหม่ (ประมวลผลซ้ำ)",exact:true});
 await expect(rerun).toBeEnabled();
 await rerun.click();
 await expect(progress).toContainText("ส่งงานแล้ว — รอ worker รับงาน");
 await expect(progress).not.toContainText(EXHAUSTED);
 expect(keys).toHaveLength(2);expect(keys[1]).not.toBe(keys[0]);
});
