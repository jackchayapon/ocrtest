"use client";
import {useEffect,useState} from "react";

type Outcome={blob:Blob}|{error:string};
type Load={promise:Promise<Outcome>;controller:AbortController;users:number;settled:boolean};

// Viewers that show the same image at the same time (the alignment dialog shows one page in two
// viewers over the page's own viewer) share one request instead of racing each other into the
// backend's one-render-at-a-time limit (HTTP 429). Only requests in flight are shared: a finished
// request is forgotten at once, so nothing is cached beyond what each viewer already holds.
const inflight=new Map<string,Load>();

/** GET-only retries: bounded by both attempts and a deadline; never starts OCR. */
function startLoad(url:string):Load{
 const controller=new AbortController();
 const load:Load={controller,users:0,settled:false,promise:Promise.resolve({error:""})};
 const deadline=setTimeout(()=>controller.abort(),30_000);
 const pause=(ms:number)=>new Promise<void>((resolve,reject)=>{
  if(controller.signal.aborted){reject(new Error("cancelled"));return;}
  const abort=()=>{clearTimeout(timer);reject(new Error("cancelled"));};
  const timer=setTimeout(()=>{controller.signal.removeEventListener("abort",abort);resolve();},ms);
  controller.signal.addEventListener("abort",abort,{once:true});
 });
 load.promise=(async():Promise<Outcome>=>{
  try{
   for(let attempt=0;attempt<5;attempt++){
    const response=await fetch(url,{signal:controller.signal,cache:"no-store"});
    if([429,503,502,504,408].includes(response.status)&&attempt<4){
     const value=response.headers.get("Retry-After"),seconds=value&&Number.isFinite(Number(value))?Number(value):value?Math.max(0,(Date.parse(value)-Date.now())/1000):2;
     await pause(Math.max(500,Math.min(30_000,Number.isFinite(seconds)?seconds*1000:2000)));continue;
    }
    if(!response.ok)throw new Error(response.status===404?"ไม่พบไฟล์ต้นฉบับ กรุณากู้ไฟล์หรืออัปโหลดใหม่":"ภาพยังไม่พร้อมใช้งาน กรุณาลองโหลดอีกครั้ง");
    return {blob:await response.blob()};
   }
   return {error:"ภาพยังไม่พร้อมใช้งาน กรุณาลองโหลดอีกครั้ง"};
  }catch(e){return {error:controller.signal.aborted?"รอโหลดภาพครบกำหนดแล้ว กรุณาลองอีกครั้ง":e instanceof Error?e.message:"โหลดภาพไม่สำเร็จ"};}
  finally{
   clearTimeout(deadline);load.settled=true;
   if(inflight.get(url)===load)inflight.delete(url);
  }
 })();
 return load;
}

export function usePreviewSource(url:string){
 const [retry,setRetry]=useState(0),[state,setState]=useState<{url:string;src?:string;error?:string}>({url:""});
 useEffect(()=>{
  let disposed=false,objectURL:string|undefined;
  let load=inflight.get(url);
  if(!load){load=startLoad(url);inflight.set(url,load);}
  const mine=load;mine.users++;
  queueMicrotask(()=>{if(!disposed)setState({url});});
  void mine.promise.then(outcome=>{
   if(disposed)return;
   // Each viewer owns its object URL, so one viewer closing never revokes another's image.
   if("blob" in outcome){objectURL=URL.createObjectURL(outcome.blob);setState({url,src:objectURL});}
   else setState({url,error:outcome.error});
  });
  return()=>{
   disposed=true;mine.users--;
   // The last viewer to leave cancels a request nobody waits for any more.
   if(mine.users===0&&!mine.settled){mine.controller.abort();if(inflight.get(url)===mine)inflight.delete(url);}
   if(objectURL)URL.revokeObjectURL(objectURL);
  };
 },[url,retry]);
 return {src:state.url===url?state.src:undefined,error:state.url===url?state.error:undefined,retry:()=>setRetry(n=>n+1)};
}
