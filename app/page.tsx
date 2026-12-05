"use client";

import {
  ArrowDownToLine,
  ArrowUpFromLine,
  BookOpen,
  Check,
  ChevronDown,
  CircleHelp,
  Clipboard,
  FileJson2,
  FileText,
  Gauge,
  KeyRound,
  Layers3,
  LoaderCircle,
  LockKeyhole,
  Plus,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  WandSparkles,
  X,
} from "lucide-react";
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cleanText } from "@/lib/cleaning/cleaner";
import { removeDuplicateChunks } from "@/lib/cleaning/dedup";
import { countTokens, createChunks } from "@/lib/chunking/chunker";
import { formatDataset } from "@/lib/export/formatters";
import { extractNotes } from "@/lib/parsers/notes";
import { extractPdf } from "@/lib/parsers/pdf";
import { makeOfflineRows } from "@/lib/synthesizers/heuristic";
import type {
  CleaningConfig,
  ChunkConfig,
  DatasetFormat,
  DatasetRow,
  ProviderName,
  SourceFile,
} from "@/lib/types";

const initialCleaning: CleaningConfig = {
  removeHeaders: true,
  removeUrls: false,
  scrubPii: false,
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
const SAVED_KEYS_KEY = "datasetforge-provider-keys";

function subscribeToSavedKeys(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  window.addEventListener("datasetforge-keys-change", onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener("datasetforge-keys-change", onChange);
  };
}

function getSavedKeysSnapshot(): string {
  return window.localStorage.getItem(SAVED_KEYS_KEY) ?? "";
}

function getServerSavedKeysSnapshot(): string {
  return "";
}

function readSavedKeys(value: string): Partial<Record<ProviderName, string>> {
  try {
    if (!value) return {};
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const entries = Object.entries(parsed).filter(([key, item]) =>
      providerChoices.some((choice) => choice.value === key) && typeof item === "string",
    );
    return Object.fromEntries(entries) as Partial<Record<ProviderName, string>>;
  } catch {
    return {};
  }
}

function writeSavedKey(provider: ProviderName, key: string): void {
  const keys = readSavedKeys(getSavedKeysSnapshot());
  if (key) keys[provider] = key;
  else delete keys[provider];
  window.localStorage.setItem(SAVED_KEYS_KEY, JSON.stringify(keys));
  window.dispatchEvent(new Event("datasetforge-keys-change"));
}

function makeId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      window.clearTimeout(timer);
      reject(new DOMException("Synthesis cancelled", "AbortError"));
    }, { once: true });
  });
}

export default function Home() {
  const [sources, setSources] = useState<SourceFile[]>([]);
  const [cleaning, setCleaning] = useState(initialCleaning);
  const [chunkConfig, setChunkConfig] = useState(initialChunking);
  const [format, setFormat] = useState<DatasetFormat>("pretraining");
  const [rows, setRows] = useState<DatasetRow[]>([]);
  const [search, setSearch] = useState("");
  const [minFilter, setMinFilter] = useState(0);
  const [maxFilter, setMaxFilter] = useState(99999);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [provider, setProvider] = useState<ProviderName>("google");
  const [model, setModel] = useState(providerChoices[0].model);
  const [keyDrafts, setKeyDrafts] = useState<Partial<Record<ProviderName, string>>>({});
  const [baseUrl, setBaseUrl] = useState("");
  const [saveKey, setSaveKey] = useState(false);
  const [delayMs, setDelayMs] = useState(2000);
  const savedKeysSnapshot = useSyncExternalStore(
    subscribeToSavedKeys,
    getSavedKeysSnapshot,
    getServerSavedKeysSnapshot,
  );
  const savedKeys = useMemo(() => readSavedKeys(savedKeysSnapshot), [savedKeysSnapshot]);
  const apiKey = keyDrafts[provider] ?? savedKeys[provider] ?? "";
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const chunks = useMemo(() => createChunks(sources, chunkConfig), [sources, chunkConfig]);
  const unique = useMemo(() => removeDuplicateChunks(chunks), [chunks]);
  const visibleRows = useMemo(() => rows.filter((row) => {
    const searchable = `${row.text ?? ""} ${row.instruction ?? ""} ${row.output ?? ""} ${row.source}`.toLowerCase();
    return searchable.includes(search.toLowerCase()) &&
      row.tokenCount >= minFilter && row.tokenCount <= maxFilter;
  }), [rows, search, minFilter, maxFilter]);
  const cleanedChars = sources.reduce((sum, source) => sum + source.cleanedText.length, 0);
  const rawChars = sources.reduce((sum, source) => sum + source.rawText.length, 0);
  const tokenTotal = chunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0);

  const addFiles = useCallback(async (files: FileList | File[]) => {
    setError("");
    const supported = Array.from(files).filter((file) =>
      /\.(pdf|md|txt|docx)$/i.test(file.name),
    );
    if (!supported.length && files.length) {
      setError("Choose PDF, Markdown, text, or Word (.docx) files.");
      return;
    }
    for (const file of supported) {
      if (file.size > 50 * 1024 * 1024) {
        setError(`${file.name} is larger than the 50 MB per-file limit.`);
        continue;
      }
      try {
        const isPdf = file.name.toLowerCase().endsWith(".pdf");
        const extracted = isPdf
          ? await extractPdf(file)
          : { pages: [await extractNotes(file)], pageCount: undefined };
        const rawText = extracted.pages.join("\n\n");
        if (!rawText.trim()) {
          setError(`${file.name} did not contain extractable text.`);
          continue;
        }
        const source: SourceFile = {
          id: makeId(),
          name: file.name,
          kind: isPdf ? "pdf" : "notes",
          rawText,
          cleanedText: cleanText(rawText, cleaning, extracted.pages),
          pageCount: extracted.pageCount,
          pages: isPdf ? extracted.pages : undefined,
        };
        setSources((current) => [...current, source]);
      } catch {
        setError(`Could not read ${file.name}. Check that the file is valid and try again.`);
      }
    }
    if (inputRef.current) inputRef.current.value = "";
  }, [cleaning]);

  const addPastedNotes = () => {
    if (!pasteText.trim()) return;
    const source: SourceFile = {
      id: makeId(),
      name: `Pasted notes ${sources.length + 1}`,
      kind: "notes",
      rawText: pasteText.trim(),
      cleanedText: cleanText(pasteText, cleaning),
    };
    setSources((current) => [...current, source]);
    setPasteText("");
    setPasteOpen(false);
  };

  const generateOffline = () => {
    setError("");
    const nextRows = makeOfflineRows(unique.chunks, format);
    if (!nextRows.length) {
      setError(format === "pretraining"
        ? "No chunks meet the current minimum token size. Add more text or lower the minimum."
        : "No headings or Q&A pairs found. Add notes with Markdown headings, or choose Pretraining.");
    }
    setRows(nextRows);
  };

  const synthesize = async () => {
    if (!apiKey.trim()) {
      setError("Enter your API key to start synthesis.");
      return;
    }
    if (!unique.chunks.length) {
      setError("Add some text before starting synthesis.");
      return;
    }
    setBusy(true);
    setProgress(0);
    setError("");
    setRows([]);
    const controller = new AbortController();
    abortRef.current = controller;
    const generated: DatasetRow[] = [];
    try {
      const batches = Array.from({ length: Math.ceil(unique.chunks.length / 3) }, (_, index) =>
        unique.chunks.slice(index * 3, index * 3 + 3),
      );
      for (let index = 0; index < batches.length; index += 1) {
        if (index && delayMs) await wait(delayMs, controller.signal);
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
              chunks: batches[index].map(({ id, sourceName, text }) => ({ id, sourceName, text })),
            }),
          });
          if (response.status !== 429 || attempt === 3) break;
          await wait(Math.min(1000 * 2 ** attempt, 8000), controller.signal);
        }
        if (!response?.ok) {
          const result = await response?.json().catch(() => null);
          throw new Error(result?.error ?? `Synthesis request failed (${response?.status ?? "network error"}).`);
        }
        const result = await response.json() as { rows: DatasetRow[] };
        generated.push(...result.rows.map((row) => ({
          ...row,
          tokenCount: countTokens(row.text ?? `${row.instruction ?? ""} ${row.output ?? ""}`),
        })));
        setRows([...generated]);
        setProgress(Math.round(((index + 1) / batches.length) * 100));
      }
    } catch (reason) {
      if (!(reason instanceof DOMException && reason.name === "AbortError")) {
        setError(reason instanceof Error ? reason.message : "Synthesis failed. Please try again.");
      }
    } finally {
      setBusy(false);
      abortRef.current = null;
    }
  };

  const exportRows = (extension: "jsonl" | "json" | "csv") => {
    const content = formatDataset(rows, format, extension);
    const blob = new Blob([content], { type: extension === "csv" ? "text/csv" : "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `datasetforge-export.${extension}`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const copyLoader = async () => {
    await navigator.clipboard.writeText('from datasets import load_dataset\\ndataset = load_dataset("json", data_files="datasetforge-export.jsonl")');
    setNotice("Hugging Face loader copied");
    window.setTimeout(() => setNotice(""), 2400);
  };

  const changeProvider = (value: ProviderName) => {
    setProvider(value);
    setModel(providerChoices.find((choice) => choice.value === value)?.model ?? "");
  };

  const updateApiKey = (value: string) => {
    setKeyDrafts((current) => ({ ...current, [provider]: value }));
    if (saveKey) writeSavedKey(provider, value);
  };

  const toggleSaveKey = (enabled: boolean) => {
    setSaveKey(enabled);
    writeSavedKey(provider, enabled ? apiKey : "");
  };

  const updateCleaning = (key: keyof CleaningConfig, value: boolean) => {
    const next = { ...cleaning, [key]: value };
    setCleaning(next);
    setSources((current) => current.map((source) => ({
      ...source,
      cleanedText: cleanText(source.rawText, next, source.pages),
    })));
  };

  return (
    <main className="studio">
      <aside className="sidebar">
        <a className="brand" href="#" aria-label="DatasetForge home">
          <span className="brand-mark"><Layers3 size={19} strokeWidth={2.2} /></span>
          <span>dataset<span className="brand-light">forge</span></span>
        </a>

        <div className="workspace-label">WORKSPACE</div>
        <button className="workspace-switch">
          <span className="workspace-avatar">D</span>
          <span className="workspace-name">My workspace<small>Personal plan</small></span>
          <ChevronDown size={15} />
        </button>

        <div className="side-nav">
          <button className="nav-item active"><Gauge size={17} /> Dataset studio</button>
          <button className="nav-item" onClick={() => document.getElementById("sources")?.scrollIntoView({ behavior: "smooth" })}>
            <BookOpen size={17} /> Sources <span className="nav-count">{sources.length}</span>
          </button>
          <button className="nav-item" onClick={() => document.getElementById("dataset")?.scrollIntoView({ behavior: "smooth" })}>
            <FileJson2 size={17} /> Dataset <span className="nav-count">{rows.length}</span>
          </button>
        </div>

        <div className="sidebar-bottom">
          <div className="privacy-card">
            <span className="privacy-icon"><ShieldCheck size={17} /></span>
            <div><strong>Your data stays yours</strong><p>Files are parsed locally in your browser.</p></div>
          </div>
          <div className="profile">
            <span className="profile-avatar">Y</span>
            <span className="profile-name">Your workspace<small>Free plan</small></span>
            <Settings2 size={16} className="profile-settings" />
          </div>
        </div>
      </aside>

      <section className="main-panel">
        <header className="topbar">
          <div className="breadcrumbs"><span>Workspace</span><span className="crumb-slash">/</span><strong>Dataset studio</strong></div>
          <div className="topbar-actions"><span className="local-badge"><span /> Local-first</span><button className="help-button" title="Local-first: files remain in your browser"><CircleHelp size={17} /></button></div>
        </header>

        <div className="content">
          <div className="page-heading">
            <div>
              <div className="eyebrow"><span className="eyebrow-dot" /> DATASET WORKSPACE</div>
              <h1>Turn your knowledge into <span>training data.</span></h1>
              <p className="page-subtitle">Bring in your documents. Leave with a dataset ready to fine-tune.</p>
            </div>
            <button className="button button-muted" onClick={() => { setSources([]); setRows([]); setError(""); }}>
              <Plus size={16} /> New dataset
            </button>
          </div>

          <div className="metrics">
            <div className="metric-card"><span className="metric-icon purple"><FileText size={17} /></span><span className="metric-label">SOURCES</span><strong>{sources.length.toString().padStart(2, "0")}</strong><small>{sources.length ? "Ready to process" : "Add your first source"}</small></div>
            <div className="metric-card"><span className="metric-icon blue"><Layers3 size={17} /></span><span className="metric-label">CHUNKS</span><strong>{unique.chunks.length.toLocaleString()}</strong><small>{unique.removed} duplicates removed</small></div>
            <div className="metric-card"><span className="metric-icon green"><Sparkles size={17} /></span><span className="metric-label">DATASET ROWS</span><strong>{rows.length.toLocaleString()}</strong><small>{rows.length ? "Ready to export" : "No rows generated yet"}</small></div>
            <div className="metric-card"><span className="metric-icon amber"><Gauge size={17} /></span><span className="metric-label">TOKENS</span><strong>{tokenTotal.toLocaleString()}</strong><small>{cleanedChars.toLocaleString()} cleaned characters</small></div>
          </div>

          {error && <div className="alert error-alert" role="alert"><X size={16} />{error}<button onClick={() => setError("")} aria-label="Dismiss error"><X size={15} /></button></div>}

          <div className="workspace-grid">
            <div className="primary-column">
              <section className="panel source-panel" id="sources">
                <div className="panel-heading">
                  <div className="heading-icon purple"><ArrowUpFromLine size={17} /></div>
                  <div><h2>Add your sources</h2><p>Upload files or paste in your notes to get started.</p></div>
                  <span className="step-number">01</span>
                </div>

                <div
                  className={`upload-zone${dragging ? " is-dragging" : ""}`}
                  onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={(event) => { event.preventDefault(); setDragging(false); void addFiles(event.dataTransfer.files); }}
                  onClick={() => inputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") inputRef.current?.click(); }}
                >
                  <input ref={inputRef} type="file" accept=".pdf,.md,.txt,.docx" multiple hidden onChange={(event) => event.target.files && void addFiles(event.target.files)} />
                  <div className="upload-icon"><Upload size={19} /></div>
                  <strong>Drop files here, or <span>browse</span></strong>
                  <p>Your files never leave this browser</p>
                  <div className="file-types"><span>PDF</span><span>MD</span><span>TXT</span><span>DOCX</span><i>Up to 50 MB each</i></div>
                </div>
                <button className="paste-button" onClick={() => setPasteOpen((open) => !open)}>
                  <Plus size={15} /> Paste notes instead <span>Plain text or Markdown</span>
                </button>
                {pasteOpen && <div className="paste-area"><textarea placeholder="Paste your notes or Markdown here…" value={pasteText} onChange={(event) => setPasteText(event.target.value)} /><div><button className="button button-muted small-button" onClick={() => setPasteOpen(false)}>Cancel</button><button className="button button-primary small-button" onClick={addPastedNotes}>Add notes</button></div></div>}

                {sources.length > 0 && <div className="source-list">
                  {sources.map((source) => <div className="source-item" key={source.id}>
                    <span className={`file-icon ${source.kind}`}><FileText size={16} /></span>
                    <span className="source-details"><strong>{source.name}</strong><small>{source.pageCount ? `${source.pageCount} pages · ` : ""}{source.rawText.length.toLocaleString()} characters</small></span>
                    <span className="source-status"><Check size={13} /> Ready</span>
                    <button className="icon-button remove-source" aria-label={`Remove ${source.name}`} onClick={() => setSources((current) => current.filter((item) => item.id !== source.id))}><Trash2 size={15} /></button>
                  </div>)}
                </div>}
              </section>

              <section className="panel config-panel">
                <div className="panel-heading">
                  <div className="heading-icon blue"><Settings2 size={17} /></div>
                  <div><h2>Shape your dataset</h2><p>Fine-tune the pipeline before generating rows.</p></div>
                  <span className="step-number">02</span>
                </div>
                <div className="config-section">
                  <div className="section-title"><span>Cleaning</span><span className="section-hint">Runs locally in your browser</span></div>
                  <div className="toggle-grid">
                    <label className="toggle-row"><span><strong>Remove repeating headers</strong><small>Strip repeated page titles and numbers</small></span><input type="checkbox" checked={cleaning.removeHeaders} onChange={(event) => updateCleaning("removeHeaders", event.target.checked)} /><i /></label>
                    <label className="toggle-row"><span><strong>Remove URLs</strong><small>Clear links from source text</small></span><input type="checkbox" checked={cleaning.removeUrls} onChange={(event) => updateCleaning("removeUrls", event.target.checked)} /><i /></label>
                    <label className="toggle-row"><span><strong>Scrub personal data</strong><small>Replace emails, phone numbers, and IPs</small></span><input type="checkbox" checked={cleaning.scrubPii} onChange={(event) => updateCleaning("scrubPii", event.target.checked)} /><i /></label>
                  </div>
                </div>
                <div className="config-section chunk-section">
                  <div className="section-title"><span>Chunking</span><span className="section-hint">Structure-aware · ~{chunkConfig.targetTokens} tokens / chunk</span></div>
                  <div className="slider-row"><label htmlFor="chunk-size">Target size</label><input id="chunk-size" type="range" min="128" max="2048" step="64" value={chunkConfig.targetTokens} onChange={(event) => setChunkConfig({ ...chunkConfig, targetTokens: Number(event.target.value) })} /><output>{chunkConfig.targetTokens}</output></div>
                  <div className="slider-row"><label htmlFor="overlap-size">Overlap</label><input id="overlap-size" type="range" min="0" max="256" step="16" value={chunkConfig.overlapTokens} onChange={(event) => setChunkConfig({ ...chunkConfig, overlapTokens: Number(event.target.value) })} /><output>{chunkConfig.overlapTokens}</output></div>
                  <div className="slider-row"><label htmlFor="min-size">Minimum size</label><input id="min-size" type="range" min="0" max="160" step="8" value={chunkConfig.minTokens} onChange={(event) => setChunkConfig({ ...chunkConfig, minTokens: Number(event.target.value) })} /><output>{chunkConfig.minTokens}</output></div>
                </div>
                <div className="format-section">
                  <div className="section-title"><span>Output format</span></div>
                  <div className="format-options">
                    {([
                      ["pretraining", "Pretraining", "Raw text, no AI required"],
                      ["alpaca", "Instruction", "Offline headings or AI"],
                      ["sharegpt", "ShareGPT", "Conversation format"],
                    ] as const).map(([value, title, caption]) => <button key={value} className={`format-option${format === value ? " selected" : ""}`} disabled={rows.length > 0 && format !== value} title={rows.length > 0 && format !== value ? "Start a new dataset to change its format." : undefined} onClick={() => setFormat(value)}>
                      <span className="radio-dot" /><span><strong>{title}</strong><small>{caption}</small></span>
                    </button>)}
                  </div>
                </div>
              </section>

              <section className="panel generate-panel">
                <div className="panel-heading">
                  <div className="heading-icon green"><WandSparkles size={17} /></div>
                  <div><h2>Generate your dataset</h2><p>Go completely offline or synthesize with your own key.</p></div>
                  <span className="step-number">03</span>
                </div>
                {format !== "pretraining" && <div className="offline-info"><LockKeyhole size={15} /><span><strong>Offline generation</strong> turns Markdown headings and Q&A notes into training pairs. No API calls, no key needed.</span></div>}
                <button className="button button-offline" disabled={!unique.chunks.length || busy} onClick={generateOffline}>
                  <Sparkles size={16} /> {format === "pretraining" ? "Build pretraining rows" : "Generate offline from headings"}
                </button>
                <div className="divider-label"><span>OR USE YOUR OWN KEY</span></div>
                <div className="byok-grid">
                  <label className="field-label">Provider
                    <select value={provider} onChange={(event) => changeProvider(event.target.value as ProviderName)}>
                      {providerChoices.map((choice) => <option value={choice.value} key={choice.value}>{choice.label}</option>)}
                    </select>
                  </label>
                  <label className="field-label">Model ID
                    <input value={model} onChange={(event) => setModel(event.target.value)} placeholder="Model identifier" />
                  </label>
                  <label className="field-label key-field">API key
                    <input type="password" autoComplete="off" value={apiKey} onChange={(event) => updateApiKey(event.target.value)} placeholder="Paste your API key" />
                  </label>
                  {provider === "custom" && <label className="field-label key-field">Base URL
                    <input type="url" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="http://localhost:11434/v1" />
                  </label>}
                  <label className="remember-key"><input type="checkbox" checked={saveKey} onChange={(event) => toggleSaveKey(event.target.checked)} /> Save key in this browser</label>
                  <button className="text-button clear-keys" onClick={() => { localStorage.removeItem(SAVED_KEYS_KEY); window.dispatchEvent(new Event("datasetforge-keys-change")); setKeyDrafts((current) => ({ ...current, [provider]: "" })); setSaveKey(false); }}>Clear saved keys</button>
                  <div className="throttle-setting"><label htmlFor="rpm-delay">Delay between requests</label><select id="rpm-delay" value={delayMs} onChange={(event) => setDelayMs(Number(event.target.value))}><option value={0}>No delay (paid key)</option><option value={1000}>1 second</option><option value={2000}>2 seconds (free-tier)</option><option value={4000}>4 seconds</option></select></div>
                </div>
                {format === "pretraining" && <div className="key-disclaimer"><CircleHelp size={14} /> Choose Instruction or ShareGPT above to enable AI-generated rows.</div>}
                <button className="button button-primary synthesize-button" disabled={busy || !unique.chunks.length || format === "pretraining"} onClick={() => void synthesize()}>
                  {busy ? <><LoaderCircle className="spin" size={16} /> Synthesizing {progress}%</> : <><Sparkles size={16} /> Synthesize with AI</>}
                </button>
                {busy && <div className="progress-wrap"><div className="progress-bar"><span style={{ width: `${progress}%` }} /></div><button className="text-button cancel-button" onClick={() => abortRef.current?.abort()}>Cancel</button></div>}
                <div className="key-disclaimer"><KeyRound size={14} /> Your key is sent only with each synthesis request{saveKey ? " and saved in this browser" : " and is not saved"}.</div>
              </section>
            </div>

            <aside className="inspector-column">
              <section className="panel inspector-panel" id="dataset">
                <div className="inspector-heading">
                  <div><div className="inspector-title"><h2>Dataset preview</h2><span className="row-count">{rows.length} rows</span></div><p>Inspect, edit, and export your training data.</p></div>
                  <button className="icon-button" title="Preview rows update as you generate a dataset"><Settings2 size={16} /></button>
                </div>
                <div className="preview-toolbar">
                  <div className="search-box"><Search size={15} /><input placeholder="Search rows…" value={search} onChange={(event) => setSearch(event.target.value)} /></div>
                  <div className="filter-fields"><label>Min<input aria-label="Minimum tokens" type="number" min="0" value={minFilter} onChange={(event) => setMinFilter(Number(event.target.value))} /></label><label>Max<input aria-label="Maximum tokens" type="number" min="0" value={maxFilter} onChange={(event) => setMaxFilter(Number(event.target.value))} /></label></div>
                </div>
                {visibleRows.length ? <div className="rows-list">
                  {visibleRows.slice(0, 40).map((row, index) => {
                    const editKey = format === "pretraining" ? "text" : "output";
                    const editValue = row[editKey] ?? row.conversations?.find((message) => message.from === "gpt")?.value ?? "";
                    return <article className="dataset-row" key={row.id}>
                      <div className="row-meta"><span>ROW {(index + 1).toString().padStart(3, "0")}</span><span>{row.tokenCount} tokens</span><button className="icon-button row-delete" aria-label="Delete row" onClick={() => setRows((current) => current.filter((item) => item.id !== row.id))}><Trash2 size={14} /></button></div>
                      {format !== "pretraining" && <div className="row-prompt">{row.conversations?.[0]?.value ?? row.instruction}</div>}
                      <textarea aria-label={`Edit dataset row ${index + 1}`} className="row-edit" value={editValue} onChange={(event) => setRows((current) => current.map((item) => item.id === row.id ? {
                        ...item,
                        [editKey]: event.target.value,
                        conversations: item.conversations?.map((message) => message.from === "gpt" ? { ...message, value: event.target.value } : message),
                        tokenCount: countTokens(item.instruction ? `${item.instruction} ${event.target.value}` : event.target.value),
                      } : item))} />
                      <div className="row-source"><FileText size={12} /> {row.source}</div>
                    </article>;
                  })}
                  {visibleRows.length > 40 && <div className="rows-overflow">Showing 40 of {visibleRows.length} matching rows.</div>}
                </div> : <div className="empty-preview">
                  <div className="empty-icon"><FileJson2 size={21} /></div>
                  <strong>{rows.length ? "No rows match these filters" : "Your dataset will appear here"}</strong>
                  <p>{rows.length ? "Try broadening your search or token range." : "Add a source and generate your first rows to preview them here."}</p>
                </div>}
                <div className="export-area">
                  <div className="export-title">EXPORT DATASET</div>
                  <div className="export-buttons">
                    <button disabled={!rows.length} onClick={() => exportRows("jsonl")}><ArrowDownToLine size={14} /> JSONL</button>
                    <button disabled={!rows.length} onClick={() => exportRows("json")}>JSON</button>
                    <button disabled={!rows.length} onClick={() => exportRows("csv")}>CSV</button>
                  </div>
                  <button className="loader-copy" disabled={!rows.length} onClick={() => void copyLoader()}><Clipboard size={14} /> Copy Hugging Face loader</button>
                </div>
              </section>
              <div className="privacy-footnote"><ShieldCheck size={14} /> Files are parsed locally. Only text sent for BYOK AI synthesis leaves your browser.</div>
            </aside>
          </div>

          <footer className="footer-line"><span>{rawChars.toLocaleString()} raw characters <span>·</span> {cleanedChars.toLocaleString()} cleaned</span><span>Built for your data, on your terms.</span></footer>
        </div>
      </section>
      {notice && <div className="toast"><Check size={15} /> {notice}</div>}
    </main>
  );
}
