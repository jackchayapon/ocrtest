import {test,expect,type Page} from "@playwright/test";

// FEAT-01..03 in the browser, on synthetic pipelines in the isolated local database.
const api=process.env.E2E_API_URL||"http://127.0.0.1:8100";
const unique=()=>`V33 ${Date.now().toString(36)}${Math.random().toString(36).slice(2,6)}`;

async function makePipeline(page:Page,name:string){
 const response=await page.request.post(api+"/api/pipelines",{data:{name,source:"custom",execution_mode:"integrated",version:"6",det_weight:"baseline",rec_weight:"thai_ft_v1"}});
 expect(response.status()).toBe(201);const id=(await response.json()).pipeline_id as string;created.push(id);return id;
}
// Synthetic pipelines are deleted after each test so later suites see only their own catalog.
const created:string[]=[];
test.afterEach(async({request})=>{while(created.length)await request.delete(`${api}/api/pipelines/${created.pop()}`);});
const card=(page:Page,name:string)=>page.getByTestId("pipeline-card").filter({has:page.getByRole("heading",{name,exact:true})});

test("pipeline toggle persists, survives refresh and controls OCR selection",async({page})=>{
 const name=unique();const id=await makePipeline(page,name);
 await page.goto("/settings/pipelines");
 const toggle=card(page,name).getByRole("switch",{name:`เปิด/ปิด Pipeline ${name}`});
 await expect(toggle).toHaveAttribute("aria-checked","true");
 await toggle.click();
 await expect(toggle).toHaveAttribute("aria-checked","false");
 await expect(toggle).toBeEnabled();
 const saved=await(await page.request.get(`${api}/api/pipelines/${id}`)).json();
 expect([saved.enabled,saved.effective_enabled,saved.name,saved.integrated_options.rec_weight]).toEqual([false,false,name,"thai_ft_v1"]);
 await page.reload();
 await expect(card(page,name).getByRole("switch")).toHaveAttribute("aria-checked","false");
 const available=await(await page.request.get(api+"/api/pipelines?available=true")).json();
 expect(available.map((p:{pipeline_id:string})=>p.pipeline_id)).not.toContain(id);
 await card(page,name).getByRole("switch").click();
 await expect(card(page,name).getByRole("switch")).toHaveAttribute("aria-checked","true");
});

test("a failed toggle rolls back and reports the error; pending blocks repeat clicks",async({page})=>{
 const name=unique();await makePipeline(page,name);
 let puts=0;
 await page.route("**/api/pipelines/*",async route=>{
  if(route.request().method()!=="PUT")return route.continue();
  puts++;await new Promise(r=>setTimeout(r,600));return route.fulfill({status:503,json:{detail:"Service unavailable"}});
 });
 await page.goto("/settings/pipelines");
 const toggle=card(page,name).getByRole("switch");
 await toggle.click();
 await expect(toggle).toBeDisabled();           // pending: a second request cannot start
 await toggle.click({force:true}).catch(()=>{});
 await expect(card(page,name).getByTestId("pipeline-toggle-error")).toBeVisible();
 await expect(toggle).toHaveAttribute("aria-checked","true");
 expect(puts).toBe(1);
});

test("BUG-02: an existing DET->REC pipeline with a newer weight saves from the editor",async({page})=>{
 const models=await(await page.request.get(api+"/api/pipelines/models")).json();
 const det=models.find((m:{kind:string;source:string;version:string;weight:string})=>m.kind==="det"&&m.source==="custom"&&m.version==="6"&&m.weight==="baseline");
 const rec=await(await page.request.post(api+"/api/pipelines/models",{data:{name:`REC ${unique()}`,kind:"rec",source:"custom",version:"5",weight:"thai_ft_v6",single_path:"/api/v1/text-recognitions?version=5&model=thai_ft_v6",batch_path:"/api/v1/text-recognition-batches?version=5&model=thai_ft_v6"}})).json();
 const name=unique();
 const createdIds=created;
 const createdResponse=await page.request.post(api+"/api/pipelines",{data:{name,source:"custom",execution_mode:"det_rec",det_model_id:det.id,rec_model_id:rec.id}});
 expect(createdResponse.status()).toBe(201);
 createdIds.push((await createdResponse.json()).pipeline_id);
 await page.goto("/settings/pipelines");
 await card(page,name).getByRole("button",{name:"แก้ไข",exact:true}).click();
 // Change the DET weight selection (a definition change) and save.
 const detBox=card(page,name).locator("fieldset fieldset").first();
 await detBox.getByRole("combobox",{name:"Weight / โมเดล"}).selectOption({label:`${det.name} · ${det.weight}`});
 const otherDet=models.find((m:{kind:string;source:string;version:string;weight:string})=>m.kind==="det"&&m.source==="custom"&&m.version==="6"&&m.weight==="thai_ft_v1");
 await detBox.getByRole("combobox",{name:"Weight / โมเดล"}).selectOption(otherDet.id);
 const response=page.waitForResponse(r=>r.url().includes("/definition")&&r.request().method()==="PUT");
 await card(page,name).getByRole("button",{name:"บันทึก Pipeline",exact:true}).click();
 expect((await response).status()).toBe(200);
 await expect(card(page,name).getByTestId("pipeline-save-error")).toHaveCount(0);
 await page.reload();
 await expect(card(page,name)).toContainText(otherDet.weight);
 await expect(card(page,name)).toContainText("thai_ft_v6");
});

test("OCR selection hides unavailable pipelines, refreshes on return and rejects a stale selection",async({page})=>{
 const {readFileSync}=await import("node:fs");
 const doc=await(await page.request.post(api+"/api/documents",{multipart:{file:{name:"v33.png",mimeType:"image/png",buffer:readFileSync("public/sample-document.png")}}})).json();
 const kase=await(await page.request.post(api+"/api/test-cases",{data:{document_id:doc.id,workflow:"global"}})).json();
 const fields=[{id:crypto.randomUUID(),field_index:1,roi:{x1:10,y1:10,x2:200,y2:80},source:"manual"}];
 expect((await page.request.put(`${api}/api/test-cases/${kase.id}/global-fields`,{data:{fields,confirmed:true}})).status()).toBe(200);
 const keep=unique(),drop=unique(),off=unique();
 const keepId=await makePipeline(page,keep),dropId=await makePipeline(page,drop),offId=await makePipeline(page,off);
 await page.request.put(`${api}/api/pipelines/${offId}`,{data:{enabled:false}});
 await page.goto(`/workflow/${kase.id}/pipelines`);
 const options=page.getByTestId("pipeline-options");
 await expect(options.getByLabel(`เลือก ${keep}`)).toBeVisible();
 await expect(options.getByLabel(`เลือก ${off}`)).toHaveCount(0);   // disabled: hidden, not greyed
 // Select only `drop`, then disable it elsewhere (another tab) and return to this page.
 for(const box of await options.getByRole("checkbox").all())if(await box.isChecked())await box.uncheck();
 await options.getByLabel(`เลือก ${drop}`).check();
 await page.request.put(`${api}/api/pipelines/${dropId}`,{data:{enabled:false}});
 await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
 await expect(options.getByLabel(`เลือก ${drop}`)).toHaveCount(0);
 // A stale ID submitted directly is rejected by the backend.
 const stale=await page.request.post(`${api}/api/test-cases/${kase.id}/jobs`,{data:{pipelines:[dropId],idempotency_key:crypto.randomUUID()}});
 expect(stale.status()).toBe(409);
 expect(keepId).toBeTruthy();
});
