import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const MODEL_NAME = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const ALLOWED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_IMAGE_BASE64_CHARS = 24 * 1024 * 1024;
const MAX_EXTRACTED_TEXT_CHARS = 15000;

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

const app = express();
app.use(express.json({ limit: '50mb' }));

interface AnalyzeRequestBody {
  imageBase64?: string;
  mimeType?: string;
  titleBlockCropBase64?: string;
  cropMimeType?: string;
  extractedText?: string;
}

interface TitleBlockBox {
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
}

const drawingInfoSchema = {
  type: 'object',
  properties: {
    drawingNumber: {
      type: 'string',
      description: 'Exact drawing number / sheet number from the title block (e.g., DWG-1042, A-201, 4500-B-01). Preserve hyphens, prefixes, and leading zeros verbatim. Empty string if not found.',
    },
    revisionNumber: {
      type: 'string',
      description: 'Latest revision number or letter from the title block or revision history table (e.g., 0, 1, A, R2). Empty string if not found.',
    },
    drawingName: {
      type: 'string',
      description: 'Main drawing title or description from the title block. Empty string if not found.',
    },
    titleBlockBox: {
      type: 'object',
      description: 'Tight bounding box around the title block region on the FIRST (full-sheet) image where drawingNumber, revisionNumber, and drawingName are located, using normalized coordinates 0 to 1000.',
      properties: {
        ymin: { type: 'number', description: 'Top edge (0-1000).' },
        xmin: { type: 'number', description: 'Left edge (0-1000).' },
        ymax: { type: 'number', description: 'Bottom edge (0-1000).' },
        xmax: { type: 'number', description: 'Right edge (0-1000).' },
      },
      required: ['ymin', 'xmin', 'ymax', 'xmax'],
    },
  },
  required: ['drawingNumber', 'revisionNumber', 'drawingName'],
};

function sanitizeBox(raw: unknown): TitleBlockBox | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Partial<Record<'ymin' | 'xmin' | 'ymax' | 'xmax', unknown>>;
  const ymin = Number(b.ymin);
  const xmin = Number(b.xmin);
  const ymax = Number(b.ymax);
  const xmax = Number(b.xmax);
  if (![ymin, xmin, ymax, xmax].every((n) => Number.isFinite(n))) return null;
  const clamp = (n: number) => Math.max(0, Math.min(1000, Math.round(n)));
  const cYmin = clamp(ymin);
  const cXmin = clamp(xmin);
  const cYmax = clamp(ymax);
  const cXmax = clamp(xmax);
  if (cYmax - cYmin < 20 || cXmax - cXmin < 20) return null;
  return { ymin: cYmin, xmin: cXmin, ymax: cYmax, xmax: cXmax };
}

function stripDataUrlPrefix(input: string): { base64: string; detectedMime?: string } {
  const match = /^data:(image\/[a-zA-Z0-9+.\-]+);base64,(.+)$/s.exec(input.trim());
  if (match) {
    return { detectedMime: match[1].toLowerCase(), base64: match[2].replace(/\s+/g, '') };
  }
  return { base64: input.replace(/\s+/g, '') };
}

const MAX_ANALYZE_ATTEMPTS = 3;
const ANALYZE_TIMEOUT_MS = 90_000;

function getErrorStatus(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null) {
    const record = err as { status?: unknown; statusCode?: unknown };
    if (typeof record.status === 'number') return record.status;
    if (typeof record.statusCode === 'number') return record.statusCode;
  }
  return undefined;
}

function getErrorSummary(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 3 && current; depth++) {
    if (current instanceof Error) {
      parts.push(current.message || current.name);
      current = (current as { cause?: unknown }).cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.filter(Boolean).join(' -> ');
}

function isRetryableGeminiError(err: unknown): boolean {
  const status = getErrorStatus(err);
  if (status !== undefined) {
    return status === 408 || status === 409 || status === 429 || status >= 500;
  }
  const summary = getErrorSummary(err).toLowerCase();
  return (
    summary.includes('429') ||
    summary.includes('resource_exhausted') ||
    summary.includes('500') ||
    summary.includes('502') ||
    summary.includes('503') ||
    summary.includes('504') ||
    summary.includes('timed out') ||
    summary.includes('timeout') ||
    summary.includes('econnreset') ||
    summary.includes('etimedout') ||
    summary.includes('fetch failed') ||
    summary.includes('unable to make request') ||
    summary.includes('unusable') ||
    summary.includes('socket hang up')
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function analyzeWithRetry(params: {
  mimeType: string;
  base64: string;
  crop?: { mimeType: string; base64: string };
  prompt: string;
}) {
  const inputBlocks: Array<
    | { type: 'image'; mime_type: string; data: string }
    | { type: 'text'; text: string }
  > = [
    {
      type: 'text',
      text: 'Image 1 — Full CAD drawing sheet (use this for overall layout and titleBlockBox coordinates 0-1000):',
    },
    {
      type: 'image',
      mime_type: params.mimeType,
      data: params.base64,
    },
  ];

  if (params.crop) {
    inputBlocks.push(
      {
        type: 'text',
        text: 'Image 2 — Zoomed high-resolution crop of the bottom-right corner of Image 1 (use this to verify tiny characters accurately):',
      },
      {
        type: 'image',
        mime_type: params.crop.mimeType,
        data: params.crop.base64,
      }
    );
  }

  inputBlocks.push({
    type: 'text',
    text: params.prompt,
  });

  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ANALYZE_ATTEMPTS; attempt++) {
    try {
      // Disable the SDK's built-in retry loop because cloning a consumed
      // Request body in Node.js 22 undici can throw TypeError: unusable.
      // Each retry here builds a brand-new Request from the raw payload.
      return await ai.interactions.create(
        {
          model: MODEL_NAME,
          system_instruction:
            'You are a CAD engineering drawing title-block reader. Extract drawingNumber, revisionNumber, drawingName, and titleBlockBox accurately. Never invent missing values.',
          input: inputBlocks,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: drawingInfoSchema,
          },
          store: false,
        },
        {
          retries: { strategy: 'none' },
          timeout_ms: ANALYZE_TIMEOUT_MS,
        }
      );
    } catch (err) {
      lastError = err;
      const shouldRetry = attempt < MAX_ANALYZE_ATTEMPTS && isRetryableGeminiError(err);
      const status = getErrorStatus(err);
      console.error(
        `[api/analyze] attempt ${attempt}/${MAX_ANALYZE_ATTEMPTS} failed` +
          (status ? ` (status ${status})` : '') +
          `: ${getErrorSummary(err)}`
      );
      if (!shouldRetry) {
        throw err;
      }
      const backoffMs = 800 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 300);
      await sleep(backoffMs);
    }
  }
  throw lastError;
}

function formatGeminiError(err: unknown): { status: number; message: string } {
  const raw = getErrorSummary(err);
  const status = getErrorStatus(err);
  const lower = raw.toLowerCase();

  if (
    status === 401 ||
    status === 403 ||
    raw.includes('PERMISSION_DENIED') ||
    raw.includes('API_KEY_INVALID') ||
    raw.includes('401') ||
    raw.includes('403')
  ) {
    return {
      status: 403,
      message: 'API authentication failed. Check the GEMINI_API_KEY configuration on the server.',
    };
  }
  if (status === 429 || raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return {
      status: 429,
      message: 'Rate limit reached (too many requests at once). Wait a few seconds and click Retry.',
    };
  }
  if (status === 404 || raw.includes('NOT_FOUND') || raw.includes('404')) {
    return {
      status: 404,
      message: `Analysis model "${MODEL_NAME}" is not available on this server.`,
    };
  }
  if (status === 413 || lower.includes('payload too large') || lower.includes('request entity too large')) {
    return {
      status: 413,
      message: 'This drawing file is too large to analyze. Try a lower-resolution export.',
    };
  }
  if (
    lower.includes('unusable') ||
    lower.includes('unable to make request') ||
    lower.includes('fetch failed') ||
    lower.includes('econnreset') ||
    lower.includes('socket hang up')
  ) {
    return {
      status: 502,
      message: 'Connection dropped while reading this drawing. Click Retry to try again.',
    };
  }
  if (lower.includes('timed out') || lower.includes('timeout')) {
    return {
      status: 504,
      message: 'Reading this drawing took too long and timed out. Click Retry to try again.',
    };
  }
  if (lower.includes('empty response') || lower.includes('json')) {
    return {
      status: 502,
      message: 'The page could not be read reliably (blank, blurry, or unreadable text). View it or click Retry.',
    };
  }
  return {
    status: 500,
    message: 'Could not extract details from this drawing. View the page to check readability, or click Retry.',
  };
}

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', model: MODEL_NAME });
});

app.post('/api/analyze', async (req: Request, res: Response) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      res.status(500).json({
        error: 'GEMINI_API_KEY is not configured. Set it in your environment variables.',
      });
      return;
    }

    const body = (req.body ?? {}) as AnalyzeRequestBody;
    if (!body.imageBase64 || typeof body.imageBase64 !== 'string') {
      res.status(400).json({ error: 'Missing drawing image data. Please upload the file again.' });
      return;
    }

    const stripped = stripDataUrlPrefix(body.imageBase64);
    const mimeType = (stripped.detectedMime || body.mimeType || 'image/jpeg').toLowerCase();
    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      res.status(400).json({ error: 'Unsupported format. Please upload a PDF, PNG, or JPG file.' });
      return;
    }
    if (!stripped.base64 || stripped.base64.length > MAX_IMAGE_BASE64_CHARS) {
      res.status(400).json({ error: 'This drawing image is too large to analyze. Try a smaller file.' });
      return;
    }

    let crop: { mimeType: string; base64: string } | undefined;
    if (body.titleBlockCropBase64 && typeof body.titleBlockCropBase64 === 'string') {
      const strippedCrop = stripDataUrlPrefix(body.titleBlockCropBase64);
      const cropMimeType = (strippedCrop.detectedMime || body.cropMimeType || 'image/jpeg').toLowerCase();
      if (
        ALLOWED_MIME_TYPES.has(cropMimeType) &&
        strippedCrop.base64 &&
        strippedCrop.base64.length <= MAX_IMAGE_BASE64_CHARS
      ) {
        crop = { mimeType: cropMimeType, base64: strippedCrop.base64 };
      }
    }

    const extractedText = typeof body.extractedText === 'string'
      ? body.extractedText.slice(0, MAX_EXTRACTED_TEXT_CHARS)
      : '';

    const prompt = `Extract ONLY these fields from the CAD engineering drawing title block:
1. drawingNumber: Exact drawing number / sheet identifier. Keep hyphens, slashes, prefixes, and leading zeros verbatim. Do NOT confuse project numbers, job numbers, customer PO numbers, or individual part/item numbers with the drawing number.
2. revisionNumber: The LATEST revision code/number. Check BOTH the title block REV field AND the revision history table — if the revision table has multiple rows, pick the latest/highest revision entry.
3. drawingName: Main drawing title or description from the title block (omit unrelated labels like "TITLE:", sheet size, or scale).
4. titleBlockBox: Tight bounding box { ymin, xmin, ymax, xmax } normalized from 0 to 1000 on IMAGE 1 (the FULL sheet) covering the title block where these 3 values appear.

Accuracy rules:
- Use the zoomed Image 2 crop (if provided) and the PDF reference text (if provided) to double-check every character (watch out for 0 vs O, 8 vs B, 1 vs I/l, 5 vs S).
- If a field is genuinely missing or completely unreadable, return "". Do not guess or invent values.${
      extractedText ? `\n\nReference text extracted from the PDF:\n${extractedText}` : ''
    }`;

    const interaction = await analyzeWithRetry({
      mimeType,
      base64: stripped.base64,
      crop,
      prompt,
    });

    const rawText = (interaction.output_text ?? '').trim()
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();

    if (!rawText) {
      throw new Error('Empty response received from analysis service.');
    }

    const parsed = JSON.parse(rawText) as {
      drawingNumber?: string;
      revisionNumber?: string;
      drawingName?: string;
      titleBlockBox?: unknown;
    };

    res.json({
      drawingNumber: String(parsed.drawingNumber ?? '').trim(),
      revisionNumber: String(parsed.revisionNumber ?? '').trim(),
      drawingName: String(parsed.drawingName ?? '').trim(),
      titleBlockBox: sanitizeBox(parsed.titleBlockBox),
    });
  } catch (err) {
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({ error: formatted.message });
  }
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      const indexHtml = path.join(distPath, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`CadSpec Studio server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
