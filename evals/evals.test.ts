import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cleanTextWithStats } from "@/lib/cleaning/cleaner";
import { jaccardSets, removeDuplicateChunks, shingleSet } from "@/lib/cleaning/dedup";
import { detectPii } from "@/lib/pii/detectors";
import { scoreChunk } from "@/lib/quality/score";
import { baselineDetect, buildPiiCorpus, cer, mulberry32, scoreSpans } from "./corpus";

/**
 * Phase 1 eval suite (spec §3.1). `npm run eval` runs this file and
 * writes evals/results.json. Numbers are measured on synthetic corpora
 * generated in corpus.ts — see EVALS.md for methodology and limits.
 */

const results: Record<string, unknown> = {};

const round = (n: number) => Math.round(n * 1000) / 1000;

describe("eval: PII", () => {
  it("baseline (old 3 regexes) vs v2 detectors on labeled corpus", () => {
    const docs = buildPiiCorpus();
    const truth = docs.flatMap((doc, i) =>
      doc.spans.map((s) => ({ ...s, start: s.start + i * 100000, end: s.end + i * 100000 })),
    );
    const offset = (spans: ReturnType<typeof baselineDetect>, i: number) =>
      spans.map((s) => ({ ...s, start: s.start + i * 100000, end: s.end + i * 100000 }));
    const baseline = docs.flatMap((doc, i) => offset(baselineDetect(doc.text), i));
    const v2 = docs.flatMap((doc, i) =>
      offset(
        detectPii(doc.text).map((f) => ({ type: f.type, start: f.start, end: f.end, text: f.text })),
        i,
      ),
    );
    const baselineScore = scoreSpans(baseline, truth);
    const v2Score = scoreSpans(v2, truth);
    results.pii = {
      corpusDocs: docs.length,
      labeledSpans: truth.length,
      hardNegativesPerDoc: 2,
      baseline: {
        overall: { ...baselineScore.overall, precision: round(baselineScore.overall.precision), recall: round(baselineScore.overall.recall), f1: round(baselineScore.overall.f1) },
        perType: baselineScore.perType,
      },
      v2: {
        overall: { ...v2Score.overall, precision: round(v2Score.overall.precision), recall: round(v2Score.overall.recall), f1: round(v2Score.overall.f1) },
        perType: v2Score.perType,
      },
    };
    // Spec targets for structured types.
    expect(v2Score.overall.precision).toBeGreaterThanOrEqual(0.95);
    expect(v2Score.overall.recall).toBeGreaterThanOrEqual(0.9);
    expect(v2Score.overall.f1).toBeGreaterThan(baselineScore.overall.f1);
  });
});

const TOPICS: Record<string, string[]> = {
  river: "river bank water flow current stream bridge valley flood sediment channel erosion delta tributary watershed rainfall runoff".split(" "),
  clinic: "patient clinic doctor nurse treatment diagnosis therapy symptom vaccine appointment record dosage recovery surgery ward".split(" "),
  market: "market price trade stock bond investor revenue profit quarter dividend portfolio asset liability capital growth".split(" "),
  forest: "forest tree canopy soil wildlife habitat species timber leaf root branch ecosystem conservation trail ranger".split(" "),
};

function makeChunk(rand: () => number, topic: string[], words = 90): string {
  return Array.from({ length: words }, () => topic[Math.floor(rand() * topic.length)]).join(" ");
}

function editChunk(rand: () => number, text: string, rate: number, topic: string[]): string {
  return text
    .split(" ")
    .map((word) => (rand() < rate ? topic[Math.floor(rand() * topic.length)] : word))
    .join(" ");
}

describe("eval: dedup", () => {
  it("threshold/shingle sweep on planted clusters + runtime", () => {
    const rand = mulberry32(7);
    const topics = Object.values(TOPICS);
    const chunks: Array<{ text: string; cluster: number }> = [];
    let cluster = 0;
    for (let i = 0; i < 40; i += 1) {
      const topic = topics[i % topics.length];
      const base = makeChunk(rand, topic);
      chunks.push({ text: base, cluster });
      chunks.push({ text: base, cluster }); // exact dupe
      chunks.push({ text: editChunk(rand, base, 0.05, topic), cluster });
      chunks.push({ text: editChunk(rand, base, 0.1, topic), cluster });
      chunks.push({ text: editChunk(rand, base, 0.2, topic), cluster });
      cluster += 1;
    }
    // Hard negatives: same topic vocabulary, independent text.
    for (let i = 0; i < 40; i += 1) {
      chunks.push({ text: makeChunk(rand, topics[i % topics.length]), cluster: cluster++ });
    }

    const sweep: Record<string, Record<string, { precision: number; recall: number; f1: number }>> = {};
    for (const shingleSize of [3, 5, 8]) {
      sweep[`shingle${shingleSize}`] = {};
      const sets = chunks.map((chunk) => shingleSet(chunk.text, shingleSize));
      const sims: Array<{ sim: number; same: boolean }> = [];
      for (let i = 0; i < chunks.length; i += 1) {
        for (let j = i + 1; j < chunks.length; j += 1) {
          sims.push({
            sim: jaccardSets(sets[i], sets[j]),
            same: chunks[i].cluster === chunks[j].cluster,
          });
        }
      }
      for (const threshold of [0.3, 0.4, 0.5, 0.6, 0.7, 0.85]) {
        const tp = sims.filter((s) => s.sim > threshold && s.same).length;
        const fp = sims.filter((s) => s.sim > threshold && !s.same).length;
        const fn = sims.filter((s) => s.sim <= threshold && s.same).length;
        const precision = tp + fp ? tp / (tp + fp) : 1;
        const recall = tp + fn ? tp / (tp + fn) : 1;
        sweep[`shingle${shingleSize}`][`t${threshold}`] = {
          precision: round(precision),
          recall: round(recall),
          f1: round(precision + recall ? (2 * precision * recall) / (precision + recall) : 0),
        };
      }
    }

    const runtime: Record<string, number> = {};
    for (const n of [1000, 5000]) {
      const many = Array.from({ length: n }, (_, i) => ({
        text: makeChunk(rand, topics[i % topics.length], 60),
      }));
      const start = performance.now();
      removeDuplicateChunks(many);
      runtime[`chunks${n}Ms`] = Math.round(performance.now() - start);
    }

    const { removed } = removeDuplicateChunks(chunks);
    results.dedup = {
      corpusChunks: chunks.length,
      plantedClusters: 40,
      removedAtDefault: removed,
      sweep,
      runtime,
    };
    expect(sweep.shingle3["t0.5"].precision).toBeGreaterThanOrEqual(0.9);
    expect(sweep.shingle3["t0.5"].f1).toBeGreaterThan(sweep.shingle5["t0.85"].f1);
  }, 60000);
});

describe("eval: chunk quality scoring", () => {
  it("separates clean prose from planted garbage", () => {
    const clean = [
      "The river bank was covered with sediment after the spring flood, and the research team measured the flow of water through the channel every morning for a week.",
      "Patients at the clinic received treatment based on the diagnosis, and the doctor recorded each symptom and dosage in the ward record before the next appointment.",
      "The market report showed that revenue and profit grew during the quarter, while investors watched the price of the stock and the dividend paid to each portfolio.",
      "In the forest, the canopy of each tree shades the soil below, and the ranger walked the trail to study the habitat of every species near the root of the oldest branch.",
      "This document provides a variety of common text structures and formatting styles designed to evaluate the accuracy of extraction tools and preserve paragraph breaks.",
      "The committee reviewed the information in the report and concluded that the system should be based on data collected from each section of the study over time.",
    ];
    const garbage = [
      "x9#k $% ^&* @@ !! zz qq 12345 ### $$$ %%% ^^^ &&& *** ((( ))) +++ === ||| \\\\ /// ~~~ ```",
      "lorem ipsum dolor sit amet\nlorem ipsum dolor sit amet\nlorem ipsum dolor sit amet\nlorem ipsum dolor sit amet\nlorem ipsum dolor sit amet",
      "Th3 qu1ck br0wn f0x jump5 0v3r th3 l4zy d0g 4nd th3n r4n 4w4y thr0ugh th3 f0r35t t0 th3 r1v3r b4nk",
      "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\no\np",
      "El zorro marron rapido salta sobre el perro perezoso mientras el rio corre por el valle verde y tranquilo",
      "Copyright 2026 All rights reserved\nPrivacy Policy Terms of Service\nCopyright 2026 All rights reserved\nPrivacy Policy Terms of Service\nCopyright 2026 All rights reserved",
    ];
    const cleanScores = clean.map((text) => scoreChunk(text).score);
    const garbageScores = garbage.map((text) => scoreChunk(text).score);
    const separated =
      cleanScores.filter((s) => s > 0.7).length + garbageScores.filter((s) => s < 0.4).length;
    results.quality = {
      cleanScores,
      garbageScores,
      separationRate: round(separated / (clean.length + garbage.length)),
    };
    expect(separated / (clean.length + garbage.length)).toBeGreaterThanOrEqual(0.9 - 1 / 12);
  });
});

describe("eval: extraction cleaning", () => {
  it("header/footer removal + CER vs ground truth on synthetic pages", () => {
    const body = [
      "The study measured water flow in the valley over twelve months of rainfall.",
      "Results showed that sediment moved downstream after each major flood event.",
      "The team recorded channel width and bank erosion at forty survey points.",
      "Conclusions support earlier work on watershed recovery after forest clearing.",
    ];
    const pages = body.map(
      (line, i) => `Field Report 2026\n${line}\nPage ${i + 1}`,
    );
    const cleaned = pages.map(
      (page) =>
        cleanTextWithStats(page, {
          removeHeaders: true, removeUrls: false, dehyphenate: true,
          deduplicate: true, scrubPii: false,
        }, pages).text,
    );
    const hypothesis = cleaned.join("\n");
    const reference = body.join("\n");
    const headerRemoved = cleaned.every((page) => !page.includes("Field Report"));
    results.extraction = {
      docs: 1,
      pages: pages.length,
      cer: round(cer(hypothesis, reference)),
      headerFooterRemoved: headerRemoved,
      note: "Synthetic text-level pages; PDF-level extraction + OCR CER measured in headless Chromium, see EVALS.md.",
    };
    expect(headerRemoved).toBe(true);
    expect(cer(hypothesis, reference)).toBeLessThan(0.05);
  });
});

describe("eval: pipeline perf envelope", () => {
  it("clean+chunk+dedup timing on synthetic books", async () => {
    const { createChunksWithStats } = await import("@/lib/chunking/chunker");
    const rand = mulberry32(99);
    const topics = Object.values(TOPICS);
    const perf: Record<string, number> = {};
    for (const pageCount of [10, 100]) {
      const pages = Array.from({ length: pageCount }, (_, i) => ({
        page: i + 1,
        text: makeChunk(rand, topics[i % topics.length], 450),
        method: "text" as const,
      }));
      const start = performance.now();
      const { chunks } = createChunksWithStats(
        [{ id: "book", name: "book.pdf", cleanedText: pages.map((p) => p.text).join("\n\n"), pages }],
        { targetTokens: 512, overlapTokens: 64, minTokens: 40 },
      );
      removeDuplicateChunks(chunks);
      perf[`pages${pageCount}Ms`] = Math.round(performance.now() - start);
      perf[`pages${pageCount}Chunks`] = chunks.length;
    }
    results.perf = perf;
    expect(perf.pages100Ms).toBeLessThan(30000);
  });
});

describe("eval: write results", () => {
  it("commits results.json", () => {
    results.generatedAt = new Date().toISOString();
    results.methodology =
      "Synthetic deterministic corpora from evals/corpus.ts; see EVALS.md for limits. OCR CER from headless-Chromium ticket-0 run recorded in EVALS.md.";
    writeFileSync(new URL("./results.json", import.meta.url), `${JSON.stringify(results, null, 2)}\n`);
    expect(Object.keys(results).length).toBeGreaterThan(3);
  });
});
