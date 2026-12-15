"use client";
import {useCallback,useEffect,useRef,useState} from "react";
import {useRouter} from "next/navigation";
import type {Document} from "@/types";
import * as api from "@/lib/api";
import {BASE_PATH} from "@/lib/base-path";
import DocumentUploader from "./DocumentUploader";
import DocumentTypePicker from "./DocumentTypePicker";
import WorkflowSteps,{workflowUrl} from "./WorkflowSteps";
import {PageHeader,Skeleton,StatusBanner} from "./ConsoleUI";
import ProgressPanel from "./ProgressPanel";
import {userError} from "@/lib/i18n/th";
import {uploadWithAdmission} from "@/lib/upload-admission";
import {readWithRetry} from "@/lib/load-retry";
import ReadOnlyImage from "./ReadOnlyImage";

type Limits=Awaited<ReturnType<typeof api.getUploadConfig>>;
/** Configuration lifecycle. Upload stays disabled until the server limits are known. */
type ConfigState={state:"loading";attempt:number}|{state:"ready";limits:Limits}|{state:"error";message:string};
type Operation={kind:"upload";name:string;started:number}|{kind:"action";label:string;started:number};

export default function WorkflowUpload(){
 const router=useRouter();
 const [doc,setDoc]=useState<Document|null>(null);
 const [config,setConfig]=useState<ConfigState>({state:"loading",attempt:0});
 const [configRun,setConfigRun]=useState(0);
 const [operation,setOperation]=useState<Operation|null>(null);
 const [actionError,setActionError]=useState("");
 const [documentError,setDocumentError]=useState("");
 const [documentType,setDocumentType]=useState("");
 const [dragging,setDragging]=useState(false);
 const pending=useRef(false),controller=useRef<AbortController|null>(null);
 const [waiting,setWaiting]=useState<number|null>(null);
 const limits=config.state==="ready"?config.limits:null,busy=operation!==null;
 useEffect(()=>()=>controller.current?.abort(),[]);
 useEffect(()=>{
  let alive=true;
  readWithRetry(()=>api.getUploadConfig(),()=>alive,attempt=>{if(alive)setConfig({state:"loading",attempt});})
   .then(value=>{if(alive)setConfig({state:"ready",limits:value});})
   .catch(e=>{if(alive)setConfig({state:"error",message:userError(e instanceof Error?e.message:"",e instanceof api.APIError?e.status:undefined)});});
  return()=>{alive=false;};
 },[configRun]);
 useEffect(()=>{let alive=true;const q=new URLSearchParams(window.location.search),id=q.get("document");
  if(id)readWithRetry(()=>api.getDocumentPage(id,q.has("page")?Number(q.get("page")):undefined),()=>alive)
   .then(d=>{if(alive){setDoc(d);setDocumentType(d.document_type_id||"");setDocumentError("");}})
   .catch(e=>{if(alive)setDocumentError(userError(e instanceof Error?e.message:""));});
  return()=>{alive=false;};},[]);
 const retryConfig=useCallback(()=>{setConfig({state:"loading",attempt:0});setConfigRun(v=>v+1);},[]);
 async function act(next:Operation,fn:()=>Promise<void>){
  if(pending.current)return;pending.current=true;setOperation(next);setActionError("");
  try{await fn();setActionError("");}
  catch(e){setActionError(userError(e instanceof Error?e.message:"ดำเนินการไม่สำเร็จ"));}
  finally{pending.current=false;setOperation(null);setWaiting(null);}
 }
 function remember(d:Document){setDoc(d);setDocumentError("");window.history.replaceState(null,"",`${BASE_PATH || "/"}?document=${d.id}${d.document_type==="pdf"?`&page=${d.page_number??1}`:""}`);}
 async function sendUpload(file:File){
  if(!limits)throw new Error("กำลังตรวจสอบขีดจำกัดการอัปโหลด");
  if(file.size>limits.max_upload_mb*1024*1024)throw new Error(`ไฟล์เกิน ${limits.max_upload_mb} MiB`);
  const current=new AbortController();controller.current=current;
  remember(await uploadWithAdmission(file,documentType,current.signal,setWaiting));
 }
 const upload=(file:File)=>void act({kind:"upload",name:file.name,started:Date.now()},()=>sendUpload(file));
 const action=(label:string,fn:()=>Promise<void>)=>void act({kind:"action",label,started:Date.now()},fn);
 return <div className="page-stack" data-testid="workflow-upload" data-config-state={config.state}>
  <PageHeader title="Upload Document"/>
  <WorkflowSteps stage="upload"/>
  {config.state==="error"&&<StatusBanner tone="error" testId="upload-config-error" onRetry={retryConfig}>เชื่อมต่อระบบไม่สำเร็จ ยังอัปโหลดไม่ได้ · {config.message}</StatusBanner>}
  {documentError&&<StatusBanner tone="error">{documentError}</StatusBanner>}
  {actionError&&<StatusBanner tone="error" testId="upload-action-error">{actionError}</StatusBanner>}
  <section className="panel panel-body space-y-5" aria-busy={config.state==="loading"||busy}
   onDragOver={e=>{e.preventDefault();if(limits&&!busy)setDragging(true);}} onDragLeave={()=>setDragging(false)}
   onDrop={e=>{e.preventDefault();setDragging(false);const f=e.dataTransfer.files[0];if(f&&!busy&&limits)upload(f);}}>
   <DocumentTypePicker value={documentType} onArchive={()=>setDocumentType("")} onChange={id=>action("กำลังบันทึกประเภทเอกสาร",async()=>{setDocumentType(id);if(doc)remember(await api.updateDocumentType(doc.id,id,doc.page_number));})} disabled={busy}/>
   <>{operation?.kind==="upload"&&<ProgressPanel compact testId="upload-progress" title="กำลังอัปโหลดเอกสาร" status={operation.name} started={operation.started}>
     {waiting!==null&&<p className="ui-meta mt-2">กำลังรอคิวประมวลผลภาพ — ยังไม่ได้สร้างเอกสาร ลองอีกครั้งใน {waiting} วินาที <button className="underline" onClick={()=>controller.current?.abort()}>ยกเลิกการรอ</button></p>}
    </ProgressPanel>}
   <div className="ui-dropzone" data-active={dragging||undefined}>
     <p className="font-medium">ลากภาพหรือ PDF มาวางที่นี่</p>
     <div className="flex flex-wrap justify-center gap-2"><DocumentUploader onUpload={upload} disabled={busy||!limits} primary/>
      <button className="button secondary" disabled={busy||!limits} onClick={()=>act({kind:"upload",name:"sample-document.png",started:Date.now()},async()=>sendUpload(await api.loadSample()))}>ใช้เอกสารตัวอย่าง</button></div>
     {config.state==="loading"&&<div data-testid="upload-config-loading" className="w-full max-w-md">
      <Skeleton rows={1} label="กำลังโหลดการตั้งค่าอัปโหลด…" className="!p-0"/>
      <p role="status" className="ui-meta mt-2">{config.attempt>0?`กำลังเชื่อมต่อเซิร์ฟเวอร์… (ครั้งที่ ${config.attempt+1})`:"กำลังโหลดการตั้งค่าอัปโหลด…"}</p>
     </div>}
     {limits&&<p data-testid="workload-limits" role="note" className="ui-meta">ภาพไม่เกิน {limits.max_image_pixels/1_000_000} MP · ไฟล์ไม่เกิน {limits.max_upload_mb} MiB · PDF ไม่เกิน {limits.max_pdf_pages} หน้า
      <details className="mt-1"><summary className="cursor-pointer">ขีดจำกัดทั้งหมด</summary><span className="block">ด้านละไม่เกิน {limits.max_image_dimension} px · PDF {limits.pdf_render_dpi} DPI · สูงสุด {Math.min(api.JOB_CEILING.fields,limits.max_job_fields??12)} Fields และ {Math.min(api.JOB_CEILING.pipelines,limits.max_job_pipelines??3)} Pipelines · ต่อ Field ไม่เกิน {limits.max_detection_regions??128} DET regions และ {limits.max_ocr_text_characters??32768} ตัวอักษร</span></details></p>}
    </div></>
   {doc&&<><div className="flex flex-wrap items-center justify-between gap-4"><p className="break-words min-w-0 font-medium">{doc.filename} <span className="ui-meta">· {doc.document_type_name||"ไม่ระบุประเภท"}</span></p>{doc.document_type==="pdf"&&<label className="field">เลือกหน้า PDF <select className="select" disabled={busy} value={doc.page_number??1} onChange={e=>action("กำลังเปิดหน้า PDF",async()=>remember(await api.getDocumentPage(doc.id,Number(e.target.value))))}>{Array.from({length:doc.page_count},(_,i)=><option key={i} value={i+1}>หน้า {i+1}</option>)}</select></label>}</div>
    <ReadOnlyImage url={api.assetUrl(doc.image_url)} alt="เอกสารที่อัปโหลด" className="max-h-[55vh] max-w-full mx-auto object-contain"/>
    <div className="flex justify-end"><button className="button primary" disabled={busy} onClick={()=>action("กำลังสร้างชุดทดสอบ",async()=>{
     const c=await api.createTestCase({workflow:"global",document_id:doc.id,page_number:doc.page_number,roi:null,ground_truth_raw:null,category_codes:[]});router.push(workflowUrl(c.id,"layout"));
    })}>{operation?.kind==="action"?operation.label+"…":"ถัดไป: จัดการ Layout"}</button></div></>}
  </section>
 </div>;
}
