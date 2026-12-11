"use client";
import {useEffect,useState,type ReactNode} from "react";
import styles from "./EvaluationFeedback.module.css";

/** Seconds since `started` (ms epoch); ticks only while mounted. */
export function useElapsed(started?:number){
 const [elapsed,setElapsed]=useState(0);
 useEffect(()=>{if(!started)return;const tick=()=>setElapsed(Math.max(0,Math.floor((Date.now()-started)/1000)));tick();const timer=setInterval(tick,500);return()=>clearInterval(timer);},[started]);
 return elapsed;
}
export const elapsedLabel=(s:number)=>s>=60?`${Math.floor(s/60)} นาที ${s%60} วินาที`:`${s} วินาที`;

/**
 * Structured progress for long operations, in the visual language of the Ground Truth
 * calculation screen. A percentage is shown ONLY when `completed`/`total` are real values
 * from the operation; otherwise the bar is indeterminate. Never fabricate progress.
 */
export default function ProgressPanel({title,status,badge="กำลังประมวลผล",completed,total,steps,started,compact=false,children,testId}:{
 title:string;status?:ReactNode;badge?:string;completed?:number;total?:number;steps?:string[];started?:number;compact?:boolean;children?:ReactNode;testId?:string;
}){
 const elapsed=useElapsed(started);
 const known=typeof completed==="number"&&typeof total==="number"&&total>0;
 const percent=known?Math.round(completed!/total!*100):null;
 return <section role="status" aria-live="polite" aria-busy="true" data-testid={testId} className={`${styles.panel} ${compact?styles.compact:""}`}>
  <span className={styles.badge}><span className={styles.dot}/>{badge}</span>
  <h2 className={styles.title}>{title}</h2>
  {status&&<p className={styles.status}>{status}</p>}
  {known?<>
   <div className={styles.progressHeader}><span>{completed}/{total}</span><span className={styles.percent}>{percent}%</span></div>
   <progress aria-label={title} value={completed} max={total} className={styles.progress}/>
  </>:<span className={styles.indeterminate} aria-hidden="true"/>}
  {steps&&<ol className={styles.steps}>{steps.map((step,index)=>{const done=known&&index<completed!,current=known?index===completed:index===0;return <li key={step} className={styles.step} data-state={done?"done":current?"current":"pending"} aria-current={current?"step":undefined}><span className={styles.stepNumber}>{done?"✓":index+1}</span>{step}</li>;})}</ol>}
  {started!==undefined&&<p className={`${styles.time} mt-3`}>เวลาที่ใช้ {elapsedLabel(elapsed)}</p>}
  {children}
 </section>;
}
