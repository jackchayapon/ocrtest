import {test,expect,type Page} from "@playwright/test";
import type {ROI,TestCase} from "../types";

// The document is white on the left, near-black in the middle and mid-grey on the right.
const IMAGE='<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600"><rect width="900" height="600" fill="#fff"/><rect x="300" width="300" height="600" fill="#111"/><rect x="600" width="300" height="600" fill="#808080"/></svg>';

async function layout(page:Page){
 const writes:string[]=[],calls:string[]=[];
 const record={id:"cursor",workflow:"global",categories:[],ground_truth_raw:null,evaluation_mode:"per_field",layout_confirmed_at:null,global_fields:[],runs:[],document:{id:"doc",filename:"cursor.png",width:900,height:600,image_url:"/api/preview.svg",page_number:1}} as unknown as TestCase;
 await page.route("**/api/**",async route=>{
  const url=new URL(route.request().url()).pathname;calls.push(url);
  if(route.request().method()!=="GET")writes.push(url);
  if(url.endsWith("preview.svg"))return route.fulfill({contentType:"image/svg+xml",body:IMAGE});
  if(url.endsWith("/pipelines"))return route.fulfill({json:[]});
  if(url.endsWith("/upload-config"))return route.fulfill({json:{max_upload_mb:10,pdf_render_dpi:140,max_image_pixels:2000000,max_image_dimension:8000,max_pdf_pages:20,max_job_fields:80,max_job_pipelines:5,max_job_units:400}});
  return route.fulfill({json:record});
 });
 await page.goto("/workflow/cursor/layout");
 await expect(page.getByRole("button",{name:"เพิ่มกรอบ Manual",exact:true})).toBeEnabled();
 const viewer=page.getByTestId("document-viewer");
 await expect(viewer).toHaveAttribute("aria-busy","false");
 await viewer.locator(".konvajs-content").scrollIntoViewIfNeeded();
 return {viewer,writes,calls};
}
const tool=(page:Page,name:string)=>page.getByRole("button",{name,exact:true});
const drawTool=(page:Page)=>tool(page,"เพิ่มกรอบ Manual").click();
const selectTool=(page:Page)=>tool(page,"เลือกกรอบและเลื่อนเอกสาร").click();
const cursorAt=(page:Page,x:number,y:number)=>page.evaluate(([x,y])=>getComputedStyle(document.elementFromPoint(x,y)!).cursor,[x,y]);
async function view(page:Page){
 const viewer=page.getByTestId("document-viewer"),box=(await viewer.locator(".konvajs-content").boundingBox())!;
 const [x,y,scale]=await Promise.all(["x","y","scale"].map(async k=>Number(await viewer.getAttribute(`data-view-${k}`))));
 return {box,at:(px:number,py:number)=>({x:box.x+x+px*scale,y:box.y+y+py*scale}),scale};
}
/** Draws around the middle of the visible canvas; returns the image coordinates it must produce. */
async function draw(page:Page,size=40){
 const {box}=await view(page),v=await view(page);
 const start={x:Math.round(box.x+box.width/2-size/2),y:Math.round(box.y+Math.min(box.height,600)/2-size/2)},end={x:start.x+size,y:start.y+size};
 const image=(p:{x:number;y:number})=>{const o=v.at(0,0);return {x:(p.x-o.x)/v.scale,y:(p.y-o.y)/v.scale};};
 const a=image(start),b=image(end),seen:string[]=[];
 await page.mouse.move(start.x,start.y);seen.push(await cursorAt(page,start.x,start.y));
 await page.mouse.down();await page.mouse.move(end.x,end.y,{steps:4});seen.push(await cursorAt(page,end.x,end.y));
 await page.mouse.up();seen.push(await cursorAt(page,end.x,end.y));
 return {seen,roi:{x1:Math.round(a.x),y1:Math.round(a.y),x2:Math.round(b.x),y2:Math.round(b.y)} as ROI};
}
const readout=async(page:Page)=>{const text=await page.getByTestId("document-viewer").locator("span.text-indigo-500").innerText();const [x1,y1,x2,y2]=text.match(/\d+/g)!.map(Number);return {x1,y1,x2,y2};};
const CROSS=/(^|, )crosshair$/;

test("drawing keeps its crosshair through 30 rounds of zoom, pan and scroll",async({page})=>{
 test.setTimeout(240_000);
 const {viewer,writes,calls}=await layout(page);
 for(let round=1;round<=30;round++){
  await drawTool(page);
  const first=await draw(page);
  for(const cursor of first.seen)expect(cursor,`round ${round}, first box`).toMatch(CROSS);
  const {box}=await view(page),cx=box.x+box.width/2,cy=box.y+Math.min(box.height,600)/2;
  await selectTool(page);
  await tool(page,"ซูมเข้า").click();
  await page.mouse.move(cx,cy);await page.keyboard.down("Control");await page.mouse.wheel(0,-120);await page.keyboard.up("Control");
  await page.mouse.move(box.x+6,box.y+6);await page.mouse.down();await page.mouse.move(box.x+30,box.y+20,{steps:3});await page.mouse.up();
  await page.mouse.wheel(0,40);await page.mouse.wheel(40,0);
  await tool(page,"ซูมออก").click();
  await drawTool(page);
  const second=await draw(page);
  for(const cursor of second.seen)expect(cursor,`round ${round}, box after zoom and pan`).toMatch(CROSS);
  const got=await readout(page);
  for(const key of ["x1","y1","x2","y2"] as const)expect(Math.abs(got[key]-second.roi[key]),`round ${round} ${key}`).toBeLessThanOrEqual(1);
  await expect(page.getByTestId("global-field-nav")).toHaveCount(round*2);
  if(round%5===0)await tool(page,"พอดีกับหน้าจอ").click();
 }
 await expect(viewer).toBeVisible();
 expect(writes).toEqual([]);
 const before=calls.length,{box}=await view(page);
 for(let i=0;i<40;i++)await page.mouse.move(box.x+20+i*5,box.y+60+i*2);
 expect(calls.length).toBe(before);
});

test("the pointer tells the tool and the press, and recovers from every interruption",async({page})=>{
 const {writes}=await layout(page);
 const {box}=await view(page),x=box.x+box.width/2,y=box.y+300,fields=page.getByTestId("global-field-nav");
 await page.mouse.move(x,y);expect(await cursorAt(page,x,y)).toBe("default");
 await page.mouse.down();await expect.poll(()=>cursorAt(page,x,y)).toBe("grabbing");
 await page.mouse.up();await expect.poll(()=>cursorAt(page,x,y)).toBe("default");
 await drawTool(page);
 await page.mouse.move(x,y);expect(await cursorAt(page,x,y)).toMatch(CROSS);

 // Escape: nothing saved, and the release that follows saves nothing either.
 await page.mouse.down();await page.mouse.move(x+50,y+50,{steps:4});await page.keyboard.press("Escape");await page.mouse.up();
 await expect(fields).toHaveCount(0);expect(await cursorAt(page,x,y)).toBe("default");

 // Another window takes over mid-drawing.
 await drawTool(page);await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+50,y+50,{steps:4});
 await page.evaluate(()=>window.dispatchEvent(new Event("blur")));await page.mouse.up();
 await expect(fields).toHaveCount(0);expect(await cursorAt(page,x,y)).toMatch(CROSS);

 // The browser cancels the pointer.
 await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+50,y+50,{steps:4});
 await page.locator(".konvajs-content").dispatchEvent("pointercancel");await page.mouse.up();
 await expect(fields).toHaveCount(0);

 // Middle and right buttons neither start nor end a drawing.
 for(const button of ["middle","right"] as const){await page.mouse.move(x,y);await page.mouse.down({button});await page.mouse.move(x+40,y+40);await page.mouse.up({button});}
 await expect(fields).toHaveCount(0);
 await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+30,y+30,{steps:3});
 await page.mouse.down({button:"right"});await page.mouse.up({button:"right"});await expect(fields).toHaveCount(0);
 await page.mouse.move(x+60,y+60,{steps:3});await page.mouse.up();await expect(fields).toHaveCount(1);

 // Leaving the canvas still finishes the box (existing behaviour), once, and returning finds the tool ready.
 await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(box.x-40,y+60,{steps:6});await page.mouse.up();
 await expect(fields).toHaveCount(2);
 await page.mouse.move(x,y);expect(await cursorAt(page,x,y)).toMatch(CROSS);
 await page.mouse.move(x+80,y+80);await expect(fields).toHaveCount(2);
 await page.setViewportSize({width:1200,height:900});const resized=await view(page);
 const p={x:resized.box.x+resized.box.width/2,y:resized.box.y+200};
 await page.mouse.move(p.x,p.y);expect(await cursorAt(page,p.x,p.y)).toMatch(CROSS);
 expect(writes).toEqual([]);
});

test("a handle removed from under the pointer does not leave its resize cursor on the drawing tool",async({page})=>{
 await layout(page);await drawTool(page);await draw(page,80);await selectTool(page);
 const {at}=await view(page),roi=await readout(page),corner=at(roi.x2,roi.y2);
 await page.mouse.move(corner.x+30,corner.y+30);await page.mouse.move(corner.x,corner.y,{steps:4});
 await expect.poll(()=>cursorAt(page,corner.x,corner.y)).toMatch(/resize/);
 await tool(page,"เพิ่มกรอบ Manual").evaluate((button:HTMLButtonElement)=>button.click());
 await expect.poll(()=>cursorAt(page,corner.x,corner.y)).toMatch(CROSS);
});

test("the drawing cursor is black on white and browsers accept it",async({page})=>{
 await layout(page);await drawTool(page);
 const {box}=await view(page),x=box.x+box.width/2,y=box.y+300;await page.mouse.move(x,y);
 const cursor=await cursorAt(page,x,y);
 expect(cursor).toMatch(/^url\("[^"]*\/cursors\/draw-crosshair\.png"\) 16 16, crosshair$/);
 // Both inks really are in the picture, and the hotspot pixel is visible.
 const ink=await page.evaluate(async url=>{
  const image=new Image();image.src=url;await image.decode();
  const canvas=document.createElement("canvas");canvas.width=canvas.height=32;const c=canvas.getContext("2d")!;c.drawImage(image,0,0);
  const d=c.getImageData(0,0,32,32).data;let black=0,white=0;
  for(let i=0;i<d.length;i+=4)if(d[i+3]>200){if(d[i]<60)black++;else if(d[i]>200)white++;}
  return {size:[image.naturalWidth,image.naturalHeight],black,white,hotspot:d[(16*32+16)*4+3]};
 },cursor.match(/url\("(.*)"\)/)![1]);
 expect(ink.size).toEqual([32,32]);expect(ink.black).toBeGreaterThan(40);expect(ink.white).toBeGreaterThan(40);expect(ink.hotspot).toBeGreaterThan(0);
});
