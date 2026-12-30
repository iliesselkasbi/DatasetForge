import type {
  ChunkConfig,
  CleaningConfig,
  DatasetFormat,
  DatasetRow,
  ExportFileType,
  PageProvenance,
  PersistedSource,
  SplitConfig,
  SynthesisMode,
} from "@/lib/types";

/**
 * Local-first session persistence (spec §4.3): one versioned record in
 * raw IndexedDB — no dependency, no server, nothing leaves the browser.
 *
 * Failure contract (callers must not assume a save happened):
 * - `saveSession` / `clearSession` reject with `StorageError` on any
 *   failure (quota, private mode, blocked upgrade, invalid input), so
 *   the UI can surface it instead of silently losing work / data.
 * - `loadSession` resolves `null` when there is no session, when the
 *   stored record is corrupt or from an incompatible schema version
 *   (the record is left untouched, not deleted), or when IndexedDB is
 *   unavailable (e.g. private browsing) — the app simply starts fresh.
 *   Other IndexedDB failures reject with `StorageError`.
 *
 * The pure helpers (`serializeSession`, `parsePersistedSession`,
 * `isPersistedSource`, `clonePersistedSource`) run anywhere, including
 * Node tests; only save/load/clear touch IndexedDB.
 */

export const SESSION_SCHEMA_VERSION = 1;
export const DB_NAME = "datasetforge";
export const DB_VERSION = 1;
export const SESSION_STORE = "sessions";
export const SESSION_KEY = "current";

export interface PersistedSession {
  /** Schema version; must equal SESSION_SCHEMA_VERSION to load. */
  version: typeof SESSION_SCHEMA_VERSION;
  /** Epoch milliseconds when the session was saved. */
  savedAt: number;
  /** Raw extracted sources (from the worker "snapshot" message). */
  rawSources: PersistedSource[];
  rows: DatasetRow[];
  format: DatasetFormat;
  exportType: ExportFileType;
  /** Includes PII review decisions (`rejectedPiiIds`). */
  cleaning: CleaningConfig;
  chunking: ChunkConfig;
  synthesisMode: SynthesisMode;
  splitConfig?: SplitConfig;
}

/** What callers pass to `saveSession`; version/savedAt are stamped. */
export type SessionInput = Omit<PersistedSession, "version" | "savedAt">;

export type StorageErrorCode =
  | "unavailable"
  | "quota"
  | "blocked"
  | "version"
  | "invalid"
  | "unknown";

export class StorageError extends Error {
  readonly code: StorageErrorCode;

  constructor(code: StorageErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StorageError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Pure validation / serialization helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function clonePlain<T>(value: T): T {
  // Session data is plain JSON-shaped data; a JSON round-trip both deep
  // copies and proves it. (structuredClone would also copy values JSON
  // cannot represent, which we do not want to persist silently.)
  return JSON.parse(JSON.stringify(value)) as T;
}

function parsePageProvenance(value: unknown): PageProvenance[] | null {
  if (!Array.isArray(value)) return null;
  const parsed: PageProvenance[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    if (!isFiniteNumber(entry.page) || entry.page < 1) return null;
    if (entry.method !== "text" && entry.method !== "ocr") return null;
    if (
      entry.ocrConfidence !== undefined &&
      (!isFiniteNumber(entry.ocrConfidence) ||
        entry.ocrConfidence < 0 ||
        entry.ocrConfidence > 100)
    ) {
      return null;
    }
    parsed.push({
      page: entry.page,
      method: entry.method,
      ...(entry.ocrConfidence !== undefined
        ? { ocrConfidence: entry.ocrConfidence }
        : {}),
    });
  }
  return parsed;
}

/**
 * Validate and normalize one persisted source, or return null.
 * Unknown fields and the derived `preview` are stripped.
 */
export function parsePersistedSource(value: unknown): PersistedSource | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.name !== "string" || value.name.length === 0) return null;
  if (value.kind !== "pdf" && value.kind !== "epub" && value.kind !== "notes") {
    return null;
  }
  if (!isNonNegativeNumber(value.characterCount)) return null;
  if (!isNonNegativeNumber(value.chunkCount)) return null;
  if (value.pageCount !== undefined && !isNonNegativeNumber(value.pageCount)) {
    return null;
  }
  if (value.ocrPageCount !== undefined && !isNonNegativeNumber(value.ocrPageCount)) {
    return null;
  }
  if (
    !Array.isArray(value.pages) ||
    value.pages.length === 0 ||
    !value.pages.every((page) => typeof page === "string")
  ) {
    return null;
  }
  let pageProvenance: PageProvenance[] | undefined;
  if (value.pageProvenance !== undefined) {
    const parsed = parsePageProvenance(value.pageProvenance);
    if (parsed === null) return null;
    pageProvenance = parsed;
  }
  return {
    id: value.id,
    name: value.name,
    kind: value.kind,
    ...(value.pageCount !== undefined ? { pageCount: value.pageCount } : {}),
    characterCount: value.characterCount,
    chunkCount: value.chunkCount,
    ...(value.ocrPageCount !== undefined
      ? { ocrPageCount: value.ocrPageCount }
      : {}),
    pages: [...value.pages],
    ...(pageProvenance !== undefined ? { pageProvenance } : {}),
  };
}

export function isPersistedSource(value: unknown): value is PersistedSource {
  return parsePersistedSource(value) !== null;
}

/** Deep copy a source for snapshot/persistence; derived preview dropped. */
export function clonePersistedSource(source: PersistedSource): PersistedSource {
  return {
    id: source.id,
    name: source.name,
    kind: source.kind,
    ...(source.pageCount !== undefined ? { pageCount: source.pageCount } : {}),
    characterCount: source.characterCount,
    chunkCount: source.chunkCount,
    ...(source.ocrPageCount !== undefined
      ? { ocrPageCount: source.ocrPageCount }
      : {}),
    pages: [...source.pages],
    ...(source.pageProvenance !== undefined
      ? { pageProvenance: source.pageProvenance.map((entry) => ({ ...entry })) }
      : {}),
  };
}

function parseCleaning(value: unknown): CleaningConfig | null {
  if (!isRecord(value)) return null;
  const booleans = [
    "removeHeaders",
    "removeUrls",
    "dehyphenate",
    "deduplicate",
    "scrubPii",
  ] as const;
  for (const key of booleans) {
    if (typeof value[key] !== "boolean") return null;
  }
  if (value.dedupThreshold !== undefined && !isFiniteNumber(value.dedupThreshold)) {
    return null;
  }
  if (
    value.rejectedPiiIds !== undefined &&
    (!Array.isArray(value.rejectedPiiIds) ||
      !value.rejectedPiiIds.every((id) => typeof id === "string"))
  ) {
    return null;
  }
  return {
    removeHeaders: value.removeHeaders as boolean,
    removeUrls: value.removeUrls as boolean,
    dehyphenate: value.dehyphenate as boolean,
    deduplicate: value.deduplicate as boolean,
    scrubPii: value.scrubPii as boolean,
    ...(value.dedupThreshold !== undefined
      ? { dedupThreshold: value.dedupThreshold }
      : {}),
    ...(value.rejectedPiiIds !== undefined
      ? { rejectedPiiIds: [...value.rejectedPiiIds] }
      : {}),
  };
}

function parseChunking(value: unknown): ChunkConfig | null {
  if (!isRecord(value)) return null;
  if (!isFiniteNumber(value.targetTokens) || value.targetTokens <= 0) return null;
  if (!isNonNegativeNumber(value.overlapTokens)) return null;
  if (!isNonNegativeNumber(value.minTokens)) return null;
  return {
    targetTokens: value.targetTokens,
    overlapTokens: value.overlapTokens,
    minTokens: value.minTokens,
  };
}

function parseSplitConfig(value: unknown): SplitConfig | null {
  if (!isRecord(value)) return null;
  // Ratios are fractions summing to ~1 by convention (see SplitConfig),
  // but validation stays loose — non-negative with a positive total — so
  // a shape tweak in the split UI cannot make a saved session unloadable.
  if (!isNonNegativeNumber(value.train)) return null;
  if (!isNonNegativeNumber(value.validation)) return null;
  if (!isNonNegativeNumber(value.test)) return null;
  if (value.train + value.validation + value.test <= 0) return null;
  if (!isFiniteNumber(value.seed)) return null;
  if (
    value.threshold !== undefined &&
    (!isFiniteNumber(value.threshold) || value.threshold <= 0)
  ) {
    return null;
  }
  return {
    train: value.train,
    validation: value.validation,
    test: value.test,
    seed: value.seed,
    ...(value.threshold !== undefined ? { threshold: value.threshold } : {}),
  };
}

function isValidRow(value: unknown): value is DatasetRow {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || value.id.length === 0) return false;
  if (typeof value.source !== "string") return false;
  if (!isNonNegativeNumber(value.tokenCount)) return false;
  for (const key of ["text", "instruction", "input", "output"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "string") return false;
  }
  if (value.qualityScore !== undefined && !isFiniteNumber(value.qualityScore)) {
    return false;
  }
  if (
    value.qualityReasons !== undefined &&
    (!Array.isArray(value.qualityReasons) ||
      !value.qualityReasons.every((reason) => typeof reason === "string"))
  ) {
    return false;
  }
  if (value.provenance !== undefined && !isRecord(value.provenance)) return false;
  if (value.conversations !== undefined) {
    if (!Array.isArray(value.conversations)) return false;
    for (const turn of value.conversations) {
      if (!isRecord(turn)) return false;
      if (turn.from !== "human" && turn.from !== "gpt") return false;
      if (typeof turn.value !== "string") return false;
    }
  }
  return true;
}

/**
 * Validate an unknown value as a persisted session. Returns a normalized
 * deep copy (unknown top-level/source/config fields stripped; rows kept
 * whole after shape checks), or null if the value is missing, corrupt,
 * or from an incompatible schema version.
 */
export function parsePersistedSession(value: unknown): PersistedSession | null {
  if (!isRecord(value)) return null;
  if (value.version !== SESSION_SCHEMA_VERSION) return null;
  if (!isFiniteNumber(value.savedAt) || value.savedAt <= 0) return null;
  if (
    value.format !== "pretraining" &&
    value.format !== "alpaca" &&
    value.format !== "sharegpt"
  ) {
    return null;
  }
  if (value.exportType !== "jsonl" && value.exportType !== "json" && value.exportType !== "csv") {
    return null;
  }
  if (value.synthesisMode !== "offline" && value.synthesisMode !== "ai") return null;
  if (!Array.isArray(value.rawSources)) return null;
  const rawSources: PersistedSource[] = [];
  const seenIds = new Set<string>();
  for (const entry of value.rawSources) {
    const source = parsePersistedSource(entry);
    if (source === null || seenIds.has(source.id)) return null;
    seenIds.add(source.id);
    rawSources.push(source);
  }
  if (!Array.isArray(value.rows) || !value.rows.every(isValidRow)) return null;
  const cleaning = parseCleaning(value.cleaning);
  if (cleaning === null) return null;
  const chunking = parseChunking(value.chunking);
  if (chunking === null) return null;
  let splitConfig: SplitConfig | undefined;
  if (value.splitConfig !== undefined) {
    const parsed = parseSplitConfig(value.splitConfig);
    if (parsed === null) return null;
    splitConfig = parsed;
  }
  return {
    version: SESSION_SCHEMA_VERSION,
    savedAt: value.savedAt,
    rawSources,
    rows: clonePlain(value.rows),
    format: value.format,
    exportType: value.exportType,
    cleaning,
    chunking,
    synthesisMode: value.synthesisMode,
    ...(splitConfig !== undefined ? { splitConfig } : {}),
  };
}

export function isPersistedSession(value: unknown): value is PersistedSession {
  return parsePersistedSession(value) !== null;
}

/**
 * Stamp and validate a session for storage. Returns the normalized deep
 * copy that `saveSession` writes; throws `StorageError` ("invalid") if
 * the input does not match the schema.
 */
export function serializeSession(
  input: SessionInput,
  savedAt: number = Date.now(),
): PersistedSession {
  const session = parsePersistedSession({
    ...input,
    version: SESSION_SCHEMA_VERSION,
    savedAt,
  });
  if (session === null) {
    throw new StorageError(
      "invalid",
      "Session data did not match the persistence schema and was not saved.",
    );
  }
  return session;
}

// ---------------------------------------------------------------------------
// Raw IndexedDB layer
// ---------------------------------------------------------------------------

function mapIdbError(error: unknown, action: string): StorageError {
  const name =
    isRecord(error) && typeof error.name === "string" ? error.name : "";
  const detail =
    error instanceof Error && error.message ? ` (${error.message})` : "";
  switch (name) {
    case "QuotaExceededError":
      return new StorageError(
        "quota",
        `Browser storage quota exceeded while trying to ${action}. ` +
          "Export your dataset, then clear saved data or free up site storage.",
        { cause: error },
      );
    case "SecurityError":
    case "InvalidStateError":
      return new StorageError(
        "unavailable",
        "IndexedDB is unavailable (private browsing or browser settings), " +
          `so the session could not ${action === "load" ? "be loaded" : action === "clear" ? "be cleared" : "be saved"}.`,
        { cause: error },
      );
    case "VersionError":
      return new StorageError(
        "version",
        "Saved session data uses a newer storage version than this build understands.",
        { cause: error },
      );
    default:
      return new StorageError(
        "unknown",
        `IndexedDB failed to ${action} the session${detail}.`,
        { cause: error },
      );
  }
}

function openDb(action: string): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(
      new StorageError(
        "unavailable",
        "IndexedDB is unavailable in this environment, so the session " +
          `could not ${action === "load" ? "be loaded" : action === "clear" ? "be cleared" : "be saved"}.`,
      ),
    );
  }
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(mapIdbError(error, action));
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SESSION_STORE)) {
        db.createObjectStore(SESSION_STORE);
      }
    };
    request.onblocked = () => {
      reject(
        new StorageError(
          "blocked",
          "Opening saved session data is blocked by another tab. " +
            "Close other DatasetForge tabs and try again.",
        ),
      );
    };
    request.onerror = () => reject(mapIdbError(request.error, action));
    request.onsuccess = () => {
      const db = request.result;
      // Don't block a future version upgrade (or another tab's clear).
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

async function runTransaction<T>(
  action: string,
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb(action);
  try {
    return await new Promise<T>((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction(SESSION_STORE, mode);
      } catch (error) {
        reject(mapIdbError(error, action));
        return;
      }
      // Attach transaction handlers before issuing the request: quota
      // failures can surface at commit time, after request success.
      let requestResult: T;
      let requestDone = false;
      tx.oncomplete = () => {
        if (requestDone) resolve(requestResult);
      };
      tx.onerror = () => reject(mapIdbError(tx.error, action));
      tx.onabort = () => reject(mapIdbError(tx.error, action));
      let request: IDBRequest<T>;
      try {
        request = operation(tx.objectStore(SESSION_STORE));
      } catch (error) {
        reject(mapIdbError(error, action));
        return;
      }
      request.onsuccess = () => {
        requestResult = request.result;
        requestDone = true;
        // Read-only transactions may complete before/after this; for
        // writes, tx.oncomplete above is the durability signal.
        if (mode === "readonly") resolve(requestResult);
      };
      request.onerror = () => reject(mapIdbError(request.error, action));
    });
  } finally {
    db.close();
  }
}

/**
 * Save (overwrite) the current session. Resolves with the stored record;
 * rejects with `StorageError` — the caller must surface failures.
 */
export async function saveSession(input: SessionInput): Promise<PersistedSession> {
  const session = serializeSession(input);
  await runTransaction("save", "readwrite", (store) =>
    store.put(session, SESSION_KEY),
  );
  return session;
}

/**
 * Load the saved session, or null if there is none / it is incompatible
 * or corrupt / IndexedDB is unavailable. See failure contract above.
 */
export async function loadSession(): Promise<PersistedSession | null> {
  let stored: unknown;
  try {
    stored = await runTransaction("load", "readonly", (store) =>
      store.get(SESSION_KEY),
    );
  } catch (error) {
    if (error instanceof StorageError && error.code === "unavailable") {
      return null;
    }
    throw error;
  }
  if (stored === undefined) return null;
  return parsePersistedSession(stored);
}

/**
 * Delete the saved session (the only record this module stores).
 * Idempotent; rejects with `StorageError` if deletion fails, so a
 * "clear all data" action never claims success it did not achieve.
 */
export async function clearSession(): Promise<void> {
  await runTransaction("clear", "readwrite", (store) =>
    store.delete(SESSION_KEY),
  );
}
