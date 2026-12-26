import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import {
  AlertCircle,
  Check,
  Copy,
  Download,
  Eye,
  FileSpreadsheet,
  FileUp,
  Loader2,
  Plus,
  RotateCw,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { loadDrawingFile } from './utils/pdfLoader.ts';

type RowStatus = 'queued' | 'processing' | 'done' | 'error';

interface BatchRow {
  id: string;
  file: File;
  fileName: string;
  previewUrl: string;
  drawingNumber: string;
  revisionNumber: string;
  drawingName: string;
  status: RowStatus;
  error?: string;
}

const MAX_CONCURRENT = 3;

function parseError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw || 'Something went wrong.';
}

function escapeCsv(val: string): string {
  return /[",\r\n]/.test(val) ? `"${val.replace(/"/g, '""')}"` : val;
}

function downloadRowsCsv(rows: BatchRow[], filename = 'extracted_drawings.csv') {
  const header = ['Drawing Number', 'Revision', 'Drawing Name', 'File Name'];
  const lines = [
    header,
    ...rows.map((r) => [r.drawingNumber, r.revisionNumber, r.drawingName, r.fileName]),
  ]
    .map((cols) => cols.map(escapeCsv).join(','))
    .join('\r\n');

  const blob = new Blob([lines], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadRowsExcel(rows: BatchRow[], filename = 'extracted_drawings.xlsx') {
  const data = rows.map((r) => ({
    'Drawing Number': r.drawingNumber,
    Revision: r.revisionNumber,
    'Drawing Name': r.drawingName,
    'File Name': r.fileName,
  }));

  const worksheet = XLSX.utils.json_to_sheet(data);
  worksheet['!cols'] = [{ wch: 24 }, { wch: 12 }, { wch: 44 }, { wch: 30 }];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Drawings');
  XLSX.writeFile(workbook, filename);
}

function makeRowId(): string {
  return `row_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function extractSingleFile(file: File): Promise<{
  previewUrl: string;
  drawingNumber: string;
  revisionNumber: string;
  drawingName: string;
}> {
  const { dataUrl: imageDataUrl, embeddedText } = await loadDrawingFile(file);

  const detectedMime = /^data:(image\/[a-zA-Z0-9+.-]+);base64,/.exec(imageDataUrl)?.[1] || 'image/jpeg';

  const response = await fetch('/api/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      imageBase64: imageDataUrl,
      mimeType: detectedMime,
      extractedText: embeddedText,
    }),
  });

  const data = (await response.json().catch(() => ({}))) as {
    drawingNumber?: string;
    revisionNumber?: string;
    drawingName?: string;
    error?: string;
  };

  if (!response.ok) {
    throw new Error(data.error || `Failed (${response.status}).`);
  }

  return {
    previewUrl: imageDataUrl,
    drawingNumber: data.drawingNumber ?? '',
    revisionNumber: data.revisionNumber ?? '',
    drawingName: data.drawingName ?? '',
  };
}

function BatchDrawingExtractor() {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [rows, setRows] = useState<BatchRow[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [activeWorkers, setActiveWorkers] = useState(0);
  const queueIdsRef = useRef<string[]>([]);
  const runningCountRef = useRef(0);
  const rowsRef = useRef<BatchRow[]>([]);

  const [bannerError, setBannerError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Preview modal state
  const [previewRowId, setPreviewRowId] = useState<string | null>(null);
  const [previewZoom, setPreviewZoom] = useState(1);
  const [previewRotation, setPreviewRotation] = useState(0);

  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);

  const processQueue = useCallback(() => {
    while (runningCountRef.current < MAX_CONCURRENT && queueIdsRef.current.length > 0) {
      const nextId = queueIdsRef.current.shift();
      if (!nextId) break;

      const targetRow = rowsRef.current.find((r) => r.id === nextId);
      if (!targetRow) continue;

      runningCountRef.current += 1;
      setActiveWorkers(runningCountRef.current);

      setRows((prev) =>
        prev.map((r) =>
          r.id === nextId ? { ...r, status: 'processing', error: undefined } : r
        )
      );

      void (async () => {
        try {
          const extracted = await extractSingleFile(targetRow.file);
          setRows((prev) =>
            prev.map((r) =>
              r.id === nextId
                ? {
                    ...r,
                    previewUrl: extracted.previewUrl,
                    drawingNumber: extracted.drawingNumber,
                    revisionNumber: extracted.revisionNumber,
                    drawingName: extracted.drawingName,
                    status: 'done',
                    error: undefined,
                  }
                : r
            )
          );
        } catch (err) {
          setRows((prev) =>
            prev.map((r) =>
              r.id === nextId
                ? { ...r, status: 'error', error: parseError(err) }
                : r
            )
          );
        } finally {
          runningCountRef.current -= 1;
          setActiveWorkers(runningCountRef.current);
          processQueue();
        }
      })();
    }
  }, []);

  const enqueueFiles = useCallback(
    (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      const validFiles = files.filter((f) => /\.(pdf|png|jpe?g)$/i.test(f.name));
      const skippedCount = files.length - validFiles.length;

      if (skippedCount > 0) {
        setBannerError(
          `Skipped ${skippedCount} unsupported ${skippedCount === 1 ? 'file' : 'files'}. Only PDF, PNG, and JPG are supported.`
        );
      } else {
        setBannerError(null);
      }

      if (validFiles.length === 0) return;

      const newRows: BatchRow[] = validFiles.map((file) => ({
        id: makeRowId(),
        file,
        fileName: file.name,
        previewUrl: '',
        drawingNumber: '',
        revisionNumber: '',
        drawingName: '',
        status: 'queued',
      }));

      rowsRef.current = [...rowsRef.current, ...newRows];
      setRows(rowsRef.current);
      queueIdsRef.current.push(...newRows.map((r) => r.id));
      processQueue();
    },
    [processQueue]
  );

  const retryRow = (id: string) => {
    setRows((prev) =>
      prev.map((r) => (r.id === id ? { ...r, status: 'queued', error: undefined } : r))
    );
    queueIdsRef.current.push(id);
    processQueue();
  };

  const removeRow = (id: string) => {
    queueIdsRef.current = queueIdsRef.current.filter((qid) => qid !== id);
    setRows((prev) => prev.filter((r) => r.id !== id));
    if (previewRowId === id) setPreviewRowId(null);
  };

  const updateRowField = (
    id: string,
    field: 'drawingNumber' | 'revisionNumber' | 'drawingName',
    value: string
  ) => {
    setRows((prev) =>
      prev.map((r) => (r.id === id ? { ...r, [field]: value } : r))
    );
  };

  const clearAllRows = () => {
    queueIdsRef.current = [];
    setRows([]);
    setBannerError(null);
    setPreviewRowId(null);
  };

  const doneRows = useMemo(() => rows.filter((r) => r.status === 'done'), [rows]);
  const errorCount = useMemo(() => rows.filter((r) => r.status === 'error').length, [rows]);
  const isBusy = activeWorkers > 0 || rows.some((r) => r.status === 'queued' || r.status === 'processing');
  const progressPercent = rows.length
    ? Math.round(((doneRows.length + errorCount) / rows.length) * 100)
    : 0;

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
    } catch {
      setBannerError('Could not copy to clipboard.');
    }
  };

  const handleCopyAll = () => {
    const header = ['Drawing Number', 'Revision', 'Drawing Name', 'File Name'].join('\t');
    const body = doneRows.map((r) =>
      [r.drawingNumber, r.revisionNumber, r.drawingName, r.fileName].join('\t')
    );
    void copyText('all', [header, ...body].join('\n'));
  };

  const previewRow = useMemo(
    () => rows.find((r) => r.id === previewRowId) ?? null,
    [rows, previewRowId]
  );

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragOver(false);
    if (e.dataTransfer.files?.length) {
      enqueueFiles(e.dataTransfer.files);
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) {
      enqueueFiles(e.target.files);
      e.target.value = '';
    }
  };

  return (
    <div
      className="min-h-screen bg-slate-50 text-slate-900 flex flex-col"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragOver(false);
      }}
      onDrop={handleDrop}
    >
      {/* Clean Minimal Header */}
      <header className="h-14 bg-white border-b border-slate-200 px-6 flex items-center justify-between shrink-0">
        <button
          type="button"
          onClick={clearAllRows}
          className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 cursor-pointer"
        >
          CadSpec Studio
        </button>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto px-6 py-8 space-y-6">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"
          onChange={handleInputChange}
          className="hidden"
        />

        {/* Header Row */}
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
              Batch Drawing Extractor
            </h1>
            <p className="text-sm text-slate-600 mt-1">
              Upload one or multiple CAD drawings to extract Drawing Number, Revision, and Drawing Name.
            </p>
          </div>

          {rows.length > 0 && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                Add More Files
              </button>
              <button
                type="button"
                onClick={clearAllRows}
                className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 whitespace-nowrap"
              >
                Clear List
              </button>
            </div>
          )}
        </div>

        {/* Error Banner */}
        {bannerError && (
          <div className="flex items-center justify-between gap-3 px-4 py-3 bg-red-50 border border-red-200 rounded-md text-xs text-red-800">
            <div className="flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-red-700 shrink-0" />
              <span>{bannerError}</span>
            </div>
            <button
              type="button"
              onClick={() => setBannerError(null)}
              className="text-red-700 hover:text-red-900 font-medium whitespace-nowrap"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Dropzone when empty */}
        {rows.length === 0 ? (
          <div
            onClick={() => fileInputRef.current?.click()}
            className={`bg-white border-2 border-dashed rounded-lg px-8 py-16 text-center cursor-pointer transition-colors ${
              isDragOver
                ? 'border-blue-600 bg-blue-50/40'
                : 'border-slate-300 hover:border-slate-400'
            }`}
          >
            <div className="max-w-sm mx-auto">
              <div className="w-12 h-12 rounded-lg bg-slate-100 border border-slate-200 flex items-center justify-center mx-auto mb-4 text-slate-700">
                <FileUp className="w-6 h-6" />
              </div>
              <p className="text-sm font-semibold text-slate-900 mb-1">
                Drop multiple CAD drawings here
              </p>
              <p className="text-xs text-slate-500 mb-5">
                Select PDF, PNG, or JPG files — results are never saved online
              </p>
              <span className="inline-flex items-center px-5 py-2.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors">
                Choose Files
              </span>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {/* Progress & Copy / Excel / CSV Actions */}
            <div className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 text-xs text-slate-700">
                  {isBusy ? (
                    <Loader2 className="w-4 h-4 text-blue-700 animate-spin shrink-0" />
                  ) : (
                    <Check className="w-4 h-4 text-emerald-700 shrink-0" />
                  )}
                  <span className="font-medium text-slate-900">
                    {isBusy
                      ? `Extracting ${doneRows.length + errorCount} of ${rows.length} files…`
                      : `Finished ${doneRows.length} of ${rows.length} files`}
                  </span>
                  {errorCount > 0 && (
                    <>
                      <span aria-hidden="true" className="text-slate-300">·</span>
                      <span className="text-red-700 font-medium">{errorCount} failed</span>
                    </>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={doneRows.length === 0}
                    onClick={handleCopyAll}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-45 whitespace-nowrap"
                  >
                    {copiedKey === 'all' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-700" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    {copiedKey === 'all' ? 'Copied' : 'Copy All'}
                  </button>

                  <button
                    type="button"
                    disabled={doneRows.length === 0}
                    onClick={() => downloadRowsExcel(doneRows)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-emerald-700 rounded-md hover:bg-emerald-800 disabled:opacity-45 whitespace-nowrap"
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5" />
                    Export Excel
                  </button>

                  <button
                    type="button"
                    disabled={doneRows.length === 0}
                    onClick={() => downloadRowsCsv(doneRows)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-45 whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Export CSV
                  </button>
                </div>
              </div>

              {isBusy && (
                <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-blue-700 transition-all duration-300"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
              )}
            </div>

            {/* Batch Editable Results Table */}
            <div className="bg-white border border-slate-200 rounded-lg overflow-x-auto">
              <table className="w-full text-left border-collapse min-w-[820px]">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-semibold text-slate-600">
                    <th className="px-3.5 py-2.5 w-44">File</th>
                    <th className="px-3 py-2.5 w-48">Drawing Number</th>
                    <th className="px-3 py-2.5 w-24">Revision</th>
                    <th className="px-3 py-2.5">Drawing Name</th>
                    <th className="px-3 py-2.5 w-24">Status</th>
                    <th className="px-3 py-2.5 w-28 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {rows.map((row) => (
                    <tr
                      key={row.id}
                      className={row.status === 'error' ? 'bg-red-50/40' : 'hover:bg-slate-50/70'}
                    >
                      <td className="px-3.5 py-2">
                        <div className="text-xs font-mono text-slate-700 truncate max-w-[165px]" title={row.fileName}>
                          {row.fileName}
                        </div>
                      </td>

                      <td className="px-2 py-1.5">
                        <input
                          type="text"
                          disabled={row.status !== 'done'}
                          value={row.drawingNumber}
                          onChange={(e) => updateRowField(row.id, 'drawingNumber', e.target.value)}
                          placeholder={row.status === 'done' ? '—' : ''}
                          className="w-full px-2 py-1 text-xs font-mono font-medium text-slate-900 bg-transparent border border-transparent rounded hover:border-slate-200 focus:bg-white focus:border-blue-600 focus:outline-none disabled:opacity-60"
                        />
                      </td>

                      <td className="px-2 py-1.5">
                        <input
                          type="text"
                          disabled={row.status !== 'done'}
                          value={row.revisionNumber}
                          onChange={(e) => updateRowField(row.id, 'revisionNumber', e.target.value)}
                          placeholder={row.status === 'done' ? '—' : ''}
                          className="w-full px-2 py-1 text-xs font-mono font-medium text-slate-900 bg-transparent border border-transparent rounded hover:border-slate-200 focus:bg-white focus:border-blue-600 focus:outline-none disabled:opacity-60"
                        />
                      </td>

                      <td className="px-2 py-1.5">
                        {row.status === 'error' ? (
                          <div className="flex items-center gap-2 text-xs text-red-700">
                            <span className="truncate max-w-[300px]" title={row.error}>
                              {row.error}
                            </span>
                            <button
                              type="button"
                              onClick={() => retryRow(row.id)}
                              className="font-medium underline hover:text-red-900 whitespace-nowrap"
                            >
                              Retry
                            </button>
                          </div>
                        ) : (
                          <input
                            type="text"
                            disabled={row.status !== 'done'}
                            value={row.drawingName}
                            onChange={(e) => updateRowField(row.id, 'drawingName', e.target.value)}
                            placeholder={row.status === 'done' ? '—' : ''}
                            className="w-full px-2 py-1 text-xs text-slate-900 bg-transparent border border-transparent rounded hover:border-slate-200 focus:bg-white focus:border-blue-600 focus:outline-none disabled:opacity-60"
                          />
                        )}
                      </td>

                      <td className="px-3 py-2 text-xs whitespace-nowrap">
                        {row.status === 'queued' && (
                          <span className="text-slate-500">Queued</span>
                        )}
                        {row.status === 'processing' && (
                          <span className="inline-flex items-center gap-1.5 text-blue-700 font-medium">
                            <Loader2 className="w-3 h-3 animate-spin" />
                            Reading
                          </span>
                        )}
                        {row.status === 'done' && (
                          <span className="text-emerald-700 font-medium">Done</span>
                        )}
                        {row.status === 'error' && (
                          <span className="text-red-700 font-medium">Failed</span>
                        )}
                      </td>

                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-0.5">
                          {row.previewUrl && (
                            <button
                              type="button"
                              aria-label="Preview drawing"
                              title="Preview drawing"
                              onClick={() => {
                                setPreviewRowId(row.id);
                                setPreviewZoom(1);
                                setPreviewRotation(0);
                              }}
                              className="p-1.5 text-slate-400 hover:text-slate-900 rounded"
                            >
                              <Eye className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {row.status === 'done' && (
                            <button
                              type="button"
                              aria-label="Copy row"
                              title="Copy row"
                              onClick={() =>
                                void copyText(
                                  row.id,
                                  `${row.drawingNumber}\t${row.revisionNumber}\t${row.drawingName}`
                                )
                              }
                              className="p-1.5 text-slate-400 hover:text-slate-900 rounded"
                            >
                              {copiedKey === row.id ? (
                                <Check className="w-3.5 h-3.5 text-emerald-700" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                            </button>
                          )}
                          <button
                            type="button"
                            aria-label="Remove file"
                            title="Remove file"
                            onClick={() => removeRow(row.id)}
                            className="p-1.5 text-slate-400 hover:text-red-700 rounded"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </main>

      {/* Drawing Preview Modal */}
      {previewRow && previewRow.previewUrl && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4"
          onClick={() => setPreviewRowId(null)}
        >
          <div
            className="bg-white border border-slate-200 rounded-lg w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 px-4 py-2.5 border-b border-slate-200 bg-slate-50">
              <div className="min-w-0 flex items-center gap-2 text-xs">
                <span className="font-mono font-semibold text-slate-900 truncate">
                  {previewRow.drawingNumber || previewRow.fileName}
                </span>
                {previewRow.revisionNumber && (
                  <>
                    <span aria-hidden="true" className="text-slate-300">·</span>
                    <span className="font-mono text-slate-600">Rev {previewRow.revisionNumber}</span>
                  </>
                )}
                {previewRow.drawingName && (
                  <>
                    <span aria-hidden="true" className="text-slate-300">·</span>
                    <span className="text-slate-600 truncate max-w-[260px]">{previewRow.drawingName}</span>
                  </>
                )}
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  aria-label="Zoom out"
                  onClick={() => setPreviewZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
                  className="p-1.5 text-slate-600 hover:text-slate-900 hover:bg-white rounded"
                >
                  <ZoomOut className="w-4 h-4" />
                </button>
                <span className="text-xs font-mono tabular-nums text-slate-700 w-11 text-center">
                  {Math.round(previewZoom * 100)}%
                </span>
                <button
                  type="button"
                  aria-label="Zoom in"
                  onClick={() => setPreviewZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))))}
                  className="p-1.5 text-slate-600 hover:text-slate-900 hover:bg-white rounded"
                >
                  <ZoomIn className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  aria-label="Rotate drawing"
                  onClick={() => setPreviewRotation((r) => (r + 90) % 360)}
                  className="p-1.5 text-slate-600 hover:text-slate-900 hover:bg-white rounded"
                >
                  <RotateCw className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  aria-label="Close preview"
                  onClick={() => setPreviewRowId(null)}
                  className="p-1.5 ml-2 text-slate-600 hover:text-slate-900 hover:bg-white rounded"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-auto cad-canvas-grid p-6 flex items-center justify-center min-h-[420px]">
              <img
                src={previewRow.previewUrl}
                alt={previewRow.fileName}
                style={{
                  transform: `scale(${previewZoom}) rotate(${previewRotation}deg)`,
                  transformOrigin: 'center center',
                }}
                className="max-w-full max-h-[70vh] object-contain bg-white border border-slate-300 shadow-sm transition-transform duration-100"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <BatchDrawingExtractor />
    </ErrorBoundary>
  );
}
