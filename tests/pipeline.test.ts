import { describe, expect, it } from "vitest";
import { countTokens, createChunks } from "@/lib/chunking/chunker";
import { removeDuplicateChunks } from "@/lib/cleaning/dedup";
import { summarize } from "@/lib/synthesizers/results";

const source = (cleanedText: string) => [{ id: "a", name: "a.txt", cleanedText }];

describe("createChunks", () => {
  it("splits long text into chunks near the target size", () => {
    const text = "This is a plain test sentence. ".repeat(200);
    const chunks = createChunks(source(text), { targetTokens: 100, overlapTokens: 0, minTokens: 1 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(countTokens(chunk.text)).toBeLessThanOrEqual(100);
  });

  it("drops chunks below the minimum", () => {
    expect(createChunks(source("Tiny."), { targetTokens: 100, overlapTokens: 0, minTokens: 20 })).toEqual([]);
  });
});

describe("removeDuplicateChunks", () => {
  it("ignores case and spacing differences", () => {
    const result = removeDuplicateChunks([{ text: "The quick brown fox" }, { text: "the  QUICK brown fox " }]);
    expect(result.removed).toBe(1);
  });

  it("keeps different text", () => {
    expect(removeDuplicateChunks([{ text: "alpha beta" }, { text: "gamma delta" }]).removed).toBe(0);
  });
});

describe("summarize", () => {
  it("keeps successes and reports rate limits", () => {
    const result = summarize<number>([
      { status: "fulfilled", value: 1 },
      { status: "rejected", reason: { lastError: { statusCode: 429 } } },
    ]);
    expect(result).toEqual({ values: [1], failed: 1, status: 429 });
  });
});
