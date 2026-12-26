import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const TARGET_MAX_DIMENSION = 2400;

export interface LoadedDrawing {
  dataUrl: string;
  embeddedText: string;
}

export async function loadDrawingFile(file: File): Promise<LoadedDrawing> {
  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  if (isPdf) {
    return loadFirstPdfPage(file);
  }
  return loadImageFile(file);
}

async function loadFirstPdfPage(file: File): Promise<LoadedDrawing> {
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  if (pdf.numPages < 1) {
    throw new Error('This PDF contains no pages.');
  }

  const page = await pdf.getPage(1);
  const baseViewport = page.getViewport({ scale: 1 });
  const maxSide = Math.max(baseViewport.width, baseViewport.height, 1);
  const scale = Math.min(3, Math.max(1.75, TARGET_MAX_DIMENSION / maxSide));
  const viewport = page.getViewport({ scale });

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

  let embeddedText = '';
  try {
    const content = await page.getTextContent();
    embeddedText = content.items
      .map((item) => ('str' in item ? item.str : ''))
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  } catch {
    embeddedText = '';
  }

  return {
    dataUrl: canvas.toDataURL('image/jpeg', 0.88),
    embeddedText,
  };
}

const MAX_RAW_IMAGE_DATA_URL_CHARS = 2 * 1024 * 1024;

async function loadImageFile(file: File): Promise<LoadedDrawing> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Failed to read image file.'));
    reader.readAsDataURL(file);
  });

  const normalizedUrl = await new Promise<string>((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const maxSide = Math.max(img.naturalWidth, img.naturalHeight, 1);
      if (maxSide <= 2800 && dataUrl.length <= MAX_RAW_IMAGE_DATA_URL_CHARS) {
        resolve(dataUrl);
        return;
      }
      const scale = Math.min(1, 2400 / maxSide);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(dataUrl);
        return;
      }
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', 0.88));
    };
    img.onerror = () => reject(new Error('Failed to decode image file.'));
    img.src = dataUrl;
  });

  return { dataUrl: normalizedUrl, embeddedText: '' };
}
