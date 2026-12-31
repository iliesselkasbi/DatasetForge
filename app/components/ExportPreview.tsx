"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Download, Eye, X } from "lucide-react";
import {
  buildExportPreview,
  formatBytes,
  type ExportExtension,
} from "@/lib/export/formatters";
import type { DatasetFormat, DatasetRow } from "@/lib/types";
import type { SplitName } from "@/lib/export/splits";

interface ExportPreviewProps {
  open: boolean;
  rows: DatasetRow[];
  format: DatasetFormat;
  formatLabel: string;
  extension: ExportExtension;
  /** When splits are enabled, preview can switch per split file. */
  splits?: Record<SplitName, DatasetRow[]> | null;
  onClose: () => void;
  onExport: () => void;
  /** Switch dataset format from inside the preview; syncs with sidebar state. */
  onFormatChange?: (format: DatasetFormat) => void;
  /** Switch file type from inside the preview; syncs with topbar state. */
  onExtensionChange?: (extension: ExportExtension) => void;
}

const FORMAT_OPTIONS: { value: DatasetFormat; label: string }[] = [
  { value: "pretraining", label: "Pretraining" },
  { value: "alpaca", label: "Alpaca" },
  { value: "sharegpt", label: "ShareGPT" },
];

const PREVIEW_ROWS = 5;

/** Tokenize JSON into React spans — user content is never injected as HTML. */
function highlightJson(text: string): React.ReactNode[] {
  const pattern =
    /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  const nodes: React.ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last) nodes.push(text.slice(last, index));
    const [whole, stringToken, colon, literal] = match;
    if (stringToken !== undefined) {
      nodes.push(
        <span key={key++} className={colon ? "json-key" : "json-string"}>
          {stringToken}
        </span>,
      );
      if (colon) nodes.push(colon);
    } else if (literal !== undefined) {
      nodes.push(
        <span key={key++} className="json-literal">
          {whole}
        </span>,
      );
    } else {
      nodes.push(
        <span key={key++} className="json-number">
          {whole}
        </span>,
      );
    }
    last = index + whole.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export function ExportPreview({
  open,
  rows,
  format,
  formatLabel,
  extension,
  splits,
  onClose,
  onExport,
  onFormatChange,
  onExtensionChange,
}: ExportPreviewProps) {
  const [view, setView] = useState<"pretty" | "raw">("pretty");
  const [splitTab, setSplitTab] = useState<"all" | SplitName>("all");
  const previewRows = splits && splitTab !== "all" ? splits[splitTab] : rows;
  const [copied, setCopied] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  // Only serialize when open; buildExportPreview caps shown/sampled rows.
  const preview = useMemo(
    () => (open ? buildExportPreview(previewRows, format, extension, PREVIEW_ROWS) : null),
    [open, previewRows, format, extension],
  );

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open || !preview) return null;

  const content = view === "pretty" ? preview.pretty : preview.raw;
  const isJson = extension !== "csv";

  const copyPreview = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div
      className="modal-backdrop preview-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="preview-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Export preview"
      >
        <div className="modal-heading">
          <h2>
            <Eye size={17} aria-hidden="true" /> Preview output
          </h2>
          <button
            ref={closeRef}
            className="icon-button"
            onClick={onClose}
            aria-label="Close preview"
          >
            <X size={16} />
          </button>
        </div>

        <div className="preview-meta" aria-label="Export details">
          <span className="preview-filename">
            {splits && splitTab !== "all" ? `data/${splitTab}.jsonl` : preview.filename}
          </span>
          <span>{formatLabel}</span>
          <span>
            {preview.rowCount.toLocaleString()}{" "}
            {preview.rowCount === 1 ? "row" : "rows"}{" "}
            {splits && splitTab !== "all"
              ? `(${splitTab} split)`
              : "(all rows — table filters don't affect export)"}
          </span>
          <span>
            {preview.sizeIsEstimate ? "~" : ""}
            {formatBytes(preview.estimatedBytes)}
            {preview.sizeIsEstimate ? " estimated" : ""}
          </span>
        </div>

        {(onFormatChange || onExtensionChange) && (
          <div className="preview-format-bar">
            {onFormatChange && (
              <div
                className="segmented-control preview-format-toggle"
                role="group"
                aria-label="Dataset format"
              >
                {FORMAT_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    className={format === option.value ? "selected" : ""}
                    aria-pressed={format === option.value}
                    onClick={() => onFormatChange(option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            )}
            {onExtensionChange && (
              <select
                aria-label="Export file type"
                value={extension}
                onChange={(event) =>
                  onExtensionChange(event.target.value as ExportExtension)
                }
              >
                <option value="jsonl">.jsonl</option>
                <option value="json">.json</option>
                <option value="csv">.csv</option>
              </select>
            )}
          </div>
        )}

        {preview.rowCount === 0 ? (
          <p className="preview-empty">
            Nothing to preview yet — add a document or try the sample, and the
            exact file you&apos;d download will show up here before you export.
          </p>
        ) : (
          <>
            {splits && (
              <div className="segmented-control preview-view-toggle" role="group" aria-label="Preview split" style={{ marginBottom: 12 }}>
                {(["all", "train", "validation", "test"] as const).map((name) => (
                  <button key={name} className={splitTab === name ? "selected" : ""}
                    onClick={() => setSplitTab(name)}>
                    {name === "all" ? "All rows" : `${name} (${splits[name].length})`}
                  </button>
                ))}
              </div>
            )}
            <div className="preview-toolbar">
              <div
                className="segmented-control preview-view-toggle"
                role="group"
                aria-label="Preview style"
              >
                <button
                  className={view === "pretty" ? "selected" : ""}
                  onClick={() => setView("pretty")}
                >
                  Pretty
                </button>
                <button
                  className={view === "raw" ? "selected" : ""}
                  onClick={() => setView("raw")}
                >
                  Raw{extension === "jsonl" ? " JSONL" : ""}
                </button>
              </div>
              <button className="button" onClick={() => void copyPreview()}>
                {copied ? <Check size={15} /> : <Copy size={15} />}
                {copied ? "Copied" : "Copy preview"}
              </button>
            </div>

            <pre className="preview-code" tabIndex={0} aria-label="Export file preview">
              <code>{isJson ? highlightJson(content) : content}</code>
              {preview.truncated && (
                <span className="preview-truncation">
                  {"\n"}… showing {preview.shownRows} of{" "}
                  {preview.rowCount.toLocaleString()} rows — download contains
                  all {preview.rowCount.toLocaleString()}
                </span>
              )}
            </pre>
            {view === "pretty" && (
              <p className="muted-note">
                Pretty is a readable rendering with real line breaks. Switch to
                Raw to see the exact bytes in the file.
              </p>
            )}
          </>
        )}

        <div className="preview-actions">
          <button className="button" onClick={onClose}>
            Keep editing
          </button>
          <button
            className="button button-primary"
            disabled={preview.rowCount === 0}
            onClick={onExport}
          >
            <Download size={15} /> Download .{extension}
          </button>
        </div>
      </section>
    </div>
  );
}
