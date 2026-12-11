"use client";
import {useQueuedImage} from "@/lib/use-queued-image";

/** ROI thumbnail of a Dataset row: loads through the shared queue and says why when it cannot. */
export default function DatasetThumbnail({url,alt}:{url:string;alt:string}){
 const image=useQueuedImage(url);
 return <div className="flex h-[70px] w-[120px] items-center justify-center">
  {image.src
   // Original pixels from the crop endpoint; no Next image optimization.
   // eslint-disable-next-line @next/next/no-img-element
   ?<img src={image.src} alt={alt} width={120} height={70} style={{objectFit:"contain",maxHeight:70,maxWidth:120}}/>
   :image.error
    ?<p role="alert" className="text-xs text-red-700">{image.error} <button type="button" className="underline" onClick={image.retry}>ลองใหม่</button></p>
    :<span role="status" className="text-xs text-slate-500">กำลังโหลดภาพ…</span>}
 </div>;
}
