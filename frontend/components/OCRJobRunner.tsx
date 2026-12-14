"use client";

import Link from "next/link";
import {LoaderCircle} from "lucide-react";
import {useEffect,useRef,useState} from "react";
import {APIError,createOCRJob,getCaseOCRJob,getOCRJob,getOCRJobResults,type OCRJob} from "@/lib/api";
import progressStyles from "./EvaluationFeedback.module.css";
import {jobElapsedSeconds} from "@/lib/job-timing";
import {jobWasOpened,rememberJob} from "@/lib/job-navigation";
import DebugPanel from "@/components/DebugPanel";

const iso=(value?:string|null)=>{if(!value)return null;const time=new Date(value);return Number.isNaN(time.getTime())?null:time.toISOString();};

const active=(job:OCRJob)=>job.status==="queued"||job.status==="running";
type JobState="queued"|"running"|"recovering"|"completed"|"partial_success"|"failed"|"retry_exhausted"|"cancelled"|"unknown";
const SERVER_STATES=new Set<string>(["queued","completed","partial_success","failed","cancelled"]);
/** Presentation state from server fields only; "recovering" = a later automatic attempt. */
function jobState(job:OCRJob):JobState{
 if(job.status==="running")return (job.attempt_count??1)>1?"recovering":"running";
 if(job.status==="failed"&&job.error_code==="OCR_JOB_RETRY_EXHAUSTED")return "retry_exhausted";
 // A status this page does not know (an older or newer server) is shown as such and never breaks the page.
 return SERVER_STATES.has(job.status)?job.status as JobState:"unknown";
}
const STATE_LABEL:Record<JobState,(job:OCRJob)=>string>={
 queued:()=>"รอคิว",running:()=>"กำลังทำงาน",recovering:job=>`กำลังกู้คืน · รอบ ${job.attempt_count}/${job.max_attempts??"—"}`,
 completed:()=>"✓ เสร็จสิ้น",partial_success:()=>"⚠ สำเร็จบางส่วน",failed:()=>"✕ ล้มเหลว",
 retry_exhausted:job=>`✕ หยุดหลังลองครบ ${job.max_attempts??job.attempt_count} รอบ`,cancelled:()=>"ยกเลิกแล้ว",
 unknown:()=>"ไม่ทราบสถานะ",
};
const tone=(state:JobState)=>state==="completed"?"border-emerald-300 bg-emerald-50":state==="partial_success"||state==="recovering"?"border-amber-300 bg-amber-50"
 :state==="failed"||state==="retry_exhausted"?"border-red-300 bg-red-50":progressStyles.panel;
/** Shared V-09 notice: why OCR is off, and that saved results stay. */
export function SourceMissingNotice(){
 return <p className="notice-banner" role="note" data-testid="source-missing">ไฟล์ต้นฉบับของเอกสารนี้ไม่อยู่ใน storage แล้ว จึงรัน OCR หรือค้นหากรอบอัตโนมัติไม่ได้ · ผล OCR คะแนน และการส่งออกที่บันทึกไว้ยังใช้ได้ตามเดิม · อัปโหลดเอกสารอีกครั้งเพื่อทดสอบใหม่</p>;
}
const RESULT_ATTEMPTS=6,RESULT_DEADLINE_MS=30_000,RESULT_RECHECK_MS=5_000;

export default function OCRJobRunner({caseId,pipelines,names,onCompleted,onBusy,resultsUrl,sourceMissing=false}:{
 caseId:string;pipelines:string[];names:Record<string,string>;onCompleted:(job:OCRJob)=>void;onBusy:(busy:boolean)=>void;resultsUrl:string;
 /** V-09: the stored source file is confirmed missing (server said so), so OCR cannot run. */
 sourceMissing?:boolean;
}){
 const [job,setJob]=useState<OCRJob|null>(null),[checking,setChecking]=useState(true),[submitting,setSubmitting]=useState(false),[error,setError]=useState(""),[pollFailures,setPollFailures]=useState(0);
 const [clock,setClock]=useState(()=>Date.now());
 const [verifying,setVerifying]=useState(false),[verification,setVerification]=useState(0);
 const pending=useRef(false),callbacks=useRef({onCompleted,onBusy});
 const navigated=useRef<string|null>(null);
 const pendingKeys=useRef(new Map<string,string>());
 // A job still running when the page opens: its progress sits below the (locked) Pipeline list, so
 // bring it into view once. A job the user just started is already next to the Run button.
 const revealOnce=useRef(false),progressRef=useRef<HTMLDivElement>(null);
 const activeId=job&&active(job)?job.job_id:null;
 useEffect(()=>{if(!activeId)return;const timer=setInterval(()=>setClock(Date.now()),1000);return()=>clearInterval(timer);},[activeId]);
 useEffect(()=>{callbacks.current={onCompleted,onBusy};},[onCompleted,onBusy]);
 const storageKey=`ocrlab-job:${caseId}`;
 useEffect(()=>{
  const controller=new AbortController();
  getCaseOCRJob(caseId,controller.signal).then(value=>{
   if(controller.signal.aborted)return;
   if(value){rememberJob(caseId,value.job_id);revealOnce.current=active(value);setJob(value);}
   setChecking(false);
  }).catch(()=>{if(!controller.signal.aborted){setError("ตรวจสอบงานเดิมไม่ได้ กรุณาลองตรวจสอบอีกครั้งก่อนเริ่มงานใหม่");setChecking(false);}});
  return()=>controller.abort();
 },[caseId,storageKey]);
 const busy=checking||submitting||verifying||!!job&&active(job);
 useEffect(()=>{callbacks.current.onBusy(busy);},[busy]);
 useEffect(()=>()=>callbacks.current.onBusy(false),[]);
 useEffect(()=>{
  if(!job)return;
  if(!active(job)){
   return;
  }
  const controller=new AbortController();let timer:ReturnType<typeof setTimeout>;let failures=0;
  async function poll(){
   try{const next=await getOCRJob(job!.job_id,controller.signal);if(controller.signal.aborted)return;setJob(next);setClock(Date.now());setError("");failures=0;setPollFailures(0);}
   catch(e){if(controller.signal.aborted)return;if(e instanceof APIError&&e.status>=400&&e.status<500){setError(e.status===404?"ไม่พบงาน OCR เดิม กรุณาตรวจสอบประวัติ":e.message);setJob(null);return;}failures++;setPollFailures(failures);setError("ไม่สามารถตรวจสอบสถานะได้ชั่วคราว ระบบจะลองเชื่อมต่อเพื่อตรวจสอบงานเดิมอีกครั้ง");}
   if(!controller.signal.aborted)timer=setTimeout(poll,Math.min(15000,2500*(failures+1)));
  }
  timer=setTimeout(poll,2500);
  return()=>{controller.abort();clearTimeout(timer);};
 },[job,storageKey]);
 useEffect(()=>{
  if(!job||!["completed","partial_success"].includes(job.status)||navigated.current===job.job_id)return;
  if(!verification&&jobWasOpened(caseId,job.job_id))return;
  const controller=new AbortController();let cancelled=false,finished=false,attempts=0;
  let timer:ReturnType<typeof setTimeout>;
  const stop=(message:string)=>{finished=true;clearTimeout(timer);clearTimeout(deadline);controller.abort();setVerifying(false);setError(message);};
  const deadline=setTimeout(()=>stop("หยุดตรวจผลอัตโนมัติแล้ว ยังยืนยันผล OCR ไม่ได้ กดตรวจผลอีกครั้งหรือเปิดรายละเอียด งานเดิมยังถูกเก็บไว้"),RESULT_DEADLINE_MS);
  function recheck(message:string){
   if(attempts>=RESULT_ATTEMPTS){stop("หยุดตรวจผลอัตโนมัติแล้ว ยังยืนยันผล OCR ไม่ได้ กดตรวจผลอีกครั้งหรือเปิดรายละเอียด งานเดิมยังถูกเก็บไว้");return;}
   setError(message);timer=setTimeout(verify,RESULT_RECHECK_MS);
  }
  async function verify(){
   if(cancelled||finished)return;
   attempts++;setVerifying(true);
   rememberJob(caseId,job!.job_id);
   try{
    const result=await getOCRJobResults(job!.job_id,controller.signal);
    if(cancelled||finished)return;
    const usable=result.runs.some(r=>r.fields?.length?r.fields.some(f=>f.status==="success"):r.status==="success");
    if(!usable){recheck("งานสิ้นสุดแล้ว แต่ยังไม่พบผล OCR ที่ใช้งานได้ กำลังตรวจผลที่บันทึกอีกครั้ง");return;}
    stop("");
    try{callbacks.current.onCompleted(job!);navigated.current=job!.job_id;}catch{setError("เปิดหน้า Ground Truth ไม่สำเร็จ กรุณาใช้ลิงก์ผลลัพธ์ด้านล่าง งานเดิมยังถูกเก็บไว้");}
   }catch(e){if(!cancelled&&!finished){
    if(e instanceof APIError&&e.status>=400&&e.status<500&&![408,429].includes(e.status)){stop("ไม่สามารถเข้าถึงผล OCR ได้ กรุณาตรวจสอบสิทธิ์หรือลิงก์ผลลัพธ์ก่อนลองอีกครั้ง");return;}
    recheck("ยังโหลดผลที่บันทึกไม่ได้ ระบบจะตรวจสอบงานเดิมอีกครั้ง หรือเปิดผลลัพธ์ด้านล่าง");
   }}
  }
  void verify();return()=>{cancelled=true;controller.abort();clearTimeout(timer);clearTimeout(deadline);};
 },[job,caseId,storageKey,verification]);
 async function start(){
  if(pending.current)return;pending.current=true;setSubmitting(true);setError("");
  const requestKey=`${storageKey}:request:${JSON.stringify(pipelines)}`;
  try{
   let key=pendingKeys.current.get(requestKey);
   // An explicit new run after a known terminal job must not reuse a stale stored key.
   if(!key&&!job)try{key=localStorage.getItem(requestKey)||undefined;}catch{/* Memory preserves retries in this mounted runner. */}
   key??=crypto.randomUUID();pendingKeys.current.set(requestKey,key);
   try{localStorage.setItem(requestKey,key);}catch{/* Optional persistence; never regenerate the in-flight key. */}
   const next=await createOCRJob(caseId,pipelines,key);
   setJob(next);rememberJob(caseId,next.job_id);pendingKeys.current.delete(requestKey);
   try{localStorage.removeItem(requestKey);}catch{/* Server accepted the job; storage cannot turn acceptance into failure. */}
  }
  catch(e){setError(e instanceof Error?e.message:"ส่งงานไม่สำเร็จ กรุณาตรวจสอบการเชื่อมต่อ");
   // 409 = a selected pipeline became unavailable; let the selector re-read availability.
   if(e instanceof APIError&&e.status===409)window.dispatchEvent(new Event("ocrlab:pipelines-stale"));}
  finally{pending.current=false;setSubmitting(false);}
 }
 useEffect(()=>{
  if(!job||!revealOnce.current||!progressRef.current)return;
  revealOnce.current=false;
  const reduce=window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  progressRef.current.scrollIntoView?.({block:"nearest",behavior:reduce?"auto":"smooth"});
 },[job]);
 const elapsed=jobElapsedSeconds(job,clock);
 const pipelineIndex=job?.current_pipeline_id?job.pipeline_ids.indexOf(job.current_pipeline_id):-1;
 const ocrDone=!!job&&job.completed_units>=job.total_fields*job.total_pipelines;
 const prefill=job?.status==="running"&&!!job.current_pipeline_id&&pipelineIndex<0;
 const state=job?jobState(job):"queued";
 return <section className="space-y-3" aria-label="สถานะงาน OCR">
  {error&&<p role="alert" className="error-banner">{error}</p>}
  {sourceMissing&&<SourceMissingNotice/>}
  <button aria-busy={busy} className="button primary" disabled={busy||!pipelines.length||sourceMissing} onClick={()=>void start()}>{busy?<><LoaderCircle aria-hidden="true" data-testid="ocr-spinner" className="h-4 w-4 animate-spin"/>{verifying?"กำลังตรวจผลที่บันทึก...":"กำลังรัน OCR..."}</>:job&&!active(job)?"รัน OCR ใหม่ (ประมวลผลซ้ำ)":"Run OCR"}</button>
  {job&&["completed","partial_success"].includes(job.status)&&<button type="button" className="button secondary" disabled={busy} onClick={()=>{navigated.current=null;setVerification(v=>v+1);}}>ตรวจผลอีกครั้ง (ไม่รัน OCR)</button>}
  {job&&<div ref={progressRef} role="status" className={`job-progress space-y-2 rounded-[20px] border p-4 sm:p-5 ${tone(state)}`} data-testid="ocr-job-progress" data-job-state={state}>
   <div className="flex flex-wrap items-center justify-between gap-2">
    <p className="font-semibold">{verifying?"กำลังเปิดผลลัพธ์ — ตรวจข้อมูลที่บันทึก":job.status==="queued"?"ส่งงานแล้ว — รอ worker รับงาน":prefill?"กำลังเตรียม Ground Truth — งานทั้งหมดยังไม่เสร็จ":job.status==="running"?ocrDone?"อ่าน OCR ครบแล้ว — กำลังเตรียมขั้นตอนถัดไป":"กำลังประมวลผล OCR":job.status==="completed"?"เสร็จสิ้น — OCR และขั้นตอนเตรียมข้อมูลจบแล้ว":job.status==="partial_success"?"งานเสร็จสิ้นบางส่วน — ตรวจรายละเอียดผลที่บันทึก":job.status==="cancelled"?"งาน OCR ถูกยกเลิก":"งาน OCR ไม่สำเร็จ — ตรวจข้อผิดพลาดก่อนลองใหม่"}</p>
    <span className="job-state-badge" data-testid="ocr-job-state">{STATE_LABEL[state](job)}</span>
   </div>
   {state==="recovering"&&<p data-testid="ocr-job-recovery">ระบบกำลังทำงานนี้ต่ออัตโนมัติ หลังการประมวลผลรอบก่อนหยุดกลางคัน (รอบที่ {job.attempt_count} จากสูงสุด {job.max_attempts??"—"} รอบ) — Field ที่บันทึกแล้วไม่ถูกอ่านซ้ำ</p>}
   <progress aria-label="ความคืบหน้า OCR (เฉพาะการอ่าน)" max={100} value={job.progress_percent} className={progressStyles.progress}/>
   <p className="text-lg font-semibold">{ocrDone?`อ่าน OCR ครบแล้ว ${job.completed_units}/${job.total_fields*job.total_pipelines} รายการ`:`${job.progress_percent}% · ประมวลผลแล้ว: ${job.completed_units} / ${job.total_fields*job.total_pipelines} รายการ`}</p>
   {job.status==="running"&&job.current_pipeline_id&&<p>{pipelineIndex>=0?`กำลังประมวลผล Pipeline ${pipelineIndex+1}/${job.total_pipelines}`:"กำลังเตรียม Ground Truth"} — Field {job.current_field_index??0}/{job.total_fields}{pipelineIndex>=0&&` · ${names[job.current_pipeline_id]||job.current_pipeline_id}`}</p>}
   <p>สำเร็จ: {Math.max(0,job.completed_units-job.failed_units)} · ล้มเหลว: {job.failed_units} · Pipeline ครบแล้ว: {job.completed_pipelines} / {job.total_pipelines}</p>
   <p>เวลาที่ผ่านไป: {elapsed===null?"—":`${String(Math.floor(elapsed/60)).padStart(2,"0")}:${String(elapsed%60).padStart(2,"0")}`}{job.updated_at&&<span className="ml-2 text-xs">สถานะล่าสุด: {new Date(job.updated_at).toLocaleTimeString("th-TH")}</span>}</p>
   {active(job)&&<p className="text-sm">ปิดหรือรีเฟรชหน้านี้ได้ งานเดิมจะถูกติดตามจากเซิร์ฟเวอร์ และจะไม่เริ่มงานใหม่เอง</p>}
   {job.safe_error_message&&<p>{job.safe_error_message}</p>}
   <details className="text-sm"><summary className="cursor-pointer">ตัวเลขเหล่านี้หมายถึงอะไร</summary>
    <ul className="mt-1 list-disc space-y-1 pl-5">
     <li>1 รายการ = 1 Field ที่อ่านด้วย 1 Pipeline ({job.total_fields} Field × {job.total_pipelines} Pipeline = {job.total_fields*job.total_pipelines} รายการ)</li>
     <li>เปอร์เซ็นต์ = รายการที่อ่านจบแล้ว (สำเร็จหรือล้มเหลว) ÷ ทั้งหมด นับเฉพาะการอ่าน OCR ไม่รวมการเตรียม Ground Truth หลังอ่านครบ</li>
     <li>เวลาที่ผ่านไปนับจากที่ worker เริ่มงานจนถึงตอนนี้ หรือจนงานจบ ระบบไม่ประมาณเวลาที่เหลือ</li>
     <li>ถ้าการประมวลผลหยุดกลางคัน ระบบทำต่ออัตโนมัติได้สูงสุด {job.max_attempts??"—"} รอบ โดยเริ่มจาก Field ที่ยังไม่บันทึก</li>
    </ul>
   </details>
   {!active(job)&&<Link className="text-sky-800 underline" href={resultsUrl}>ดูผลลัพธ์และรายละเอียดข้อผิดพลาด</Link>}
  </div>}
  {job&&<DebugPanel title="งาน OCR" groups={[{title:"Job",entries:[
   {key:"job_id",label:"Job ID",value:job.job_id},{key:"status",label:"สถานะ",value:job.status},
   {key:"progress_percent",label:"progress_percent (จาก server)",value:job.progress_percent},
   {key:"completed_units",label:"หน่วยที่อ่านแล้ว / ทั้งหมด",value:`${job.completed_units}/${job.total_fields*job.total_pipelines}`},
   {key:"failed_units",label:"หน่วยที่ล้มเหลว",value:job.failed_units},
   {key:"current_pipeline_id",label:"Pipeline ปัจจุบัน",value:job.current_pipeline_id},
   {key:"current_field_index",label:"Field ปัจจุบัน",value:job.current_field_index},
   {key:"started_at",label:"เริ่ม (UTC)",value:iso(job.started_at)},{key:"finished_at",label:"จบ (UTC)",value:iso(job.finished_at)},
   {key:"updated_at",label:"อัปเดตล่าสุด (UTC)",value:iso(job.updated_at)},
   {key:"poll_failures",label:"การตรวจสถานะล้มเหลวติดกัน",value:pollFailures},
   {key:"attempt_count",label:"รอบการประมวลผล (server)",value:job.attempt_count},{key:"max_attempts",label:"รอบสูงสุด",value:job.max_attempts},{key:"error_code",label:"Error code",value:job.error_code},
   {key:"verifying",label:"กำลังตรวจผลที่บันทึก",value:verifying},
   ...(job.run_ids??[]).map((id,i)=>({key:`run_${i}`,label:`Run ${i+1}`,value:id})),
  ]}]}/>}
 </section>;
}
