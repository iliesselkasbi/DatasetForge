"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { countTokens } from "@/lib/chunking/chunker";
import { buildExportPreview, formatBytes, formatDataset } from "@/lib/export/formatters";
import {
  ALL_FORMATS, FORMAT_META, buildAllFormatsZip, deriveAllFormats,
  emptyRowsByFormat, type RowsByFormat,
} from "@/lib/export/allFormats";
import { extractEpub } from "@/lib/parsers/epub";
import { extractPdf } from "@/lib/parsers/pdf";
import { SAMPLE_NAME, SAMPLE_PAGES, SAMPLE_PAGE_PROVENANCE } from "@/lib/sample";
import { PendingRequests } from "@/lib/worker/pending";
import { WORKER_START_TIMEOUT_MS, retryDelayMs, workerStartError } from "@/lib/worker/startup";
import { PiiReview } from "@/app/components/PiiReview";
import { ExportPreview } from "@/app/components/ExportPreview";
import { splitRows } from "@/lib/export/splits";
import {
  buildDatasetCardFile,
  buildDatasetZip,
  generateDatasetCard,
  type DatasetCardInput,
} from "@/lib/export/card";
import {
  clearSession,
  loadSession,
  saveSession,
  type PersistedSession,
} from "@/lib/storage/db";
import {
  Archive, Check, Database, Download, Eye, FileText, Layers, Moon, RotateCcw,
  ScanText, Search, ShieldCheck, Sparkles, Sun, Trash2, UploadCloud,
} from "lucide-react";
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
type PipelineReply = Extract<PipelineResponse, { type: "result" | "rows" | "snapshot" }>;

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
  const [rowsByFormat, setRowsByFormat] = useState<RowsByFormat>(emptyRowsByFormat);
  const [aiFormats, setAiFormats] = useState<DatasetFormat[]>([]);
  const rows = rowsByFormat[format];
  const setFormatRows = useCallback((target: DatasetFormat, next: DatasetRow[] | ((current: DatasetRow[]) => DatasetRow[])) => {
    setRowsByFormat((current) => ({
      ...current,
      [target]: typeof next === "function" ? (next as (c: DatasetRow[]) => DatasetRow[])(current[target]) : next,
    }));
  }, []);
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
  const [previewOpen, setPreviewOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<"review" | "export" | "settings">("review");
  const [splitEnabled, setSplitEnabled] = useState(false);
  const [splitPercents, setSplitPercents] = useState({ train: 90, validation: 5, test: 5 });
  const [splitSeed, setSplitSeed] = useState(42);
  const [license, setLicense] = useState("");
  const [cardOpen, setCardOpen] = useState(false);
  const [pendingSession, setPendingSession] = useState<PersistedSession | null>(null);
  const [sessionNotice, setSessionNotice] = useState("");
  const lastSavedSignatureRef = useRef("");
  const theme = useSyncExternalStore(
    (onChange) => {
      window.addEventListener("datasetforge-theme-change", onChange);
      return () => window.removeEventListener("datasetforge-theme-change", onChange);
    },
    () => {
      const saved = window.localStorage.getItem("datasetforge-theme");
      return saved === "dark" || saved === "light"
        ? saved
        : window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    },
    () => "light" as const,
  );
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const toggleTheme = () => {
    window.localStorage.setItem("datasetforge-theme", theme === "dark" ? "light" : "dark");
    window.dispatchEvent(new Event("datasetforge-theme-change"));
  };
  const [provider, setProvider] = useState<ProviderName>("google");
  const [model, setModel] = useState(providerChoices[0].model);
  const [baseUrl, setBaseUrl] = useState("");
  const [saveKey, setSaveKey] = useState(false);
  const [delayMs, setDelayMs] = useState(2000);
  const inputRef = useRef<HTMLInputElement>(null);
  const workerRef = useRef<Worker | null>(null);
  const workerReadyRef = useRef<Promise<void> | null>(null);
  const spawnWorkerRef = useRef<(() => void) | null>(null);
  const workerIsReadyRef = useRef(false);
  const [workerFailed, setWorkerFailed] = useState(false);
  const pendingRef = useRef<PendingRequests<PipelineReply> | null>(null);
  if (!pendingRef.current) {
    pendingRef.current = new PendingRequests<PipelineReply>(120_000, () => {
      // Worker went silent: terminate and respawn so the next job can run.
      workerRef.current?.terminate();
      workerRef.current = null;
      workerReadyRef.current = null;
      workerIsReadyRef.current = false;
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
    let retryTimer = 0;

    const spawnWorker = () => {
      if (disposed) return;
      setWorkerFailed(false);
      // One deferred spans all startup attempts: jobs waiting on readiness
      // survive a slow first compile instead of failing with it.
      let resolveReady!: () => void;
      let rejectReady!: (reason: Error) => void;
      workerReadyRef.current = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      workerReadyRef.current.catch(() => {});

      const attempt = (attemptIndex: number) => {
        if (disposed) return;
        let worker: Worker;
        try {
          worker = new Worker(new URL("../workers/pipeline.worker.ts", import.meta.url), {
            type: "module",
          });
        } catch {
          scheduleRetry(attemptIndex);
          return;
        }
        workerRef.current = worker;
        let ready = false;
        const readyTimer = window.setTimeout(() => {
          if (!ready) failAttempt(new Error("worker start timed out"));
        }, WORKER_START_TIMEOUT_MS);

        const failAttempt = (failure: Error) => {
          window.clearTimeout(readyTimer);
          worker.terminate();
          if (workerRef.current === worker) workerRef.current = null;
          if (!ready) {
            // Startup failure: retry quietly; surface only when exhausted.
            scheduleRetry(attemptIndex);
            return;
          }
          // Crash after a successful start.
          workerIsReadyRef.current = false;
          if (workerReadyRef.current) workerReadyRef.current = null;
          pendingRequests.rejectAll(failure);
          setWorkerFailed(true);
          setError(failure.message);
          setProcessing(false);
          setProgress("");
        };

        function scheduleRetry(failedAttempt: number) {
          const delay = retryDelayMs(failedAttempt);
          if (delay === null) {
            const failure = workerStartError();
            workerReadyRef.current = null;
            rejectReady(failure);
            pendingRequests.rejectAll(failure);
            setWorkerFailed(true);
            setError(failure.message);
            setProcessing(false);
            setProgress("");
            return;
          }
          setProgress("Starting local processing…");
          retryTimer = window.setTimeout(() => attempt(failedAttempt + 1), delay);
        }

        worker.onmessage = (event: MessageEvent<PipelineResponse>) => {
          const response = event.data;
          if (response.type === "ready") {
            ready = true;
            workerIsReadyRef.current = true;
            window.clearTimeout(readyTimer);
            // A successful (re)start clears any stale worker error.
            setWorkerFailed(false);
            setError((current) =>
              current.includes("local processing worker") ? "" : current);
            resolveReady();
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
        worker.onerror = (event) => {
          event.preventDefault();
          const message = event.error instanceof Error ? event.error.message : event.message;
          failAttempt(new Error(message || "The local processing worker stopped unexpectedly."));
        };
        worker.onmessageerror = () => {
          failAttempt(new Error("Could not read a message from the local processing worker."));
        };
      };

      attempt(0);
    };

    spawnWorkerRef.current = spawnWorker;
    spawnWorker();
    return () => {
      disposed = true;
      window.clearTimeout(retryTimer);
      spawnWorkerRef.current = null;
      workerRef.current?.terminate();
      workerRef.current = null;
      workerReadyRef.current = null;
      workerIsReadyRef.current = false;
      pendingRequests.rejectAll(new Error("The local processing worker was stopped."));
    };
  }, []);

  const retryWorker = useCallback(() => {
    setError("");
    setWorkerFailed(false);
    workerRef.current?.terminate();
    workerRef.current = null;
    workerIsReadyRef.current = false;
    spawnWorkerRef.current?.();
  }, []);

  const runWorker = useCallback(async (job: PipelineJob): Promise<PipelineReply> => {
    if (!workerRef.current) spawnWorkerRef.current?.();
    if (!workerReadyRef.current) {
      throw workerStartError();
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

  // --- Session persistence (IndexedDB, this browser only) ---
  useEffect(() => {
    let cancelled = false;
    loadSession()
      .then((session) => {
        if (!cancelled && session && session.rawSources.length) {
          setPendingSession(session);
        }
      })
      .catch(() => { /* persistence unavailable: start fresh silently */ });
    return () => { cancelled = true; };
  }, []);

  const sessionSignature = useMemo(() => JSON.stringify({
    sources: sources.map((source) => source.id),
    rows: rows.map((row) => [row.id, row.text?.length ?? 0, row.output?.length ?? 0]),
    format, exportType, cleaning, chunking, synthesisMode,
    splitEnabled, splitPercents, splitSeed,
  }), [sources, rows, format, exportType, cleaning, chunking, synthesisMode,
    splitEnabled, splitPercents, splitSeed]);

  useEffect(() => {
    if (!sources.length || processing || synthesizing || pendingSession) return;
    if (sessionSignature === lastSavedSignatureRef.current) return;
    const timer = window.setTimeout(() => {
      void (async () => {
        // Background autosave must never spawn the worker or surface a
        // startup error; if it is not ready yet, the next change retries.
        if (!workerIsReadyRef.current) return;
        try {
          const response = await runWorker({ type: "snapshot" });
          if (response.type !== "snapshot" || !response.sources.length) return;
          await saveSession({
            rawSources: response.sources,
            rows,
            format,
            exportType,
            cleaning,
            chunking,
            synthesisMode,
            splitConfig: splitEnabled ? {
              train: splitPercents.train / 100,
              validation: splitPercents.validation / 100,
              test: splitPercents.test / 100,
              seed: splitSeed,
              threshold: cleaning.dedupThreshold ?? 0.5,
            } : undefined,
          });
          lastSavedSignatureRef.current = sessionSignature;
        } catch {
          setSessionNotice("Could not save this session in your browser (storage unavailable or full). Work continues, but a refresh will lose it.");
        }
      })();
    }, 900);
    return () => window.clearTimeout(timer);
  }, [sessionSignature, sources.length, processing, synthesizing, pendingSession,
    runWorker, rows, format, exportType, cleaning, chunking, synthesisMode,
    splitEnabled, splitPercents, splitSeed]);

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

  const splits = useMemo(() => {
    if (!splitEnabled || !rows.length) return null;
    try {
      return splitRows(rows, {
        seed: splitSeed,
        ratios: {
          train: splitPercents.train / 100,
          validation: splitPercents.validation / 100,
          test: splitPercents.test / 100,
        },
        threshold: cleaning.dedupThreshold ?? 0.5,
      });
    } catch {
      return null;
    }
  }, [splitEnabled, rows, splitSeed, splitPercents, cleaning.dedupThreshold]);

  const cardInput = useCallback((): DatasetCardInput => ({
    prettyName: "DatasetForge dataset",
    license: license.trim() || undefined,
    format,
    sources: sources.map((source) => ({
      name: source.name,
      kind: source.kind,
      pages: source.pageCount,
      rows: rows.filter((row) => row.source === source.name).length,
      tokens: rows.filter((row) => row.source === source.name)
        .reduce((total, row) => total + row.tokenCount, 0),
    })),
    rowCount: rows.length,
    tokenCount: rows.reduce((total, row) => total + row.tokenCount, 0),
    cleaning,
    pii: quality ? {
      found: quality.totals.piiFound,
      redacted: quality.totals.piiRedactions,
      rejected: quality.totals.piiRejected,
    } : undefined,
    quality: quality ? {
      meanScore: quality.totals.meanQualityScore,
      lowQualityChunks: quality.totals.lowQualityChunks,
      duplicatesRemoved: quality.totals.duplicatesRemoved,
      scoreHistogram: quality.scoreHistogram,
    } : undefined,
    splits: splits ? {
      seed: splits.seed,
      ratios: splits.ratios,
      counts: splits.counts,
      clusterCount: splits.clusterCount,
    } : undefined,
  }), [license, format, sources, rows, cleaning, quality, splits]);

  const applyPipelineResult = useCallback((result: PipelineResult) => {
    setSources(result.sources);
    setChunks(result.chunks);
    setDuplicatesRemoved(result.duplicatesRemoved);
    setQuality(result.quality);
    setPiiFindings(result.piiFindings);
    setPage(0);
    // One upload → all formats derived at once from the same chunks.
    // Cleaning/PII/chunking rebuilds regenerate every format (edits reset).
    setRowsByFormat(deriveAllFormats(result.chunks));
    setAiFormats([]);
  }, []);

  const submitPipelineJob = useCallback(async (job: PipelineJob) => {
    setProcessing(true);
    setError("");
    setProgress("Preparing local processing…");
    try {
      const response = await runWorker(job);
    if (response.type !== "result") throw new Error("The processing worker returned an unexpected response.");
      applyPipelineResult(response.result);
      if (response.result.errors.length) setError(response.result.errors.join("\n"));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Local processing failed.");
    } finally {
      setProcessing(false);
      setProgress("");
    }
  }, [applyPipelineResult, runWorker]);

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

  const changeFormat = (nextFormat: DatasetFormat) => {
    // Instant: every format was derived from the same chunks at upload
    // time. No re-upload, no re-extraction, no worker round-trip.
    setFormat(nextFormat);
    setPage(0);
    setExpandedRow(null);
    setError("");
  };

  const changeSynthesisMode = (mode: "offline" | "ai") => {
    setSynthesisMode(mode);
    if (mode === "offline" && aiFormats.length) {
      // Back to offline: regenerate instruction formats from chunks,
      // discarding AI rows. Pretraining is untouched.
      const derived = deriveAllFormats(chunks);
      setRowsByFormat((current) => ({ ...current, alpaca: derived.alpaca, sharegpt: derived.sharegpt }));
      setAiFormats([]);
    }
    // Switching to AI keeps current rows until "Generate with AI" is
    // pressed for the selected format only — never triple API calls.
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
    setFormatRows(format, []);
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
        setFormatRows(format, [...generated]);
        setSynthesisProgress(Math.round(((batch + 1) / batchCount) * 100));
      }
      setAiFormats((current) => current.includes(format) ? current : [...current, format]);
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

  const downloadBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  };

  const downloadSplitZip = async () => {
    if (!splits) return;
    try {
      const blob = await buildDatasetZip({ format, splits, card: cardInput() });
      downloadBlob(blob, "datasetforge-dataset.zip");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not build the dataset zip.");
    }
  };

  const downloadAllFormats = async () => {
    try {
      const blob = await buildAllFormatsZip({
        rowsByFormat,
        extension: exportType,
        splits: splitEnabled ? {
          seed: splitSeed,
          ratios: {
            train: splitPercents.train / 100,
            validation: splitPercents.validation / 100,
            test: splitPercents.test / 100,
          },
          threshold: cleaning.dedupThreshold ?? 0.5,
        } : undefined,
      });
      downloadBlob(blob, "datasetforge-all-formats.zip");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not build the all-formats zip.");
    }
  };

  const downloadCard = () => {
    const file = buildDatasetCardFile(cardInput());
    downloadBlob(new Blob([file.content], { type: file.mimeType }), file.filename);
  };

  const resumeSession = async () => {
    const session = pendingSession;
    if (!session) return;
    setPendingSession(null);
    setProcessing(true);
    setProgress("Restoring saved session…");
    setError("");
    try {
      setCleaning(session.cleaning);
      setChunking(session.chunking);
      setFormat(session.format);
      setExportType(session.exportType);
      setSynthesisMode(session.synthesisMode);
      if (session.splitConfig) {
        setSplitEnabled(true);
        setSplitSeed(session.splitConfig.seed);
        setSplitPercents({
          train: Math.round(session.splitConfig.train * 100),
          validation: Math.round(session.splitConfig.validation * 100),
          test: Math.round(session.splitConfig.test * 100),
        });
      }
      const response = await runWorker({
        type: "restore",
        sources: session.rawSources,
        cleaning: session.cleaning,
        chunking: session.chunking,
      });
      if (response.type !== "result") throw new Error("The processing worker returned an unexpected response.");
      applyPipelineResult(response.result);
      // Restore exact rows (edits / synthesized rows) over the rebuild.
      if (session.rows.length) setFormatRows(session.format, session.rows);
      lastSavedSignatureRef.current = "";
      setSessionNotice("Saved session restored from this browser.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not restore the saved session.");
    } finally {
      setProcessing(false);
      setProgress("");
    }
  };

  const discardSession = async () => {
    setPendingSession(null);
    try { await clearSession(); } catch { /* already unavailable */ }
    setSessionNotice("Saved session cleared. Nothing was stored on a server.");
  };

  const clearSavedData = async () => {
    // Prevent the autosave effect from immediately re-saving this state;
    // the next real change will save again.
    lastSavedSignatureRef.current = sessionSignature;
    try {
      await clearSession();
      setSessionNotice("Saved data cleared from this browser. Your current workspace stays open; new changes will save again.");
    } catch {
      setSessionNotice("Could not clear saved data (browser storage unavailable).");
    }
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
    setFormatRows(format, (current) => current.map((row) => row.id === rowId ? {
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

  const currentStep = empty ? 1 : rows.length ? 3 : 2;
  const steps = ["Add documents", "Review quality & PII", "Export dataset"];

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="DatasetForge home">
          <span className="brand-mark"><Layers size={17} strokeWidth={2.4} /></span>
          <span>DatasetForge<small>Local-first dataset builder</small></span>
        </a>
        <span className="privacy-pill"><ShieldCheck size={14} /> Documents never leave your browser</span>
        <div className="topbar-spacer" />
        {sources.length > 0 && (
          <div className="status-summary">
            {sources.length} {sources.length === 1 ? "file" : "files"} <span>·</span>
            {chunks.length.toLocaleString()} chunks <span>·</span>
            {tokenTotal.toLocaleString()} tokens
          </div>
        )}
        <button
          className="icon-button"
          onClick={toggleTheme}
          aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          title={theme === "dark" ? "Light mode" : "Dark mode"}
        >
          {theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}
        </button>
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
          <button className="button preview-trigger" disabled={!rows.length} onClick={() => setPreviewOpen(true)}>
            <Eye size={15} /> <span>Preview output</span>
          </button>
          <button className="button button-primary" disabled={!rows.length} onClick={exportRows}>
            <Download size={15} /> Export .{exportType}
          </button>
        </div>
      </header>

      {pendingSession && (
        <div className="resume-banner" role="status">
          <RotateCcw size={17} aria-hidden="true" />
          <span>
            <strong>Saved session found.</strong>{" "}
            {pendingSession.rawSources.length} {pendingSession.rawSources.length === 1 ? "file" : "files"} ·{" "}
            {pendingSession.rows.length.toLocaleString()} rows · saved{" "}
            {new Date(pendingSession.savedAt).toLocaleString()} in this browser only.
          </span>
          <span className="spacer" />
          <button className="button button-primary" disabled={processing} onClick={() => void resumeSession()}>
            Resume previous session
          </button>
          <button className="button" disabled={processing} onClick={() => void discardSession()}>
            Start fresh
          </button>
        </div>
      )}
      {sessionNotice && !pendingSession && (
        <div className="resume-banner" role="status">
          <span>{sessionNotice}</span>
          <span className="spacer" />
          <button className="text-link" onClick={() => setSessionNotice("")}>Dismiss</button>
        </div>
      )}

      {!empty && (
        <nav className="stepper" aria-label="Progress">
          {steps.map((label, index) => (
            <span key={label} style={{ display: "contents" }}>
              {index > 0 && <span className="step-line" aria-hidden="true" />}
              <span className={`step${index + 1 < currentStep ? " is-done" : index + 1 === currentStep ? " is-current" : ""}`}>
                <span className="step-dot">{index + 1 < currentStep ? <Check size={13} strokeWidth={3} /> : index + 1}</span>
                {label}
              </span>
            </span>
          ))}
        </nav>
      )}

      {empty ? (
        <section className="landing">
          <span className="privacy-pill"><ShieldCheck size={14} /> 100% local · no uploads · no account</span>
          <h1>Turn sensitive documents into <em>training data you can trust</em></h1>
          <p className="landing-sub">
            Drop in PDFs, books, or notes. DatasetForge extracts, OCRs, cleans,
            deduplicates, and scrubs PII — entirely in your browser — then shows
            you exactly where every row came from.
          </p>
          {error && <div className="error-message" role="alert">{error}{workerFailed && <button className="button" onClick={retryWorker}>Retry worker</button>}<button onClick={() => setError("")} aria-label="Dismiss error">×</button></div>}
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
            aria-label="Drop documents here or browse files"
          >
            <input
              ref={inputRef}
              type="file"
              accept=".pdf,.epub,.md,.txt,.docx"
              multiple
              hidden
              onChange={(event) => event.target.files && void addFiles(event.target.files)}
            />
            <span className="dropzone-icon"><UploadCloud size={27} /></span>
            <strong>Drop your documents here</strong>
            <span>or <span className="link-text">browse files</span> — scanned PDFs get OCR automatically</span>
            <span className="format-chips" aria-hidden="true">
              <span>PDF</span><span>EPUB</span><span>DOCX</span><span>Markdown</span><span>TXT</span>
            </span>
          </div>
          <div className="landing-actions">
            <button className="button button-primary button-lg" disabled={processing} onClick={addSample}>
              <Sparkles size={17} /> Try the sample document
            </button>
            <button className="button button-lg" onClick={() => setPasteOpen((open) => !open)}>
              {pasteOpen ? "Close paste box" : "Paste text instead"}
            </button>
          </div>
          <p className="landing-note">Free, runs offline after first load, works on books and case files alike.</p>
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

          <div className="eval-strip" aria-label="Measured quality">
            <div className="eval-stat"><strong>1.00 F1</strong><span>PII detection on a 320-span labeled corpus with hard negatives</span></div>
            <div className="eval-stat"><strong>95%</strong><span>OCR confidence on scanned pages, with per-chunk provenance</span></div>
            <div className="eval-stat"><strong>0.70 F1</strong><span>Near-duplicate detection (MinHash + LSH) on planted clusters</span></div>
            <div className="eval-stat"><strong>0 uploads</strong><span>Extraction, cleaning, and chunking all run in a Web Worker</span></div>
          </div>
          <p className="eval-caption">Synthetic-corpus numbers with stated limits — reproduce with <code>npm run eval</code>. See EVALS.md.</p>

          <div className="how-it-works">
            <div className="how-card">
              <span className="how-icon"><FileText size={18} /></span>
              <h3>1 · Add documents</h3>
              <p>PDFs (including scanned, via OCR), EPUBs, Word docs, Markdown, or pasted notes.</p>
            </div>
            <div className="how-card">
              <span className="how-icon"><ScanText size={18} /></span>
              <h3>2 · Review the proof</h3>
              <p>Quality report, per-chunk scores, page provenance, and a PII review you approve line by line.</p>
            </div>
            <div className="how-card">
              <span className="how-icon"><Database size={18} /></span>
              <h3>3 · Export anywhere</h3>
              <p>Pretraining, Alpaca, or ShareGPT rows as JSONL, JSON, or CSV — metadata included.</p>
            </div>
          </div>
        </section>
      ) : (
        <div className="workspace">
          <section className="main-canvas" aria-label="Dataset inspector">
            <section className="sources-bar" aria-label="Sources">
              <div className="sources-label"><h2>Sources</h2><span>{sources.length}</span></div>
              <ul className="source-list">
                {pendingFiles.map((file) => (
                  <li className="source-item" key={file.id}>
                    <span className="source-icon"><FileText size={16} /></span>
                    <div className="source-info">
                      <strong title={file.name}>{file.name}</strong>
                      <small role="status">{file.progress}</small>
                    </div>
                  </li>
                ))}
                {sources.map((source) => (
                  <li className="source-item" key={source.id}>
                    <span className="source-icon"><FileText size={16} /></span>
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
                + Add more documents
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
              <div className="stat-strip" aria-label="Quality summary">
                <span><strong>{quality.totals.meanQualityScore.toFixed(2)}</strong> mean quality</span>
                <span><strong>{quality.totals.chunksProduced.toLocaleString()}</strong> chunks</span>
                <span><strong>{quality.totals.pagesExtracted.toLocaleString()}</strong> pages{quality.totals.ocrPages ? ` (${quality.totals.ocrPages} OCR)` : ""}</span>
                <span><strong>{quality.totals.piiRedactions.toLocaleString()}/{quality.totals.piiFound.toLocaleString()}</strong> PII redacted</span>
                <span><strong>{quality.totals.duplicatesRemoved.toLocaleString()}</strong> dupes removed</span>
                <button className="text-link" onClick={() => setInspectorTab("review")}>Quality details</button>
              </div>
            )}

            <div className="canvas-card">
              <div className="inspector-toolbar">
                <div>
                  <h1>Dataset</h1>
                  <p>{visibleRows.length.toLocaleString()} of {rows.length.toLocaleString()} rows · {formatLabel}{duplicatesRemoved ? ` · ${duplicatesRemoved.toLocaleString()} duplicates removed` : ""}</p>
                </div>
                <div className="filters">
                  <label className="search-field">
                    <Search size={15} aria-hidden="true" />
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
                  <label className="range-field">≤
                    <input type="number" min="0" placeholder="Any" value={Number.isFinite(maxFilter) ? maxFilter : ""} onChange={(event) => {
                      const value = event.target.value ? Number(event.target.value) : Number.POSITIVE_INFINITY;
                      setMaxFilter(value);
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
                </div>
              </div>

              {processing && <div className="processing-line" role="status"><span className="spinner" aria-hidden="true" />{progress}</div>}
              {error && <div className="error-message" role="alert">{error}{workerFailed && <button className="button" onClick={retryWorker}>Retry worker</button>}<button onClick={() => setError("")} aria-label="Dismiss error">×</button></div>}

              <div className="table-scroll">
                <table className="dataset-table">
                  <thead><tr><th>#</th><th>Source</th><th>Origin</th><th>Tokens</th><th>Quality</th><th>Content preview</th><th aria-label="Actions" /></tr></thead>
                  <tbody>
                    {pageRows.map((row, index) => {
                      const content = row.text ?? row.output ?? row.instruction ?? "";
                      const rowNumber = currentPage * rowsPerPage + index + 1;
                      const isExpanded = expandedRow === row.id;
                      const qualityClass = row.qualityScore === undefined ? "" : row.qualityScore >= 0.7 ? " is-good" : row.qualityScore >= 0.4 ? " is-mid" : " is-low";
                      return (
                        <tr key={row.id} className={isExpanded ? "expanded-row" : ""}>
                          <td className="row-number">{rowNumber.toLocaleString()}</td>
                          <td className="table-source" title={row.source}>{row.source}</td>
                          <td><span className="origin-pill" title={row.provenance ? `${row.source} ${provenanceLabel(row)}` : row.source}>{provenanceLabel(row)}</span></td>
                          <td className="table-tokens">{row.tokenCount.toLocaleString()}</td>
                          <td>
                            <span
                              className={`quality-badge${qualityClass}`}
                              title={row.qualityReasons?.length ? row.qualityReasons.join(", ") : "No quality issues detected"}
                            >
                              {row.qualityScore !== undefined ? row.qualityScore.toFixed(2) : "—"}
                            </span>
                          </td>
                          <td className="table-content">
                            {isExpanded ? (
                              <div className="row-editor">
                                <textarea aria-label={`Edit row ${rowNumber} text`} value={editDraft} onChange={(event) => setEditDraft(event.target.value)} />
                                <div><button className="text-link" onClick={() => setExpandedRow(null)}>Cancel</button><button className="button" onClick={() => saveRow(row.id)}>Save</button></div>
                              </div>
                            ) : (
                              <>
                                <button className="content-preview" title="Expand to inspect or edit" onClick={() => toggleRow(row)}>
                                  {format !== "pretraining" && row.instruction && <strong>{row.instruction} </strong>}
                                  {content}
                                </button>
                                <span className="expand-hint">Click to inspect / edit</span>
                              </>
                            )}
                          </td>
                          <td className="table-actions">
                            <button className="remove-button" aria-label={`Delete row ${rowNumber}`} onClick={() => {
                              setFormatRows(format, (current) => current.filter((item) => item.id !== row.id));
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
            </div>
          </section>
          <aside className="inspector" aria-label="Review, export and settings">
            <div className="inspector-tabs" role="tablist" aria-label="Inspector">
              {([
                ["review", "Review"],
                ["export", "Export"],
                ["settings", "Settings"],
              ] as const).map(([value, label]) => (
                <button
                  key={value}
                  role="tab"
                  aria-selected={inspectorTab === value}
                  className={inspectorTab === value ? "selected" : ""}
                  onClick={() => setInspectorTab(value)}
                >
                  {label}
                  {value === "review" && piiFindings.length > 0 && (
                    <span className="tab-badge">{piiFindings.length}</span>
                  )}
                </button>
              ))}
            </div>
            {inspectorTab === "review" && (
              <div className="tab-panel" role="tabpanel" aria-label="Review">
            {quality && (
              <section className="card quality-report" aria-label="Quality report">
                <div className="section-heading"><h2>Quality report</h2></div>
                <dl className="stat-grid">
                  <div className="stat-tile"><dt>Mean chunk quality</dt><dd>{quality.totals.meanQualityScore.toFixed(2)}</dd></div>
                  <div className="stat-tile"><dt>Chunks produced</dt><dd>{quality.totals.chunksProduced.toLocaleString()}</dd></div>
                  <div className="stat-tile"><dt>Pages extracted</dt><dd>{quality.totals.pagesExtracted.toLocaleString()} <small>({quality.totals.ocrPages.toLocaleString()} OCR)</small></dd></div>
                  <div className="stat-tile"><dt>PII redacted</dt><dd>{quality.totals.piiRedactions.toLocaleString()} <small>/ {quality.totals.piiFound.toLocaleString()} found</small></dd></div>
                  <div className="stat-tile"><dt>Characters kept</dt><dd>{quality.totals.charactersIn ? Math.round((quality.totals.charactersCleaned / quality.totals.charactersIn) * 100) : 100}% <small>{quality.totals.charactersIn.toLocaleString()} → {quality.totals.charactersCleaned.toLocaleString()}</small></dd></div>
                  <div className="stat-tile"><dt>Duplicates removed</dt><dd>{quality.totals.duplicatesRemoved.toLocaleString()}</dd></div>
                  <div className="stat-tile"><dt>Header/footer lines</dt><dd>{quality.totals.headerFooterLinesRemoved.toLocaleString()} <small>removed</small></dd></div>
                  <div className="stat-tile"><dt>Low-quality / dropped</dt><dd>{quality.totals.lowQualityChunks.toLocaleString()} <small>/ {quality.totals.chunksDroppedBelowMin.toLocaleString()} below min</small></dd></div>
                </dl>
                <div className="histogram-wrap">
                  <span>Chunk quality distribution</span>
                  <div className="quality-histogram" role="img" aria-label={`Quality score histogram: ${quality.scoreHistogram.join(", ")} chunks per decile`}>
                    {quality.scoreHistogram.map((count, bucket) => (
                      <span
                        key={bucket}
                        title={`Score ${(bucket / 10).toFixed(1)}–${((bucket + 1) / 10).toFixed(1)}: ${count} chunks`}
                        style={{ height: `${Math.max(7, (count / Math.max(1, ...quality.scoreHistogram)) * 100)}%` }}
                      />
                    ))}
                  </div>
                  <div className="histogram-axis"><span>0.0</span><span>0.5</span><span>1.0</span></div>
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

              </div>
            )}
            {inspectorTab === "export" && (
              <div className="tab-panel" role="tabpanel" aria-label="Export">
            <section className="card">
              <div className="section-heading"><h2>Output formats</h2></div>
              <p className="saved-data-note">
                All three formats are generated from your one upload — pick
                any of them, switching is instant. Edits apply to the
                selected format only.
              </p>
              <div className="format-cards" role="group" aria-label="Output format">
                {ALL_FORMATS.map((value) => {
                  const formatRows = rowsByFormat[value];
                  const size = buildExportPreview(formatRows, value, exportType, 0);
                  return (
                    <button
                      key={value}
                      className={`format-card${format === value ? " selected" : ""}`}
                      aria-pressed={format === value}
                      disabled={processing || synthesizing}
                      onClick={() => changeFormat(value)}
                    >
                      <span className="format-card-head">
                        <strong>{FORMAT_META[value].label}</strong>
                        {aiFormats.includes(value) && <span className="format-ai-badge">AI</span>}
                        {format === value && <Check size={14} aria-hidden="true" />}
                      </span>
                      <span className="format-card-blurb">{FORMAT_META[value].blurb}</span>
                      <span className="format-card-meta">
                        {formatRows.length.toLocaleString()} rows · {size.sizeIsEstimate ? "~" : ""}{formatBytes(size.estimatedBytes)} .{exportType}
                      </span>
                    </button>
                  );
                })}
              </div>
              <button className="button preview-card-button" disabled={!rows.length} onClick={() => setPreviewOpen(true)}>
                <Eye size={15} /> Preview {formatLabel} before downloading
              </button>
              <button
                className="button button-primary preview-card-button"
                disabled={!ALL_FORMATS.some((value) => rowsByFormat[value].length)}
                onClick={() => void downloadAllFormats()}
              >
                <Archive size={15} /> Download all formats (.zip{splitEnabled ? ", with splits" : ""})
              </button>
            </section>

            <section className="card" aria-label="Train validation test splits">
              <div className="section-heading"><h2>Splits & dataset card</h2></div>
              <label className="check-row">
                <input type="checkbox" checked={splitEnabled} disabled={!rows.length}
                  onChange={(event) => setSplitEnabled(event.target.checked)} />
                Split into train / validation / test
              </label>
              <p className="saved-data-note">
                Seeded and reproducible. Near-duplicate clusters never straddle
                splits, so near-copies can&apos;t leak from train into test and
                inflate your eval.
              </p>
              {splitEnabled && (
                <>
                  <div className="split-ratios">
                    {(["train", "validation", "test"] as const).map((name) => (
                      <label className="number-field" key={name}>
                        {name === "validation" ? "Val" : name[0].toUpperCase() + name.slice(1)} %
                        <input type="number" min="0" max="100" step="1"
                          aria-label={`${name} percent`}
                          value={splitPercents[name]}
                          onChange={(event) => {
                            const value = Math.min(100, Math.max(0, Number(event.target.value) || 0));
                            setSplitPercents((current) => ({ ...current, [name]: value }));
                          }} />
                      </label>
                    ))}
                  </div>
                  <label className="number-field">Seed
                    <input type="number" step="1" value={splitSeed}
                      onChange={(event) => setSplitSeed(Math.trunc(Number(event.target.value) || 0))} />
                  </label>
                  {splits ? (
                    <>
                      <div className="split-counts" aria-label="Split row counts">
                        {(["train", "validation", "test"] as const).map((name) => (
                          <div className="split-count" key={name}>
                            <strong>{splits.counts[name].toLocaleString()}</strong>
                            <span>{name}</span>
                          </div>
                        ))}
                      </div>
                      <p className="saved-data-note">
                        {splits.clusterCount.toLocaleString()} near-duplicate clusters kept intact · seed {splits.seed}
                      </p>
                      {splits.warnings.map((warning) => (
                        <p className="split-warning" key={warning} role="status">{warning}</p>
                      ))}
                    </>
                  ) : (
                    <p className="split-warning" role="status">Ratios must sum to more than 0.</p>
                  )}
                  <label className="number-field">Dataset license (required for the card)
                    <input type="text" placeholder="e.g. cc-by-4.0, mit, other"
                      value={license} onChange={(event) => setLicense(event.target.value)} />
                  </label>
                  <button className="button preview-card-button" disabled={!splits} onClick={() => setCardOpen(true)}>
                    <Eye size={15} /> Preview dataset card
                  </button>
                  <button className="button button-primary preview-card-button" disabled={!splits}
                    onClick={() => void downloadSplitZip()}>
                    <Archive size={15} /> Download HF zip (splits + card)
                  </button>
                  <button className="button preview-card-button" disabled={!rows.length} onClick={downloadCard}>
                    <Download size={15} /> Download card only (.md)
                  </button>
                </>
              )}
            </section>

              </div>
            )}
            {inspectorTab === "settings" && (
              <div className="tab-panel" role="tabpanel" aria-label="Settings">
            <section className="card">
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

            <details className="card cleaning-details">
              <summary>Cleaning rules</summary>
              <div className="cleaning-body">
                <label className="check-row"><input type="checkbox" checked={cleaning.removeHeaders} disabled={processing || synthesizing} onChange={(event) => updateCleaning("removeHeaders", event.target.checked)} /> Remove headers/footers</label>
                <label className="check-row"><input type="checkbox" checked={cleaning.dehyphenate} disabled={processing || synthesizing} onChange={(event) => updateCleaning("dehyphenate", event.target.checked)} /> De-hyphenate</label>
                <label className="check-row"><input type="checkbox" checked={cleaning.deduplicate} disabled={processing || synthesizing} onChange={(event) => updateCleaning("deduplicate", event.target.checked)} /> Deduplicate</label>
                <label className="check-row"><input type="checkbox" checked={cleaning.scrubPii} disabled={processing || synthesizing} onChange={(event) => updateCleaning("scrubPii", event.target.checked)} /> Scrub PII</label>
                <label className="check-row"><input type="checkbox" checked={cleaning.removeUrls} disabled={processing || synthesizing} onChange={(event) => updateCleaning("removeUrls", event.target.checked)} /> Remove URLs</label>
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
              </div>
            </details>

            {format !== "pretraining" && (
              <section className="card synthesis-section">
                <div className="section-heading"><h2>Synthesis</h2></div>
                <div className="segmented-control synthesis-toggle" role="group" aria-label="Synthesis mode">
                  <button className={synthesisMode === "offline" ? "selected" : ""} disabled={processing || synthesizing} onClick={() => changeSynthesisMode("offline")}>Offline</button>
                  <button className={synthesisMode === "ai" ? "selected" : ""} disabled={processing || synthesizing} onClick={() => changeSynthesisMode("ai")}>AI Synthesis</button>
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
            <section className="saved-compact" aria-label="Saved session">
              
              <p className="saved-data-note">
                Your workspace auto-saves to this browser&apos;s IndexedDB so a
                refresh doesn&apos;t lose it. Nothing is stored on a server.
              </p>
              <button className="button preview-card-button danger-link" onClick={() => void clearSavedData()}>
                <Trash2 size={15} /> Clear saved data
              </button>
            </section>

              </div>
            )}
          </aside>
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

      {cardOpen && (
        <div className="modal-backdrop preview-backdrop" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setCardOpen(false);
        }}>
          <section className="preview-modal" role="dialog" aria-modal="true" aria-label="Dataset card preview">
            <div className="modal-heading">
              <h2><FileText size={17} aria-hidden="true" /> Dataset card (README.md)</h2>
              <button className="icon-button" onClick={() => setCardOpen(false)} aria-label="Close dataset card preview">×</button>
            </div>
            <p className="preview-meta">
              <span className="preview-filename">README.md</span>
              <span>Ships inside the HF zip; fill in the license before publishing.</span>
            </p>
            <pre className="card-preview-code" tabIndex={0}>{generateDatasetCard(cardInput())}</pre>
            <div className="preview-actions">
              <button className="button" onClick={() => setCardOpen(false)}>Keep editing</button>
              <button className="button" onClick={downloadCard}><Download size={15} /> Download card</button>
              <button className="button button-primary" disabled={!splits} onClick={() => void downloadSplitZip()}>
                <Archive size={15} /> Download HF zip
              </button>
            </div>
          </section>
        </div>
      )}

      <ExportPreview
        open={previewOpen}
        rows={rows}
        splits={splits ? { train: splits.train, validation: splits.validation, test: splits.test } : null}
        format={format}
        formatLabel={formatLabel}
        extension={exportType}
        onClose={() => setPreviewOpen(false)}
        onExport={exportRows}
        onFormatChange={changeFormat}
        onExtensionChange={setExportType}
      />

      <p className="sr-only" aria-live="polite">
        {processing ? progress : synthesizing ? `Synthesizing ${synthesisProgress}%` : ""}
      </p>
    </main>
  );
}
