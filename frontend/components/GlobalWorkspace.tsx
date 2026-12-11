"use client";
import {fieldOcrStatus} from "@/lib/field-ocr-status";
import dynamic from "next/dynamic";
import Link from "next/link";
import {useRouter,useSearchParams} from "next/navigation";
import {useEffect,useRef,useState} from "react";
import {X} from "lucide-react";
import * as api from "@/lib/api";
import type {EvaluationMode,GlobalField,PipelineConfig,ROI,TestCase} from "@/types";
import {PageHeader} from "./ConsoleUI";
import {pipelineLabel,userError} from "@/lib/i18n/th";
import {previewFieldOrder} from "@/lib/global-order";
import {completeGT,fieldLineCounts,joinFieldGT,splitDocumentGT} from "@/lib/ground-truth-sync";
import WorkflowSteps,{stageTitles,stages,workflowUrl,type WorkflowStage} from "./WorkflowSteps";
import OCRJobRunner, {SourceMissingNotice} from "./OCRJobRunner";
import SafeDebugPanel from "./SafeDebugPanel";
import {acknowledgeJob} from "@/lib/job-navigation";
import GlobalGroundTruthForm from "./GlobalGroundTruthForm";
import GlobalFieldEvaluation from "./GlobalFieldEvaluation";
import FullImageLineFields from "./FullImageLineFields";
import FullImageAlignment from './FullImageAlignment';
import LargeDialog from './LargeDialog';
import {CalculationPrompt,EvaluationLoading} from './EvaluationFeedback';
import type {SpatialReference} from '@/types/spatial-comparison';
import type {DocumentViewControls} from './DocumentViewer';
import {isFullImageCase} from "@/lib/full-image-lines";
import {prefillNotice} from "@/lib/gt-prefill";
import {withKnownSource} from "@/lib/source-available";
const DocumentViewer=dynamic(()=>import("./DocumentViewer"),{ssr:false});
const fieldName=(f:GlobalField)=>`Field ${String(f.field_index).padStart(2,"0")}`;

export default function GlobalWorkspace({initialCase,stage}:{initialCase:TestCase;stage:WorkflowStage}){
 const router=useRouter(),[saved,setSaved]=useState(initialCase),[fields,setFields]=useState(initialCase.global_fields??[]);
 const [activeId,setActiveId]=useState<string|null>(stage==="layout"?null:((stage==="ground-truth"?fields.find(f=>f.confirmed_at)?.id:undefined)??fields[0]?.id??null));
 const [drawing,setDrawing]=useState(false);
 const fullImageCase=isFullImageCase(saved);
 const [gtReferences,setGTReferences]=useState<SpatialReference[]>([]),[gtReferenceError,setGTReferenceError]=useState('');
 const [gtIndex,setGTIndex]=useState(-1);
 const gtViewControls=useRef<DocumentViewControls|null>(null);
 const fullImageGT=stage==='ground-truth'&&fullImageCase;
 useEffect(()=>{if(!fullImageGT)return;let cancelled=false;api.getFullImageReferences(saved.id).then(data=>{if(!Array.isArray(data.references))throw new Error('Invalid GT references');if(!cancelled){setGTReferences(data.references);setGTReferenceError('');}}).catch(()=>{if(!cancelled)setGTReferenceError('โหลดพิกัด GT ไม่สำเร็จ กรุณาเปิดหน้าใหม่เพื่อลองอีกครั้ง');});return()=>{cancelled=true;};},[saved.id,fullImageGT]);
 function selectGTReference(index:number){if(busy)return;setGTIndex(index);}
 const [alignmentOpen,setAlignmentOpen]=useState(false),[alignmentDirty,setAlignmentDirty]=useState(false);
 const [alignmentStart,setAlignmentStart]=useState<string|undefined>(),[pendingCalculation,setPendingCalculation]=useState(false);
 const [calculationPrompt,setCalculationPrompt]=useState(false);
 const [evaluationProgress,setEvaluationProgress]=useState<{completed:number;total:number;label:string;started:number}|null>(null);
 const [layoutMode,setLayoutMode]=useState<"regions"|"full_image">("regions");
 const fullImageMode=stage==="layout"&&layoutMode==="full_image";
 const [configs,setConfigs]=useState<PipelineConfig[]>([]),[pipelineIds,setPipelineIds]=useState<string[]>([]);
 const [workload,setWorkload]=useState({max_job_fields:0,max_job_pipelines:0,max_job_units:0});
 const [configState,setConfigState]=useState<"loading"|"ready"|"error">("loading"),[configRetry,setConfigRetry]=useState(0);
 const [mode,setMode]=useState<EvaluationMode>(fullImageCase?"whole_document":saved.evaluation_mode??"per_field"),[documentGT,setDocumentGT]=useState(saved.ground_truth_raw??"");
 const [lineCounts,setLineCounts]=useState(()=>fieldLineCounts(fields));
 const [busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState(false);
 const [saveMessage,setSaveMessage]=useState("");
 const searchParams=useSearchParams();
 const [comparison,setComparison]=useState(searchParams.get("edit")!=="1"&&initialCase.runs.some(r=>r.document_evaluation||r.fields?.some(f=>f.evaluation)));
 const actionPending=useRef(false);
 const [focusRequest,setFocusRequest]=useState<{id:string;revision:number}|null>(null);
 const fieldRows=useRef(new Map<string,HTMLDivElement>());
 const doc=saved.document,active=fields.find(f=>f.id===activeId)??null,locked=stage!=="layout"&&!!saved.layout_confirmed_at,hasRuns=!!saved.runs.length;
 const latestRuns=[...new Set(saved.runs.map(r=>r.pipeline_id))].flatMap(id=>{const r=[...saved.runs].reverse().find(r=>r.pipeline_id===id);return r?[r]:[];});
 useEffect(()=>{let alive=true;Promise.all([api.getPipelines(),api.getUploadConfig()]).then(([p,limits])=>{
  if(!Number.isInteger(limits.max_job_fields)||limits.max_job_fields<1||!Number.isInteger(limits.max_job_pipelines)||limits.max_job_pipelines<1)throw new Error("ไม่สามารถอ่านขีดจำกัดจากเซิร์ฟเวอร์ได้");
  if(alive){const maxPipelines=Math.min(api.JOB_CEILING.pipelines,limits.max_job_pipelines),maxFields=Math.min(api.JOB_CEILING.fields,limits.max_job_fields),units=limits.max_job_units??maxFields*maxPipelines;setWorkload({max_job_fields:maxFields,max_job_pipelines:maxPipelines,max_job_units:units});const available=p.filter(api.isAvailable);setConfigs(available);const selected=initialCase.runs.length?[...new Set(initialCase.runs.map(r=>r.pipeline_id))].filter(id=>available.some(c=>c.pipeline_id===id)):available.map(c=>c.pipeline_id);const budget=Math.min(maxPipelines,Math.max(1,Math.floor(units/Math.max(1,initialCase.global_fields?.length??1))));setPipelineIds(old=>old.length?old.filter(id=>available.some(c=>c.pipeline_id===id)).slice(0,budget):selected.slice(0,budget));setConfigState("ready");}
 }).catch(()=>{if(alive)setConfigState("error");});return()=>{alive=false;};},[initialCase,configRetry]);
 // Availability can change in Settings (another tab) — re-read on return and after a rejected
 // submission; newly unavailable pipelines leave the selection so a stale ID is never submitted.
 useEffect(()=>{if(stage!=="pipelines")return;let alive=true;
  const refresh=()=>{if(document.visibilityState!=="visible")return;api.getAvailablePipelines().then(p=>{if(!alive)return;const available=p.filter(api.isAvailable);setConfigs(available);setPipelineIds(old=>old.filter(id=>available.some(c=>c.pipeline_id===id)));}).catch(()=>{});};
  window.addEventListener("focus",refresh);document.addEventListener("visibilitychange",refresh);window.addEventListener("ocrlab:pipelines-stale",refresh);
  return()=>{alive=false;window.removeEventListener("focus",refresh);document.removeEventListener("visibilitychange",refresh);window.removeEventListener("ocrlab:pipelines-stale",refresh);};},[stage]);
 async function act(fn:()=>Promise<void>){if(actionPending.current)return;actionPending.current=true;setBusy(true);setError("");setNotice(false);setSaveMessage("");try{await fn();}catch(e){setError(userError(e instanceof Error?e.message:"ดำเนินการไม่สำเร็จ"));}finally{actionPending.current=false;setBusy(false);}}
 function adopt(c:TestCase){setSaved(old=>withKnownSource(c,old));setFields(c.global_fields??[]);const ids=new Set(c.global_fields?.map(f=>f.id));setActiveId(old=>old&&ids.has(old)?old:null);}
 function selectField(id:string){if(busy)return;setDrawing(false);setActiveId(id);}
 function selectPreviewField(id:string){if(busy)return;selectField(id);if(stage==="ground-truth"){setMode("per_field");setFocusRequest(old=>({id,revision:(old?.revision??0)+1}));}else{const row=fieldRows.current.get(id),container=row?.parentElement;if(row&&container)container.scrollTo({top:container.scrollTop+row.getBoundingClientRect().top-container.getBoundingClientRect().top,behavior:"smooth"});}}
 function deleteField(id:string){if(locked||busy)return;setFields(old=>previewFieldOrder(old.filter(f=>f.id!==id)));setActiveId(old=>old===id?null:old);setSaveMessage("");setDrawing(false);}
 function add(roi:ROI,source:"auto"|"manual"){
  if(locked||busy||configState!=="ready")return;if(fields.length>=workload.max_job_fields){setError(`เลือกได้สูงสุด ${workload.max_job_fields} Fields`);return;}const f:GlobalField={id:crypto.randomUUID(),field_index:fields.length+1,roi,source,ground_truth_raw:null,confirmed_at:null};setFields(old=>previewFieldOrder([...old,f]));setActiveId(f.id);setSaveMessage("");
 }
 function edit(roi:ROI|null){if(locked||busy||!active||!roi)return;setFields(old=>previewFieldOrder(old.map(f=>f.id===active.id?{...f,roi}:f)));setSaveMessage("");}
 function changeDocument(text:string,counts=lineCounts){setDocumentGT(text.replace(/\r\n?/g,"\n"));setFields(splitDocumentGT(text,fields,counts));setLineCounts(counts);setNotice(false);setSaveMessage("");}
 function changeField(field:GlobalField){const next=fields.map(f=>f.id===field.id?field:f);setFields(next);setDocumentGT(joinFieldGT(next));setLineCounts(fieldLineCounts(next));setNotice(false);setSaveMessage("");}
 async function saveGT(calculate:boolean){if(calculate&&!completeGT(fields,documentGT)){setError("กรุณากรอก GT ให้ครบทุก Field และตรวจการแบ่งข้อความก่อนคำนวณ");return;}await act(async()=>{
  if(calculate){setCalculationPrompt(false);setSaveMessage('กำลังบันทึก GT และตรวจความพร้อมก่อนคำนวณ…');}
  try{
  let c=saved;const changes=fields.filter(f=>f.ground_truth_raw!==saved.global_fields?.find(s=>s.id===f.id)?.ground_truth_raw);
  try{c=await api.saveGlobalGTBatch(c.id,changes,documentGT,mode);}catch(e){
   if(!(e instanceof api.APIError)||!e.routeMissing)throw e;
   // Compatibility with the previous backend during rolling deployment.
   for(const f of changes)c=await api.saveGlobalGT(c.id,f);
   if(documentGT!==(saved.ground_truth_raw??""))c=await api.saveGroundTruth(c.id,documentGT,false);
   if(c.evaluation_mode!==mode)c=await api.setEvaluationMode(c.id,mode);
  }adopt(c);
  if(calculate){
   if(fullImageCase){const review=await api.getAlignmentReview(c.id);if(!review.ready){setAlignmentStart(review.pipelines.find(p=>!p.ready)?.run_id);setPendingCalculation(true);setAlignmentOpen(true);setSaveMessage("บันทึก GT แล้ว กรุณาแก้ Pipeline สีแดงหรือยืนยันช่องว่างก่อนคำนวณ");return;}}
   setSaveMessage('');
   setEvaluationProgress({completed:fullImageCase?2:1,total:fullImageCase?3:2,label:'กำลังเปรียบเทียบข้อความและคำนวณ CER/WER',started:Date.now()});
   adopt(await api.evaluateGlobal(c.id,"auto",fields.map(f=>f.id),true,fullImageCase));setAlignmentOpen(false);setPendingCalculation(false);setNotice(true);if(fullImageCase)setMode("whole_document");setComparison(true);
  }
  else setSaveMessage("บันทึก GT ฉบับร่างแล้ว — ยังไม่ได้คำนวณผลประเมิน");
  }catch(e){if(calculate)setSaveMessage('');throw e;}finally{if(calculate)setEvaluationProgress(null);}
 });}
 const allowed=stage==="layout"||stage==="pipelines"&&locked||(stage==="ground-truth")&&hasRuns;
 useEffect(()=>{
  if(stage!=="ground-truth"||!hasRuns)return;
  acknowledgeJob(saved.id);
 },[stage,hasRuns,saved.id]);
 const layoutDirty=JSON.stringify(fields)!==JSON.stringify(saved.global_fields??[]);
 async function saveLayout(confirmed:boolean){
  if(configState!=="ready")throw new Error("กรุณารอขีดจำกัดจากเซิร์ฟเวอร์ก่อนบันทึก");
  const submittedFields:GlobalField[]=fullImageMode?[{id:crypto.randomUUID(),field_index:1,roi:{x1:0,y1:0,x2:doc.width,y2:doc.height},source:"manual",ground_truth_raw:null,confirmed_at:null}]:fields;
  if(submittedFields.length>workload.max_job_fields)throw new Error(`เลือกได้สูงสุด ${workload.max_job_fields} Fields`);
  if(hasRuns||saved.layout_locked_at){
   if(!layoutDirty&&!fullImageMode)return saved;
   const revision=await api.createTestCase({workflow:"global",document_id:doc.id,page_number:doc.page_number,roi:null,ground_truth_raw:null,category_codes:saved.categories.map(c=>c.code)});
   return api.saveGlobalLayout(revision.id,submittedFields.map(f=>({...f,id:crypto.randomUUID()})),confirmed);
  }
  return api.saveGlobalLayout(saved.id,submittedFields,confirmed);
 }
 const fieldList=<div className="max-h-[min(50vh,28rem)] space-y-2 overflow-y-auto overscroll-contain p-1 [scrollbar-gutter:stable]" tabIndex={0} role="region" aria-label="Global Fields">{fields.map(f=><div key={f.id} ref={node=>{if(node)fieldRows.current.set(f.id,node);else fieldRows.current.delete(f.id);}} className={`flex items-center gap-2 rounded-lg border p-2 ${f.id===activeId?"border-indigo-400 bg-indigo-50":"border-slate-200"}`}>
 <button type="button" data-testid="global-field-nav" disabled={busy} className="flex-1 text-left text-sm" aria-pressed={f.id===activeId} onClick={()=>selectField(f.id)}>{fieldName(f)}{f.confirmed_at?" ✓":""}</button>
 {!locked&&<button type="button" className="rounded-md p-2 text-slate-500 hover:bg-red-50 hover:text-red-700 disabled:opacity-40" disabled={busy} aria-label={`ลบ ${fieldName(f)}`} title={`ลบ ${fieldName(f)}`} onClick={()=>deleteField(f.id)}><X size={16}/></button>}
 </div>)}{!fields.length&&<p className="text-sm text-slate-500">ยังไม่มี Field — ใช้ Auto Layout หรือเพิ่มกรอบ Manual</p>}</div>;
 const gtInspection=<section className="space-y-2 rounded-lg border border-sky-200 bg-sky-50 p-4" aria-label="ตรวจสอบกรอบ DET"><h3 className="font-semibold">ตรวจสอบกรอบ DET ของแต่ละ Pipeline</h3><p className="text-sm text-slate-600">ตรวจตำแหน่งและลำดับ Field เทียบกับ GT ก่อนคำนวณคะแนน</p><button className="button secondary" disabled={busy} onClick={()=>setAlignmentOpen(true)}>ตรวจและจัดตำแหน่ง GT เทียบ DET แต่ละ Pipeline</button>{gtReferenceError&&<p role="alert">{gtReferenceError}</p>}{!gtReferenceError&&gtReferences.length>0&&!gtReferences.some(r=>r.roi)&&<p className="text-sm">เอกสารนี้ไม่มีพิกัด GT ที่บันทึกไว้ จึงแสดงเฉพาะข้อความ</p>}</section>;
 return <div className="page-stack" data-testid={`workflow-${stage}`}>
 <PageHeader title={stageTitles[stages.indexOf(stage)]} description={`${doc.filename} · ${doc.document_type_name||"ไม่ระบุประเภท"} · หน้า ${doc.page_number??1}`} actions={<Link href="/history" className="button secondary">ประวัติ</Link>}/>
 <WorkflowSteps stage={stage} saved={saved} uploadUrl={`/?document=${doc.id}${doc.document_type==="pdf"?`&page=${doc.page_number??1}`:""}`} busy={busy}/>
 {error&&<div className="error-banner" role="alert">{error}</div>}{saveMessage&&<p role="status" className="notice-banner">{saveMessage}</p>}
 <div className="text-sm text-slate-600" data-testid="job-workload-limits">{configState==="ready"?`เลือกได้สูงสุด ${workload.max_job_fields} Fields และ ${workload.max_job_pipelines} Pipelines`:configState==="loading"?<p role="status">กำลังโหลดขีดจำกัด…</p>:<p role="alert">โหลดการตั้งค่าไม่ได้ <button className="underline" onClick={()=>{setConfigState("loading");setConfigRetry(n=>n+1);}}>ลองโหลดการตั้งค่าอีกครั้ง</button></p>}</div>
 {stage==="ground-truth"&&!comparison&&!saved.document_gt_confirmed_at&&!fields.some(f=>f.confirmed_at)&&saved.gt_prefill&&["ready","partial","unavailable","pending"].includes(saved.gt_prefill.status)&&<p role="status" className="notice-banner" data-testid="gt-prefill-notice">{prefillNotice(saved.gt_prefill)}{saved.gt_prefill.status==="partial"&&" · บาง Field ยังไม่มีข้อความ กรุณากรอกให้ครบ"}</p>}
 {stage==="ground-truth"&&(searchParams.get("partial")==="1"||latestRuns.some(r=>r.status==="error"))&&<p role="alert" className="rounded-lg border border-amber-400 bg-amber-50 p-3">OCR สำเร็จบางส่วน — มี Field/Pipeline ที่ล้มเหลว ผลที่สำเร็จยังใช้กรอก GT ได้ ตรวจรายละเอียดข้อผิดพลาดก่อนประเมิน</p>}
 {stage==="ground-truth"&&<SafeDebugPanel saved={saved} runs={latestRuns}/>}
 {alignmentOpen&&<LargeDialog title="จัดตำแหน่ง Ground Truth สำหรับรูปเต็ม" onClose={()=>{if(!alignmentDirty&&!busy)setAlignmentOpen(false);}}>
  <FullImageAlignment saved={saved} runs={latestRuns} text={documentGT} busy={busy} onDirty={setAlignmentDirty} initialRunId={alignmentStart}
   onConfirm={async(runId,references,overrides,textOnly,v2)=>{
    setBusy(true);try{
     const text=documentGT;
     const updated=fields.map(f=>({...f,ground_truth_raw:text}));
     const draft=await api.saveGlobalGTBatch(saved.id,updated,text,mode);
     adopt(draft);setDocumentGT(text);
     adopt(await api.saveFullImageAlignment(saved.id,v2?{run_id:runId,references,overrides:[],confirmed_gt:true,contract_version:2,links:v2.links,extra_box_ids:v2.extra}:{run_id:runId,references,overrides,confirmed_gt:true,text_only:textOnly}));
     if(pendingCalculation){const review=await api.getAlignmentReview(saved.id);if(review.ready)setCalculationPrompt(true);}
    }finally{setBusy(false);}
   }} onClear={async runId=>{setBusy(true);try{adopt(await api.clearFullImageAlignment(saved.id,runId));}finally{setBusy(false);}}}/>
  {pendingCalculation&&<button className="button primary mt-4" disabled={busy||alignmentDirty} onClick={()=>void act(async()=>{const review=await api.getAlignmentReview(saved.id);if(review.ready)setCalculationPrompt(true);else{setAlignmentStart(review.pipelines.find(p=>!p.ready)?.run_id);setError('ยังมี Pipeline ที่ต้องตรวจหรือยืนยัน');}})}>ตรวจสถานะเพื่อไปคำนวณ</button>}
 </LargeDialog>}
 {calculationPrompt&&<CalculationPrompt onBack={()=>setCalculationPrompt(false)} onCalculate={()=>void saveGT(true)}/>}
 {evaluationProgress&&<EvaluationLoading {...evaluationProgress}/>}
 {!allowed?<section className="panel panel-body"><p>กรุณาทำขั้นตอนก่อนหน้าให้เสร็จก่อน</p><Link className="button primary" href={workflowUrl(saved.id,locked?"pipelines":"layout")}>กลับไปขั้นตอนก่อนหน้า</Link></section>:<>
 {stage==="ground-truth"&&comparison?<>
 {notice&&<p role="status" className="notice-banner">คำนวณแล้ว — ผลประเมินอยู่ในตาราง</p>}
 <GlobalFieldEvaluation key={saved.id} fields={fields} saved={saved} runs={latestRuns} mode={mode} documentGT={documentGT} busy={busy} onMode={setMode} onEdit={()=>{setComparison(false);setNotice(false);}}/>
 </>:<div className="grid gap-5 lg:grid-cols-2">
 <section data-testid="preview-column" className={`relative min-w-0 ${stage==="layout"?"lg:min-h-[560px]":"lg:sticky lg:top-4 lg:h-[min(76dvh,760px)] lg:min-h-[560px] lg:self-start"}`}><div className="lg:absolute lg:inset-0">
 <DocumentViewer controlsRef={gtViewControls} globalFieldColor={fullImageGT?"rgba(14,116,144,0.4)":undefined} missingGTFieldIds={stage==="ground-truth"?fields.filter(f=>!f.ground_truth_raw?.trim()).map(f=>f.id):[]} errorFieldIds={fields.filter(f=>fieldOcrStatus(latestRuns,f.id)==="failed_all").map(f=>f.id)} fillParent showGlobalFieldToggle={stage!=="pipelines"} onClearSelection={()=>{if(!busy){setActiveId(null);setGTIndex(-1);}}} reviewMode={stage==="ground-truth"} imageUrl={api.assetUrl(doc.image_url)} width={doc.width} height={doc.height} roi={fullImageGT?gtReferences[gtIndex]?.roi??null:fullImageMode?null:active?.roi??null} onRoiChange={edit} onManualRoi={r=>add(r,"manual")} globalFields={fullImageGT?gtReferences.flatMap((r,i)=>r.roi?[{id:r.id,field_index:i+1,roi:r.roi}]:[]):fullImageMode?[]:fields} selectedGlobalFieldId={fullImageGT?gtReferences[gtIndex]?.id??null:fullImageMode?null:activeId} showRoiDelete={false} onSelectGlobalField={fullImageGT?id=>{if(busy)return;setMode("per_field");setGTIndex(gtReferences.findIndex(r=>r.id===id));}:selectPreviewField} boxes={[]} selectedBoxId={null} onSelectBox={()=>{}} regionMode={drawing} onRegionModeChange={setDrawing} allowRoi={stage==="layout"&&!fullImageMode&&!locked&&!busy}/>
 </div></section><section data-testid="controls-column" className="min-w-0 space-y-4">
 {stage==="layout"&&<div className="panel panel-body space-y-4 lg:h-full"><h2>จัดการ Global Fields</h2>
 <fieldset disabled={busy} className="space-y-2"><legend className="text-sm font-medium">รูปแบบการส่งภาพ</legend><div className="flex flex-wrap gap-4">{([ ["regions","วาดกรอบ"], ["full_image","ส่งรูปเต็ม"] ] as const).map(([value,label])=><label key={value} className="flex items-center gap-2"><input type="radio" name="layout-mode" value={value} checked={layoutMode===value} onChange={()=>{setLayoutMode(value);setDrawing(false);setSaveMessage("");}}/>{label}</label>)}</div></fieldset>
 {saved.source_available===false&&<SourceMissingNotice/>}
 {fullImageMode?<p className="notice-banner">ใช้ภาพเต็มของหน้านี้ โดยไม่ส่งกรอบที่วาดไว้ กรอบเดิมจะกลับมาเมื่อเลือกโหมดวาดกรอบ กดยืนยันเพื่อใช้ภาพเต็มและไปเลือก Pipeline</p>:<>
 <div className="flex flex-wrap gap-2"><button className="button secondary" disabled={busy||configState!=="ready"||saved.source_available===false} onClick={()=>void act(async()=>{if(configState!=="ready")return;const regions=(await api.getAutoROIs(doc.id,"text-line",doc.page_number)).regions;const additions=regions.filter(r=>!fields.some(f=>JSON.stringify(f.roi)===JSON.stringify(r.roi)));if(fields.length+additions.length>workload.max_job_fields)throw new Error(`เลือกได้สูงสุด ${workload.max_job_fields} Fields`);setFields(old=>previewFieldOrder([...old,...additions.map(r=>({id:crypto.randomUUID(),field_index:0,roi:r.roi,source:"auto" as const,ground_truth_raw:null,confirmed_at:null}))]));})}>Auto Layout</button><button className="button secondary" disabled={busy||configState!=="ready"||fields.length>=workload.max_job_fields} onClick={()=>setDrawing(true)}>เพิ่มกรอบ Manual</button></div>
 <p className="text-sm text-slate-600">Auto Layout ค้นหาข้อความและเพิ่มกรอบ ROI อัตโนมัติ · Manual ใช้ลากวาดกรอบเอง วาดต่อได้หลายกรอบจนกว่าจะเปลี่ยนเครื่องมือ</p>
 <p className="text-xs text-slate-500" data-testid="layout-tool-help">เครื่องมือลูกศร: คลิกกรอบเพื่อเลือก แล้วลากเพื่อย้ายหรือปรับขนาด · ลากพื้นที่ว่างเพื่อเลื่อนภาพโดยไม่แก้กรอบ · ล้อเมาส์เลื่อนภาพ · Ctrl + ล้อเมาส์เพื่อซูม · กดปุ่มกลางของเมาส์ค้างแล้วลากเพื่อเลื่อนภาพได้แม้อยู่บนกรอบ · บนจอสัมผัสใช้สองนิ้วเพื่อซูม</p>
 {fieldList}
 <p className="text-xs text-slate-500">ทุก Field ในรายการจะถูกนำไปใช้ กด × ท้าย Field ที่ไม่ต้องการเพื่อนำออก</p>
 </>}
 <p className="text-xs text-slate-500">{layoutDirty?"มีการแก้ไขที่ยังไม่ได้บันทึก · ":""}บันทึกฉบับร่างเพื่อแก้ต่อ หรือยืนยัน ROI เพื่อบันทึกและไปเลือก Pipeline ย้อนกลับมาแก้กรอบได้เสมอ</p>
 {hasRuns&&<p className="text-xs text-amber-800">หากแก้กรอบแล้วบันทึก จะสร้างชุดแก้ไขสำหรับรัน OCR ใหม่ โดยเก็บ GT ติดกับ Field เดิมแม้ลำดับเปลี่ยน กรอบใหม่เริ่มว่าง และผลประเมินเดิมยังอยู่ในประวัติ</p>}
 <div className="flex flex-wrap gap-2"><button className="button secondary" disabled={busy||configState!=="ready"||!layoutDirty||fullImageMode} onClick={()=>void act(async()=>{const c=await saveLayout(false);adopt(c);if(c.id!==saved.id)router.replace(workflowUrl(c.id,"layout"));setSaveMessage("บันทึก Layout ฉบับร่างแล้ว — ยังแก้ไขกรอบได้");})}>บันทึก Layout ฉบับร่าง</button><button className="button primary" disabled={busy||configState!=="ready"||(!fullImageMode&&!fields.length)} onClick={()=>void act(async()=>{const c=await saveLayout(true);adopt(c);router.push(workflowUrl(c.id,"pipelines"));})}>ยืนยัน ROI</button></div>
 </div>}
 {stage==="pipelines"&&<section className="panel panel-body space-y-4 lg:h-full"><h2>เลือก Pipelines</h2>{configState==="ready"&&!configs.length&&<p className="notice-banner" data-testid="no-available-pipelines">ไม่มี Pipeline ที่เปิดใช้งาน · เปิดได้ที่ <a className="underline" href="/settings/pipelines">ตั้งค่า Pipeline</a></p>}<div data-testid="pipeline-options" aria-busy={busy} className={`space-y-3 transition-opacity ${busy?"opacity-50":"opacity-100"}`}>{configs.map(p=><label key={p.pipeline_id} className="flex gap-2"><input type="checkbox" aria-label={`เลือก ${pipelineLabel(p.pipeline_id,p.name)}`} disabled={busy||(!pipelineIds.includes(p.pipeline_id)&&pipelineIds.length>=workload.max_job_pipelines)} checked={pipelineIds.includes(p.pipeline_id)} onChange={e=>setPipelineIds(old=>e.target.checked?(old.length<workload.max_job_pipelines?[...old,p.pipeline_id]:old):old.filter(id=>id!==p.pipeline_id))}/>{pipelineLabel(p.pipeline_id,p.name)}</label>)}</div><OCRJobRunner sourceMissing={saved.source_available===false} caseId={saved.id} pipelines={pipelineIds} names={Object.fromEntries(configs.map(p=>[p.pipeline_id,p.name]))} onBusy={setBusy} resultsUrl={workflowUrl(saved.id,"ground-truth")} onCompleted={job=>router.push(workflowUrl(saved.id,"ground-truth")+(job.status==="partial_success"?"?partial=1&edit=1":"?edit=1"))}/></section>}
 {stage==="ground-truth"&&(fullImageCase?<FullImageLineFields inspection={gtInspection} selectedIndex={gtIndex} onSelectField={selectGTReference} referenceRois={gtReferences.map(r=>r.roi)} mode={mode} onMode={setMode} text={documentGT} runs={latestRuns} busy={busy} onChange={changeDocument} onSave={calculate=>void saveGT(calculate)}/>:<GlobalGroundTruthForm activeFieldId={activeId} focusRequest={focusRequest} mode={mode} fields={fields} documentGT={documentGT} lineCounts={lineCounts} onLineCounts={counts=>changeDocument(documentGT,counts)} busy={busy} onActivateField={selectField} onNavigateField={selectPreviewField} onMode={m=>{setMode(m);setNotice(false);setSaveMessage("");}} onDocument={changeDocument} onField={changeField} onSave={calculate=>void saveGT(calculate)}/>)}
 </section></div>}</>}
 </div>;
}
