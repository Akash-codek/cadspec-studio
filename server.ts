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
  extractedText?: string;
}

const drawingInfoSchema = {
  type: 'object',
  properties: {
    drawingNumber: {
      type: 'string',
      description: 'Exact drawing number from the title block (e.g., DWG-1042, A-201, 4500-B-01). Empty string if not found.',
    },
    revisionNumber: {
      type: 'string',
      description: 'Latest revision number or letter from the title block or revision table (e.g., 0, 1, A, R2). Empty string if not found.',
    },
    drawingName: {
      type: 'string',
      description: 'Main drawing title or name from the title block. Empty string if not found.',
    },
  },
  required: ['drawingNumber', 'revisionNumber', 'drawingName'],
};

function stripDataUrlPrefix(input: string): { base64: string; detectedMime?: string } {
  const match = /^data:(image\/[a-zA-Z0-9+.\-]+);base64,(.+)$/s.exec(input.trim());
  if (match) {
    return { detectedMime: match[1].toLowerCase(), base64: match[2].replace(/\s+/g, '') };
  }
  return { base64: input.replace(/\s+/g, '') };
}

function formatGeminiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('PERMISSION_DENIED') || raw.includes('API_KEY_INVALID') || raw.includes('401') || raw.includes('403')) {
    return {
      status: 403,
      message: 'API authentication failed. Please check your GEMINI_API_KEY environment variable.',
    };
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return {
      status: 429,
      message: 'Rate limit reached. Please wait a moment and try again.',
    };
  }
  if (raw.includes('NOT_FOUND') || raw.includes('404')) {
    return {
      status: 404,
      message: `Model "${MODEL_NAME}" is not available.`,
    };
  }
  return {
    status: 500,
    message: raw || 'Failed to read drawing details.',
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
      res.status(400).json({ error: 'Missing drawing image data.' });
      return;
    }

    const stripped = stripDataUrlPrefix(body.imageBase64);
    const mimeType = (stripped.detectedMime || body.mimeType || 'image/png').toLowerCase();
    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      res.status(400).json({ error: 'Unsupported format. Please upload a PDF, PNG, or JPG file.' });
      return;
    }
    if (!stripped.base64 || stripped.base64.length > MAX_IMAGE_BASE64_CHARS) {
      res.status(400).json({ error: 'Drawing image is too large.' });
      return;
    }

    const extractedText = typeof body.extractedText === 'string'
      ? body.extractedText.slice(0, MAX_EXTRACTED_TEXT_CHARS)
      : '';

    const prompt = `Look closely at the title block (usually in the bottom-right corner or along the right edge) of this CAD engineering drawing and extract ONLY these 3 fields:
1. drawingNumber: The exact drawing number / sheet number.
2. revisionNumber: The latest revision code or number (check both the title block and the revision history table for the latest entry).
3. drawingName: The main drawing title or description.

If a field is missing or unreadable, return "". Do not invent values.${
      extractedText ? `\n\nReference text extracted from the PDF:\n${extractedText}` : ''
    }`;

    const interaction = await ai.interactions.create({
      model: MODEL_NAME,
      system_instruction: 'Extract only drawingNumber, revisionNumber, and drawingName from the CAD drawing title block.',
      input: [
        {
          type: 'image',
          mime_type: mimeType,
          data: stripped.base64,
        },
        {
          type: 'text',
          text: prompt,
        },
      ],
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: drawingInfoSchema,
      },
      store: false,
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
    };

    res.json({
      drawingNumber: String(parsed.drawingNumber ?? '').trim(),
      revisionNumber: String(parsed.revisionNumber ?? '').trim(),
      drawingName: String(parsed.drawingName ?? '').trim(),
    });
  } catch (err) {
    console.error('[api/analyze] error:', err);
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
