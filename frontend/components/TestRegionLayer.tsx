"use client";
import { t } from "@/lib/i18n/th";

import { useEffect, useRef } from "react";
import { Group, Rect, Transformer } from "react-konva";
import FieldLabel from "./FieldLabel";
import type Konva from "konva";
import type { ROI } from "@/types";
import { touchesOn } from "@/lib/own-touches";

interface TestRegionLayerProps {
  roi: ROI;
  imageWidth: number;
  imageHeight: number;
  scale: number;
  interactive: boolean;
  drawing?: boolean;
  label?: string;
  showLabel?: boolean;
  onClick?: () => void;
  onChange: (roi: ROI) => void;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
/** Node attribute set by the viewer to cancel an edit in progress without saving it. */
export const EDIT_CANCELLED = "ocrlabEditCancelled";
/** Node attribute that is true from dragstart until the drag's end has been handled. */
export const EDIT_ACTIVE = "ocrlabEditActive";

export default function TestRegionLayer({
  roi,
  imageWidth,
  imageHeight,
  scale,
  interactive,
  drawing = false,
  label,
  showLabel = true,
  onClick,
  onChange,
}: TestRegionLayerProps) {
  const shapeRef = useRef<Konva.Rect>(null);
  const transformerRef = useRef<Konva.Transformer>(null);
  const regionWidth = roi.x2 - roi.x1;
  const regionHeight = roi.y2 - roi.y1;

  useEffect(() => {
    if (interactive && shapeRef.current && transformerRef.current) {
      transformerRef.current.nodes([shapeRef.current]);
      transformerRef.current.getLayer()?.batchDraw();
    }
  }, [interactive, roi]);

  function commitShape() {
    const shape = shapeRef.current;
    if (!shape) return;
    shape.setAttr(EDIT_ACTIVE, false);
    if (shape.getAttr(EDIT_CANCELLED)) {
      // The viewer cancelled this drag/resize (a second finger started a pinch): put the box
      // back where the saved ROI says and persist nothing.
      shape.setAttr(EDIT_CANCELLED, false);
      shape.scale({ x: 1, y: 1 });
      shape.position({ x: roi.x1, y: roi.y1 });
      shape.size({ width: regionWidth, height: regionHeight });
      shape.getLayer()?.batchDraw();
      return;
    }
    const nextWidth = clamp(Math.round(shape.width() * shape.scaleX()), 1, imageWidth);
    const nextHeight = clamp(Math.round(shape.height() * shape.scaleY()), 1, imageHeight);
    const x1 = clamp(Math.round(shape.x()), 0, imageWidth - nextWidth);
    const y1 = clamp(Math.round(shape.y()), 0, imageHeight - nextHeight);
    // Konva transforms scale; persisted ROI dimensions must never include that scale.
    shape.scale({ x: 1, y: 1 });
    shape.position({ x: x1, y: y1 });
    shape.size({ width: nextWidth, height: nextHeight });
    onChange({ x1, y1, x2: x1 + nextWidth, y2: y1 + nextHeight });
  }

  return (
    <Group>
      <Group listening={false} opacity={0.16}>
        <Rect x={0} y={0} width={imageWidth} height={roi.y1} fill="#0f172a" />
        <Rect x={0} y={roi.y2} width={imageWidth} height={Math.max(0, imageHeight - roi.y2)} fill="#0f172a" />
        <Rect x={0} y={roi.y1} width={roi.x1} height={regionHeight} fill="#0f172a" />
        <Rect x={roi.x2} y={roi.y1} width={Math.max(0, imageWidth - roi.x2)} height={regionHeight} fill="#0f172a" />
      </Group>
      <Rect
        ref={shapeRef}
        name="test-region"
        x={roi.x1}
        y={roi.y1}
        width={regionWidth}
        height={regionHeight}
        stroke="#6366f1"
        strokeWidth={1.5}
        strokeScaleEnabled={false}
        dash={drawing ? [6 / scale, 4 / scale] : undefined}
        fill="rgba(99,102,241,0.035)"
        draggable={interactive}
        listening={interactive}
        dragBoundFunc={(position) => {
          const parent = shapeRef.current?.getParent();
          if (!parent) return position;
          const absoluteTransform = parent.getAbsoluteTransform();
          const local = absoluteTransform.copy().invert().point(position);
          return absoluteTransform.point({
            x: clamp(local.x, 0, imageWidth - regionWidth),
            y: clamp(local.y, 0, imageHeight - regionHeight),
          });
        }}
        // Only the input that edits the box stops here (left button, one finger). The middle
        // button and a second finger reach the viewer, which pans or pinch-zooms instead.
        onMouseDown={(event) => { if (event.evt.button === 0) event.cancelBubble = true; }}
        onTouchStart={(event) => { if (touchesOn(event.target.getStage()?.container(), event.evt).length < 2) event.cancelBubble = true; }}
        onDragStart={() => { shapeRef.current?.setAttr(EDIT_ACTIVE, true); }}
        onDragEnd={(event) => {
          event.cancelBubble = true;
          commitShape();
        }}
        onTransformEnd={commitShape}
        onClick={onClick}
        onTap={onClick}
      />
      {showLabel&&<FieldLabel x={roi.x1} y={roi.y1} scale={scale} text={label || t("TEST REGION")} />}
      {interactive && (
        <Transformer
          ref={transformerRef}
          rotateEnabled={false}
          flipEnabled={false}
          keepRatio={false}
          ignoreStroke
          borderEnabled={false}
          anchorSize={9}
          anchorCornerRadius={2}
          anchorFill="white"
          anchorStroke="#6366f1"
          anchorStrokeWidth={1.5}
          padding={0}
          // Konva's resize handles start a transform on any mouse button. Only the left button
          // (and a finger, which has no button) edits the box: a middle or right press is stopped
          // here before it can change anything, the box keeps its saved ROI, and the event still
          // reaches the viewer, where the middle button pans.
          onTransformStart={(event) => {
            const button = (event.evt as { button?: unknown } | undefined)?.button;
            if (typeof button !== "number" || button === 0) return;
            shapeRef.current?.setAttr(EDIT_CANCELLED, true);
            transformerRef.current?.stopTransform();
          }}
          boundBoxFunc={(oldBox, newBox) => {
            const parent = shapeRef.current?.getParent();
            if (!parent) return oldBox;
            const transform = parent.getAbsoluteTransform();
            const topLeft = transform.point({ x: 0, y: 0 });
            const bottomRight = transform.point({ x: imageWidth, y: imageHeight });
            const epsilon = 0.01;
            if (
              newBox.width < scale || newBox.height < scale ||
              newBox.x < topLeft.x - epsilon || newBox.y < topLeft.y - epsilon ||
              newBox.x + newBox.width > bottomRight.x + epsilon ||
              newBox.y + newBox.height > bottomRight.y + epsilon
            ) return oldBox;
            return newBox;
          }}
        />
      )}
    </Group>
  );
}
