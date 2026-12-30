import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_SCHEMA_VERSION,
  StorageError,
  clearSession,
  clonePersistedSource,
  isPersistedSession,
  isPersistedSource,
  loadSession,
  parsePersistedSession,
  saveSession,
  serializeSession,
  type SessionInput,
} from "@/lib/storage/db";
import type { PersistedSource } from "@/lib/types";

const source: PersistedSource = {
  id: "src-1",
  name: "case-notes.pdf",
  kind: "pdf",
  pageCount: 2,
  characterCount: 31,
  chunkCount: 1,
  ocrPageCount: 1,
  pages: ["First page text.", "Second page OCR."],
  pageProvenance: [
    { page: 1, method: "text" },
    { page: 2, method: "ocr", ocrConfidence: 87.5 },
  ],
};

const input: SessionInput = {
  rawSources: [source],
  rows: [
    {
      id: "row-1",
      source: "case-notes.pdf",
      tokenCount: 12,
      instruction: "Explain the case",
      input: "",
      output: "It is explained.",
      qualityScore: 0.9,
      qualityReasons: [],
      provenance: {
        sourceId: "src-1",
        sourceName: "case-notes.pdf",
        pageStart: 1,
        pageEnd: 2,
        extractionMethods: ["text", "ocr"],
        ocrConfidence: 87.5,
      },
    },
    {
      id: "row-2",
      source: "case-notes.pdf",
      tokenCount: 8,
      conversations: [
        { from: "human", value: "Hi" },
        { from: "gpt", value: "Hello" },
      ],
    },
  ],
  format: "alpaca",
  exportType: "jsonl",
  cleaning: {
    removeHeaders: true,
    removeUrls: false,
    dehyphenate: true,
    deduplicate: true,
    scrubPii: true,
    dedupThreshold: 0.5,
    rejectedPiiIds: ["pii-3"],
  },
  chunking: { targetTokens: 512, overlapTokens: 64, minTokens: 40 },
  synthesisMode: "offline",
  splitConfig: { train: 0.9, validation: 0.05, test: 0.05, seed: 42, threshold: 0.5 },
};

describe("serializeSession / parsePersistedSession", () => {
  it("round-trips a full session, stamping version and savedAt", () => {
    const session = serializeSession(input, 1_700_000_000_000);
    expect(session.version).toBe(SESSION_SCHEMA_VERSION);
    expect(session.savedAt).toBe(1_700_000_000_000);
    expect(parsePersistedSession(session)).toEqual(session);
    expect(isPersistedSession(session)).toBe(true);
    // Survives the JSON-shaped copy IndexedDB structured-clone implies.
    expect(parsePersistedSession(JSON.parse(JSON.stringify(session)))).toEqual(session);
  });

  it("deep-copies: mutating the input afterwards does not leak in", () => {
    const mutable = structuredClone(input);
    const session = serializeSession(mutable, 1_700_000_000_000);
    mutable.rawSources[0].pages[0] = "tampered";
    mutable.rows[0].output = "tampered";
    mutable.cleaning.rejectedPiiIds!.push("pii-99");
    expect(session.rawSources[0].pages[0]).toBe("First page text.");
    expect(session.rows[0].output).toBe("It is explained.");
    expect(session.cleaning.rejectedPiiIds).toEqual(["pii-3"]);
  });

  it("strips derived preview and unknown fields", () => {
    const session = serializeSession(
      {
        ...input,
        rawSources: [
          { ...source, preview: { raw: "r", cleaned: "c", truncated: false } },
        ],
      },
      1_700_000_000_000,
    );
    expect(session.rawSources[0].preview).toBeUndefined();
    const parsed = parsePersistedSession({ ...session, futureField: 1 });
    expect(parsed).toEqual(session);
    expect(parsed).not.toHaveProperty("futureField");
  });

  it("accepts a session without splitConfig and with empty rows/sources", () => {
    const withoutSplit: SessionInput = { ...input, splitConfig: undefined };
    expect(serializeSession(withoutSplit, 1).splitConfig).toBeUndefined();
    expect(
      serializeSession({ ...withoutSplit, rawSources: [], rows: [] }, 1).rawSources,
    ).toEqual([]);
  });

  it("rejects incompatible schema versions", () => {
    const session = serializeSession(input, 1_700_000_000_000);
    for (const version of [0, 2, "1", undefined, null]) {
      expect(parsePersistedSession({ ...session, version })).toBeNull();
    }
  });

  it("rejects corrupt shapes instead of throwing", () => {
    const session = serializeSession(input, 1_700_000_000_000);
    const corrupt: unknown[] = [
      null,
      undefined,
      "session",
      [],
      {},
      { ...session, savedAt: "yesterday" },
      { ...session, format: "parquet" },
      { ...session, exportType: "xml" },
      { ...session, synthesisMode: "magic" },
      { ...session, rawSources: "src-1" },
      { ...session, rawSources: [{ ...source, pages: [42] }] },
      { ...session, rawSources: [{ ...source, pages: [] }] },
      { ...session, rawSources: [{ ...source, kind: "docx" }] },
      {
        ...session,
        rawSources: [
          { ...source, pageProvenance: [{ page: 1, method: "guessed" }] },
        ],
      },
      { ...session, rawSources: [source, source] }, // duplicate ids
      { ...session, rows: [{ id: "r", source: "s", tokenCount: "many" }] },
      {
        ...session,
        rows: [
          {
            id: "r",
            source: "s",
            tokenCount: 1,
            conversations: [{ from: "system", value: "x" }],
          },
        ],
      },
      { ...session, cleaning: { ...session.cleaning, scrubPii: "yes" } },
      { ...session, chunking: { targetTokens: 0, overlapTokens: 0, minTokens: 0 } },
      { ...session, splitConfig: { train: 0, validation: 0, test: 0, seed: 1 } },
    ];
    for (const value of corrupt) {
      expect(parsePersistedSession(value)).toBeNull();
      expect(isPersistedSession(value)).toBe(false);
    }
  });

  it("serializeSession throws a typed StorageError on invalid input", () => {
    const bad = { ...input, format: "parquet" } as unknown as SessionInput;
    try {
      serializeSession(bad);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(StorageError);
      expect((error as StorageError).code).toBe("invalid");
    }
  });
});

describe("clonePersistedSource / isPersistedSource", () => {
  it("deep-copies pages and provenance, drops preview", () => {
    const withPreview: PersistedSource = {
      ...source,
      preview: { raw: "r", cleaned: "c", truncated: true },
    };
    const copy = clonePersistedSource(withPreview);
    expect(copy.preview).toBeUndefined();
    copy.pages[0] = "tampered";
    copy.pageProvenance![1].ocrConfidence = 1;
    expect(source.pages[0]).toBe("First page text.");
    expect(source.pageProvenance![1].ocrConfidence).toBe(87.5);
  });

  it("guards source shape", () => {
    expect(isPersistedSource(source)).toBe(true);
    expect(isPersistedSource(null)).toBe(false);
    expect(isPersistedSource({ ...source, id: "" })).toBe(false);
    expect(isPersistedSource({ ...source, pages: "text" })).toBe(false);
  });
});

describe("IndexedDB unavailable (Node / private mode)", () => {
  it("loadSession resolves null; save/clear reject with typed errors", async () => {
    expect(typeof indexedDB).toBe("undefined");
    await expect(loadSession()).resolves.toBeNull();
    await expect(saveSession(input)).rejects.toMatchObject({
      name: "StorageError",
      code: "unavailable",
    });
    await expect(clearSession()).rejects.toMatchObject({
      name: "StorageError",
      code: "unavailable",
    });
  });
});

// Minimal in-memory IndexedDB fake: enough of the request/transaction
// event ordering to exercise save/load/clear logic in Node. Real IDB
// behavior (quota, private mode) is browser-verified separately.
function installFakeIndexedDb(options: { failPutWith?: string } = {}) {
  const records = new Map<string, unknown>();
  const fire = (fn: (() => void) | null | undefined) => {
    if (fn) queueMicrotask(fn);
  };
  const makeRequest = <T,>(result: T, errorName?: string) => {
    const request: Record<string, unknown> = {
      result,
      error: errorName
        ? Object.assign(new Error(errorName), { name: errorName })
        : null,
      onsuccess: null,
      onerror: null,
    };
    return request;
  };
  const fake = {
    open: () => {
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore: vi.fn(),
        onversionchange: null,
        close: vi.fn(),
        transaction: () => {
          const tx: Record<string, unknown> = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore: () => ({
              put: (value: unknown, key: string) => {
                const request = makeRequest(key, options.failPutWith);
                queueMicrotask(() => {
                  if (options.failPutWith) {
                    fire(request.onerror as () => void);
                  } else {
                    records.set(key, structuredClone(value));
                    fire(request.onsuccess as () => void);
                    fire(tx.oncomplete as () => void);
                  }
                });
                return request;
              },
              get: (key: string) => {
                const request = makeRequest(
                  records.has(key) ? structuredClone(records.get(key)) : undefined,
                );
                queueMicrotask(() => {
                  fire(request.onsuccess as () => void);
                  fire(tx.oncomplete as () => void);
                });
                return request;
              },
              delete: (key: string) => {
                const request = makeRequest(undefined);
                queueMicrotask(() => {
                  records.delete(key);
                  fire(request.onsuccess as () => void);
                  fire(tx.oncomplete as () => void);
                });
                return request;
              },
            }),
          };
          return tx;
        },
      };
      const request = makeRequest(db);
      queueMicrotask(() => fire(request.onsuccess as () => void));
      return request;
    },
  };
  vi.stubGlobal("indexedDB", fake);
  return records;
}

describe("save/load/clear against a fake IndexedDB", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("round-trips and clears", async () => {
    installFakeIndexedDb();
    await expect(loadSession()).resolves.toBeNull();
    const saved = await saveSession(input);
    expect(saved.version).toBe(SESSION_SCHEMA_VERSION);
    await expect(loadSession()).resolves.toEqual(saved);
    await clearSession();
    await expect(loadSession()).resolves.toBeNull();
    await expect(clearSession()).resolves.toBeUndefined(); // idempotent
  });

  it("loadSession returns null for a corrupt/incompatible stored record", async () => {
    const records = installFakeIndexedDb();
    records.set("current", { version: 99, savedAt: 1 });
    await expect(loadSession()).resolves.toBeNull();
    // Record left untouched for a newer build to read.
    expect(records.get("current")).toEqual({ version: 99, savedAt: 1 });
  });

  it("maps quota failures to a typed StorageError", async () => {
    installFakeIndexedDb({ failPutWith: "QuotaExceededError" });
    await expect(saveSession(input)).rejects.toMatchObject({
      name: "StorageError",
      code: "quota",
    });
  });
});
