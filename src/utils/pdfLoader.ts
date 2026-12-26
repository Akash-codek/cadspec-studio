import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const TARGET_MAX_DIMENSION = 2400;
const TARGET_CROP_MAX_DIMENSION = 1800;
const MAX_RAW_IMAGE_DATA_URL_CHARS = 2 * 1024 * 1024;
const MAX_PRIORITIZED_TEXT_CHARS = 12000;

// Bottom-right region generous enough to capture standard ISO/ASME title blocks
// plus adjacent revision history tables.
const CROP_START_X = 0.52;
const CROP_START_Y = 0.58;

const KEY_LABEL_RE = /\b(dwg|drawing|title|rev|revision|sheet|sht|no\.?|number|part|desc|description|scale|date)\b/i;

export interface LoadedDrawing {
  dataUrl: string;
  mimeType: string;
  titleBlockCropDataUrl: string;
  embeddedText: string;
  width: number;
  height: number;
}

function buildTitleBlockCrop(source: CanvasImageSource, srcW: number, srcH: number): string {
  const sx = Math.floor(srcW * CROP_START_X);
  const sy = Math.floor(srcH * CROP_START_Y);
  const sw = Math.max(1, srcW - sx);
  const sh = Math.max(1, srcH - sy);

  const scale = Math.min(1.5, TARGET_CROP_MAX_DIMENSION / Math.max(sw, sh, 1));
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));

  const cropCanvas = document.createElement('canvas');
  cropCanvas.width = dw;
  cropCanvas.height = dh;
  const ctx = cropCanvas.getContext('2d');
  if (!ctx) return '';

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, dw, dh);
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, dw, dh);
  return cropCanvas.toDataURL('image/jpeg', 0.92);
}

function prioritizePdfText(rawItems: string[]): string {
  const cleaned = rawItems.map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const full = cleaned.join(' ').trim();
  if (full.length <= MAX_PRIORITIZED_TEXT_CHARS) {
    return full;
  }

  // Keep segments around title-block / revision keywords first when text is very long.
  const keySegments: string[] = [];
  const otherSegments: string[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const token = cleaned[i];
    if (KEY_LABEL_RE.test(token)) {
      const windowText = cleaned.slice(Math.max(0, i - 1), Math.min(cleaned.length, i + 4)).join(' ');
      keySegments.push(windowText);
    } else {
      otherSegments.push(token);
    }
  }

  const prioritized = Array.from(new Set(keySegments)).join(' | ');
  if (prioritized.length >= MAX_PRIORITIZED_TEXT_CHARS) {
    return prioritized.slice(0, MAX_PRIORITIZED_TEXT_CHARS);
  }
  const remaining = MAX_PRIORITIZED_TEXT_CHARS - prioritized.length - 3;
  return prioritized
    ? `${prioritized}\n---\n${otherSegments.join(' ').slice(0, remaining)}`
    : full.slice(0, MAX_PRIORITIZED_TEXT_CHARS);
}

export async function loadDrawingFile(file: File): Promise<LoadedDrawing> {
  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  if (isPdf) {
    return loadFirstPdfPage(file);
  }
  return loadImageFile(file);
}

async function loadFirstPdfPage(file: File): Promise<LoadedDrawing> {
  let arrayBuffer: ArrayBuffer;
  try {
    arrayBuffer = await file.arrayBuffer();
  } catch {
    throw new Error('Could not read this file from disk. Please try selecting it again.');
  }

  if (arrayBuffer.byteLength === 0) {
    throw new Error('This PDF file is empty (0 bytes).');
  }

  let pdf: pdfjsLib.PDFDocumentProxy;
  try {
    pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : '';
    if (msg.includes('password')) {
      throw new Error('This PDF is password-protected. Please unlock it and upload again.');
    }
    throw new Error('Could not open this PDF. It may be corrupted or an unsupported format.');
  }

  if (pdf.numPages < 1) {
    throw new Error('This PDF contains no pages.');
  }

  const page = await pdf.getPage(1);
  const baseViewport = page.getViewport({ scale: 1 });
  const maxSide = Math.max(baseViewport.width, baseViewport.height, 1);

  // Render full sheet at crisp reading resolution (capped at 2400px).
  const fullScale = Math.min(3, Math.max(1.75, TARGET_MAX_DIMENSION / maxSide));
  const viewport = page.getViewport({ scale: fullScale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize canvas to render PDF.');
  }

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport, canvas }).promise;

  // Render a higher-resolution bottom-right crop directly from the vector PDF
  // so small title-block characters (0 vs O, 8 vs B, revision codes) stay razor-sharp.
  let titleBlockCropDataUrl = '';
  try {
    const cropScale = Math.min(4.5, Math.max(fullScale * 1.45, 3200 / maxSide));
    const hiViewport = page.getViewport({ scale: cropScale });
    const sx = Math.floor(hiViewport.width * CROP_START_X);
    const sy = Math.floor(hiViewport.height * CROP_START_Y);
    const sw = Math.max(1, Math.round(hiViewport.width) - sx);
    const sh = Math.max(1, Math.round(hiViewport.height) - sy);

    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = sw;
    cropCanvas.height = sh;
    const cropCtx = cropCanvas.getContext('2d');
    if (cropCtx) {
      cropCtx.fillStyle = '#ffffff';
      cropCtx.fillRect(0, 0, sw, sh);
      const cropViewport = page.getViewport({
        scale: cropScale,
        offsetX: -sx,
        offsetY: -sy,
      });
      await page.render({ canvasContext: cropCtx, viewport: cropViewport, canvas: cropCanvas }).promise;

      if (Math.max(sw, sh) > TARGET_CROP_MAX_DIMENSION) {
        const downScale = TARGET_CROP_MAX_DIMENSION / Math.max(sw, sh);
        const scaledCanvas = document.createElement('canvas');
        scaledCanvas.width = Math.max(1, Math.round(sw * downScale));
        scaledCanvas.height = Math.max(1, Math.round(sh * downScale));
        const scaledCtx = scaledCanvas.getContext('2d');
        if (scaledCtx) {
          scaledCtx.fillStyle = '#ffffff';
          scaledCtx.fillRect(0, 0, scaledCanvas.width, scaledCanvas.height);
          scaledCtx.drawImage(cropCanvas, 0, 0, scaledCanvas.width, scaledCanvas.height);
          titleBlockCropDataUrl = scaledCanvas.toDataURL('image/jpeg', 0.92);
        } else {
          titleBlockCropDataUrl = cropCanvas.toDataURL('image/jpeg', 0.92);
        }
      } else {
        titleBlockCropDataUrl = cropCanvas.toDataURL('image/jpeg', 0.92);
      }
    }
  } catch {
    titleBlockCropDataUrl = buildTitleBlockCrop(canvas, canvas.width, canvas.height);
  }

  let embeddedText = '';
  try {
    const content = await page.getTextContent();
    const items = content.items.map((item) => ('str' in item ? item.str : ''));
    embeddedText = prioritizePdfText(items);
  } catch {
    embeddedText = '';
  }

  return {
    dataUrl: canvas.toDataURL('image/jpeg', 0.88),
    mimeType: 'image/jpeg',
    titleBlockCropDataUrl,
    embeddedText,
    width: canvas.width,
    height: canvas.height,
  };
}

async function loadImageFile(file: File): Promise<LoadedDrawing> {
  if (file.size === 0) {
    throw new Error('This image file is empty (0 bytes).');
  }

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Could not read this image file from disk.'));
    reader.readAsDataURL(file);
  });

  return new Promise<LoadedDrawing>((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const natW = Math.max(img.naturalWidth, 1);
      const natH = Math.max(img.naturalHeight, 1);
      const maxSide = Math.max(natW, natH);

      const titleBlockCropDataUrl = buildTitleBlockCrop(img, natW, natH);

      if (maxSide <= 2800 && dataUrl.length <= MAX_RAW_IMAGE_DATA_URL_CHARS) {
        const detectedMime = /^data:(image\/[a-zA-Z0-9+.-]+);base64,/.exec(dataUrl)?.[1] || 'image/png';
        resolve({
          dataUrl,
          mimeType: detectedMime,
          titleBlockCropDataUrl,
          embeddedText: '',
          width: natW,
          height: natH,
        });
        return;
      }

      const scale = Math.min(1, TARGET_MAX_DIMENSION / maxSide);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(natW * scale));
      canvas.height = Math.max(1, Math.round(natH * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        const detectedMime = /^data:(image\/[a-zA-Z0-9+.-]+);base64,/.exec(dataUrl)?.[1] || 'image/png';
        resolve({
          dataUrl,
          mimeType: detectedMime,
          titleBlockCropDataUrl,
          embeddedText: '',
          width: natW,
          height: natH,
        });
        return;
      }

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve({
        dataUrl: canvas.toDataURL('image/jpeg', 0.88),
        mimeType: 'image/jpeg',
        titleBlockCropDataUrl,
        embeddedText: '',
        width: canvas.width,
        height: canvas.height,
      });
    };
    img.onerror = () => reject(new Error('Could not decode this image. It may be corrupted or unsupported.'));
    img.src = dataUrl;
  });
}
