"use client";
import { t } from "@/lib/i18n/th";

import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { Group, Image as KonvaImage, Layer, Rect, Stage } from "react-konva";
import Konva from "konva";
import { cancelStageDrags } from "@/lib/konva-drag";
import {
  Crop,
  Hand,
  LoaderCircle,
  Maximize,
  MousePointer2,
  RotateCcw,
  ScanLine,
  SquareDashed,
  Trash2,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { AutoROISuggestion, ROI, ViewerBox } from "@/types";
import AutoROIOverlay from "./AutoROIOverlay";
import FieldLabel from "./FieldLabel";
import {layoutLabels,STATUS_SYMBOL} from "@/lib/field-label";
import ReviewFieldLayers from "./ReviewFieldLayers";
import BoundingBoxLayer from "./BoundingBoxLayer";
import TestRegionLayer, { EDIT_ACTIVE, EDIT_CANCELLED } from "./TestRegionLayer";
import {usePreviewSource} from "@/lib/use-preview-source";
import { touchesOn } from "@/lib/own-touches";
import { viewerCursor } from "@/lib/viewer-cursor";

// Konva 10 drags shapes with the left and the middle button by default. Only the left button
// may move or resize a region; the middle button pans the document from anywhere (REQ-01).
Konva.dragButtons = [0];

export interface DocumentViewerProps {
  sharedView?: SharedDocumentView | null;
  onSharedViewChange?: (view: SharedDocumentView) => void;
  controlsRef?: Ref<DocumentViewControls>;
  hideToolbar?: boolean;
  combinedNavigation?: boolean;
  fieldLabelsVisible?: boolean;
  fillParent?: boolean;
  reviewMode?: boolean;
  globalFieldColor?: string;
  compactReference?: boolean;
  // label replaces the default "Field NN" caption, e.g. for a detector box that has no Field.
  globalFields?: {id: string; field_index: number; roi: ROI; placeholder?: boolean; label?: string}[];
  missingGTFieldIds?: string[];
  errorFieldIds?: string[];
  mismatchFieldIds?: string[];
  selectedGlobalFieldId?: string | null;
  selectedGlobalFieldIds?: string[];
  showRoiDelete?: boolean;
  showGlobalFieldToggle?: boolean;
  onClearSelection?: () => void;
  onSelectGlobalField?: (id: string) => void;
  imageUrl: string;
  width: number;
  height: number;
  roi: ROI | null;
  onRoiChange: (roi: ROI | null) => void;
  onManualRoi?: (roi: ROI) => void;
  activeSuggestionId?: string | null;
  roiSource?: "auto" | "manual" | "none";
  boxes: ViewerBox[];
  highlightedBoxIds?: string[];
  selectedBoxId: string | null;
  onSelectBox: (id: string | null) => void;
  regionMode: boolean;
  onRegionModeChange: (enabled: boolean) => void;
  allowRoi?: boolean;
  suggestions?: AutoROISuggestion[];
  onSelectSuggestion?: (suggestion: AutoROISuggestion) => void;
}

type Point = { x: number; y: number };
type View = Point & { scale: number };
export type SharedDocumentView = {scale:number;centerX:number;centerY:number};
export type DocumentViewControls = {zoomIn:()=>void;zoomOut:()=>void;actualSize:()=>void;fit:()=>void;focus:(region:ROI)=>void};
const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));
const MIN_ZOOM = 0.005;
const MAX_ZOOM = 8;

export default function DocumentViewer({
  sharedView,
  onSharedViewChange,
  controlsRef,
  hideToolbar = false,
  combinedNavigation = true,
  fieldLabelsVisible,
  fillParent = false,
  reviewMode = false,
  globalFieldColor,
  compactReference = false,
  imageUrl,
  width,
  height,
  roi,
  onRoiChange,
  onManualRoi,
  activeSuggestionId,
  roiSource,
  boxes,
  selectedBoxId,
  highlightedBoxIds = [],
  onSelectBox,
  regionMode,
  onRegionModeChange,
  allowRoi = true,
  suggestions = [],
  onSelectSuggestion,
  globalFields,
  missingGTFieldIds = [],
  errorFieldIds = [],
  mismatchFieldIds = [],
  selectedGlobalFieldId,
  selectedGlobalFieldIds = [],
  showRoiDelete = true,
  showGlobalFieldToggle = true,
  onClearSelection,
  onSelectGlobalField,
}: DocumentViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<Konva.Stage>(null);
  const drawStartRef = useRef<Point | null>(null);
  const draftRoiRef = useRef<ROI | null>(null);
  const panStartRef = useRef<{ pointer: Point; view: View } | null>(null);
  // Two-finger pinch: start distance and midpoint (stage pixels) with the view at that moment.
  const pinchRef = useRef<{ distance: number; mid: Point; view: View } | null>(null);
  const pinchedRef = useRef(false);
  const [viewport, setViewport] = useState({ width: 600, height: 580 });
  const [viewportReady,setViewportReady]=useState(false);
  const [reviewHiddenLabels,setReviewHiddenLabels]=useState(0);
  const [storedView, setStoredView] = useState<{
    source: string;
    view: View;
  } | null>(()=>{
    try{const value=JSON.parse(sessionStorage.getItem(`ocrlab-view:${imageUrl}:${width}:${height}`)??"null");return value&&[value.view?.scale,value.view?.x,value.view?.y].every(Number.isFinite)&&value.view.scale>=MIN_ZOOM&&value.view.scale<=MAX_ZOOM?value:null;}catch{return null;}
  });
  const [loadedImage, setLoadedImage] = useState<{
    url: string;
    image: HTMLImageElement;
  } | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const previewSource=usePreviewSource(imageUrl);
  const [panMode, setPanMode] = useState(false);
  const [showBoxes, setShowBoxes] = useState(true);
  // REQ-03: outlines and names are independent controls; both start shown (default look).
  const [showAllFields,setShowAllFields]=useState(true);
  const [localFieldLabels,setShowFieldLabels]=useState(true);
  const showFieldLabels=fieldLabelsVisible??localFieldLabels;
  const showSelectedField = true;
  const [draftRoi, setDraftRoi] = useState<ROI | null>(null);
  const [panning, setPanning] = useState(false);
  // The mouse button that started the drawing or pan in progress.
  const pressButtonRef = useRef(0);
  // Ends a press without saving anything.
  const cancelInteraction = useCallback(() => {
    drawStartRef.current = null;
    draftRoiRef.current = null;
    panStartRef.current = null;
    setDraftRoi(null);
    setPanning(false);
  }, []);
  const pointerReadout = useRef<HTMLSpanElement>(null);
  const image = loadedImage?.url === imageUrl ? loadedImage.image : undefined;
  const failed = failedUrl === imageUrl||!!previewSource.error;
  const selectedBox = boxes.find((box) => box.id === selectedBoxId);
  const viewSource = `${imageUrl}:${width}:${height}`;
  const fittedView = useMemo(() => {
    const scale = clamp(
      Math.min(
        (viewport.width - 64) / width,
        (viewport.height - 64) / height,
      ),
      MIN_ZOOM,
      MAX_ZOOM,
    );
    return {
      scale,
      x: (viewport.width - width * scale) / 2,
      y: (viewport.height - height * scale) / 2,
    };
  }, [width, height, viewport]);
  // Derive the fitted view immediately when a new image or viewport arrives.
  const constrainView = useCallback(
    (next: View): View => ({
      scale: next.scale,
      x:
        width * next.scale <= viewport.width - 40
          ? (viewport.width - width * next.scale) / 2
          : clamp(next.x, viewport.width - width * next.scale - 24, 24),
      y:
        height * next.scale <= viewport.height - 40
          ? (viewport.height - height * next.scale) / 2
          : clamp(next.y, viewport.height - height * next.scale - 24, 24),
    }),
    [width, height, viewport],
  );

  const view = onSharedViewChange ? sharedView ? constrainView({scale:sharedView.scale,x:viewport.width/2-sharedView.centerX*sharedView.scale,y:viewport.height/2-sharedView.centerY*sharedView.scale}) : fittedView : storedView?.source === viewSource ? constrainView(storedView.view) : fittedView;
  const layoutPlacements = useMemo(() => layoutLabels((globalFields ?? []).filter(f => f.id !== selectedGlobalFieldId).map(f => ({id: f.id, x1: f.roi.x1, y1: f.roi.y1, x2: f.roi.x2, parts: {name: f.label ?? `Field ${String(f.field_index).padStart(2, "0")}`, index: f.label ? null : f.field_index, missing: false, error: false}})), view.scale), [globalFields, selectedGlobalFieldId, view.scale]);
  const hiddenLabels = !showFieldLabels ? 0 : reviewMode ? reviewHiddenLabels : (globalFields ?? []).filter(f => f.id !== selectedGlobalFieldId).length - layoutPlacements.size;
  useEffect(()=>{if(storedView&&!onSharedViewChange)try{sessionStorage.setItem(`ocrlab-view:${storedView.source}`,JSON.stringify(storedView));}catch{/* Optional browser state; in-page controls still work. */}},[storedView,onSharedViewChange]);
  useEffect(()=>{if(viewportReady&&controlsRef&&onSharedViewChange&&!sharedView)onSharedViewChange({scale:fittedView.scale,centerX:width/2,centerY:height/2});},[viewportReady,controlsRef,onSharedViewChange,sharedView,fittedView.scale,width,height]);
  const setView = useCallback(
    (next: View | ((current: View) => View)) => {
      if(onSharedViewChange){
        const current=sharedView?constrainView({scale:sharedView.scale,x:viewport.width/2-sharedView.centerX*sharedView.scale,y:viewport.height/2-sharedView.centerY*sharedView.scale}):fittedView;
        const resolved=constrainView(typeof next==='function'?next(current):next);
        onSharedViewChange({scale:resolved.scale,centerX:(viewport.width/2-resolved.x)/resolved.scale,centerY:(viewport.height/2-resolved.y)/resolved.scale});
        return;
      }
      setStoredView((current) => ({
        source: viewSource,
        view:
          typeof next === "function"
            ? next(current?.source === viewSource ? constrainView(current.view) : fittedView)
            : next,
      }));
    },
    [viewSource, fittedView, constrainView,onSharedViewChange,sharedView,viewport],
  );

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const next = {
        width: Math.max(1, Math.floor(entry.contentRect.width)),
        height: Math.max(320, Math.floor(entry.contentRect.height)),
      };
      setViewport(old=>old.width===next.width&&old.height===next.height?old:next);
      setViewportReady(true);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if(!previewSource.src)return;
    let cancelled = false;
    const nextImage = new window.Image();
    nextImage.onload = () => {
      if (!cancelled) {
        cancelInteraction();
        setLoadedImage({ url: imageUrl, image: nextImage });
        setFailedUrl(null);
      }
    };
    nextImage.onerror = () => {
      if (!cancelled) setFailedUrl(imageUrl);
    };
    nextImage.src = previewSource.src;
    return () => {
      cancelled = true;
      nextImage.onload = null;
      nextImage.onerror = null;
    };
  }, [imageUrl, previewSource.src, cancelInteraction]);

  const fitView = useCallback(() => {
    if(onSharedViewChange){onSharedViewChange({scale:fittedView.scale,centerX:width/2,centerY:height/2});return;}
    try{sessionStorage.removeItem(`ocrlab-view:${viewSource}`);}catch{/* optional browser state */}
    setStoredView(null);
  }, [viewSource,onSharedViewChange,fittedView.scale,width,height]);

  const zoomAt = useCallback(
    (factor: number, point?: Point) => {
      const anchor = point ?? { x: viewport.width / 2, y: viewport.height / 2 };
      setView((current) => {
        const scale = clamp(current.scale * factor, MIN_ZOOM, MAX_ZOOM);
        const original = {
          x: (anchor.x - current.x) / current.scale,
          y: (anchor.y - current.y) / current.scale,
        };
        return constrainView({
          scale,
          x: anchor.x - original.x * scale,
          y: anchor.y - original.y * scale,
        });
      });
    },
    [constrainView, viewport, setView],
  );

  const focusRegion = useCallback(() => {
    if (!roi) return;
    const scale = clamp(Math.min((viewport.width-96)/(roi.x2-roi.x1), (viewport.height-96)/(roi.y2-roi.y1)), MIN_ZOOM, MAX_ZOOM);
    setView({scale, x:viewport.width/2-(roi.x1+roi.x2)*scale/2, y:viewport.height/2-(roi.y1+roi.y2)*scale/2});
  }, [roi, viewport, setView]);
  useImperativeHandle(controlsRef,()=>({zoomIn:()=>zoomAt(1.25),zoomOut:()=>zoomAt(1/1.25),actualSize:()=>zoomAt(1/view.scale),fit:fitView,focus:(region)=>{
    const scale=clamp(Math.min((viewport.width-96)/(region.x2-region.x1),(viewport.height-96)/(region.y2-region.y1)),MIN_ZOOM,MAX_ZOOM);
    setView({scale,x:viewport.width/2-(region.x1+region.x2)*scale/2,y:viewport.height/2-(region.y1+region.y2)*scale/2});
  }}),[zoomAt,view.scale,fitView,viewport,setView]);

  const getOriginalPoint = (): Point | null => {
    const position = stageRef.current?.getPointerPosition();
    if (!position) return null;
    return {
      x: (position.x - view.x) / view.scale,
      y: (position.y - view.y) / view.scale,
    };
  };

  // The fingers that are on this viewer (a finger resting elsewhere on the page is not counted).
  const ownTouches = (evt: TouchEvent): Touch[] => touchesOn(stageRef.current?.container(), evt);
  // A press whose release never arrives here (another window took over) must not stay armed.
  useEffect(() => {
    window.addEventListener("blur", cancelInteraction);
    return () => window.removeEventListener("blur", cancelInteraction);
  }, [cancelInteraction]);

  // Konva writes handle and box cursors straight onto its own elements and clears them when the
  // pointer leaves the shape. A shape removed from under the pointer by a tool change never sees
  // that, and its cursor would hide the tool's.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    stage.container().style.cursor = "";
    stage.content.style.cursor = "";
  }, [regionMode, panMode, allowRoi]);

  // Stage-relative positions of the first two fingers on the viewer.
  const touchPair = (evt: TouchEvent): [Point, Point] | null => {
    const box = stageRef.current?.container().getBoundingClientRect(), touches = ownTouches(evt);
    if (!box || touches.length < 2) return null;
    const at = (t: Touch) => ({ x: t.clientX - box.left, y: t.clientY - box.top });
    return [at(touches[0]), at(touches[1])];
  };

  // Pinch zoom runs on native listeners (capture phase on the stage container): while Konva drags
  // a box it does not pass a second finger's touchstart to the Stage, so the pinch could not start.
  // The handlers are refreshed after every render (they read the current view) and called through a ref.
  const pinchHandlers = useRef<{ start: (e: TouchEvent) => void; move: (e: TouchEvent) => void; end: (e: TouchEvent) => void; cancel: (e: TouchEvent) => void } | null>(null);
  // A box being dragged or resized goes back to its saved ROI and the edit is not persisted
  // (TestRegionLayer reads EDIT_CANCELLED on drag/transform end). A drag that is only armed
  // (finger down, not moved 3 px yet) is dropped, otherwise the next movement would start it and
  // move the box (lib/konva-drag.ts).
  const cancelEdits = () => {
    cancelStageDrags(stageRef.current, EDIT_CANCELLED, ".test-region");
    stageRef.current?.find("Transformer").forEach((node) => {
      const transformer = node as Konva.Transformer;
      if (transformer.isTransforming()) { transformer.nodes().forEach((n) => n.setAttr(EDIT_CANCELLED, true)); transformer.stopTransform(); }
    });
    cancelInteraction();
  };
  useLayoutEffect(() => { pinchHandlers.current = {
    start: (evt) => {
      const pair = touchPair(evt);
      if (!pair) pinchedRef.current = false; // the first finger of a new gesture
      if (!pair || !image) return;
      pinchedRef.current = true;
      evt.preventDefault();
      // Konva must not see the second finger: on a box it would arm another drag.
      evt.stopPropagation();
      // The first finger's edit, started or only armed, is cancelled: nothing of it is persisted.
      cancelEdits();
      pinchRef.current = { distance: Math.hypot(pair[1].x - pair[0].x, pair[1].y - pair[0].y) || 1, mid: { x: (pair[0].x + pair[1].x) / 2, y: (pair[0].y + pair[1].y) / 2 }, view };
    },
    move: (evt) => {
      const pinch = pinchRef.current, pair = touchPair(evt);
      if (!pinch || !pair) return;
      evt.preventDefault();
      // The pinch owns both fingers: no Konva drag or Stage handler moves anything meanwhile.
      evt.stopPropagation();
      const scale = clamp(pinch.view.scale * Math.hypot(pair[1].x - pair[0].x, pair[1].y - pair[0].y) / pinch.distance, MIN_ZOOM, MAX_ZOOM);
      const mid = { x: (pair[0].x + pair[1].x) / 2, y: (pair[0].y + pair[1].y) / 2 };
      // The document point under the starting midpoint follows the fingers' midpoint.
      const anchor = { x: (pinch.mid.x - pinch.view.x) / pinch.view.scale, y: (pinch.mid.y - pinch.view.y) / pinch.view.scale };
      setView(constrainView({ scale, x: mid.x - anchor.x * scale, y: mid.y - anchor.y * scale }));
    },
    // Lifting a finger ends the pinch; the remaining finger does not start a pan or a drawing.
    end: (evt) => {
      if (ownTouches(evt).length < 2) pinchRef.current = null;
      // Konva saw none of the pinch; a finger lifted over the Field it landed on would be a tap.
      if (pinchedRef.current) evt.stopPropagation();
    },
    // The system took the touch away (palm, gesture, call): whatever it was editing is not an
    // edit the user finished. Konva has already marked a running drag as stopped (its window
    // listener runs first) and fires dragend after this handler, so the box is flagged here and
    // its dragend restores the saved ROI. A resize is still running and is stopped by cancelEdits.
    cancel: (evt) => {
      stageRef.current?.find(".test-region").forEach((node) => { if (node.getAttr(EDIT_ACTIVE)) node.setAttr(EDIT_CANCELLED, true); });
      cancelEdits();
      if (ownTouches(evt).length < 2) pinchRef.current = null;
    },
  }; });
  useEffect(() => {
    const container = stageRef.current?.container();
    if (!container) return;
    const start = (e: TouchEvent) => pinchHandlers.current?.start(e), move = (e: TouchEvent) => pinchHandlers.current?.move(e), end = (e: TouchEvent) => pinchHandlers.current?.end(e), cancel = (e: TouchEvent) => pinchHandlers.current?.cancel(e);
    const options = { capture: true, passive: false } as const;
    container.addEventListener("touchstart", start, options);
    container.addEventListener("touchmove", move, options);
    container.addEventListener("touchend", end, options);
    container.addEventListener("touchcancel", cancel, options);
    return () => {
      container.removeEventListener("touchstart", start, options);
      container.removeEventListener("touchmove", move, options);
      container.removeEventListener("touchend", end, options);
      container.removeEventListener("touchcancel", cancel, options);
    };
  }, [image]);

  function startInteraction(
    event: Konva.KonvaEventObject<MouseEvent | TouchEvent>,
  ) {
    if (!image) return;
    // Two-finger gestures are handled by the native listeners below (pinchHandlers).
    if ("touches" in event.evt && ownTouches(event.evt).length > 1) return;
    if ("button" in event.evt && event.evt.button === 1) {
      // Middle-button drag pans from anywhere, also over Field boxes, and never edits a region.
      event.evt.preventDefault();
      const pointer = stageRef.current?.getPointerPosition();
      if (pointer && !regionMode) { panStartRef.current = { pointer, view }; pressButtonRef.current = 1; setPanning(true); }
      return;
    }
    if ("button" in event.evt && event.evt.button !== 0) return;
    pressButtonRef.current = 0;
    const point = getOriginalPoint();
    const pointer = stageRef.current?.getPointerPosition();
    if (!point || !pointer) return;
    if (regionMode) {
      if (point.x < 0 || point.y < 0 || point.x > width || point.y > height)
        return;
      const start = {
        x: clamp(Math.round(point.x), 0, width),
        y: clamp(Math.round(point.y), 0, height),
      };
      drawStartRef.current = start;
      draftRoiRef.current = {
        x1: start.x,
        y1: start.y,
        x2: start.x,
        y2: start.y,
      };
      setDraftRoi(draftRoiRef.current);
      onSelectBox(null);
    } else if (panMode || combinedNavigation && (event.target === event.target.getStage() || event.target.name() === "document-image")) {
      panStartRef.current = { pointer, view };
      setPanning(true);
      if(combinedNavigation){onSelectBox(null);onClearSelection?.();}
    } else if (
      event.target === event.target.getStage() ||
      event.target.name() === "document-image"
    ) {
      onSelectBox(null);
      onClearSelection?.();
    }
  }

  function moveInteraction(event: Konva.KonvaEventObject<MouseEvent | TouchEvent>) {
    if (pinchRef.current) return; // a pinch owns the touch sequence
    // The button came up where no event reached this page.
    if ((drawStartRef.current || panStartRef.current) && "buttons" in event.evt && !(event.evt.buttons & (pressButtonRef.current === 1 ? 4 : 1))) cancelInteraction();
    const point = getOriginalPoint();
    const pointer = stageRef.current?.getPointerPosition();
    if (!point || !pointer) return;
    // Pointer readout must not rerender the image and every DET label on hover.
    if(pointerReadout.current)pointerReadout.current.textContent=
      point.x>=0&&point.y>=0&&point.x<=width&&point.y<=height
        ? `x ${Math.round(point.x)} · y ${Math.round(point.y)}` : 'x — · y —';
    if (drawStartRef.current) {
      const start = drawStartRef.current;
      const x = clamp(Math.round(point.x), 0, width);
      const y = clamp(Math.round(point.y), 0, height);
      draftRoiRef.current = {
        x1: Math.min(start.x, x),
        y1: Math.min(start.y, y),
        x2: Math.max(start.x, x),
        y2: Math.max(start.y, y),
      };
      setDraftRoi(draftRoiRef.current);
    } else if (panStartRef.current) {
      const start = panStartRef.current;
      setView(
        constrainView({
          scale: start.view.scale,
          x: start.view.x + pointer.x - start.pointer.x,
          y: start.view.y + pointer.y - start.pointer.y,
        }),
      );
    }
  }

  function finishInteraction(event?: Konva.KonvaEventObject<MouseEvent | TouchEvent>) {
    if (pinchRef.current || (event && "touches" in event.evt && ownTouches(event.evt).length > 0)) return;
    // Releasing another button does not end the press.
    if (event && "button" in event.evt && event.evt.button !== pressButtonRef.current) return;
    const finalRoi = regionMode ? draftRoiRef.current : null;
    if (
      drawStartRef.current &&
      finalRoi &&
      finalRoi.x2 > finalRoi.x1 &&
      finalRoi.y2 > finalRoi.y1
    ) {
      (onManualRoi ?? onRoiChange)(finalRoi);
      if (!onManualRoi) onRegionModeChange(false);
      setPanMode(false);
    }
    cancelInteraction();
  }

  const toolClass = (active = false) =>
    `inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors ${active ? "bg-indigo-100 text-indigo-600" : "text-slate-500 hover:bg-slate-100 hover:text-slate-900"} disabled:cursor-not-allowed disabled:opacity-35`;
  // A draft belongs to the drawing tool; leaving the tool drops it.
  const draft = regionMode ? draftRoi : null;
  const currentRoi = draft ?? roi;

  return (
    <div
      className={`flex ${fillParent ? "lg:h-full" : ""} ${compactReference ? "min-h-[380px]" : "min-h-[520px]"} @container flex-1 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white`}
      data-testid="document-viewer"
      aria-busy={!image&&!failed}
      data-highlighted-det-count={highlightedBoxIds.length}
      data-show-all-fields={showAllFields}
      data-show-field-labels={showFieldLabels}
      data-show-selected-field={showSelectedField}
      data-active-field={selectedGlobalFieldId??""}
      data-view-x={view.x}
      data-view-y={view.y}
      data-view-scale={view.scale}
    >
      {!hideToolbar&&<div className="flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-3 py-2">
        <div
          className="flex flex-wrap items-center gap-1"
          role="toolbar"
          aria-label={t("Document tools")}
        >
          <button
            type="button"
            aria-label={combinedNavigation ? "เลือกกรอบและเลื่อนเอกสาร" : reviewMode ? "เลือกกรอบ Field" : t("Select and edit region")}
            title={combinedNavigation ? "คลิกกรอบเพื่อเลือก · ลากพื้นที่ว่างเพื่อเลื่อนเอกสาร" : reviewMode ? "เลือกกรอบ Field" : t("Select and edit region")}
            aria-pressed={!panMode && !regionMode}
            className={toolClass(!panMode && !regionMode)}
            onClick={() => {
              setPanMode(false);
              onRegionModeChange(false);
            }}
          >
            <MousePointer2 size={16} />
          </button>
          {!combinedNavigation&&<button
            type="button"
            aria-label={t("Pan document")}
            title={t("Pan document")}
            aria-pressed={panMode && !regionMode}
            className={toolClass(panMode && !regionMode)}
            onClick={() => {
              setPanMode(true);
              onRegionModeChange(false);
            }}
          >
            <Hand size={16} />
          </button>}
          {allowRoi && <button
            type="button"
            disabled={!allowRoi}
            aria-label={t("Draw test region")}
            title={t("Draw test region")}
            aria-pressed={regionMode}
            className={toolClass(regionMode)}
            onClick={() => {
              setPanMode(false);
              onRegionModeChange(!regionMode);
            }}
          >
            <Crop size={16} />
          </button>}
          <span className="mx-1 h-5 w-px bg-slate-200" />
          {showGlobalFieldToggle && !!globalFields?.length && <button type="button" aria-label="แสดงชื่อ Field" aria-pressed={showFieldLabels} title={showFieldLabels ? "ซ่อนชื่อ Field ทั้งหมด โดยยังแสดงกรอบ" : "แสดงชื่อ Field ทั้งหมด"} className="flex items-center gap-2 rounded-lg px-2 py-1 text-xs text-slate-700 hover:bg-slate-100 aria-pressed:bg-slate-100 aria-pressed:text-slate-900 aria-pressed:ring-1 aria-pressed:ring-slate-300" onClick={()=>setShowFieldLabels(v=>!v)}><ScanLine size={16} aria-hidden="true"/><span className="@max-[520px]:sr-only">ชื่อ Field</span></button>}
          {showGlobalFieldToggle && !!globalFields?.length && <button type="button" aria-label="แสดงเส้นกรอบ Field" aria-pressed={showAllFields} title={showAllFields ? "ซ่อนเส้นกรอบ Field โดยยังเลือกกรอบได้และแสดงกรอบที่เลือก" : "แสดงเส้นกรอบ Field ทั้งหมด"} className="flex items-center gap-2 rounded-lg px-2 py-1 text-xs text-slate-700 hover:bg-slate-100 aria-pressed:bg-slate-100 aria-pressed:text-slate-900 aria-pressed:ring-1 aria-pressed:ring-slate-300" onClick={()=>setShowAllFields(v=>!v)}><SquareDashed size={16} aria-hidden="true"/><span className="@max-[570px]:sr-only">เส้นกรอบ Field</span></button>}
          {!!boxes.length && <button
            type="button"
            aria-label={reviewMode ? "แสดงกรอบ DET ทั้งหมด" : showBoxes ? t("Hide OCR boxes") : t("Show OCR boxes")}
            title={reviewMode ? "ซ่อนกรอบ DET อื่น โดยยังแสดงกรอบที่เลือก" : showBoxes ? t("Hide OCR boxes") : t("Show OCR boxes")}
            aria-pressed={showBoxes}
            className={reviewMode ? "flex items-center gap-2 rounded-lg px-2 py-1 text-xs text-slate-700 hover:bg-slate-100" : toolClass(showBoxes)}
            onClick={() => setShowBoxes(!showBoxes)}
          >
            <ScanLine size={16} />
            {reviewMode && (showBoxes ? "ซ่อนกรอบ DET อื่น" : "แสดงกรอบ DET ทั้งหมด")}
          </button>}
          {showRoiDelete && <button
            type="button"
            aria-label={t("Clear test region")}
            title={t("Clear test region")}
            disabled={!roi || !allowRoi}
            className={toolClass()}
            onClick={() => {
              onRoiChange(null);
              onRegionModeChange(false);
            }}
          >
            <Trash2 size={15} />
          </button>}
        </div>
        <div
          className="flex flex-wrap items-center gap-1"
          role="toolbar"
          aria-label={t("Zoom controls")}
        >
          <button
            type="button"
            aria-label={t("Zoom out")}
            title={t("Zoom out")}
            disabled={view.scale <= MIN_ZOOM}
            className={toolClass()}
            onClick={() => zoomAt(1 / 1.25)}
          >
            <ZoomOut size={16} />
          </button>
          <button
            type="button"
            aria-label={t("Zoom to 100 percent")}
            title={t("Zoom to 100%")}
            className="min-w-12 rounded-md px-1 py-1.5 text-center font-mono text-xs font-medium text-slate-600 hover:bg-slate-100"
            onClick={() => zoomAt(1 / view.scale)}
          >
            {Math.round(view.scale * 100)}%
          </button>
          <button
            type="button"
            aria-label={t("Zoom in")}
            title={t("Zoom in")}
            disabled={view.scale >= MAX_ZOOM}
            className={toolClass()}
            onClick={() => zoomAt(1.25)}
          >
            <ZoomIn size={16} />
          </button>
          <span className="mx-1 h-5 w-px bg-slate-200" />
          <button
            type="button"
            aria-label={t("Fit document to view")}
            title={t("Fit document to view")}
            className={toolClass()}
            onClick={fitView}
          >
            <Maximize size={15} />
          </button>
          {reviewMode && !!roi && <button type="button" aria-label="ซูมกรอบที่เลือก" title="ซูมกรอบที่เลือก" disabled={!roi||!image} className={toolClass()} onClick={focusRegion}><ScanLine size={16}/></button>}
          {<button
            type="button"
            aria-label={t("Reset document view")}
            title={t("Reset document view")}
            className={toolClass()}
            onClick={() => {
              fitView();
              setPanMode(false);
              onRegionModeChange(false);
            }}
          >
            <RotateCcw size={15} />
          </button>}
        </div>
      </div>}

      <div
        ref={containerRef}
        className={`relative ${fillParent ? "lg:!h-0" : ""} ${compactReference ? "min-h-[320px] flex-none" : "min-h-[420px] flex-1"} overflow-hidden bg-slate-100`}
        style={{
          height: reviewMode ? "clamp(460px, 75dvh, 960px)" : compactReference ? "clamp(320px, 40vh, 520px)" : "clamp(560px, 82dvh, 1080px)",
          backgroundImage: "radial-gradient(#cbd5e1 0.7px, transparent 0.7px)",
          backgroundSize: "16px 16px",
          cursor: viewerCursor({drawing:regionMode,panning,panTool:panMode}),
          touchAction: "none",
        }}
        onPointerCancel={cancelInteraction}
        tabIndex={0}
        role="group"
        aria-label={t(
          "Document canvas. Use the toolbar to zoom, pan, or draw a test region. Control plus scroll zooms. Escape cancels drawing.",
        )}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            cancelInteraction();
            onRegionModeChange(false);
          } else if (event.key === "+" || event.key === "=") {
            event.preventDefault();
            zoomAt(1.25);
          } else if (event.key === "-") {
            event.preventDefault();
            zoomAt(1 / 1.25);
          } else if (event.key === "0") {
            event.preventDefault();
            fitView();
          } else if (["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].includes(event.key)) {
            event.preventDefault();
            setView(current=>constrainView({...current,x:current.x+(event.key==="ArrowLeft"?40:event.key==="ArrowRight"?-40:0),y:current.y+(event.key==="ArrowUp"?40:event.key==="ArrowDown"?-40:0)}));
          }
        }}
      >
        {!image && !failed && (
          <div
            className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-slate-500"
            role="status"
          >
            <LoaderCircle size={17} className="animate-spin" />{" "}
            {t("Loading document…")}
          </div>
        )}
        {failed && (
          <div
            className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-slate-100 text-sm text-slate-500"
            role="alert"
          >
            <span>{previewSource.error??t("The document preview could not be loaded.")}</span>
            <button
              type="button"
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-slate-700"
              onClick={() => {
                setFailedUrl(null);
                previewSource.retry();
              }}
            >
              {t("Try again")}
            </button>
          </div>
        )}
        <Stage
          ref={stageRef}
          width={viewport.width}
          height={viewport.height}
          onMouseDown={startInteraction}
          onTouchStart={startInteraction}
          onMouseMove={moveInteraction}
          onTouchMove={moveInteraction}
          onMouseUp={finishInteraction}
          onTouchEnd={finishInteraction}
          onMouseLeave={() => {
            finishInteraction();
            if(pointerReadout.current)pointerReadout.current.textContent='x — · y —';
          }}
          onWheel={(event) => {
            if (drawStartRef.current || panStartRef.current) return;
            if (event.evt.ctrlKey || event.evt.metaKey) {
              event.evt.preventDefault();
              zoomAt(Math.exp(-event.evt.deltaY * 0.005), stageRef.current?.getPointerPosition() ?? undefined);
            } else {
              const unit = event.evt.deltaMode === 1 ? 16 : event.evt.deltaMode === 2 ? viewport.height : 1;
              const next = constrainView({
                ...view,
                x: view.x - (event.evt.shiftKey ? event.evt.deltaY : event.evt.deltaX) * unit,
                y: view.y - (event.evt.shiftKey ? 0 : event.evt.deltaY) * unit,
              });
              if (next.x !== view.x || next.y !== view.y) {
                event.evt.preventDefault();
                setView(next);
              }
            }
          }}
        >
          <Layer>
            {image && (
              <Group
                x={view.x}
                y={view.y}
                scaleX={view.scale}
                scaleY={view.scale}
              >
                <Rect
                  width={width}
                  height={height}
                  fill="white"
                  shadowColor="#0f172a"
                  shadowOpacity={0.15}
                  shadowBlur={24}
                  shadowOffsetY={6}
                  listening={false}
                />
                <KonvaImage
                  name="document-image"
                  image={image}
                  width={width}
                  height={height}
                />
                {!reviewMode&&globalFields?.filter(f=>f.id!==selectedGlobalFieldId).map(field => (
                  <Group key={field.id} name="global-layout-field" onClick={(event) => { if (event.evt.button === 0) onSelectGlobalField?.(field.id); /* a middle-button pan that ends on a Field does not select it */ }} onTap={() => onSelectGlobalField?.(field.id)} listening={!regionMode && !panMode}>
                    <Rect x={field.roi.x1} y={field.roi.y1} width={field.roi.x2-field.roi.x1} height={field.roi.y2-field.roi.y1} stroke={showAllFields ? (selectedGlobalFieldIds.includes(field.id) ? "#7c3aed" : "#2563eb") : undefined} strokeWidth={selectedGlobalFieldIds.includes(field.id)?2:1.25} strokeScaleEnabled={false} fill={showAllFields ? (selectedGlobalFieldIds.includes(field.id) ? "rgba(124,58,237,0.18)" : "rgba(37,99,235,0.04)") : "rgba(0,0,0,0)"} />
                    {showFieldLabels && layoutPlacements.get(field.id) && <FieldLabel x={field.roi.x1} y={field.roi.y1} scale={view.scale} text={layoutPlacements.get(field.id)!.text} inside={layoutPlacements.get(field.id)!.inside} color="#1d4ed8" />}
                  </Group>
                ))}
                {!!suggestions.length && onSelectSuggestion && (
                  <AutoROIOverlay
                    suggestions={suggestions}
                    activeId={activeSuggestionId}
                    onSelect={onSelectSuggestion}
                    scale={view.scale}
                    interactive={!regionMode && !panMode}
                  />
                )}
                {currentRoi && !reviewMode && showSelectedField && (
                  <TestRegionLayer
                    roi={currentRoi}
                    imageWidth={width}
                    imageHeight={height}
                    scale={view.scale}
                    interactive={
                      allowRoi && !regionMode && !panMode
                    }
                    drawing={Boolean(draft)}
                    showLabel={showFieldLabels}
                    label={globalFields ? (draft ? "New Field" : globalFields.find(f=>f.id===selectedGlobalFieldId)?.label ?? `Field ${String(globalFields.find(f=>f.id===selectedGlobalFieldId)?.field_index ?? "").padStart(2,"0")}`) : draft || roiSource === "manual" ? "Manual ROI" : roiSource === "auto" ? "Auto ROI" : undefined}
                    onClick={() => {
                      if (selectedGlobalFieldId) onSelectGlobalField?.(selectedGlobalFieldId);
                      // A click can select an overlapping suggestion; dragging still edits the active ROI.
                      const point = getOriginalPoint();
                      const candidate = point && suggestions.find(s => s.id !== activeSuggestionId && point.x >= s.roi.x1 && point.x <= s.roi.x2 && point.y >= s.roi.y1 && point.y <= s.roi.y2);
                      if (candidate) onSelectSuggestion?.(candidate);
                    }}
                    onChange={onRoiChange}
                  />
                )}
                {!!boxes.length && (
                  <BoundingBoxLayer
                    boxes={showBoxes ? boxes : boxes.filter(box=>box.id===selectedBoxId||highlightedBoxIds.includes(box.id))}
                    highlightedBoxIds={highlightedBoxIds}
                    selectedBoxId={selectedBoxId}
                    onSelectBox={onSelectBox}
                    scale={view.scale}
                    interactive={!regionMode && !panMode}
                  />
                )}

              </Group>
            )}
          </Layer>
          {image&&reviewMode&&<ReviewFieldLayers fields={globalFields??[]} x={view.x} y={view.y} scale={view.scale} selected={selectedGlobalFieldId} showFields={showAllFields} showLabels={showFieldLabels} interactive={!panMode} color={globalFieldColor} missing={missingGTFieldIds} errors={errorFieldIds} mismatches={mismatchFieldIds} onSelect={onSelectGlobalField} onHiddenLabels={setReviewHiddenLabels}/>}
        </Stage>
        {regionMode && (
          <div className="pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-slate-900 px-4 py-2 text-xs font-medium text-white shadow-lg">
            {t("Drag on the document to select a region")}
          </div>
        )}
        {selectedBox && !regionMode && (
          <div
            className="pointer-events-none absolute bottom-4 left-4 right-4 max-h-24 overflow-hidden rounded-lg border border-slate-200 bg-white/95 px-3 py-2 text-xs shadow-sm"
            aria-live="polite"
          >
            <span
              className="mr-2 font-semibold"
              style={{ color: selectedBox.color }}
            >
              {t("Selected text")}
            </span>
            <span className="text-slate-600">{selectedBox.text}</span>
          </div>
        )}
      </div>

      <div className="grid min-h-10 shrink-0 gap-1 border-t border-slate-200 bg-white px-3 py-2 text-[10px] text-slate-400">
        {/* The legend keeps its line while names are hidden (invisible, not removed) so toggling names never resizes the canvas. */}
        {(reviewMode||showGlobalFieldToggle)&&!!globalFields?.length&&<span className={`text-xs text-slate-600 ${showFieldLabels?"":"invisible"}`} aria-hidden={!showFieldLabels} data-testid="field-label-legend">ป้ายย่อเมื่อกรอบแคบ: <span className="font-semibold">07 {STATUS_SYMBOL.missing}</span> = ไม่มี GT · <span className="font-semibold">{STATUS_SYMBOL.error}</span> = OCR error (ทุก Pipeline อ่าน Field นี้ไม่สำเร็จ) · เลือกกรอบหรือซูมเพื่อดูชื่อเต็ม{hiddenLabels>0&&<span data-testid="field-labels-hidden"> · ซ่อนป้าย {hiddenLabels} รายการที่ชิดกันเกินไป (▲ = ไม่มี GT) ซูมเข้าเพื่อดู</span>}</span>}
        {reviewMode&&<span className="h-12 w-full overflow-y-auto text-xs text-slate-500">{globalFields?.find(f=>f.id===selectedGlobalFieldId)?`${globalFields.find(f=>f.id===selectedGlobalFieldId)!.label ?? `Field ${String(globalFields.find(f=>f.id===selectedGlobalFieldId)!.field_index).padStart(2,"0")}`} · `:""}{combinedNavigation?`ลากพื้นที่ว่างเพื่อเลื่อน${onSharedViewChange?'ทั้งสองภาพ':'เอกสาร'} · คลิกกรอบเพื่อเลือก Field`:'ลากด้วยเครื่องมือมือเพื่อเลื่อน'} · Ctrl + ล้อเมาส์เพื่อซูม · ปุ่มลูกศรเลื่อนภาพ · 0 พอดีหน้าจอ</span>}
        <span className="min-w-0 overflow-x-auto whitespace-nowrap font-mono">
          {width.toLocaleString()} × {height.toLocaleString()} px
          <span ref={pointerReadout} className="ml-3 inline-block w-[20ch] tabular-nums">x — · y —</span>
        </span>
        {roi ? (
          <span className="min-w-0 overflow-x-auto whitespace-nowrap font-mono text-indigo-500" aria-live="polite">
            {t("ROI (")}
            {roi.x1}, {roi.y1}) — ({roi.x2}, {roi.y2}) · {roi.x2 - roi.x1} ×{" "}
            {roi.y2 - roi.y1} px
          </span>
        ) : (
          <span>{t("Scroll to move · Ctrl + scroll to zoom")}</span>
        )}
      </div>
    </div>
  );
}
