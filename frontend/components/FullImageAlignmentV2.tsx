"use client";
// Evaluation Contract v2 correspondence editor (OCRLab_Evaluation_Contract_V2.md).
// The server proposes links from geometry only; a person accepts, changes or rejects each proposal.
// Nothing here edits OCR text, GT text or any coordinates, and recognized text never picks a pairing:
// the text similarity next to a proposal is evidence for the reviewer only.
import {useEffect,useMemo,useState} from 'react';
import dynamic from 'next/dynamic';
import type {PipelineRun,TestCase} from '@/types';
import type {SpatialLink,SpatialReference,SpatialResultV2,LinkBasis,SpatialProposal} from '@/types/spatial-comparison';
import {assetUrl,compareSpatialV2} from '@/lib/api';
import {pipelineLabel} from '@/lib/i18n/th';
const DocumentViewer=dynamic(()=>import('./DocumentViewer'),{ssr:false});

type Decision=string[]|'extra';
type Props={saved:TestCase;run:PipelineRun;refs:SpatialReference[];busy:boolean;
 onConfirm:(links:SpatialLink[],extra:string[])=>Promise<void>;onClear:()=>Promise<void>;onDirty:(dirty:boolean)=>void};

export const basisLabel:Record<LinkBasis,string>={geometry:'ตำแหน่งตรง (อัตโนมัติ)',proposal_geometry:'ยืนยันข้อเสนอจากตำแหน่ง',proposal_order:'ยืนยันข้อเสนอตามลำดับบรรทัด',manual:'เลือกเอง'};
const reasonLabel:Record<SpatialProposal['reason'],string>={merge:'กรอบเดียวครอบหลายบรรทัดติดกัน',overlap:'ทับหลายบรรทัด เลือกบรรทัดที่ทับมากที่สุด',displaced:'กรอบเลื่อนจากตำแหน่ง GT เลือกบรรทัดที่ใกล้ที่สุด',reading_order:'ไม่มีพิกัด จับคู่ตามลำดับบรรทัด'};
const kindLabel:Record<string,string>={one_to_one:'1 ต่อ 1',split:'หลายกรอบ → 1 บรรทัด',merge:'1 กรอบ → หลายบรรทัด',merge_split:'หลายกรอบ → หลายบรรทัด',missing:'GT ไม่มีกรอบ (ขาด)',extra:'กรอบเกิน'};

/** Links from per-box decisions: boxes with the same GT line set are scored together as one unit. */
export function linksFrom(decisions:Map<string,Decision>,order:string[]):{links:SpatialLink[];extra:string[]}{
 const groups=new Map<string,SpatialLink>(),extra:string[]=[];
 for(const box of order){const d=decisions.get(box);if(!d)continue;if(d==='extra'){extra.push(box);continue;}
  const key=d.join('|');const link=groups.get(key);if(link)link.box_ids.push(box);else groups.set(key,{box_ids:[box],reference_ids:[...d]});}
 return {links:[...groups.values()],extra};
}

export default function FullImageAlignmentV2({saved,run,refs,busy,onConfirm,onClear,onDirty}:Props){
 const stored=saved.full_image_alignment?.[run.id];
 const storedV2=stored?.contract_version===2&&stored.references.length===refs.length&&stored.references.every((r,i)=>r.id===refs[i].id&&r.text===refs[i].text)?stored:null;
 const fromStored=()=>storedV2?new Map<string,Decision>([...(storedV2.links??[]).flatMap(l=>l.box_ids.map(b=>[b,l.reference_ids] as [string,Decision])),...(storedV2.declared_extra??[]).map(b=>[b,'extra'] as [string,Decision])]):null;
 // null = no decision yet: the server applies only the geometry-certain links.
 const [decisions,setDecisions]=useState<Map<string,Decision>|null>(fromStored);
 // The request made from the stored confirmation. If the server refuses it (the stored links name
 // units that are no longer the prediction units, e.g. a correspondence saved before the complete
 // OCR output rule), the editor starts again from the server's proposal and says so.
 const [storedKey]=useState(()=>{const map=fromStored();return map?JSON.stringify(linksFrom(map,[...map.keys()])):null;});
 const [stale,setStale]=useState(false);
 const [result,setResult]=useState<SpatialResultV2|null>(null),[busyLocal,setWorking]=useState(false),[error,setError]=useState('');
 const [dirty,setDirty]=useState(false),[active,setActive]=useState<string|null>(null);
 const order=useMemo(()=>result?.boxes.map(b=>b.id)??[],[result]);
 const request=useMemo(()=>decisions?linksFrom(decisions,[...decisions.keys()]):null,[decisions]);
 // The preview that answers the current decisions; anything older means a check is still running.
 const requestKey=useMemo(()=>JSON.stringify(request),[request]);
 const [answered,setAnswered]=useState<string|null>(null);
 useEffect(()=>{let cancelled=false;
  compareSpatialV2(saved.id,{run_id:run.id,references:refs,links:request?.links??null,extra_box_ids:request?.extra??[],confirmed_gt:false})
   .then(value=>{if(!cancelled){setResult(value);setError('');}})
   .catch(e=>{if(cancelled)return;
    if(storedKey!==null&&requestKey===storedKey){setStale(true);setDecisions(null);}
    else setError(e instanceof Error?e.message:'ตรวจการจับคู่ไม่สำเร็จ');})
   .finally(()=>{if(!cancelled)setAnswered(requestKey);});
  return()=>{cancelled=true;};},[saved.id,run.id,refs,request,requestKey,storedKey]);
 const working=busyLocal||answered!==requestKey;
 const disabled=busy||working;
 const lineNo=(id:string)=>refs.findIndex(r=>r.id===id)+1;
 const lines=(ids:string[])=>ids.length===1?`GT บรรทัด ${lineNo(ids[0])}`:`GT บรรทัด ${lineNo(ids[0])}–${lineNo(ids[ids.length-1])}`;
 const boxNo=(id:string)=>order.indexOf(id)+1;
 // Current decision of every box: the person's own, or what the server applied / declared.
 function current():Map<string,Decision>{
  if(decisions)return new Map(decisions);
  const map=new Map<string,Decision>();
  for(const link of result?.links??[])for(const b of link.box_ids)map.set(b,link.reference_ids);
  return map;
 }
 function decide(box:string,value:Decision|null){
  const next=current();if(value===null)next.delete(box);else next.set(box,value);
  setDecisions(next);setDirty(true);onDirty(true);
 }
 const decisionOf=(box:string)=>current().get(box);
 const pending=result?.pending??[],unresolved=result?.unresolved??[],unassigned=result?.unassigned??[];
 const attention=new Set([...pending.flatMap(p=>p.box_ids),...unresolved,...unassigned]);
 const viewer={imageUrl:assetUrl(saved.document.image_url),width:saved.document.width,height:saved.document.height,roi:null,onRoiChange:()=>{},boxes:[],selectedBoxId:null,onSelectBox:()=>{},allowRoi:false,showRoiDelete:false,regionMode:false,onRegionModeChange:()=>{},reviewMode:true,hideToolbar:false,combinedNavigation:true}; // names start shown; the viewer's own toggle hides them (REQ-03)
 const boxLabel=(id:string)=>{const d=decisionOf(id);return d==='extra'?`DET ${boxNo(id)} · กรอบเกิน`:d?`DET ${boxNo(id)} → ${lines(d)}`:`DET ${boxNo(id)} · รอยืนยัน`;};
 return <section className="space-y-4" aria-label="จับคู่ตามสัญญาการประเมิน v2" data-testid="alignment-v2">
  <p className="rounded border border-indigo-300 bg-indigo-50 p-3 text-sm">สัญญาการประเมิน v2 · ระบบเสนอการจับคู่จาก<strong>ตำแหน่งกรอบเท่านั้น</strong> คนต้องยืนยันทุกข้อเสนอ · ข้อความ OCR ไม่ใช้ตัดสินการจับคู่ · คะแนนเอกสาร = ผลรวมข้อผิดพลาดของทุกหน่วยที่จับคู่ ÷ จำนวนอักขระ (หรือคำ) ของ GT · บรรทัด GT ที่ไม่มีกรอบนับเป็นอ่านขาดหาย กรอบเกินนับเป็นอ่านเกิน ไม่หักล้างกันข้ามหน่วย</p>
  {stale&&<p role="status" data-testid="v2-stored-stale" className="rounded border border-amber-400 bg-amber-50 p-3">การจับคู่ v2 ที่บันทึกไว้ใช้กับข้อความ OCR ทั้งหมดของ Pipeline นี้ไม่ได้ (ไม่ครอบคลุมทุกบรรทัด) จึงเริ่มจากข้อเสนอใหม่ — ตรวจและยืนยันอีกครั้ง</p>}
  {result?.prediction_units==='ocr_lines'&&result.detector_boxes_incomplete&&<p role="status" data-testid="v2-units-ocr-lines" className="rounded border border-amber-400 bg-amber-50 p-3">กรอบ DET ของ Pipeline นี้ไม่ครอบคลุมข้อความ OCR ทั้งหมด จึงใช้<strong>บรรทัดข้อความ OCR ที่บันทึกไว้</strong>เป็นหน่วยจับคู่ (ไม่มีพิกัด) เพื่อไม่ให้ข้อความใดหลุดจากการคำนวณ</p>}
  {working&&<p role="status">กำลังตรวจการจับคู่…</p>}
  {result&&!result.geometry_available&&<p role="status" className="rounded border border-amber-400 bg-amber-50 p-3">ไม่มีพิกัดครบ ระบบเสนอการจับคู่ตามลำดับบรรทัด (ไม่ดูข้อความ) ต้องตรวจและยืนยันทุกคู่</p>}
  {result&&<p role="status" data-testid="alignment-v2-summary">จับคู่แล้ว {result.links.length} หน่วย · รอยืนยัน {pending.length} · ยังตัดสินไม่ได้ {unresolved.length}{unassigned.length>0&&<> · ยังไม่ได้จับคู่ {unassigned.length}</>} · GT ขาด {result.missing} · กรอบเกิน {result.extra}{Object.keys(result.basis_counts).length>0&&<> · ที่มา: {Object.entries(result.basis_counts).map(([k,v])=>`${basisLabel[k as LinkBasis]??k} ${v}`).join(', ')}</>}</p>}
  {result?.geometry_available&&<section className="min-w-0" aria-label="กรอบ DET ของ Pipeline"><h3>{pipelineLabel(run.pipeline_id,run.pipeline_name)} · ป้ายบนกรอบบอกบรรทัด GT ที่จับคู่ · กรอบสีแดงต้องยืนยัน</h3>
   <DocumentViewer {...viewer} selectedGlobalFieldId={active} onSelectGlobalField={id=>setActive(id)} onClearSelection={()=>setActive(null)} mismatchFieldIds={[...attention]} globalFieldColor="#6366f1"
    globalFields={result.boxes.flatMap((b,i)=>b.bbox?[{id:b.id,field_index:i+1,label:boxLabel(b.id),roi:{x1:b.bbox[0],y1:b.bbox[1],x2:b.bbox[2],y2:b.bbox[3]}}]:[])}/></section>}
  {pending.length>0&&<section aria-label="ข้อเสนอที่รอยืนยัน" className="space-y-2"><h3 className="font-semibold">ข้อเสนอที่รอยืนยัน ({pending.length})</h3>
   {pending.map(p=>{const key=p.box_ids.join('+');return <div key={key} data-testid={`v2-proposal-${key}`} className={`rounded border border-amber-400 bg-amber-50 p-3 ${p.box_ids.includes(active??'')?'ring-2 ring-indigo-400':''}`}>
    <p><strong>{p.box_ids.map(b=>`DET ${boxNo(b)}`).join(', ')} → {lines(p.reference_ids)}</strong> · {reasonLabel[p.reason]}</p>
    <p className="text-sm text-slate-700">OCR: {p.box_ids.map(b=>result?.boxes.find(x=>x.id===b)?.text).join(' ')||'(ไม่มีข้อความ)'}</p>
    <p className="text-sm text-slate-700">GT: {p.reference_ids.map(r=>refs.find(x=>x.id===r)?.text).join(' ')}</p>
    <p className="text-xs text-slate-600">ความคล้ายของข้อความ {Math.round(p.evidence.text_similarity*100)}% — ข้อมูลประกอบเท่านั้น ระบบไม่ใช้ตัดสินการจับคู่</p>
    <div className="mt-2 flex flex-wrap gap-2"><button type="button" className="button secondary" disabled={disabled} onClick={()=>{const next=current();p.box_ids.forEach(b=>next.set(b,p.reference_ids));setDecisions(next);setDirty(true);onDirty(true);}}>ยอมรับข้อเสนอ</button>
     <button type="button" className="button secondary" disabled={disabled} onClick={()=>{const next=current();p.box_ids.forEach(b=>next.set(b,'extra'));setDecisions(next);setDirty(true);onDirty(true);}}>ไม่จับคู่ (นับเป็นกรอบเกิน)</button></div>
   </div>;})}</section>}
  <fieldset disabled={disabled} className="space-y-2 rounded-lg border bg-slate-50 p-4"><legend className="px-2 font-semibold">การจับคู่ของแต่ละกรอบ DET</legend>
   <div className="max-h-[50vh] space-y-2 overflow-auto">{result?.boxes.map(b=>{const d=decisionOf(b.id);const value=d==='extra'?'extra':d?d.join('|'):'';const proposal=result.proposals.find(p=>p.box_ids.includes(b.id)&&p.reference_ids.length>1);
    return <div key={b.id} data-testid={`v2-box-${boxNo(b.id)}`} className={`rounded border bg-white p-2 ${attention.has(b.id)?'border-red-500':'border-slate-200'} ${active===b.id?'ring-2 ring-indigo-400':''}`}>
     <button type="button" className="underline" onClick={()=>setActive(b.id)}>DET {boxNo(b.id)}</button> <span className="break-words">{b.text||'(ไม่มีข้อความ)'}</span>
     <label className="mt-1 block text-sm">จับคู่กับ <select className="input" aria-label={`จับคู่กรอบ DET ${boxNo(b.id)}`} value={value} onChange={e=>{const v=e.target.value;decide(b.id,v===''?null:v==='extra'?'extra':v.split('|'));}}>
      <option value="">{attention.has(b.id)?'รอยืนยัน':'ยังไม่ได้เลือก'}</option>
      {refs.map((r,i)=><option key={r.id} value={r.id}>GT บรรทัด {i+1}: {r.text.slice(0,40)}</option>)}
      {proposal&&<option value={proposal.reference_ids.join('|')}>{lines(proposal.reference_ids)} (รวมบรรทัดตามข้อเสนอ)</option>}
      {d&&d!=='extra'&&d.length>1&&!proposal&&<option value={d.join('|')}>{lines(d)}</option>}
      <option value="extra">ไม่จับคู่ (กรอบเกิน)</option></select></label>
    </div>;})}</div>
  </fieldset>
  {result&&<section aria-label="หน่วยที่ใช้คำนวณ"><h3 className="font-semibold">หน่วยที่ใช้คำนวณ (เรียงตาม GT)</h3>
   <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr><th className="text-left">GT</th><th className="text-left">ข้อความ GT</th><th className="text-left">ข้อความ OCR</th><th className="text-left">ชนิด</th><th className="text-left">ที่มา</th></tr></thead>
    <tbody>{result.rows.map((row,i)=><tr key={i} className={row.kind==='missing'||row.kind==='extra'?'bg-red-50':''}><td>{row.reference_ids.length?lines(row.reference_ids).replace('GT บรรทัด ',''):'—'}</td><td className="break-words">{row.ground_truth||'—'}</td><td className="break-words">{row.prediction||'—'}</td><td>{kindLabel[row.kind]??row.kind}</td><td>{row.basis?basisLabel[row.basis]:'—'}</td></tr>)}</tbody></table></div></section>}
  <p className="text-sm text-slate-600">ยืนยันแบบ v2 จะแทนการจับคู่เดิมของ Pipeline นี้และล้างคะแนนปัจจุบันของ Pipeline นี้ ต้องกดคำนวณใหม่ ผลที่ Export ไว้ก่อนหน้าไม่ถูกแก้ และเปลี่ยนกลับไปใช้ v1 ได้</p>
  <div className="flex flex-wrap gap-2">
   <button type="button" className="button primary" disabled={disabled||!result?.complete} onClick={async()=>{if(!result)return;setWorking(true);try{
     const map=current();for(const b of result.declared_extra)if(!map.has(b))map.set(b,'extra');
     const {links,extra}=linksFrom(map,order);await onConfirm(links,extra);setDirty(false);onDirty(false);}
    catch(e){setError(e instanceof Error?e.message:'ยืนยันไม่สำเร็จ');}finally{setWorking(false);}}}>ยืนยันการจับคู่ (สัญญา v2)</button>
   {dirty&&<button type="button" className="button secondary" disabled={busy} onClick={()=>{setDecisions(fromStored());setDirty(false);onDirty(false);}}>ยกเลิกการเปลี่ยนแปลง</button>}
   {stored&&<button type="button" className="button secondary" disabled={busy} onClick={async()=>{setWorking(true);try{await onClear();setDecisions(null);setDirty(false);onDirty(false);}catch(e){setError(e instanceof Error?e.message:'ล้างไม่สำเร็จ');}finally{setWorking(false);}}}>ล้างการยืนยัน</button>}
  </div>
  {result&&!result.complete&&<p role="status" className="text-amber-800">ยืนยันได้เมื่อไม่มีข้อเสนอที่รอยืนยัน ไม่มีกรอบที่ยังตัดสินไม่ได้ และทุกกรอบถูกจับคู่หรือระบุว่าเป็นกรอบเกินแล้ว</p>}
  {storedV2&&!dirty&&<p role="status">บันทึกการจับคู่ v2 แล้ว — กดยืนยันคำนวณ GT ตามปกติ</p>}
  {error&&<p role="alert" className="error-banner">{error}</p>}
 </section>;
}
