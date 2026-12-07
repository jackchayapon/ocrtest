import {test,expect} from "@playwright/test";
import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import sharp from "sharp";
import {t} from "../lib/i18n/th";
import {auditOutlines,captureFrame,describeFindings,differencesOutside,loadRaster} from "./outline-audit";

const api=process.env.E2E_API_URL||"http://127.0.0.1:8100";
test("80 real fields: preview/input focus, missing GT, independent labels and stable zoom",async({page,request})=>{
 const config=await(await request.post(api+"/api/pipelines",{data:{name:"Audit "+randomUUID(),source:"custom",execution_mode:"integrated",version:"6",det_weight:"baseline",rec_weight:"thai_ft_v1"}})).json();
 try{
  const doc=await(await request.post(api+"/api/documents",{multipart:{file:{name:"audit.png",mimeType:"image/png",buffer:readFileSync("public/sample-document.png")}}})).json();
  const c=await(await request.post(api+"/api/test-cases",{data:{document_id:doc.id,workflow:"global",ground_truth_raw:"synthetic disables prefill"}})).json();
  const fields=Array.from({length:80},(_,i)=>({id:randomUUID(),field_index:i+1,source:"manual",ground_truth_raw:i===0?"draft":null,roi:{x1:Math.floor(i%8*doc.width/8+2),y1:Math.floor(Math.floor(i/8)*doc.height/10+2),x2:Math.floor((i%8+1)*doc.width/8-2),y2:Math.floor((Math.floor(i/8)+1)*doc.height/10-2)}}));
  expect((await request.put(api+`/api/test-cases/${c.id}/global-fields`,{data:{fields:[...fields,{...fields[0],id:randomUUID(),field_index:81}],confirmed:true}})).status()).toBe(422);
  expect((await request.put(api+`/api/test-cases/${c.id}/global-fields`,{data:{fields,confirmed:true}})).status()).toBe(200);
  const job=await(await request.post(api+`/api/test-cases/${c.id}/jobs`,{data:{pipelines:[config.pipeline_id],idempotency_key:randomUUID()}})).json();
  await expect.poll(async()=> (await(await request.get(api+`/api/ocr-jobs/${job.job_id}`)).json()).status,{timeout:45000}).toBe("completed");
  const historical=await(await request.get(api+`/api/test-cases/${c.id}`)).json();expect(historical.global_fields).toHaveLength(80);
  await page.goto(`/workflow/${c.id}/ground-truth?edit=1`);
  const viewer=page.getByTestId("document-viewer");await expect(viewer.locator("canvas").first()).toBeVisible();
  await page.getByRole("button",{name:"Sub-fields",exact:true}).click();
  await expect(page.locator(`[data-field-id="${fields[0].id}"]`)).toHaveAttribute("data-missing-gt","false");
  const missing=page.locator(`[data-field-id="${fields[79].id}"]`);
  const red=await page.evaluate(()=>{const e=document.createElement("div");e.style.borderColor="var(--color-red-500)";document.body.appendChild(e);const color=getComputedStyle(e).borderColor;e.remove();return color;});
  await expect(missing).toHaveCSS("border-color",red);
  const last=page.getByLabel("Ground Truth Field 80",{exact:true});
  const canvas=viewer.locator(".konvajs-content");await canvas.scrollIntoViewIfNeeded();
  const box=await canvas.boundingBox();const scale=Number(await viewer.getAttribute("data-view-scale")),x=Number(await viewer.getAttribute("data-view-x")),y=Number(await viewer.getAttribute("data-view-y")),r=fields[79].roi;
  const scrollBefore=await page.evaluate(()=>window.scrollY);
  await page.mouse.click(box!.x+x+(r.x1+r.x2)*scale/2,box!.y+y+(r.y1+r.y2)*scale/2);
  await expect(last).toBeFocused();expect(await page.evaluate(()=>window.scrollY)).toBe(scrollBefore);
  await expect(missing.getByTestId("missing-gt-indicator")).toBeVisible();
  await last.fill("กิ่ Thai 123");await expect(page.locator(`[data-field-id="${fields[79].id}"]`)).toHaveAttribute("data-missing-gt","false");
  await expect(missing.getByTestId("missing-gt-indicator")).toBeHidden();
  await expect(viewer).toHaveAttribute("data-active-field",fields[79].id);
  // Read actual rendered pixels: hiding a label changes its badge but preserves the outline.
  const sample=async()=>{
   const r=fields[72].roi;
   const readView=()=>viewer.evaluate(el=>JSON.stringify([
    el.getAttribute('data-view-scale'),el.getAttribute('data-view-x'),el.getAttribute('data-view-y'),
   ]));
   let png:Buffer=Buffer.alloc(0),capturedView='';
   // Screenshot auto-scroll/layout can resize the fitted viewer. Sample pixels
   // only when the transform belongs to the captured frame, not the prior frame.
   await expect.poll(async()=>{
    const before=await readView(),shot=await canvas.screenshot({scale:'css',animations:'disabled'});
    const after=await readView();
    if(before!==after)return false;
    png=shot;capturedView=after;return true;
   }).toBe(true);
   const [s,vx,vy]=(JSON.parse(capturedView) as string[]).map(Number);
   const px=(left:number,top:number,width:number,height:number)=>sharp(png).extract({left:Math.round(left),top:Math.round(top),width,height}).raw().toBuffer();
   // The last row has no following badge that can cover its outline. Keep
   // exact pixel equality for the independent label/outline controls.
   return {label:await px(vx+r.x1*s,vy+r.y1*s-23,65,20),border:await px(vx+r.x1*s-2,vy+(r.y1+(r.y2-r.y1)*.75)*s,5,6)};
  };
  // Names and outlines are independent controls. The outlines come from a cached layer whose
  // anti-aliasing phase changes with the names, so their geometry is audited for every Field
  // (tests/outline-audit.ts; its controls are in outline-audit-controls.spec.ts) instead of
  // comparing the bytes of one patch. Fields 1 and 80 have Ground Truth / are selected and
  // are drawn in another colour.
  const boxes=fields.map(f=>f.roi),plain=fields.map((_,i)=>i!==0&&i!==79),samplePage=await loadRaster("public/sample-document.png");
  const outlines=async(labelsVisible:boolean)=>{
   const frame=await captureFrame(viewer),audit=auditOutlines(frame,boxes,{labelsVisible,plain,page:samplePage});
   expect(describeFindings(audit)).toBe("");
   if(!labelsVisible)expect(Math.min(...audit.checked)).toBeGreaterThanOrEqual(3);
   return frame;
  };
  const labeled=await sample();
  const namesShown=await outlines(true);
  await viewer.getByRole("button",{name:"แสดงชื่อ Field",exact:true}).click();
  await expect(viewer).toHaveAttribute("data-show-field-labels","false");await expect(viewer).toHaveAttribute("data-show-all-fields","true");
  await expect.poll(async()=>(await sample()).label).not.toEqual(labeled.label);
  // Every outline is still where its ROI says, and nothing but the names changed.
  const namesHidden=await outlines(false);
  expect(differencesOutside(namesShown,namesHidden,boxes,{labels:true}).different).toBe(0);
  // The "hide other Global frames" toggle was removed on purpose (6b7f798). Names and outlines
  // stay independent: showing names again restores the label pixels and never moves an outline.
  await expect(viewer.getByRole('button',{name:'แสดงกรอบ Global ทั้งหมด',exact:true})).toHaveCount(0);
  await viewer.getByRole("button",{name:"แสดงชื่อ Field",exact:true}).click();
  await expect(viewer).toHaveAttribute("data-show-field-labels","true");await expect(viewer).toHaveAttribute("data-show-all-fields","true");
  await expect.poll(async()=>(await sample()).label).toEqual(labeled.label);
  // Same state as the first sample, so here the pixels are identical again.
  expect((await sample()).border).toEqual(labeled.border);
  await viewer.getByRole("button",{name:"แสดงชื่อ Field",exact:true}).click();
  await expect(viewer).toHaveAttribute("data-show-field-labels","false");
  await expect.poll(async()=>(await sample()).label).not.toEqual(labeled.label);
  expect(differencesOutside(namesHidden,await outlines(false),boxes,{labels:false}).different).toBe(0);
  await viewer.getByRole("button",{name:t("Zoom in"),exact:true}).click();
  const zoom=await viewer.getAttribute("data-view-scale");
  await page.setViewportSize({width:1180,height:850});await expect(viewer).toHaveAttribute("data-view-scale",zoom!);
  await page.reload();await expect(viewer).toHaveAttribute("data-view-scale",zoom!);
  await viewer.getByRole("button",{name:t("Fit document to view"),exact:true}).click();
  await expect(page.getByRole("button",{name:"เปิด Debug Mode",exact:true})).toHaveCount(0);
  // REQ-14 (Master Prompt V3): Debug Mode is a display preference, OFF by default; with it off
  // no diagnostics and no debug notice are drawn. Its on-state is covered by debug-mode.spec.ts.
  await expect(page.getByRole("switch",{name:"Debug Mode"})).toHaveAttribute("aria-checked","false");
  await expect(page.getByTestId("debug-unavailable")).toHaveCount(0);
  await expect(page.getByTestId("debug-panel")).toHaveCount(0);
  await expect(page.getByTestId("safe-debug")).toHaveCount(0);
 }finally{expect((await request.delete(api+`/api/pipelines/${config.pipeline_id}`)).status()).toBe(204);}
});
