"use client";
import {useEffect,useState} from "react";

// A page of Dataset rows shows up to 20 crop thumbnails at once. The backend renders one image at a
// time, lets one more request wait, and answers 429 to the rest; a plain <img> never retries, so
// most thumbnails stayed broken. Thumbnails therefore load through one queue, one request at a time,
// and wait out Retry-After when another user keeps the backend busy. GET only; nothing is cached.
const ATTEMPTS=5;
let active=false;
const waiting:(()=>void)[]=[];

function cancelled(){return new DOMException("cancelled","AbortError");}

function turn(signal:AbortSignal){
 return new Promise<void>((resolve,reject)=>{
  if(signal.aborted){reject(cancelled());return;}
  const go=()=>{signal.removeEventListener("abort",abort);active=true;resolve();};
  const abort=()=>{const i=waiting.indexOf(go);if(i>=0)waiting.splice(i,1);reject(cancelled());};
  if(!active)go();else{waiting.push(go);signal.addEventListener("abort",abort,{once:true});}
 });
}

function done(){active=false;waiting.shift()?.();}

function pause(ms:number,signal:AbortSignal){
 return new Promise<void>((resolve,reject)=>{
  const abort=()=>{clearTimeout(timer);reject(cancelled());};
  const timer=setTimeout(()=>{signal.removeEventListener("abort",abort);resolve();},ms);
  signal.addEventListener("abort",abort,{once:true});
 });
}

async function load(url:string,signal:AbortSignal):Promise<Blob>{
 for(let attempt=1;;attempt++){
  await turn(signal);
  let response:Response;
  try{response=await fetch(url,{signal,cache:"no-store"});if(response.ok)return await response.blob();}
  finally{done();}
  if(![429,503].includes(response.status)||attempt>=ATTEMPTS)throw new Error(response.status===404?"ไม่พบไฟล์ต้นฉบับ":"โหลดภาพไม่สำเร็จ");
  const seconds=Number(response.headers.get("Retry-After"));
  await pause(Number.isFinite(seconds)&&seconds>0?Math.min(seconds,30)*1000:2000,signal);
 }
}

export function useQueuedImage(url:string){
 const [retry,setRetry]=useState(0),[state,setState]=useState<{key:string;src?:string;error?:string}>({key:""});
 const key=`${url}#${retry}`;
 useEffect(()=>{
  const controller=new AbortController();let objectURL:string|undefined;
  load(url,controller.signal).then(blob=>{objectURL=URL.createObjectURL(blob);setState({key,src:objectURL});})
   .catch(e=>{if(!controller.signal.aborted)setState({key,error:e instanceof Error?e.message:"โหลดภาพไม่สำเร็จ"});});
  return()=>{controller.abort();if(objectURL)URL.revokeObjectURL(objectURL);};
 },[url,key]);
 return {src:state.key===key?state.src:undefined,error:state.key===key?state.error:undefined,retry:()=>setRetry(n=>n+1)};
}
