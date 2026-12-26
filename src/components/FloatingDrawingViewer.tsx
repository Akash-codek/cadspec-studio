import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Crosshair,
  GripHorizontal,
  Maximize2,
  PanelRight,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

export interface TitleBlockBox {
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
}

export interface ViewerDrawing {
  id: string;
  fileName: string;
  previewUrl: string;
  drawingNumber: string;
  revisionNumber: string;
  drawingName: string;
  status: 'queued' | 'processing' | 'done' | 'error';
  error?: string;
  titleBlockBox: TitleBlockBox | null;
  imageWidth?: number;
  imageHeight?: number;
}

interface FloatingDrawingViewerProps {
  drawing: ViewerDrawing;
  onClose: () => void;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

// Fallback bottom-right corner when no detected box is available (e.g. failed drawings).
const DEFAULT_TITLE_BLOCK_BOX: TitleBlockBox = {
  ymin: 600,
  xmin: 540,
  ymax: 1000,
  xmax: 1000,
};

const MIN_WIDTH = 340;
const MIN_HEIGHT = 300;
const EDGE_MARGIN = 12;

function getInitialRect(): Rect {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const w = Math.min(540, Math.max(MIN_WIDTH, Math.round(vw * 0.42)));
  const h = Math.min(480, Math.max(MIN_HEIGHT, Math.round(vh * 0.62)));
  return {
    x: Math.max(EDGE_MARGIN, vw - w - 20),
    y: Math.max(68, vh - h - 20),
    w,
    h,
  };
}

function clampRect(rect: Rect): Rect {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const w = Math.min(Math.max(MIN_WIDTH, rect.w), Math.max(MIN_WIDTH, vw - EDGE_MARGIN * 2));
  const h = Math.min(Math.max(MIN_HEIGHT, rect.h), Math.max(MIN_HEIGHT, vh - EDGE_MARGIN * 2));
  const x = Math.min(Math.max(EDGE_MARGIN, rect.x), Math.max(EDGE_MARGIN, vw - w - EDGE_MARGIN));
  const y = Math.min(Math.max(EDGE_MARGIN, rect.y), Math.max(EDGE_MARGIN, vh - h - EDGE_MARGIN));
  return { x, y, w, h };
}

function rotatePoint(dx: number, dy: number, deg: number): { x: number; y: number } {
  switch (deg % 360) {
    case 90:
      return { x: -dy, y: dx };
    case 180:
      return { x: -dx, y: -dy };
    case 270:
      return { x: dy, y: -dx };
    default:
      return { x: dx, y: dy };
  }
}

export function FloatingDrawingViewer({ drawing, onClose }: FloatingDrawingViewerProps) {
  const viewportRef = useRef<HTMLDivElement>(null);

  const [rect, setRect] = useState<Rect>(() => clampRect(getInitialRect()));
  const [viewMode, setViewMode] = useState<'focus' | 'full'>('focus');
  const [rotation, setRotation] = useState(0);
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [measuredSize, setMeasuredSize] = useState<{ id: string; w: number; h: number } | null>(
    null
  );
  const [isPanning, setIsPanning] = useState(false);

  const imgSize =
    drawing.imageWidth && drawing.imageHeight
      ? { w: drawing.imageWidth, h: drawing.imageHeight }
      : measuredSize?.id === drawing.id
        ? { w: measuredSize.w, h: measuredSize.h }
        : { w: 0, h: 0 };

  const dragStateRef = useRef<{
    type: 'move' | 'resize' | 'pan';
    startX: number;
    startY: number;
    originRect: Rect;
    originPan: { x: number; y: number };
  } | null>(null);

  const lastFocusedDrawingIdRef = useRef<string | null>(null);

  const computeTransformForBox = useCallback(
    (box: TitleBlockBox | null, deg: number, dims: { w: number; h: number }) => {
      const vp = viewportRef.current;
      if (!vp || dims.w <= 0 || dims.h <= 0) return null;
      const vpW = Math.max(100, vp.clientWidth - 16);
      const vpH = Math.max(100, vp.clientHeight - 16);

      const isQuarterTurn = deg % 180 === 90;
      const fullRotW = isQuarterTurn ? dims.h : dims.w;
      const fullRotH = isQuarterTurn ? dims.w : dims.h;
      const fitScale = Math.min(vpW / fullRotW, vpH / fullRotH);

      if (!box) {
        return {
          scale: Math.max(0.05, Math.min(4, fitScale)),
          pan: { x: 0, y: 0 },
        };
      }

      const bx1 = (box.xmin / 1000) * dims.w;
      const bx2 = (box.xmax / 1000) * dims.w;
      const by1 = (box.ymin / 1000) * dims.h;
      const by2 = (box.ymax / 1000) * dims.h;
      const bw = Math.max(40, bx2 - bx1);
      const bh = Math.max(40, by2 - by1);

      const dx = (bx1 + bx2) / 2 - dims.w / 2;
      const dy = (by1 + by2) / 2 - dims.h / 2;
      const rotatedOffset = rotatePoint(dx, dy, deg);

      const rotBw = isQuarterTurn ? bh : bw;
      const rotBh = isQuarterTurn ? bw : bh;

      const paddingFactor = 1.28;
      const rawScale = Math.min(vpW / (rotBw * paddingFactor), vpH / (rotBh * paddingFactor));
      const targetScale = Math.max(fitScale * 0.9, Math.min(4, rawScale));

      return {
        scale: targetScale,
        pan: {
          x: -rotatedOffset.x * targetScale,
          y: -rotatedOffset.y * targetScale,
        },
      };
    },
    []
  );

  const applyView = useCallback(
    (mode: 'focus' | 'full', deg: number, dims: { w: number; h: number }) => {
      const targetBox =
        mode === 'focus' ? drawing.titleBlockBox ?? DEFAULT_TITLE_BLOCK_BOX : null;
      const next = computeTransformForBox(targetBox, deg, dims);
      if (next) {
        setScale(next.scale);
        setPan(next.pan);
      }
    },
    [drawing.titleBlockBox, computeTransformForBox]
  );

  // Auto-zoom onto the title block region whenever the drawing switches or finishes loading.
  useLayoutEffect(() => {
    const isNewDrawing = lastFocusedDrawingIdRef.current !== drawing.id;
    if (isNewDrawing) {
      setRotation(0);
      setViewMode('focus');
    }
    if (imgSize.w <= 0 || imgSize.h <= 0) return;
    if (!isNewDrawing) return;
    lastFocusedDrawingIdRef.current = drawing.id;
    applyView('focus', 0, imgSize);
  }, [drawing.id, imgSize.w, imgSize.h, applyView]);

  // Keep window inside viewport on browser resize.
  useEffect(() => {
    const onWindowResize = () => setRect((prev) => clampRect(prev));
    window.addEventListener('resize', onWindowResize);
    return () => window.removeEventListener('resize', onWindowResize);
  }, []);

  // Close on Escape without blocking table interaction.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStateRef.current = {
      type: 'move',
      startX: e.clientX,
      startY: e.clientY,
      originRect: rect,
      originPan: pan,
    };
  };

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStateRef.current = {
      type: 'resize',
      startX: e.clientX,
      startY: e.clientY,
      originRect: rect,
      originPan: pan,
    };
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setIsPanning(true);
    dragStateRef.current = {
      type: 'pan',
      startX: e.clientX,
      startY: e.clientY,
      originRect: rect,
      originPan: pan,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const state = dragStateRef.current;
    if (!state) return;
    const dx = e.clientX - state.startX;
    const dy = e.clientY - state.startY;
    if (state.type === 'move') {
      setRect(
        clampRect({
          ...state.originRect,
          x: state.originRect.x + dx,
          y: state.originRect.y + dy,
        })
      );
    } else if (state.type === 'resize') {
      setRect(
        clampRect({
          ...state.originRect,
          w: state.originRect.w + dx,
          h: state.originRect.h + dy,
        })
      );
    } else if (state.type === 'pan') {
      setPan({
        x: state.originPan.x + dx,
        y: state.originPan.y + dy,
      });
    }
  };

  const handlePointerUp = () => {
    if (dragStateRef.current?.type === 'pan') {
      setIsPanning(false);
    }
    dragStateRef.current = null;
  };

  const zoomBy = (factor: number) => {
    setScale((prev) => {
      const next = Math.max(0.1, Math.min(6, Number((prev * factor).toFixed(3))));
      const ratio = next / prev;
      setPan((p) => ({ x: p.x * ratio, y: p.y * ratio }));
      return next;
    });
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    zoomBy(factor);
  };

  const handleToggleMode = (mode: 'focus' | 'full') => {
    setViewMode(mode);
    applyView(mode, rotation, imgSize);
  };

  const handleRotate = () => {
    const nextDeg = (rotation + 90) % 360;
    setRotation(nextDeg);
    applyView(viewMode, nextDeg, imgSize);
  };

  const handleDockRight = () => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = Math.min(540, Math.max(MIN_WIDTH, Math.round(vw * 0.4)));
    const h = Math.max(MIN_HEIGHT, vh - 88);
    setRect(clampRect({ x: vw - w - 16, y: 72, w, h }));
    setTimeout(() => applyView(viewMode, rotation, imgSize), 20);
  };

  const activeBox = drawing.titleBlockBox;

  return (
    <div
      style={{
        left: `${rect.x}px`,
        top: `${rect.y}px`,
        width: `${rect.w}px`,
        height: `${rect.h}px`,
      }}
      className="fixed z-40 bg-white border border-slate-300 rounded-lg shadow-2xl flex flex-col overflow-hidden select-none"
      role="dialog"
      aria-label={`Preview ${drawing.fileName}`}
    >
      {/* Draggable Header Bar */}
      <div
        onPointerDown={handleHeaderPointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className="flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-200 bg-slate-100 cursor-move shrink-0 touch-none"
      >
        <div className="min-w-0 flex items-center gap-2 text-xs">
          <GripHorizontal className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          <span className="font-mono font-semibold text-slate-900 truncate">
            {drawing.drawingNumber || drawing.fileName}
          </span>
          {drawing.revisionNumber && (
            <>
              <span aria-hidden="true" className="text-slate-300">·</span>
              <span className="font-mono text-slate-600 shrink-0">
                Rev {drawing.revisionNumber}
              </span>
            </>
          )}
          {drawing.status === 'error' && (
            <span className="text-[11px] font-medium text-red-700 shrink-0">
              (Failed)
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            aria-label="Dock viewer to right side"
            title="Dock to right side"
            onClick={handleDockRight}
            className="p-1 text-slate-500 hover:text-slate-900 hover:bg-white rounded cursor-pointer"
          >
            <PanelRight className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            aria-label="Close preview"
            title="Close (Esc)"
            onClick={onClose}
            className="p-1 text-slate-500 hover:text-slate-900 hover:bg-white rounded cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Viewer Controls Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-slate-200 bg-white text-[11px] shrink-0">
        <div className="inline-flex items-center rounded-md border border-slate-200 overflow-hidden">
          <button
            type="button"
            onClick={() => handleToggleMode('focus')}
            className={`inline-flex items-center gap-1 px-2.5 py-1 font-medium cursor-pointer transition-colors ${
              viewMode === 'focus'
                ? 'bg-slate-900 text-white'
                : 'bg-white text-slate-700 hover:bg-slate-50'
            }`}
            title={
              activeBox
                ? 'Zoom directly to the extracted title block'
                : 'Zoom to bottom-right title block area'
            }
          >
            <Crosshair className="w-3 h-3" />
            {activeBox ? 'Title Block' : 'Corner'}
          </button>
          <button
            type="button"
            onClick={() => handleToggleMode('full')}
            className={`inline-flex items-center gap-1 px-2.5 py-1 font-medium cursor-pointer transition-colors border-l border-slate-200 ${
              viewMode === 'full'
                ? 'bg-slate-900 text-white'
                : 'bg-white text-slate-700 hover:bg-slate-50'
            }`}
            title="Fit the full drawing sheet"
          >
            <Maximize2 className="w-3 h-3" />
            Full Sheet
          </button>
        </div>

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            aria-label="Zoom out"
            onClick={() => zoomBy(1 / 1.25)}
            className="p-1 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded cursor-pointer"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="font-mono tabular-nums text-slate-700 w-10 text-center">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            aria-label="Zoom in"
            onClick={() => zoomBy(1.25)}
            className="p-1 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded cursor-pointer"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            aria-label="Rotate drawing"
            title="Rotate 90°"
            onClick={handleRotate}
            className="p-1 ml-1 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded cursor-pointer"
          >
            <RotateCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Interactive Pan/Zoom Canvas */}
      <div
        ref={viewportRef}
        onWheel={handleWheel}
        onPointerDown={handleCanvasPointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className={`relative flex-1 overflow-hidden cad-canvas-grid flex items-center justify-center touch-none ${
          isPanning ? 'cursor-grabbing' : 'cursor-grab'
        }`}
      >
        <div
          style={{
            width: imgSize.w ? `${imgSize.w}px` : undefined,
            height: imgSize.h ? `${imgSize.h}px` : undefined,
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale}) rotate(${rotation}deg)`,
            transformOrigin: 'center center',
          }}
          className="relative shrink-0 bg-white shadow-sm"
        >
          <img
            src={drawing.previewUrl}
            alt={drawing.fileName}
            draggable={false}
            onLoad={(e) => {
              const target = e.currentTarget;
              const nat = { w: target.naturalWidth, h: target.naturalHeight };
              if (nat.w > 0 && nat.h > 0 && (nat.w !== imgSize.w || nat.h !== imgSize.h)) {
                setMeasuredSize({ id: drawing.id, w: nat.w, h: nat.h });
              }
            }}
            className="block w-full h-full object-contain pointer-events-none"
          />

          {/* Subtle highlight box marking where extracted data was located */}
          {activeBox && imgSize.w > 0 && imgSize.h > 0 && (
            <div
              style={{
                left: `${activeBox.xmin / 10}%`,
                top: `${activeBox.ymin / 10}%`,
                width: `${(activeBox.xmax - activeBox.xmin) / 10}%`,
                height: `${(activeBox.ymax - activeBox.ymin) / 10}%`,
                borderWidth: `${Math.max(1.5, 2.5 / Math.max(scale, 0.25))}px`,
              }}
              className="absolute border-blue-600/80 bg-blue-500/8 pointer-events-none rounded-[2px]"
            />
          )}
        </div>
      </div>

      {/* Subtle Footer Hint + Bottom-Right Resize Handle */}
      <div className="relative flex items-center justify-between px-3 py-1 bg-slate-50 border-t border-slate-200 text-[10px] text-slate-500 shrink-0">
        <span className="truncate pr-6">
          {drawing.status === 'error' && drawing.error
            ? drawing.error
            : drawing.drawingName
              ? drawing.drawingName
              : 'Drag header to move · Drag image to pan · Scroll to zoom'}
        </span>
        <div
          onPointerDown={handleResizePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          title="Drag to resize"
          className="absolute right-0 bottom-0 w-5 h-5 cursor-nwse-resize flex items-end justify-end p-0.5 text-slate-400 hover:text-slate-700 touch-none"
        >
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
            <path d="M9 1L1 9M9 5L5 9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </div>
      </div>
    </div>
  );
}
