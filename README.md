# CadSpec Studio

CadSpec Studio is a full-stack engineering CAD drawing and BOM analyzer web application built with React, TypeScript, Tailwind CSS, Node.js/Express, and the Google Gemini API. It allows engineering teams to upload multiple CAD sheets (PDF, PNG, JPG) simultaneously, extract title block details using advanced AI, edit results inline, and export clean data to Excel (`.xlsx`) or CSV.

---

## Live Links & Deployment
- **Development Preview App URL**: [https://ais-dev-cte7qlpl3oletz362bimf2-1048586299692.asia-east1.run.app](https://ais-dev-cte7qlpl3oletz362bimf2-1048586299692.asia-east1.run.app)
- **Shared Production App URL**: [https://ais-pre-cte7qlpl3oletz362bimf2-1048586299692.asia-east1.run.app](https://ais-pre-cte7qlpl3oletz362bimf2-1048586299692.asia-east1.run.app)
- **GitHub Repository**: [https://github.com/Akash-codek/cadspec-studio](https://github.com/Akash-codek/cadspec-studio)

---

## Core Features & Workflow
1. **Multi-File Batch Ingestion**: Drag and drop multiple CAD drawings (PDF, PNG, JPG) at once. PDF pages are rendered client-side into high-resolution PNG previews using `pdfjs-dist`.
2. **AI-Powered Title Block Extraction**: Powered by `gemini-3.5-flash-lite` on the Express backend (`/api/analyze`) using strict JSON response schemas to extract:
   - **Drawing Number**
   - **Revision Number**
   - **Drawing Name / Title**
3. **Live Editable Results Table**: Review and edit extracted rows in real-time, copy individual or table values with one click, or preview the original drawing sheet in an interactive zoom/pan modal.
4. **Professional Data Exports**:
   - **Export Excel (`.xlsx`)**: Generates formatted workbooks via SheetJS (`xlsx`).
   - **Export CSV**: Instant comma-separated downloads.
   - **Copy All**: Copies formatted tabular data directly to your clipboard for spreadsheets.

---

## Tech Stack & Tools
- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS v4, Lucide Icons.
- **PDF & Image Processing**: `pdfjs-dist` (client-side PDF page rendering).
- **Backend**: Node.js, Express, `tsx` (TypeScript execution wrapper).
- **AI Model**: `@google/genai` SDK (`gemini-3.5-flash-lite` model for structured JSON schema extraction).
- **Spreadsheet Generation**: `xlsx` (SheetJS) for `.xlsx` workbook exports.
- **CI/CD & Hosting**:
  - **Render**: Automated web service deployment via `render.yaml` blueprint with zero-downtime auto-deploy on push to `main`.
  - **GitHub Actions**: Automated CI pipeline verifying TypeScript compilation (`npm run lint`) and production builds (`npm run build`) on every push and pull request.

---

## Getting Started Locally

1. **Clone the repository**:
   ```bash
   git clone https://github.com/Akash-codek/cadspec-studio.git
   cd cadspec-studio
   ```

2. **Install dependencies**:
   ```bash
   npm install --include=dev --legacy-peer-deps
   ```

3. **Configure environment variables**:
   Copy `.env.example` to `.env` and add your Google AI Studio API key:
   ```env
   GEMINI_API_KEY="your_ai_studio_api_key_here"
   GEMINI_MODEL="gemini-3.5-flash-lite"
   ```

4. **Run development server**:
   ```bash
   npm run dev
   ```
   Open [http://localhost:3000](http://localhost:3000) in your browser.
