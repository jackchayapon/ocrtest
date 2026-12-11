import {test,expect,type APIRequestContext} from "@playwright/test";
import {randomUUID} from "node:crypto";
import {readFileSync,writeFileSync} from "node:fs";

// Real stack: a report opened from History after its Pipelines were removed and its image was lost.
const api=(process.env.E2E_API_URL||"http://127.0.0.1:8100")+"/api";
const GT=["บริษัท ซีดีจี จำกัด","  บริษัท  ซีดีจี\nจำกัด","=1+1"];

async function evaluatedCase(request:APIRequestContext,pipelines:string[]){
 const document=await(await request.post(api+"/documents",{multipart:{file:{name:"synthetic-history.png",mimeType:"image/png",buffer:readFileSync("public/sample-document.png")}}})).json();
 const draft=await(await request.post(api+"/test-cases",{data:{document_id:document.id,workflow:"global"}})).json();
 const fields=GT.map((_,i)=>({id:randomUUID(),field_index:i+1,source:"manual",ground_truth_raw:"",roi:{x1:20,y1:20+i*80,x2:300,y2:80+i*80}}));
 const id=(await(await request.put(`${api}/test-cases/${draft.id}/global-fields`,{data:{fields,confirmed:true}})).json()).id as string;
 const job=await(await request.post(`${api}/test-cases/${id}/jobs`,{data:{pipelines,idempotency_key:randomUUID()}})).json();
 await expect.poll(async()=>(await(await request.get(`${api}/ocr-jobs/${job.job_id}`)).json()).status,{timeout:30000}).toBe("completed");
 await request.put(`${api}/test-cases/${id}/global-ground-truth`,{data:{fields:fields.map((f,i)=>({id:f.id,ground_truth_raw:GT[i]})),ground_truth_raw:GT.join("\n"),evaluation_mode:"per_field"}});
 expect((await request.post(`${api}/test-cases/${id}/evaluate`,{data:{mode:"auto",global_field_ids:fields.map(f=>f.id),require_complete_gt:true}})).status()).toBe(200);
 return id;
}

test("a report opened from History outlives its Pipelines and its image, and changes nothing",async({page,request},info)=>{
 test.setTimeout(120_000);
 const ids:string[]=[];
 for(const name of ["Deleted later","Disabled later"]){
  const made=await request.post(api+"/pipelines",{data:{name:`${name} ${randomUUID().slice(0,8)}`,source:"custom",execution_mode:"integrated",version:"6",det_weight:"baseline",rec_weight:"thai_ft_v1"}});
  expect(made.status()).toBe(201);ids.push((await made.json()).pipeline_id);
 }
 const id=await evaluatedCase(request,ids);
 expect((await request.delete(`${api}/pipelines/${ids[0]}`)).status()).toBe(204);
 expect((await request.put(`${api}/pipelines/${ids[1]}`,{data:{enabled:false}})).ok()).toBe(true);
 const read=async()=>(await request.get(`${api}/test-cases/${id}`)).text();
 const before=await read(),record=JSON.parse(before);
 await page.route(/\/api\/documents\/[^/]+\/(image|crop)/,route=>route.fulfill({status:404,json:{detail:"Document image not found"}}));
 const writes:string[]=[];page.on("request",r=>{if(r.method()!=="GET"&&r.url().startsWith(api))writes.push(r.method()+" "+new URL(r.url()).pathname);});
 let downloads=0;page.on("download",()=>downloads++);

 await page.goto("/history");
 await page.locator(`a.button[href="/test/${id}"]`).click();
 await expect(page).toHaveURL(new RegExp(`/workflow/${id}/ground-truth`));
 const dialog=page.getByRole("dialog",{name:"ผลประเมิน"});
 for(const [mode,tab,rows] of [["per_field","Sub-fields",6],["whole_document","Whole Field",2]] as const){
  await page.getByRole("button",{name:tab,exact:true}).click();
  const answered=page.waitForResponse(r=>r.url().endsWith("/evaluation-preview"));
  await page.getByRole("button",{name:"ดูผลประเมิน",exact:true}).click();
  const response=await answered,sent=response.request().postDataJSON(),shown=await response.json();
  expect(response.status()).toBe(200);
  // The historical case, its own runs and its own revision.
  expect(response.url()).toContain(id);expect(sent.mode).toBe(mode);expect(new Set(sent.pipeline_ids)).toEqual(new Set(ids));
  expect(new Set(sent.run_ids)).toEqual(new Set(record.runs.map((r:{id:string})=>r.id)));expect(sent.revision).toBe(record.updated_at);
  expect(shown.exportable).toBe(true);
  for(const run of record.runs)expect(shown.summary.rows.map((r:unknown[])=>r[0])).toContain(run.pipeline_name);
  const body=dialog.getByRole("region",{name:shown.detail.title}).locator("tbody tr");
  await expect(body).toHaveCount(rows);
  expect(await body.evaluateAll(list=>list.map(r=>[...(r as HTMLTableRowElement).cells].slice(0,4).map(c=>c.textContent)))).toEqual(shown.detail.rows.map((r:unknown[])=>r.slice(0,4).map(v=>v===null?"—":v===""?"(ว่าง)":String(v))));
  await page.keyboard.press("Escape");await expect(dialog).toHaveCount(0);
  writeFileSync(info.outputPath(`${mode}-preview.json`),JSON.stringify(shown));
  writeFileSync(info.outputPath(`${mode}.xlsx`),await(await request.post(`${api}/test-cases/${id}/evaluation-excel`,{data:sent})).body());
 }
 expect([...new Set(writes)]).toEqual([`POST /api/test-cases/${id}/evaluation-preview`]);
 expect(downloads).toBe(0);expect(await read()).toBe(before);
 await request.delete(`${api}/pipelines/${ids[1]}`);
});
