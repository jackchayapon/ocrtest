import {test,expect,type Page} from "@playwright/test";
import type {FieldComparison,TestCase} from "../types";

const evaluation={cer:0.1052631578947368,wer:0.5,exact_match:false,spans:[],character_edits:2,word_edits:1,gt_characters:19,gt_words:2,normalized_ocr:"",normalized_ground_truth:""} as unknown as FieldComparison;
const DETAIL=["Field","ข้อความจริง (Ground Truth)","Pipeline","ข้อความที่ OCR อ่านได้","อ่านผิด","อ่านเกิน","อ่านขาดหาย","รายละเอียดข้อผิดพลาด","CER (%)","WER (%)","Exact Match","Confidence","สถานะ","ผล OCR ID"];
const SUMMARY=["Pipeline","CER (%)","WER (%)","อ่านผิด","อ่านเกิน","อ่านขาดหาย","ข้อผิดพลาดรวม","สถานะการประเมิน","Field สำเร็จ","Field ทั้งหมด","Exact Match","Confidence","สถานะ Pipeline","Evaluation Contract"];
const kinds=(labels:string[])=>labels.map(label=>({label,kind:/%|Confidence/.test(label)?"percent":label==="Exact Match"?"flag":/^อ่าน|รวม|Field (สำเร็จ|ทั้งหมด)/.test(label)?"count":"text"}));

async function open(page:Page,{fields:count=3,pipelines=2}={}){
 const fields=Array.from({length:count},(_,i)=>({id:`0000000${i}-0000-4000-8000-000000000000`.slice(-36),field_index:i+1,roi:{x1:1,y1:1,x2:50,y2:50},source:"manual",ground_truth_raw:`GT ${i+1}`,confirmed_at:"2026-10-04"}));
 const record={id:"preview",updated_at:"2026-12-10T10:00:00.123456+00:00",workflow:"global",categories:[],ground_truth_raw:"Whole GT",document_gt_confirmed_at:"2026-10-04",evaluation_mode:"per_field",layout_confirmed_at:"2026-10-04",global_fields:fields,document:{id:"doc",filename:"synthetic.png",width:300,height:200,image_url:"/api/preview.svg",page_number:1},
  runs:Array.from({length:pipelines},(_,i)=>({id:`run-${i}`,pipeline_id:`pipeline-${i}`,pipeline_name:`Pipeline ${i+1}`,status:"success",final_text:"OCR",confidence:.9,wall_time_ms:1200,timing_semantics:"wall_clock_v1",document_evaluation:{...evaluation},fields:fields.map(f=>({id:`${i}-${f.id}`,global_field_id:f.id,field_index:f.field_index,status:"success",ocr_text:`OCR ${i+1}/${f.field_index}`,confidence:.9,evaluation:{...evaluation}}))}))} as unknown as TestCase;
 const detail:(string|number|boolean|null)[][]=fields.flatMap((f,n)=>record.runs.map((run,i)=>n===1&&i===1
  ?[`Field ${f.field_index}`,f.ground_truth_raw,run.pipeline_name,"",null,null,null,"Field ประมวลผลล้มเหลว",null,null,null,null,"Field ประมวลผลล้มเหลว",run.id]
  :[`Field ${f.field_index}`,"  ที่อยู่\nบรรทัด ๒",run.pipeline_name,"=1+1 <b>x</b>",2,0,0,'อ่านผิด "ก" เป็น "ข" 2 ครั้ง',0.1052631578947368,0.5,false,0.9,"ประเมินสำเร็จ",run.id]));
 const preview={title:"OCRLab — ผลการประเมิน OCR",revision:record.updated_at,exportable:true,export_notice:null as string|null,
  metadata:[{label:"ชื่อเอกสาร",value:"synthetic.png"},{label:"หมายเลขหน้า",value:1},{label:"กติกาการประเมิน",value:"rules-v1",note:"Evaluation Contract v1"},{label:"หมายเหตุ",value:"CER = ข้อผิดพลาดระดับอักขระ"}],
  detail:{title:"รายละเอียด",columns:kinds(DETAIL),rows:detail},
  summary:{title:"สรุป",columns:kinds(SUMMARY),rows:record.runs.map((run,i)=>[run.pipeline_name,0.1052631578947368,0.5,6,0,0,6,i?"บางส่วน (Partial)":"ครบ",count-i,count,false,0.9,"success","v1"])}};
 const requests:{url:string;method:string;body:string|null}[]=[];
 let respond:(()=>{status?:number;json:unknown})|null=null,gate:Promise<void>|null=null;
 await page.route("**/api/**",async route=>{
  const request=route.request(),url=new URL(request.url()).pathname;requests.push({url,method:request.method(),body:request.postData()});
  if(url.endsWith("/evaluation-preview")){if(gate)await gate;return route.fulfill(respond?.()??{json:preview}).catch(()=>{});}
  if(url.endsWith("preview.svg"))return route.fulfill({contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"/>'});
  if(url.endsWith("/pipelines"))return route.fulfill({json:[]});
  if(url.endsWith("/upload-config"))return route.fulfill({json:{max_upload_mb:10,pdf_render_dpi:140,max_image_pixels:2000000,max_image_dimension:8000,max_pdf_pages:20,max_job_fields:80,max_job_pipelines:5,max_job_units:400}});
  return route.fulfill({json:record});
 });
 await page.goto("/workflow/preview/ground-truth");
 await expect(page.getByTestId("comparison-scroll")).toBeVisible();
 return {record,preview,requests,reply:(fn:typeof respond)=>{respond=fn;},hold:()=>{let release!:()=>void;gate=new Promise(r=>{release=()=>{gate=null;r();};});return release;},
  previews:()=>requests.filter(r=>r.url.endsWith("/evaluation-preview"))};
}
const button=(page:Page)=>page.getByRole("button",{name:"ดูผลประเมิน",exact:true});
const dialog=(page:Page)=>page.getByRole("dialog",{name:"ผลประเมิน"});

for(const size of [{width:1440,height:900},{width:820,height:1180},{width:390,height:844}])test(`the report opens over the page and leaves it as it was at ${size.width}px`,async({page})=>{
 await page.setViewportSize(size);
 const api=await open(page,{fields:8,pipelines:5});
 await page.getByRole("button",{name:"กรอง Pipeline",exact:true}).click();
 await page.getByRole("checkbox",{name:"แสดง Pipeline 2",exact:true}).uncheck();
 await page.getByRole("button",{name:"ยืนยันตัวกรอง",exact:true}).click();
 const scroll=page.getByTestId("comparison-scroll");
 await scroll.evaluate(e=>{e.scrollTop=120;e.scrollLeft=90;(e as HTMLElement&{mark?:number}).mark=1;});
 const before=await scroll.evaluate(e=>[e.scrollTop,e.scrollLeft]),url=page.url();
 let downloads=0;page.on("download",()=>downloads++);
 const count=api.requests.length;
 await button(page).click();
 await expect(dialog(page).getByTestId("evaluation-preview")).toBeVisible();
 // The same selection the Excel export sends: visible Pipelines, their latest runs, all Fields, the revision.
 expect(JSON.parse(api.previews()[0].body!)).toEqual({mode:"per_field",pipeline_ids:["pipeline-0","pipeline-2","pipeline-3","pipeline-4"],run_ids:["run-0","run-2","run-3","run-4"],field_ids:api.record.global_fields!.map(f=>f.id),revision:api.record.updated_at});
 expect(api.requests.slice(count)).toHaveLength(1);
 const box=(await dialog(page).boundingBox())!;
 expect(box.x).toBeGreaterThanOrEqual(0);expect(box.y).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(size.width);expect(box.y+box.height).toBeLessThanOrEqual(size.height);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(size.width);
 await expect.poll(()=>page.evaluate(()=>getComputedStyle(document.body).overflow)).toBe("hidden");
 // Every column can be reached inside the table's own scroll area.
 const sheet=dialog(page).getByRole("region",{name:"รายละเอียด"});
 await sheet.evaluate(e=>{e.scrollLeft=e.scrollWidth;});
 await expect(sheet.getByRole("columnheader",{name:"ผล OCR ID"})).toBeInViewport();
 await page.keyboard.press("Escape");
 await expect(dialog(page)).toHaveCount(0);await expect(button(page)).toBeFocused();
 expect(page.url()).toBe(url);expect(downloads).toBe(0);
 expect(await scroll.evaluate(e=>[e.scrollTop,e.scrollLeft,(e as HTMLElement&{mark?:number}).mark])).toEqual([...before,1]);
 await expect(scroll.getByRole("columnheader").filter({hasText:"Pipeline 2"})).toHaveCount(0);
});

test("cells show the server's values, and an unscored row is not a zero",async({page})=>{
 const api=await open(page);
 await button(page).click();
 const report=dialog(page),sheet=report.getByRole("region",{name:"รายละเอียด"}),rows=sheet.locator("tbody tr");
 await expect(sheet.getByRole("columnheader")).toHaveText(DETAIL);
 await expect(rows).toHaveCount(api.preview.detail.rows.length);
 const cells=rows.first().locator("th,td");
 expect(await cells.nth(1).evaluate(e=>e.textContent)).toBe("  ที่อยู่\nบรรทัด ๒");
 await expect(cells.nth(1)).toHaveCSS("white-space","pre-wrap");
 await expect(cells.nth(3)).toHaveText("=1+1 <b>x</b>");
 await expect(cells.nth(8)).toHaveText("10.53%");await expect(cells.nth(5)).toHaveText("0");await expect(cells.nth(10)).toHaveText("✕ No");
 const failed=rows.nth(3).locator("th,td");
 await expect(failed.nth(12)).toHaveText("Field ประมวลผลล้มเหลว");
 for(const n of [4,5,6,8,9,10,11])await expect(failed.nth(n)).toHaveText("—");
 await expect(report.getByText("เปิดดูเมื่อ")).toBeVisible();await expect(report.getByText("วันที่ส่งออก")).toHaveCount(0);
 await report.getByRole("button",{name:"สรุปตาม Pipeline",exact:true}).click();
 const summary=report.getByRole("region",{name:"สรุป"});
 await expect(summary.getByRole("columnheader")).toHaveText(SUMMARY);
 await expect(summary.locator("tbody tr").nth(1)).toContainText("บางส่วน (Partial)");
 expect(api.previews()).toHaveLength(1);
});

test("loading, failure, retry, closing early and stale results",async({page})=>{
 const api=await open(page);
 let release=api.hold();
 await button(page).click();await expect(dialog(page).getByRole("status")).toContainText("กำลังโหลด");
 const aborted=page.waitForEvent("requestfailed",r=>r.url().endsWith("/evaluation-preview"));
 await dialog(page).getByRole("button",{name:"ปิดรายละเอียด"}).click();await aborted;release();
 await expect(dialog(page)).toHaveCount(0);

 api.reply(()=>({status:429,json:{detail:"ระบบกำลังประมวลผลภาพ"}}));
 await button(page).click();await expect(dialog(page).getByRole("alert")).toBeVisible();
 api.reply(null);release=api.hold();
 await dialog(page).getByRole("button",{name:"ลองใหม่"}).click();await expect(dialog(page).getByRole("status")).toBeVisible();release();
 await expect(dialog(page).getByTestId("evaluation-preview")).toBeVisible();
 await page.keyboard.press("Escape");

 api.reply(()=>({status:409,json:{detail:"ข้อมูลเปลี่ยนแล้ว กรุณาโหลดผลประเมินใหม่ก่อนส่งออก"}}));
 await button(page).click();
 await expect(dialog(page).getByRole("alert")).toContainText("ข้อมูลเปลี่ยนแล้ว");await expect(dialog(page).getByRole("button",{name:"โหลดหน้าใหม่"})).toBeVisible();
 await page.keyboard.press("Escape");

 api.reply(()=>({json:{...api.preview,exportable:false,export_notice:"ผลประเมินยังไม่พร้อม",detail:{...api.preview.detail,rows:[]}}}));
 await button(page).click();
 await expect(dialog(page).getByText("ผลประเมินยังไม่พร้อม")).toBeVisible();await expect(dialog(page).getByText("ไม่มีข้อมูลในรายงานนี้")).toBeVisible();
 expect(api.requests.filter(r=>r.method!=="GET").every(r=>r.url.endsWith("/evaluation-preview"))).toBe(true);
});

test("a long report keeps a bounded table and loses nothing",async({page})=>{
 const api=await open(page),row=api.preview.detail.rows[0];
 const long="ก".repeat(5000);
 api.preview.detail.rows=Array.from({length:400},(_,i)=>[`Field ${i+1}`,i===0?long:"GT",...row.slice(2)]);
 await button(page).click();
 const report=dialog(page),rows=report.getByRole("region",{name:"รายละเอียด"}).locator("tbody tr");
 await expect(rows).toHaveCount(100);
 const cell=rows.first().locator("td").first();
 await cell.getByRole("button",{name:/แสดงทั้งหมด \(5,000/}).click();
 expect(await cell.evaluate(e=>e.firstChild!.textContent)).toBe(long);
 for(const last of [200,300,400]){await report.getByRole("button",{name:"ถัดไป"}).click();await expect(rows.last().locator("th")).toHaveText(`Field ${last}`);}
 await expect(report.getByRole("button",{name:"ถัดไป"})).toBeDisabled();
});

test("the page keeps its timing figures and Excel menu, one click away",async({page})=>{
 await open(page);
 await expect(page.getByText("ข้อความจริงตรึงด้านซ้าย")).toHaveCount(0);
 const timing=page.getByTestId("run-timing").first();
 await expect(timing).toBeHidden();await page.getByText("เวลาประมวลผล",{exact:true}).click();await expect(timing).toContainText("เวลาที่ผ่านไปจริง 1200 ms");
 await page.getByTestId("export-menu").locator("summary").click();
 await expect(page.getByRole("button",{name:"เอกสารนี้ — Excel (.xlsx)",exact:true})).toBeEnabled();
 await expect(page.getByRole("button",{name:"ส่งออกรายงาน ZIP (ทุก Pipeline)",exact:true})).toBeEnabled();
});
