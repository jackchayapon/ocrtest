"use client";
import {useEffect,useRef,useState} from "react";
import {LoaderCircle} from "lucide-react";
import {APIError,getEvaluationPreview} from "@/lib/api";
import type {EvaluationPreview,EvaluationSelection,PreviewCell,PreviewTable} from "@/types/evaluation-preview";
import LargeDialog from "./LargeDialog";

const ROWS_PER_PAGE=100,LONG_TEXT=600;
const WIDTHS={detail:[112,300,200,300,84,84,96,320,96,96,104,112,160,290],summary:[260,96,96,84,84,96,120,150,110,110,104,112,130,180]};
const when=(value:string|Date)=>new Date(value).toLocaleString("th-TH",{dateStyle:"medium",timeStyle:"short"});

function LongText({value}:{value:string}){
 const [open,setOpen]=useState(false);
 if(value.length<=LONG_TEXT)return <>{value}</>;
 return <>{open?value:`${value.slice(0,LONG_TEXT)}…`}<button type="button" className="mt-1 block text-sky-800 underline" aria-expanded={open} onClick={()=>setOpen(!open)}>{open?"ย่อข้อความ":`แสดงทั้งหมด (${value.length.toLocaleString()} ตัวอักษร)`}</button></>;
}

function Cell({value,kind}:{value:PreviewCell;kind:PreviewTable["columns"][number]["kind"]}){
 // No score is not a score of zero.
 if(value===null)return <span className="text-slate-400">—</span>;
 if(kind==="percent")return <>{(Number(value)*100).toFixed(2)}%</>;
 if(kind==="flag")return <>{value?"✓ Yes":"✕ No"}</>;
 if(kind==="count")return <>{Number(value).toLocaleString()}</>;
 return value===""?<span className="text-slate-400">(ว่าง)</span>:<LongText value={String(value)}/>;
}

function Sheet({table,widths}:{table:PreviewTable;widths:number[]}){
 const [page,setPage]=useState(0),scroll=useRef<HTMLDivElement>(null);
 const pages=Math.ceil(table.rows.length/ROWS_PER_PAGE),first=page*ROWS_PER_PAGE;
 const go=(next:number)=>{setPage(next);scroll.current?.scrollTo({top:0});};
 if(!table.rows.length)return <p className="p-4 text-slate-500">ไม่มีข้อมูลในรายงานนี้</p>;
 return <div className="flex min-h-72 flex-1 flex-col">
  <div ref={scroll} role="region" aria-label={table.title} tabIndex={0} className="min-h-0 flex-1 overflow-auto border border-slate-300 bg-white focus-visible:outline-2 focus-visible:outline-indigo-500">
   <table className="table-fixed border-separate border-spacing-0 text-left text-sm" style={{width:widths.reduce((a,b)=>a+b)}}>
    <caption className="sr-only">{table.title}</caption>
    <colgroup>{table.columns.map((column,i)=><col key={column.label} style={{width:widths[i]}}/>)}</colgroup>
    <thead><tr>{table.columns.map((column,i)=><th key={column.label} scope="col" className={`sticky top-0 border-b border-r border-blue-700 bg-blue-800 px-2 py-2 font-semibold text-white ${i===0?"z-20 sm:left-0":"z-10"}`}>{column.label}</th>)}</tr></thead>
    <tbody>{table.rows.slice(first,first+ROWS_PER_PAGE).map((row,n)=><tr key={first+n}>{row.map((value,i)=>{
     const kind=table.columns[i].kind,style=`border-b border-r border-slate-200 px-2 py-1.5 align-top whitespace-pre-wrap ${kind==="text"?"":"text-right tabular-nums"}`;
     return i===0?<th key={i} scope="row" className={`${style} z-[1] bg-slate-50 font-medium sm:sticky sm:left-0`}><Cell value={value} kind={kind}/></th>:<td key={i} className={style}><Cell value={value} kind={kind}/></td>;
    })}</tr>)}</tbody>
   </table>
  </div>
  {pages>1&&<nav aria-label="หน้าของตาราง" className="flex flex-wrap items-center gap-3 pt-2 text-sm"><button type="button" className="button secondary small" disabled={!page} onClick={()=>go(page-1)}>ก่อนหน้า</button><span>แถว {first+1}–{Math.min(first+ROWS_PER_PAGE,table.rows.length)} จาก {table.rows.length}</span><button type="button" className="button secondary small" disabled={page+1>=pages} onClick={()=>go(page+1)}>ถัดไป</button></nav>}
 </div>;
}

/** The content of OCRLab_Evaluation.xlsx on screen. Reads only: no file, no OCR, no evaluation. */
export default function EvaluationReportPreview({caseId,selection,note,onClose}:{caseId:string;selection:EvaluationSelection;note?:string;onClose:()=>void}){
 // The selection of the moment the preview was opened; a refresh of the page under it must not refetch.
 const [request]=useState(selection),[attempt,setAttempt]=useState(0);
 const [data,setData]=useState<{preview:EvaluationPreview;opened:Date}|null>(null);
 const [error,setError]=useState<{message:string;stale:boolean}|null>(null);
 const [tab,setTab]=useState<"detail"|"summary">("detail");
 useEffect(()=>{
  const controller=new AbortController();
  getEvaluationPreview(caseId,request,controller.signal).then(preview=>{if(!controller.signal.aborted)setData({preview,opened:new Date()});}).catch(e=>{
   if(!controller.signal.aborted)setError({message:e instanceof Error?e.message:"เปิดผลประเมินไม่สำเร็จ",stale:e instanceof APIError&&e.status===409});
  });
  return()=>controller.abort();
 },[caseId,request,attempt]);
 const preview=data?.preview;
 return <LargeDialog title="ผลประเมิน" onClose={onClose}>
  {error?<div role="alert" className="space-y-3 rounded-lg border border-amber-400 bg-amber-50 p-4"><p>{error.message}</p>{error.stale?<button type="button" className="button secondary" onClick={()=>window.location.reload()}>โหลดหน้าใหม่</button>:<button type="button" className="button secondary" onClick={()=>{setError(null);setAttempt(n=>n+1);}}>ลองใหม่</button>}</div>
  :!preview?<p role="status" className="flex items-center gap-2 p-4 text-slate-600"><LoaderCircle size={18} className="animate-spin motion-reduce:animate-none"/>กำลังโหลดผลประเมิน…</p>
  :<div data-testid="evaluation-preview" className="flex min-h-full flex-col gap-3 lg:h-full">
   <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2 xl:grid-cols-4">{[...preview.metadata,{label:"ข้อมูลล่าสุดเมื่อ",value:when(preview.revision)},{label:"เปิดดูเมื่อ",value:when(data.opened)}].map(({label,value,note}:EvaluationPreview["metadata"][number])=><div key={label} className={`flex min-w-0 gap-2 ${typeof value==="string"&&value.length>60?"sm:col-span-2":""}`}><dt className="shrink-0 text-slate-500">{label}</dt><dd className="min-w-0 font-medium">{value}{note&&<span className="block font-normal text-slate-600">{note}</span>}</dd></div>)}</dl>
   {note&&<p className="text-sm text-slate-600">{note}</p>}
   {preview.export_notice&&<p role="status" className="rounded-lg border border-amber-400 bg-amber-50 p-3 text-sm">{preview.export_notice}</p>}
   <div role="group" aria-label="ส่วนของรายงาน" className="flex flex-wrap gap-2">{([["detail","รายละเอียด"],["summary","สรุปตาม Pipeline"]] as const).map(([key,label])=><button key={key} type="button" aria-pressed={tab===key} className={`button small ${tab===key?"primary":"secondary"}`} onClick={()=>setTab(key)}>{label}</button>)}</div>
   <Sheet key={tab} table={preview[tab]} widths={WIDTHS[tab]}/>
  </div>}
 </LargeDialog>;
}
