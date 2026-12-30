"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { countTokens } from "@/lib/chunking/chunker";
import { formatDataset } from "@/lib/export/formatters";
import { extractEpub } from "@/lib/parsers/epub";
import { extractPdf } from "@/lib/parsers/pdf";
import { SAMPLE_NAME, SAMPLE_PAGES, SAMPLE_PAGE_PROVENANCE } from "@/lib/sample";
import { PendingRequests } from "@/lib/worker/pending";
import { PiiReview } from "@/app/components/PiiReview";
import type {
  CleaningConfig,
  ChunkConfig,
  DatasetFormat,
  DatasetRow,
  PipelineRequest,
  PipelineResponse,
  PipelineResult,
  PiiFinding,
  PiiType,
  ProviderName,
  QualityReport,
  SourceFile,
  TextChunk,
} from "@/lib/types";

const initialCleaning: CleaningConfig = {
  removeHeaders: true,
  removeUrls: false,
  dehyphenate: true,
  deduplicate: true,
  scrubPii: false,
  dedupThreshold: 0.5,
  rejectedPiiIds: [],
};

const initialChunking: ChunkConfig = {
  targetTokens: 512,
  overlapTokens: 64,
  minTokens: 40,
};

const providerChoices: Array<{ value: ProviderName; label: string; model: string }> = [
  { value: "google", label: "Google AI Studio", model: "gemini-3.5-flash-lite" },
  { value: "groq", label: "Groq", model: "llama-3.1-8b-instant" },
  { value: "openrouter", label: "OpenRouter", model: "meta-llama/llama-3.3-70b-instruct:free" },
  { value: "openai", label: "OpenAI", model: "gpt-4o-mini" },
  { value: "anthropic", label: "Anthropic", model: "claude-3-5-haiku-latest" },
  { value: "custom", label: "Custom endpoint", model: "llama3.1" },
];

const savedKeysKey = "datasetforge-provider-keys";
const rowsPerPage = 50;
interface PendingFile {
  id: string;
  name: string;
  progress: string;
}

type PipelineJob = PipelineRequest extends infer Request
  ? Request extends { requestId: number }
    ? Omit<Request, "requestId">
    : never
  : never;
type PipelineReply = Extract<PipelineResponse, { type: "result" | "rows" }>;

function makeId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function readSavedKeys(value: string): Partial<Record<ProviderName, string>> {
  try {
    if (!value) return {};
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(([name, key]) =>
        providerChoices.some((choice) => choice.value === name) && typeof key === "string",
      ),
    ) as Partial<Record<ProviderName, string>>;
  } catch {
    return {};
  }
}

function subscribeToSavedKeys(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  window.addEventListener("datasetforge-keys-change", onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener("datasetforge-keys-change", onChange);
  };
}

function getSavedKeysSnapshot(): string {
  return window.localStorage.getItem(savedKeysKey) ?? "";
}

function getServerSavedKeysSnapshot(): string {
  return "";
}

function saveProviderKey(provider: ProviderName, key: string, stored: string): void {
  const keys = readSavedKeys(stored);
  if (key) keys[provider] = key;
  else delete keys[provider];
  window.localStorage.setItem(savedKeysKey, JSON.stringify(keys));
  window.dispatchEvent(new Event("datasetforge-keys-change"));
}

function rowsFromChunks(chunks: TextChunk[]): DatasetRow[] {
  return chunks.map((chunk) => ({
    id: chunk.id,
    source: chunk.sourceName,
    text: chunk.text,
    tokenCount: chunk.tokenCount,
    provenance: chunk.provenance,
    qualityScore: chunk.quality?.score,
    qualityReasons: chunk.quality?.reasons,
  }));
}

function provenanceLabel(row: DatasetRow): string {
  const provenance = row.provenance;
  if (!provenance) return row.source;
  const pages = provenance.pageStart !== undefined
    ? provenance.pageStart === provenance.pageEnd
      ? `p.${provenance.pageStart}`
      : `pp.${provenance.pageStart}-${provenance.pageEnd}`
    : "";
  const method = provenance.extractionMethods.includes("ocr")
    ? `OCR${provenance.ocrConfidence !== undefined ? ` ${provenance.ocrConfidence}%` : ""}`
    : "text";
  return [pages, method].filter(Boolean).join(" · ");
}

function responseError(response: Response, body: unknown): string {
  if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
    return body.error;
  }
  return `Synthesis request failed (${response.status}).`;
}

export default function Home() {
  const [sources, setSources] = useState<SourceFile[]>([]);
  const [chunks, setChunks] = useState<TextChunk[]>([]);
  const [duplicatesRemoved, setDuplicatesRemoved] = useState(0);
  const [quality, setQuality] = useState<QualityReport | null>(null);
  const [piiFindings, setPiiFindings] = useState<PiiFinding[]>([]);
  const [minQuality, setMinQuality] = useState(0);
  const [cleaning, setCleaning] = useState(initialCleaning);
  const [chunking, setChunking] = useState(initialChunking);
  const [format, setFormat] = useState<DatasetFormat>("pretraining");
  const [synthesisMode, setSynthesisMode] = useState<"offline" | "ai">("offline");
  const [rows, setRows] = useState<DatasetRow[]>([]);
  const [search, setSearch] = useState("");
  const [minFilter, setMinFilter] = useState(0);
  const [maxFilter, setMaxFilter] = useState(Number.POSITIVE_INFINITY);
  const [page, setPage] = useState(0);
  const [expandedRow, setExpandedRow] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [dragging, setDragging] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [progress, setProgress] = useState("");
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [synthesizing, setSynthesizing] = useState(false);
  const [synthesisProgress, setSynthesisProgress] = useState(0);
  const [error, setError] = useState("");
  const [exportType, setExportType] = useState<"jsonl" | "json" | "csv">("jsonl");
  const [showAiSettings, setShowAiSettings] = useState(false);
  const [provider, setProvider] = useState<ProviderName>("google");
  const [model, setModel] = useState(providerChoices[0].model);
  const [baseUrl, setBaseUrl] = useState("");
  const [saveKey, setSaveKey] = useState(false);
  const [delayMs, setDelayMs] = useState(2000);
  const inputRef = useRef<HTMLInputElement>(null);
  const workerRef = useRef<Worker | null>(null);
  const workerReadyRef = useRef<Promise<void> | null>(null);
  const spawnWorkerRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingRequests<PipelineReply> | null>(null);
  if (!pendingRef.current) {
    pendingRef.current = new PendingRequests<PipelineReply>(120_000, () => {
      // Worker went silent: terminate and respawn so the next job can run.
      workerRef.current?.terminate();
      workerRef.current = null;
      workerReadyRef.current = null;
      spawnWorkerRef.current?.();
    });
  }
  const requestIdRef = useRef(0);
  const rebuildTimerRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const savedKeysSnapshot = useSyncExternalStore(
    subscribeToSavedKeys,
    getSavedKeysSnapshot,
    getServerSavedKeysSnapshot,
  );
  const savedKeys = useMemo(() => readSavedKeys(savedKeysSnapshot), [savedKeysSnapshot]);
  const [keyDrafts, setKeyDrafts] = useState<Partial<Record<ProviderName, string>>>({});
  const apiKey = keyDrafts[provider] ?? savedKeys[provider] ?? "";

  useEffect(() => {
    const pendingRequests = pendingRef.current!;
    let disposed = false;

    const spawnWorker = () => {
      if (disposed) return;
      let worker: Worker;
      try {
        worker = new Worker(new URL("../workers/pipeline.worker.ts", import.meta.url), {
          type: "module",
        });
      } catch (reason) {
        const message = reason instanceof Error ? reason.message : "Could not start the local processing worker.";
        window.setTimeout(() => setError(message), 0);
        return;
      }
      workerRef.current = worker;
      let readyTimer = 0;
      workerReadyRef.current = new Promise<void>((resolve, reject) => {
        readyTimer = window.setTimeout(() => {
          reject(new Error("The local processing worker did not start within 20s. Reload the page to retry."));
          failWorker(new Error("The local processing worker did not start within 20s. Reload the page to retry."));
        }, 20_000);
        worker.onmessage = (event: MessageEvent<PipelineResponse>) => {
          const response = event.data;
          if (response.type === "ready") {
            window.clearTimeout(readyTimer);
            resolve();
            return;
          }
          if (response.type === "progress") {
            pendingRequests.touch(response.requestId);
            setProgress(response.message);
            return;
          }
          if (response.type === "error") {
            pendingRequests.reject(response.requestId, new Error(response.message));
          } else {
            pendingRequests.resolve(response.requestId, response);
          }
        };
      });
      // Avoid unhandled rejection if no job is waiting when startup fails.
      workerReadyRef.current.catch(() => {});
      const failWorker = (failure: Error) => {
        window.clearTimeout(readyTimer);
        worker.terminate();
        if (workerRef.current === worker) {
          workerRef.current = null;
          workerReadyRef.current = null;
        }
        pendingRequests.rejectAll(failure);
        setError(failure.message);
        setProcessing(false);
        setProgress("");
      };
      worker.onerror = (event) => {
        event.preventDefault();
        const message = event.error instanceof Error ? event.error.message : event.message;
        failWorker(new Error(message || "The local processing worker stopped unexpectedly."));
      };
      worker.onmessageerror = () => {
        failWorker(new Error("Could not read a message from the local processing worker."));
      };
    };

    spawnWorkerRef.current = spawnWorker;
    spawnWorker();
    return () => {
      disposed = true;
      spawnWorkerRef.current = null;
      workerRef.current?.terminate();
      workerRef.current = null;
      workerReadyRef.current = null;
      pendingRequests.rejectAll(new Error("The local processing worker was stopped."));
    };
  }, []);

  const runWorker = useCallback(async (job: PipelineJob): Promise<PipelineReply> => {
    if (!workerRef.current) spawnWorkerRef.current?.();
    if (!workerReadyRef.current) {
      throw new Error("The local processing worker is not available. Reload the page to retry.");
    }
    await workerReadyRef.current;
    const worker = workerRef.current;
    if (!worker) throw new Error("The local processing worker stopped. Please try again.");
    const requestId = ++requestIdRef.current;
    const pendingRequests = pendingRef.current!;
    const reply = pendingRequests.add(requestId);
    try {
      worker.postMessage({ ...job, requestId });
    } catch (reason) {
      pendingRequests.reject(
        requestId,
        reason instanceof Error ? reason : new Error("Could not send work to the local processing worker."),
      );
    }
    return reply;
  }, []);

  const visibleRows = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return rows.filter((row) => {
      const searchable =
        `${row.text ?? ""} ${row.instruction ?? ""} ${row.output ?? ""} ${row.source}`.toLocaleLowerCase();
      return searchable.includes(query) &&
        row.tokenCount >= minFilter &&
        row.tokenCount <= maxFilter &&
        (row.qualityScore === undefined || row.qualityScore >= minQuality);
    });
  }, [rows, search, minFilter, maxFilter, minQuality]);
  const totalPages = Math.ceil(visibleRows.length / rowsPerPage);
  const currentPage = Math.min(page, Math.max(totalPages - 1, 0));
  const pageRows = visibleRows.slice(currentPage * rowsPerPage, (currentPage + 1) * rowsPerPage);
  const tokenTotal = chunks.reduce((total, chunk) => total + chunk.tokenCount, 0);

  const applyPipelineResult = useCallback((result: PipelineResult) => {
    setSources(result.sources);
    setChunks(result.chunks);
    setDuplicatesRemoved(result.duplicatesRemoved);
    setQuality(result.quality);
    setPiiFindings(result.piiFindings);
    setPage(0);
    if (format === "pretraining") {
      setRows(rowsFromChunks(result.chunks));
      return;
    }
    setRows([]);
  }, [format]);

  const refreshOfflineRows = useCallback(async (selectedFormat: Exclude<DatasetFormat, "pretraining">) => {
    const response = await runWorker({ type: "offline-rows", format: selectedFormat });
    if (response.type !== "rows") throw new Error("The processing worker returned no generated rows.");
    setRows(response.rows);
    setPage(0);
  }, [runWorker]);

  const submitPipelineJob = useCallback(async (job: PipelineJob) => {
    setProcessing(true);
    setError("");
    setProgress("Preparing local processing…");
    try {
      const response = await runWorker(job);
    if (response.type !== "result") throw new Error("The processing worker returned an unexpected response.");
      applyPipelineResult(response.result);
      if (response.result.errors.length) setError(response.result.errors.join("\n"));
      if (format !== "pretraining" && synthesisMode === "offline") {
        await refreshOfflineRows(format);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Local processing failed.");
    } finally {
      setProcessing(false);
      setProgress("");
    }
  }, [applyPipelineResult, format, refreshOfflineRows, runWorker, synthesisMode]);

  const scheduleRebuild = (nextCleaning: CleaningConfig, nextChunking: ChunkConfig) => {
    if (rebuildTimerRef.current !== null) window.clearTimeout(rebuildTimerRef.current);
    rebuildTimerRef.current = window.setTimeout(() => {
      rebuildTimerRef.current = null;
      void submitPipelineJob({
        type: "configure",
        cleaning: nextCleaning,
        chunking: nextChunking,
      });
    }, 250);
  };

  const addFiles = async (files: FileList | File[]) => {
    if (processing || synthesizing) return;
    if (rebuildTimerRef.current !== null) window.clearTimeout(rebuildTimerRef.current);
    const selected = Array.from(files);
    const supported = selected.filter((file) => /\.(pdf|epub|md|txt|docx)$/i.test(file.name));
    const hasUnsupportedFiles = supported.length !== selected.length;
    setError(hasUnsupportedFiles
      ? "Unsupported file type. Choose PDF, EPUB, Markdown, text, or Word (.docx) files."
      : "");
    if (!supported.length) {
      if (inputRef.current) inputRef.current.value = "";
      return;
    }

    const pending = supported.map((file) => ({
      id: makeId(),
      name: file.name,
      progress: `Queued · ${file.name}`,
    }));
    setPendingFiles(pending);
    setProcessing(true);
    setProgress(`Starting extraction · ${supported[0].name}`);
    const failures: string[] = [];

    try {
      for (let index = 0; index < supported.length; index += 1) {
        const file = supported[index];
        const pendingFile = pending[index];
        const updateProgress = (message: string) => {
          setProgress(message);
          setPendingFiles((current) => current.map((item) =>
            item.id === pendingFile.id ? { ...item, progress: message } : item,
          ));
        };
        try {
          let response: PipelineReply;
          if (file.name.toLocaleLowerCase().endsWith(".pdf")) {
            updateProgress(`Extracting ${file.name} · opening PDF…`);
            const extracted = await extractPdf(file, updateProgress);
            response = await runWorker({
              type: "add-extracted",
              id: pendingFile.id,
              name: file.name,
              kind: "pdf",
              pages: extracted.pages,
              pageCount: extracted.pageCount,
              pageProvenance: extracted.pageProvenance,
              cleaning,
              chunking,
            });
          } else if (file.name.toLocaleLowerCase().endsWith(".epub")) {
            updateProgress(`Extracting ${file.name} · opening EPUB…`);
            const extracted = await extractEpub(file, (chapter, total) => {
              updateProgress(`Extracting chapter ${chapter} / ${total} · ${file.name}`);
            });
            response = await runWorker({
              type: "add-extracted",
              id: pendingFile.id,
              name: file.name,
              kind: "epub",
              pages: extracted.chapters,
              pageCount: extracted.chapters.length,
              cleaning,
              chunking,
            });
          } else {
            updateProgress(`Extracting ${file.name}`);
            response = await runWorker({
              type: "process-files",
              files: [file],
              cleaning,
              chunking,
            });
          }
          if (response.type !== "result") {
            throw new Error("The processing worker returned an unexpected response.");
          }
          applyPipelineResult(response.result);
          failures.push(...response.result.errors);
        } catch (reason) {
          failures.push(`${file.name}: ${reason instanceof Error ? reason.message : "Extraction failed."}`);
          if (!workerRef.current && index + 1 < supported.length) {
            failures.push("Remaining files were not processed because the local processing worker stopped.");
            break;
          }
        } finally {
          setPendingFiles((current) => current.filter((item) => item.id !== pendingFile.id));
        }
      }
      if (format !== "pretraining" && synthesisMode === "offline") {
        await refreshOfflineRows(format);
      }
      if (failures.length) setError(failures.join("\n"));
    } catch (reason) {
      failures.push(reason instanceof Error ? reason.message : "Could not finish processing the selected files.");
      setError(failures.join("\n"));
    } finally {
      setPendingFiles([]);
      setProcessing(false);
      setProgress("");
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const addPastedNotes = () => {
    const text = pasteText.trim();
    if (!text || processing || synthesizing) return;
    setPasteText("");
    setPasteOpen(false);
    void submitPipelineJob({
      type: "add-text",
      id: makeId(),
      name: `Pasted notes ${sources.length + 1}`,
      text,
      cleaning,
      chunking,
    });
  };

  const addSample = () => {
    if (processing || synthesizing || sources.some((source) => source.name === SAMPLE_NAME)) return;
    void submitPipelineJob({
      type: "add-extracted",
      id: makeId(),
      name: SAMPLE_NAME,
      kind: "pdf",
      pages: SAMPLE_PAGES,
      pageCount: SAMPLE_PAGES.length,
      pageProvenance: SAMPLE_PAGE_PROVENANCE,
      cleaning,
      chunking,
    });
  };

  const removeSource = (sourceId: string) => {
    if (processing || synthesizing) return;
    void submitPipelineJob({
      type: "remove-source",
      sourceId,
      cleaning,
      chunking,
    });
  };

  const updateCleaning = (key: keyof CleaningConfig, value: boolean) => {
    const next = { ...cleaning, [key]: value };
    setCleaning(next);
    if (sources.length) scheduleRebuild(next, chunking);
  };

  const applyPiiDecisions = (rejectedPiiIds: string[]) => {
    const next = { ...cleaning, rejectedPiiIds };
    setCleaning(next);
    if (sources.length) scheduleRebuild(next, chunking);
  };

  const togglePiiFinding = (finding: PiiFinding) => {
    const rejected = new Set(cleaning.rejectedPiiIds ?? []);
    if (finding.accepted) rejected.add(finding.id);
    else rejected.delete(finding.id);
    applyPiiDecisions([...rejected]);
  };

  const bulkPii = (type: PiiType, accept: boolean) => {
    const rejected = new Set(cleaning.rejectedPiiIds ?? []);
    for (const finding of piiFindings.filter((item) => item.type === type)) {
      if (accept) rejected.delete(finding.id);
      else rejected.add(finding.id);
    }
    applyPiiDecisions([...rejected]);
  };

  const updateChunking = (key: keyof ChunkConfig, value: number) => {
    const next = { ...chunking, [key]: value };
    setChunking(next);
    if (sources.length) scheduleRebuild(cleaning, next);
  };

  const changeFormat = async (nextFormat: DatasetFormat) => {
    setFormat(nextFormat);
    setPage(0);
    setExpandedRow(null);
    setError("");
    if (nextFormat === "pretraining") {
      setRows(rowsFromChunks(chunks));
    } else if (synthesisMode === "offline") {
      try {
        await refreshOfflineRows(nextFormat);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : "Could not generate offline rows.");
      }
    } else {
      setRows([]);
    }
  };

  const changeSynthesisMode = async (mode: "offline" | "ai") => {
    setSynthesisMode(mode);
    setRows([]);
    if (mode === "offline" && format !== "pretraining") {
      try {
        await refreshOfflineRows(format);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : "Could not generate offline rows.");
      }
    }
  };

  const wait = (milliseconds: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(resolve, milliseconds);
      signal.addEventListener("abort", () => {
        window.clearTimeout(timer);
        reject(new DOMException("Synthesis cancelled", "AbortError"));
      }, { once: true });
    });

  const synthesize = async () => {
    if (!apiKey.trim()) {
      setError("Add your API key in AI settings before starting synthesis.");
      setShowAiSettings(true);
      return;
    }
    if (!chunks.length) {
      setError("Add a source before starting synthesis.");
      return;
    }
    setSynthesizing(true);
    setSynthesisProgress(0);
    setError("");
    setRows([]);
    const controller = new AbortController();
    abortRef.current = controller;
    const generated: DatasetRow[] = [];
    let failedChunks = 0;
    const batchCount = Math.ceil(chunks.length / 3);
    try {
      for (let offset = 0, batch = 0; offset < chunks.length; offset += 3, batch += 1) {
        if (batch && delayMs) await wait(delayMs, controller.signal);
        let response: Response | undefined;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          response = await fetch("/api/synthesize", {
            method: "POST",
            signal: controller.signal,
            headers: {
              "Content-Type": "application/json",
              "x-provider": provider,
              "x-model": model,
              "x-api-key": apiKey,
              ...(provider === "custom" && baseUrl ? { "x-base-url": baseUrl } : {}),
            },
            body: JSON.stringify({
              format,
              chunks: chunks.slice(offset, offset + 3).map(({ id, sourceName, text }) => ({
                id,
                sourceName,
                text,
              })),
            }),
          });
          if (response.status !== 429 || attempt === 3) break;
          await wait(Math.min(1000 * 2 ** attempt, 8000), controller.signal);
        }
        if (!response?.ok) {
          const body: unknown = await response?.json().catch(() => null);
          throw response ? new Error(responseError(response, body)) : new Error("Synthesis network request failed.");
        }
        const result: unknown = await response.json();
        if (!result || typeof result !== "object" || !("rows" in result) || !Array.isArray(result.rows)) {
          throw new Error("Synthesis returned an invalid response.");
        }
        const batchRows = result.rows.filter((row): row is DatasetRow =>
          Boolean(row && typeof row === "object" && "id" in row && "source" in row),
        );
        if ("failed" in result && typeof result.failed === "number") failedChunks += result.failed;
        generated.push(...batchRows.map((row) => ({
          ...row,
          tokenCount: countTokens(row.text ?? `${row.instruction ?? ""} ${row.output ?? ""}`),
          provenance: chunks.find((chunk) => row.id === chunk.id || row.id.startsWith(`${chunk.id}-`))?.provenance,
        })));
        setRows([...generated]);
        setSynthesisProgress(Math.round(((batch + 1) / batchCount) * 100));
      }
      if (failedChunks) setError(`${failedChunks} chunk(s) could not be synthesized. The other rows were kept.`);
    } catch (reason) {
      if (!(reason instanceof DOMException && reason.name === "AbortError")) {
        setError(reason instanceof Error ? reason.message : "Synthesis failed.");
      }
    } finally {
      setSynthesizing(false);
      abortRef.current = null;
    }
  };

  const updateApiKey = (value: string) => {
    setKeyDrafts((current) => ({ ...current, [provider]: value }));
    if (saveKey) saveProviderKey(provider, value, savedKeysSnapshot);
  };

  const toggleSaveKey = (enabled: boolean) => {
    setSaveKey(enabled);
    saveProviderKey(provider, enabled ? apiKey : "", savedKeysSnapshot);
  };

  const exportRows = () => {
    const content = formatDataset(rows, format, exportType);
    const blob = new Blob([content], {
      type: exportType === "csv" ? "text/csv" : "application/json",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `datasetforge-export.${exportType}`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const toggleRow = (row: DatasetRow) => {
    if (expandedRow === row.id) {
      setExpandedRow(null);
      return;
    }
    setExpandedRow(row.id);
    setEditDraft(format === "pretraining"
      ? row.text ?? ""
      : row.output ?? row.conversations?.find((message) => message.from === "gpt")?.value ?? "");
  };

  const saveRow = (rowId: string) => {
    setRows((current) => current.map((row) => row.id === rowId ? {
      ...row,
      ...(format === "pretraining" ? { text: editDraft } : { output: editDraft }),
      conversations: row.conversations?.map((message) =>
        message.from === "gpt" ? { ...message, value: editDraft } : message,
      ),
      tokenCount: countTokens(format === "pretraining" ? editDraft : `${row.instruction ?? ""} ${editDraft}`),
    } : row));
    setExpandedRow(null);
  };

  const formatLabel = format === "pretraining" ? "Pretraining" : format === "alpaca" ? "Alpaca" : "ShareGPT";
  const empty = sources.length === 0 && pendingFiles.length === 0;

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="DatasetForge home">DatasetForge</a>
        {sources.length > 0 && (
          <div className="status-summary">
            {sources.length} {sources.length === 1 ? "file" : "files"} <span>·</span>
            {chunks.length.toLocaleString()} chunks <span>·</span>
            {tokenTotal.toLocaleString()} tokens
          </div>
        )}
        <div className="export-control">
          <select
            aria-label="Export format"
            value={exportType}
            onChange={(event) => setExportType(event.target.value as "jsonl" | "json" | "csv")}
            disabled={!rows.length}
          >
            <option value="jsonl">.jsonl</option>
            <option value="json">.json</option>
            <option value="csv">.csv</option>
          </select>
          <button className="button button-primary" disabled={!rows.length} onClick={exportRows}>
            Export .{exportType}
          </button>
        </div>
      </header>

      {empty ? (
        <section className="empty-state">
          {error && <div className="error-message" role="alert">{error}<button onClick={() => setError("")} aria-label="Dismiss error">×</button></div>}
          <div
            className={`dropzone${dragging ? " is-dragging" : ""}`}
            onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              void addFiles(event.dataTransfer.files);
            }}
            onClick={() => inputRef.current?.click()}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") inputRef.current?.click();
            }}
            role="button"
            tabIndex={0}
          >
            <input
              ref={inputRef}
              type="file"
              accept=".pdf,.epub,.md,.txt,.docx"
              multiple
              hidden
              onChange={(event) => event.target.files && void addFiles(event.target.files)}
            />
            <strong>Drop PDFs, EPUBs, or notes</strong>
            <span>or <span className="link-text">browse files</span></span>
            <small>PDF · EPUB · Markdown · TXT · DOCX</small>
            <small>Runs locally in your browser · No file size limit</small>
          </div>
          <button className="button button-primary sample-trigger" disabled={processing} onClick={addSample}>
            Try the sample document
          </button>
          <button className="text-link paste-trigger" onClick={() => setPasteOpen((open) => !open)}>
            {pasteOpen ? "Close paste box" : "Paste text instead"}
          </button>
          {pasteOpen && (
            <div className="paste-box">
              <textarea
                autoFocus
                aria-label="Paste text or Markdown"
                placeholder="Paste text or Markdown…"
                value={pasteText}
                onChange={(event) => setPasteText(event.target.value)}
              />
              <button className="button button-primary" disabled={!pasteText.trim() || processing} onClick={addPastedNotes}>
                Add text
              </button>
            </div>
          )}
          {processing && <p className="progress-message" role="status">{progress}</p>}
        </section>
      ) : (
        <div className="workspace">
          <aside className="sidebar">
            <section className="sidebar-section">
              <div className="section-heading"><h2>Sources</h2><span>{sources.length}</span></div>
              <ul className="source-list">
                {pendingFiles.map((file) => (
                  <li className="source-item pending-source" key={file.id}>
                    <div className="source-info">
                      <strong title={file.name}>{file.name}</strong>
                      <small role="status">{file.progress}</small>
                    </div>
                  </li>
                ))}
                {sources.map((source) => (
                  <li className="source-item" key={source.id}>
                    <div className="source-info">
                      <strong title={source.name}>{source.name}</strong>
                      <small>
                        {source.pageCount ? `${source.pageCount.toLocaleString()} ${source.kind === "epub" ? "chapters" : "pages"} · ` : ""}
                        {source.ocrPageCount ? `${source.ocrPageCount} OCR · ` : ""}
                        {source.chunkCount.toLocaleString()} chunks
                      </small>
                      {source.preview && (
                        <details className="source-preview">
                          <summary>Preview extracted text</summary>
                          <strong>Raw</strong>
                          <pre>{source.preview.raw || "(empty)"}</pre>
                          <strong>Cleaned</strong>
                          <pre>{source.preview.cleaned || "(empty after cleaning)"}</pre>
                          {source.preview.truncated && <small>Preview truncated.</small>}
                        </details>
                      )}
                    </div>
                    <button
                      className="remove-button"
                      aria-label={`Remove ${source.name}`}
                      disabled={processing || synthesizing}
                      onClick={() => removeSource(source.id)}
                    >×</button>
                  </li>
                ))}
              </ul>
              <button className="add-files-button" disabled={processing || synthesizing} onClick={() => inputRef.current?.click()}>
                + Add files
              </button>
              <input
                ref={inputRef}
                type="file"
                accept=".pdf,.epub,.md,.txt,.docx"
                multiple
                hidden
                onChange={(event) => event.target.files && void addFiles(event.target.files)}
              />
            </section>

            {quality && (
              <section className="sidebar-section quality-report" aria-label="Quality report">
                <div className="section-heading"><h2>Quality report</h2></div>
                <dl className="quality-grid">
                  <div><dt>Pages extracted</dt><dd>{quality.totals.pagesExtracted.toLocaleString()}</dd></div>
                  <div><dt>Pages OCR&apos;d</dt><dd>{quality.totals.ocrPages.toLocaleString()}</dd></div>
                  <div><dt>Characters in</dt><dd>{quality.totals.charactersIn.toLocaleString()}</dd></div>
                  <div><dt>After cleaning</dt><dd>{quality.totals.charactersCleaned.toLocaleString()}</dd></div>
                  <div><dt>Header/footer lines removed</dt><dd>{quality.totals.headerFooterLinesRemoved.toLocaleString()}</dd></div>
                  <div><dt>PII redactions</dt><dd>{quality.totals.piiRedactions.toLocaleString()} / {quality.totals.piiFound.toLocaleString()} found</dd></div>
                  <div><dt>Mean chunk quality</dt><dd>{quality.totals.meanQualityScore.toFixed(2)}</dd></div>
                  <div><dt>Low-quality chunks (&lt;0.4)</dt><dd>{quality.totals.lowQualityChunks.toLocaleString()}</dd></div>
                  <div><dt>Chunks produced</dt><dd>{quality.totals.chunksProduced.toLocaleString()}</dd></div>
                  <div><dt>Duplicates removed</dt><dd>{quality.totals.duplicatesRemoved.toLocaleString()}</dd></div>
                  <div><dt>Dropped below min tokens</dt><dd>{quality.totals.chunksDroppedBelowMin.toLocaleString()} ({quality.totals.tokensDroppedBelowMin.toLocaleString()} tok)</dd></div>
                </dl>
                <div className="quality-histogram" aria-label="Chunk quality score histogram">
                  {quality.scoreHistogram.map((count, bucket) => (
                    <span
                      key={bucket}
                      title={`Score ${(bucket / 10).toFixed(1)}-${((bucket + 1) / 10).toFixed(1)}: ${count} chunks`}
                      style={{ height: `${Math.max(8, (count / Math.max(1, ...quality.scoreHistogram)) * 100)}%` }}
                    />
                  ))}
                </div>
                {quality.sources.map((source) => (
                  <details className="quality-source" key={source.sourceId}>
                    <summary>{source.sourceName}</summary>
                    <p>
                      {source.pagesExtracted} pages ({source.ocrPages} OCR) · {source.charactersIn.toLocaleString()} → {source.charactersCleaned.toLocaleString()} chars · {source.chunksProduced} chunks · {source.duplicatesRemoved} dupes · {source.chunksDroppedBelowMin} dropped · {source.piiRedactions} PII
                    </p>
                  </details>
                ))}
              </section>
            )}

            <PiiReview
              findings={piiFindings}
              disabled={processing || synthesizing}
              onToggle={togglePiiFinding}
              onBulk={bulkPii}
            />

            <section className="sidebar-section">
              <div className="section-heading"><h2>Output format</h2></div>
              <div className="segmented-control" role="group" aria-label="Output format">
                {([
                  ["pretraining", "Pretraining"],
                  ["alpaca", "Alpaca"],
                  ["sharegpt", "ShareGPT"],
                ] as const).map(([value, label]) => (
                  <button
                    className={format === value ? "selected" : ""}
                    key={value}
                    disabled={processing || synthesizing}
                    onClick={() => void changeFormat(value)}
                  >{label}</button>
                ))}
              </div>
            </section>

            <section className="sidebar-section">
              <div className="section-heading"><h2>Chunking</h2></div>
              <label className="number-field">Target tokens
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={chunking.targetTokens}
                  disabled={processing || synthesizing}
                  onChange={(event) => {
                    const value = Number(event.target.value);
                    if (Number.isFinite(value) && value >= 1) updateChunking("targetTokens", value);
                  }}
                />
              </label>
              <label className="number-field">Overlap
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={chunking.overlapTokens}
                  disabled={processing || synthesizing}
                  onChange={(event) => {
                    const value = Number(event.target.value);
                    if (Number.isFinite(value) && value >= 0) updateChunking("overlapTokens", value);
                  }}
                />
              </label>
            </section>

            <details className="cleaning-details">
              <summary>Cleaning Rules</summary>
              <label><input type="checkbox" checked={cleaning.removeHeaders} disabled={processing || synthesizing} onChange={(event) => updateCleaning("removeHeaders", event.target.checked)} /> Remove headers/footers</label>
              <label><input type="checkbox" checked={cleaning.dehyphenate} disabled={processing || synthesizing} onChange={(event) => updateCleaning("dehyphenate", event.target.checked)} /> De-hyphenate</label>
              <label><input type="checkbox" checked={cleaning.deduplicate} disabled={processing || synthesizing} onChange={(event) => updateCleaning("deduplicate", event.target.checked)} /> Deduplicate</label>
              <label><input type="checkbox" checked={cleaning.scrubPii} disabled={processing || synthesizing} onChange={(event) => updateCleaning("scrubPii", event.target.checked)} /> Scrub PII</label>
              <label><input type="checkbox" checked={cleaning.removeUrls} disabled={processing || synthesizing} onChange={(event) => updateCleaning("removeUrls", event.target.checked)} /> Remove URLs</label>
              <label className="number-field" title="Near-duplicate Jaccard threshold. Lower removes more (eval: 0.5 balances precision/recall on planted clusters; see EVALS.md).">
                Dedup threshold {(cleaning.dedupThreshold ?? 0.5).toFixed(2)}
                <input
                  type="range" min="0.3" max="0.9" step="0.05"
                  value={cleaning.dedupThreshold ?? 0.5}
                  disabled={processing || synthesizing || !cleaning.deduplicate}
                  onChange={(event) => {
                    const next = { ...cleaning, dedupThreshold: Number(event.target.value) };
                    setCleaning(next);
                    if (sources.length) scheduleRebuild(next, chunking);
                  }}
                />
              </label>
              <label className="number-field">Min tokens
                <input type="number" min="0" step="1" value={chunking.minTokens} disabled={processing || synthesizing} onChange={(event) => {
                  const value = Number(event.target.value);
                  if (Number.isFinite(value) && value >= 0) updateChunking("minTokens", value);
                }} />
              </label>
            </details>

            {format !== "pretraining" && (
              <section className="sidebar-section synthesis-section">
                <div className="section-heading"><h2>Synthesis</h2></div>
                <div className="segmented-control synthesis-toggle" role="group" aria-label="Synthesis mode">
                  <button className={synthesisMode === "offline" ? "selected" : ""} disabled={processing || synthesizing} onClick={() => void changeSynthesisMode("offline")}>Offline</button>
                  <button className={synthesisMode === "ai" ? "selected" : ""} disabled={processing || synthesizing} onClick={() => void changeSynthesisMode("ai")}>AI Synthesis</button>
                </div>
                <p className="muted-note">{synthesisMode === "offline" ? "Heading-based · runs locally" : "BYOK / free tier · sends chunks only"}</p>
                {synthesisMode === "ai" && (
                  <div className="ai-actions">
                    <button className="text-link" onClick={() => setShowAiSettings(true)}>API key & model</button>
                    <button className="button button-primary" disabled={synthesizing || processing || !chunks.length} onClick={() => void synthesize()}>
                      {synthesizing ? `Synthesizing ${synthesisProgress}%` : "Generate with AI"}
                    </button>
                    {synthesizing && <button className="text-link" onClick={() => abortRef.current?.abort()}>Cancel</button>}
                  </div>
                )}
              </section>
            )}
          </aside>

          <section className="main-canvas" aria-label="Dataset inspector">
            <div className="inspector-toolbar">
              <div>
                <h1>Dataset</h1>
                <p>{duplicatesRemoved ? `${duplicatesRemoved.toLocaleString()} duplicates removed · ` : ""}{formatLabel}</p>
              </div>
              <div className="filters">
                <label className="search-field">
                  <span className="sr-only">Search rows</span>
                  <input
                    type="search"
                    placeholder="Search content or source…"
                    value={search}
                    onChange={(event) => { setSearch(event.target.value); setPage(0); }}
                  />
                </label>
                <label className="range-field">Tokens ≥
                  <input type="number" min="0" value={minFilter} onChange={(event) => {
                    setMinFilter(Math.max(0, Number(event.target.value) || 0));
                    setPage(0);
                  }} />
                </label>
                <label className="range-field" title="Hide rows whose chunk quality score is below this">
                  Quality ≥
                  <input
                    type="range" min="0" max="0.9" step="0.1" value={minQuality}
                    onChange={(event) => { setMinQuality(Number(event.target.value)); setPage(0); }}
                  />
                  {minQuality.toFixed(1)}
                </label>
                <label className="range-field">≤
                  <input type="number" min="0" placeholder="Any" value={Number.isFinite(maxFilter) ? maxFilter : ""} onChange={(event) => {
                    const value = event.target.value ? Number(event.target.value) : Number.POSITIVE_INFINITY;
                    setMaxFilter(value);
                    setPage(0);
                  }} />
                </label>
              </div>
            </div>

            {processing && <div className="processing-line" role="status">{progress}</div>}
            {error && <div className="error-message" role="alert">{error}<button onClick={() => setError("")} aria-label="Dismiss error">×</button></div>}

            <div className="table-scroll">
              <table className="dataset-table">
                <thead><tr><th>#</th><th>Source</th><th>Origin</th><th>Tokens</th><th>Quality</th><th>Content preview</th><th aria-label="Actions" /></tr></thead>
                <tbody>
                  {pageRows.map((row, index) => {
                    const content = row.text ?? row.output ?? row.instruction ?? "";
                    const rowNumber = currentPage * rowsPerPage + index + 1;
                    const isExpanded = expandedRow === row.id;
                    return (
                      <tr key={row.id} className={isExpanded ? "expanded-row" : ""}>
                        <td className="row-number">{rowNumber.toLocaleString()}</td>
                        <td className="table-source" title={row.source}>{row.source}</td>
                        <td className="table-origin" title={row.provenance ? `${row.source} ${provenanceLabel(row)}` : row.source}>{provenanceLabel(row)}</td>
                        <td className="table-tokens">{row.tokenCount.toLocaleString()}</td>
                        <td
                          className="table-quality"
                          title={row.qualityReasons?.length ? row.qualityReasons.join(", ") : "No quality issues detected"}
                        >
                          {row.qualityScore !== undefined ? row.qualityScore.toFixed(2) : "—"}
                        </td>
                        <td className="table-content">
                          {isExpanded ? (
                            <div className="row-editor">
                              <textarea aria-label={`Edit row ${rowNumber} text`} value={editDraft} onChange={(event) => setEditDraft(event.target.value)} />
                              <div><button className="text-link" onClick={() => setExpandedRow(null)}>Cancel</button><button className="button button-muted" onClick={() => saveRow(row.id)}>Save</button></div>
                            </div>
                          ) : (
                            <button className="content-preview" title="Expand to inspect or edit" onClick={() => toggleRow(row)}>
                              {format !== "pretraining" && row.instruction && <strong>{row.instruction} </strong>}
                              {content}
                            </button>
                          )}
                        </td>
                        <td className="table-actions">
                          <button className="remove-button" aria-label={`Delete row ${rowNumber}`} onClick={() => {
                            setRows((current) => current.filter((item) => item.id !== row.id));
                            if (isExpanded) setExpandedRow(null);
                          }}>×</button>
                        </td>
                      </tr>
                    );
                  })}
                  {!pageRows.length && (
                    <tr><td className="table-empty" colSpan={7}>
                      {rows.length ? "No rows match these filters." : processing ? "Processing sources…" : "No dataset rows yet."}
                    </td></tr>
                  )}
                </tbody>
              </table>
            </div>
            <footer className="pagination">
              <span>
                Showing {visibleRows.length ? (currentPage * rowsPerPage + 1).toLocaleString() : 0}–{Math.min((currentPage + 1) * rowsPerPage, visibleRows.length).toLocaleString()} of {visibleRows.length.toLocaleString()}
              </span>
              <div>
                <button disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Prev</button>
                <button disabled={currentPage + 1 >= totalPages} onClick={() => setPage(currentPage + 1)}>Next</button>
              </div>
            </footer>
          </section>
        </div>
      )}

      {showAiSettings && (
        <div className="modal-backdrop" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setShowAiSettings(false);
        }}>
          <section className="settings-modal" role="dialog" aria-modal="true" aria-labelledby="ai-settings-title">
            <div className="modal-heading"><h2 id="ai-settings-title">AI synthesis settings</h2><button className="remove-button" onClick={() => setShowAiSettings(false)} aria-label="Close settings">×</button></div>
            <label className="modal-field">Provider
              <select value={provider} onChange={(event) => {
                const next = event.target.value as ProviderName;
                setProvider(next);
                setModel(providerChoices.find((choice) => choice.value === next)?.model ?? "");
              }}>{providerChoices.map((choice) => <option value={choice.value} key={choice.value}>{choice.label}</option>)}</select>
            </label>
            <label className="modal-field">Model
              <input value={model} onChange={(event) => setModel(event.target.value)} placeholder="Model identifier" />
            </label>
            <label className="modal-field">API key
              <input type="password" autoComplete="off" value={apiKey} onChange={(event) => updateApiKey(event.target.value)} placeholder="Paste your API key" />
            </label>
            {provider === "custom" && <label className="modal-field">Base URL
              <input type="url" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="http://localhost:11434/v1" />
            </label>}
            <label className="modal-check"><input type="checkbox" checked={saveKey} onChange={(event) => toggleSaveKey(event.target.checked)} /> Save key in this browser</label>
            <label className="modal-field">Delay between requests
              <select value={delayMs} onChange={(event) => setDelayMs(Number(event.target.value))}>
                <option value={0}>No delay (paid key)</option><option value={1000}>1 second</option><option value={2000}>2 seconds (free-tier)</option><option value={4000}>4 seconds</option>
              </select>
            </label>
            <p className="muted-note">Only selected text chunks are sent for synthesis. Files and full books stay in your browser.</p>
            <button className="button button-primary modal-done" onClick={() => setShowAiSettings(false)}>Done</button>
          </section>
        </div>
      )}

      <p className="sr-only" aria-live="polite">
        {processing ? progress : synthesizing ? `Synthesizing ${synthesisProgress}%` : ""}
      </p>
    </main>
  );
}
