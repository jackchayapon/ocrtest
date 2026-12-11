"use client";
import {memo,useCallback,useEffect,useLayoutEffect,useMemo,useRef} from 'react';
import type Konva from 'konva';
import {Group,Layer,Rect,RegularPolygon} from 'react-konva';
import type {ROI} from '@/types';
import FieldLabel from './FieldLabel';
import {fullLabel,labelRect,layoutLabels,markerPosition,MARKER_RADIUS,type LabelParts} from '@/lib/field-label';

// label: optional caption for a field that is not a numbered Field (for example an unpaired box).
type Field={id:string;field_index:number;roi:ROI;placeholder?:boolean;label?:string};
type Props={fields:Field[];x:number;y:number;scale:number;selected?:string|null;showFields:boolean;showLabels:boolean;interactive:boolean;color?:string;missing:string[];errors:string[];mismatches:string[];onSelect?:(id:string)=>void;onHiddenLabels?:(count:number)=>void};
type Drawing=Field&{color:string;error:boolean;label:string;parts:LabelParts};

// REQ-02: outlines are 1.25 px on screen at every zoom. The width is given in page units
// (1.25 / zoom) rather than with strokeScaleEnabled=false, because a cached group draws a
// non-scaling stroke into its bitmap at page scale, which then grows with the zoom.
const OUTLINE=1.25;

// The base canvas has no selection dependency. Konva retains its nodes while
// selection changes redraw only the small, non-interactive highlight layer.
const FixedLayer=memo(function FixedLayer({fields,x,y,scale,showFields,showLabels,interactive,onSelect,onHidden}:{fields:Drawing[];x:number;y:number;scale:number;showFields:boolean;showLabels:boolean;interactive:boolean;onSelect:(id:string)=>void;onHidden:(count:number)=>void}){
 const group=useRef<Konva.Group>(null);
 const placements=useMemo(()=>layoutLabels(fields.map(f=>({id:f.id,x1:f.roi.x1,y1:f.roi.y1,x2:f.roi.x2,parts:f.parts})),scale),[fields,scale]);
 useEffect(()=>{onHidden(fields.length-placements.size);},[fields.length,placements,onHidden]);
 // REQ-07 / VWR-4: where the triangle of each Field without GT goes when its name is not drawn.
 // With names hidden nothing is in the way; with names shown it keeps clear of the drawn labels.
 const markers=useMemo(()=>{
  const drawn=showLabels?fields.flatMap(f=>{const p=placements.get(f.id);return p?[labelRect(f.roi,p,scale)]:[];}):[];
  return new Map(fields.filter(f=>f.parts.missing&&!f.placeholder&&(!showLabels||!placements.get(f.id))).map(f=>[f.id,markerPosition(f.roi,drawn,scale)] as const));
 },[fields,placements,scale,showLabels]);
 useLayoutEffect(()=>{
  const node=group.current;if(!node||!fields.length)return;
  const bounds=node.getClientRect({skipTransform:true});
  if(bounds.width<=0||bounds.height<=0)return;
  // Cache at display resolution, bounded for large scans. Translation is
  // deliberately absent from dependencies: dragging reuses scene + hit maps.
  const screen=scale*(window.devicePixelRatio||1);
  const ratio=Math.min(screen,2,8192/bounds.width,8192/bounds.height,Math.sqrt(4_000_000/(bounds.width*bounds.height)));
  // REQ-02: a bitmap below screen resolution would be stretched, so its outlines would look thick
  // and blurred when zoomed in. Then draw live instead: the zoomed view shows few Fields anyway.
  if(ratio<screen*0.99){node.clearCache();return;}
  // Konva sizes the bitmap as (bounds * ratio) and the browser truncates that to whole pixels,
  // so without slack the last fraction of a pixel is cut off: the right-most (or bottom-most)
  // outline vanished whenever hidden names left the outlines as the outer bound. Two bitmap
  // pixels of margin on every side keep every stroke inside at any zoom.
  node.cache({pixelRatio:ratio,hitCanvasPixelRatio:ratio,offset:Math.ceil(2/ratio)});
  return()=>{node.clearCache();};
 },[fields,scale,showFields,showLabels,interactive]);
 return <Layer name="fixed-review-fields"><Group ref={group} x={x} y={y} scaleX={scale} scaleY={scale}>
  {/* REQ-07: a Field without GT whose name is not drawn (names hidden, or this label left out
      because it would cover another one) keeps a shape cue, not colour alone: a small triangle.
      Drawn first, so labels lie over the marks and never the other way round; it stays drawn
      when outlines are hidden. */}
  <Group name="missing-gt-markers" listening={false}>{fields.map(field=>markers.get(field.id)&&<RegularPolygon key={field.id} name="missing-gt-marker" sides={3} radius={MARKER_RADIUS/scale} x={markers.get(field.id)!.x/scale} y={markers.get(field.id)!.y/scale} fill="#dc2626" stroke="#ffffff" strokeWidth={1/scale} listening={false}/>)}</Group>
  {fields.map(field=><Group key={field.id} name="global-layout-field" listening={interactive&&!field.placeholder} onClick={(event)=>{if(event.evt.button===0)onSelect(field.id);}} onTap={()=>onSelect(field.id)}>
   <Rect x={field.roi.x1} y={field.roi.y1} width={field.roi.x2-field.roi.x1} height={field.roi.y2-field.roi.y1} stroke={showFields||field.placeholder?field.color:undefined} strokeWidth={OUTLINE/scale} dash={field.placeholder?[6/scale,3/scale]:field.error?[5/scale,3/scale]:undefined} fill={field.placeholder?'rgba(250,204,21,0.16)':'rgba(0,0,0,0)'}/>
   {showLabels&&placements.get(field.id)&&<FieldLabel x={field.roi.x1} y={field.roi.y1} scale={scale} text={placements.get(field.id)!.text} inside={placements.get(field.id)!.inside} color={field.color}/>}
  </Group>)}
 </Group></Layer>;
});

function labelOf(field:Field,props:Props){
 const parts:LabelParts={name:field.label??`Field ${String(field.field_index).padStart(2,'0')}`,index:field.label?null:field.field_index,
  missing:props.missing.includes(field.id),error:props.errors.includes(field.id)};
 return {parts,label:fullLabel(parts)};
}

export default function ReviewFieldLayers(props:Props){
 const callback=useRef(props.onSelect);
 useEffect(()=>{callback.current=props.onSelect;},[props.onSelect]);
 const select=useCallback((id:string)=>callback.current?.(id),[]);
 const hiddenCallback=useRef(props.onHiddenLabels);
 useEffect(()=>{hiddenCallback.current=props.onHiddenLabels;},[props.onHiddenLabels]);
 const reportHidden=useCallback((count:number)=>hiddenCallback.current?.(count),[]);
 // Parents often recreate arrays during typing/selection; compare their data,
 // not object identity, so unchanged geometry never rebuilds the base layer.
 const signature=JSON.stringify(props.fields.map(field=>({...field,
  color:field.placeholder?'#ca8a04':props.mismatches.includes(field.id)||props.missing.includes(field.id)?'#dc2626':props.errors.includes(field.id)?'#b45309':props.color??'#2563eb',
  error:props.errors.includes(field.id),
  ...labelOf(field,props),
 })));
 const fields=useMemo(()=>JSON.parse(signature) as Drawing[],[signature]);
 const selected=fields.find(field=>field.id===props.selected&&!field.placeholder);
 return <>
  <FixedLayer fields={fields} x={props.x} y={props.y} scale={props.scale} showFields={props.showFields} showLabels={props.showLabels} interactive={props.interactive} onSelect={select} onHidden={reportHidden}/>
  <Layer name="selected-review-field" listening={false}><Group x={props.x} y={props.y} scaleX={props.scale} scaleY={props.scale}>
   {selected&&<Group><Rect x={selected.roi.x1} y={selected.roi.y1} width={selected.roi.x2-selected.roi.x1} height={selected.roi.y2-selected.roi.y1} stroke="#6d28d9" strokeWidth={2} strokeScaleEnabled={false} fill="rgba(109,40,217,0.12)"/>
    {props.showLabels&&<FieldLabel x={selected.roi.x1} y={selected.roi.y1} scale={props.scale} text={`${selected.label} •`} color="#6d28d9"/>}
   </Group>}
  </Group></Layer>
 </>;
}
