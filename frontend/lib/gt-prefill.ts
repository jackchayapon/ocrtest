type StoredPrefill={det_endpoint?:unknown;rec_endpoint?:unknown}|null|undefined;

// Names the models a GT draft really came from, read from the endpoints the backend stored for
// this case when it ran the draft. Records without them (or with an unreadable endpoint) get no
// model names rather than a guess: the draft models have changed over time.
export function prefillModels(prefill:StoredPrefill):string|null{
 const part=(kind:'DET'|'REC',endpoint:unknown)=>{
  if(typeof endpoint!=='string'||!endpoint)return null;
  let query:URLSearchParams;
  try{query=new URL(endpoint,'http://stored.invalid').searchParams;}catch{return null;}
  const version=query.get('version'),model=query.get('model');
  return version&&model?`${kind} v${version} (${model})`:null;
 };
 const det=part('DET',prefill?.det_endpoint),rec=part('REC',prefill?.rec_endpoint);
 return det&&rec?`${det} + ${rec}`:null;
}

export function prefillNotice(prefill:StoredPrefill&{status?:string}):string{
 if(prefill?.status!=='ready'&&prefill?.status!=='partial')return 'ยังไม่มีข้อความตั้งต้นจาก OCR กรุณากรอก GT ด้วยตนเอง';
 const models=prefillModels(prefill);
 return `เติม GT ฉบับร่างจาก ${models?`Custom ${models}`:'OCR ช่วยร่าง'} แล้ว กรุณาตรวจและแก้ไขก่อนยืนยันคำนวณ`;
}
