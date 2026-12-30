import { jaccardSets, shingleSet } from "@/lib/cleaning/dedup";
import type { DatasetRow } from "@/lib/types";

/**
 * Leakage-safe train/validation/test splitting (spec §4.2).
 *
 * Rows are first grouped into near-duplicate clusters (union-find over
 * word-shingle Jaccard similarity, reusing lib/cleaning/dedup). A cluster is
 * the atomic unit of assignment, so near-duplicates can never straddle
 * splits and inflate validation/test scores. Clusters are then assigned
 * greedily, largest first, stratified by each cluster's dominant source
 * when the dataset has more than one source. A seeded mulberry32 shuffle
 * makes the whole thing reproducible: same rows + same seed + same ratios
 * => identical assignment.
 */

export type SplitName = "train" | "validation" | "test";

export interface SplitRatios {
  train: number;
  validation: number;
  test: number;
}

export interface SplitOptions {
  /** Seed for the deterministic shuffle. Default 42. */
  seed?: number;
  /** Split proportions; normalized to sum to 1. Default 90/5/5. */
  ratios?: Partial<SplitRatios>;
  /**
   * Near-duplicate Jaccard threshold: rows at or above it are clustered
   * together. Must be in (0, 1]. Default 0.5, matching the dedup default
   * chosen by the Phase 1 sweep (EVALS.md).
   */
  threshold?: number;
}

export interface SplitResult {
  train: DatasetRow[];
  validation: DatasetRow[];
  test: DatasetRow[];
  /** Row id -> split it was assigned to. Assumes row ids are unique. */
  assignment: Record<string, SplitName>;
  counts: Record<SplitName, number>;
  /** Normalized ratios actually used (sum to 1). */
  ratios: SplitRatios;
  seed: number;
  threshold: number;
  /** Number of near-duplicate clusters found (<= row count). */
  clusterCount: number;
  /** Human-readable caveats: tiny datasets, empty splits, skewed sizes… */
  warnings: string[];
}

export const DEFAULT_SPLIT_RATIOS: SplitRatios = {
  train: 0.9,
  validation: 0.05,
  test: 0.05,
};
export const DEFAULT_SPLIT_SEED = 42;
export const DEFAULT_SPLIT_THRESHOLD = 0.5;

const SPLIT_NAMES: SplitName[] = ["train", "validation", "test"];

/** Small, fast, seedable PRNG; identical sequence on every platform. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Text a row is clustered on: whichever content fields it carries. */
function rowText(row: DatasetRow): string {
  const parts = [row.text, row.instruction, row.input, row.output];
  if (row.conversations?.length) {
    parts.push(...row.conversations.map((turn) => turn.value));
  }
  return parts.filter((part) => part && part.trim()).join("\n");
}

class UnionFind {
  private parent: number[];
  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }
  find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) root = this.parent[root];
    while (this.parent[x] !== root) {
      const next = this.parent[x];
      this.parent[x] = root;
      x = next;
    }
    return root;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[Math.max(ra, rb)] = Math.min(ra, rb);
  }
}

/**
 * Posting lists longer than this are treated as boilerplate (running
 * headers, license blocks…) and do not generate candidate pairs by
 * counting; instead each member is compared once against the list's first
 * member ("star" comparison), so a giant identical/near-identical cluster
 * still unions together without quadratic pair generation.
 */
const MAX_POSTING = 128;

/**
 * Group row indices into near-duplicate clusters.
 *
 * Candidate generation is via a shingle inverted index, never naive
 * O(n^2) full-text comparison: a pair is only verified (exact Jaccard on
 * cached shingle sets) if the rows share enough shingles that reaching
 * `threshold` is arithmetically possible, i.e.
 * shared >= threshold * (|A| + |B|) / (1 + threshold). Exact duplicates
 * are unioned by normalized-text fingerprint first, which also covers
 * empty/whitespace-only rows (they have no shingles).
 */
export function clusterNearDuplicates(
  rows: DatasetRow[],
  threshold: number = DEFAULT_SPLIT_THRESHOLD,
): number[][] {
  const n = rows.length;
  const uf = new UnionFind(n);
  const texts = rows.map(rowText);
  const signatures = texts.map((text) => shingleSet(text));

  // Exact duplicates (including all-empty rows) always cluster.
  const byFingerprint = new Map<string, number>();
  texts.forEach((text, index) => {
    const key = text.toLocaleLowerCase().normalize("NFKC").replace(/\s+/g, " ").trim();
    const first = byFingerprint.get(key);
    if (first === undefined) byFingerprint.set(key, index);
    else uf.union(first, index);
  });

  // Shingle inverted index.
  const postings = new Map<number, number[]>();
  signatures.forEach((signature, index) => {
    for (const shingle of signature) {
      const posting = postings.get(shingle);
      if (posting) posting.push(index);
      else postings.set(shingle, [index]);
    }
  });

  for (let i = 0; i < n; i += 1) {
    if (!signatures[i].size) continue;
    const sharedCounts = new Map<number, number>();
    const starCandidates = new Set<number>();
    let skippedShingles = 0;
    for (const shingle of signatures[i]) {
      const posting = postings.get(shingle) ?? [];
      if (posting.length > MAX_POSTING) {
        skippedShingles += 1;
        if (posting[0] !== i) starCandidates.add(posting[0]);
        continue;
      }
      for (const j of posting) {
        if (j > i) sharedCounts.set(j, (sharedCounts.get(j) ?? 0) + 1);
      }
    }

    const verify = (j: number) => {
      if (uf.find(i) === uf.find(j)) return;
      if (jaccardSets(signatures[i], signatures[j]) >= threshold) uf.union(i, j);
    };

    for (const [j, shared] of sharedCounts) {
      // Prune pairs that cannot reach the threshold. `shared` undercounts
      // by at most the boilerplate shingles we skipped, hence the slack.
      const required =
        (threshold * (signatures[i].size + signatures[j].size)) / (1 + threshold);
      if (shared + skippedShingles >= required) verify(j);
    }
    for (const j of starCandidates) verify(j);
  }

  const clusters = new Map<number, number[]>();
  for (let i = 0; i < n; i += 1) {
    const root = uf.find(i);
    const cluster = clusters.get(root);
    if (cluster) cluster.push(i);
    else clusters.set(root, [i]);
  }
  // Deterministic cluster order: by first row index.
  return [...clusters.values()].sort((a, b) => a[0] - b[0]);
}

function normalizeRatios(
  input: Partial<SplitRatios> | undefined,
  warnings: string[],
): SplitRatios {
  const merged: SplitRatios = { ...DEFAULT_SPLIT_RATIOS, ...input };
  for (const name of SPLIT_NAMES) {
    const value = merged[name];
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(`Split ratio for "${name}" must be a finite number >= 0, got ${value}.`);
    }
  }
  const sum = merged.train + merged.validation + merged.test;
  if (sum <= 0) {
    throw new RangeError("Split ratios must not all be zero.");
  }
  if (Math.abs(sum - 1) > 1e-9) {
    warnings.push(
      `Split ratios summed to ${Number(sum.toFixed(4))}; normalized to ` +
        SPLIT_NAMES.map((name) => `${name} ${(merged[name] / sum).toFixed(3)}`).join(", ") +
        ".",
    );
  }
  return {
    train: merged.train / sum,
    validation: merged.validation / sum,
    test: merged.test / sum,
  };
}

/** Largest-remainder apportionment of `total` rows across the splits. */
function apportion(total: number, ratios: SplitRatios): Record<SplitName, number> {
  const exact = SPLIT_NAMES.map((name) => ({ name, value: total * ratios[name] }));
  const result = Object.fromEntries(
    exact.map(({ name, value }) => [name, Math.floor(value)]),
  ) as Record<SplitName, number>;
  let remainder = total - SPLIT_NAMES.reduce((sum, name) => sum + result[name], 0);
  const byFraction = [...exact].sort(
    (a, b) => b.value - Math.floor(b.value) - (a.value - Math.floor(a.value)),
  );
  for (const { name } of byFraction) {
    if (remainder <= 0) break;
    result[name] += 1;
    remainder -= 1;
  }
  return result;
}

interface Cluster {
  indices: number[];
  /** Most common row.source in the cluster (ties: lexicographically first). */
  dominantSource: string;
  split?: SplitName;
}

function dominantSource(rows: DatasetRow[], indices: number[]): string {
  const counts = new Map<string, number>();
  for (const index of indices) {
    const source = rows[index].source || "(unknown source)";
    counts.set(source, (counts.get(source) ?? 0) + 1);
  }
  return [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  )[0][0];
}

export function splitRows(rows: DatasetRow[], options: SplitOptions = {}): SplitResult {
  const warnings: string[] = [];
  const seed = options.seed ?? DEFAULT_SPLIT_SEED;
  if (!Number.isFinite(seed)) {
    throw new RangeError(`Split seed must be a finite number, got ${seed}.`);
  }
  const threshold = options.threshold ?? DEFAULT_SPLIT_THRESHOLD;
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new RangeError(`Near-duplicate threshold must be in (0, 1], got ${threshold}.`);
  }
  const ratios = normalizeRatios(options.ratios, warnings);
  const n = rows.length;

  const finish = (clusters: Cluster[]): SplitResult => {
    const splits: Record<SplitName, DatasetRow[]> = { train: [], validation: [], test: [] };
    const assignment: Record<string, SplitName> = {};
    // Preserve original row order inside each split.
    const splitByIndex = new Map<number, SplitName>();
    for (const cluster of clusters) {
      for (const index of cluster.indices) splitByIndex.set(index, cluster.split ?? "train");
    }
    rows.forEach((row, index) => {
      const split = splitByIndex.get(index) ?? "train";
      splits[split].push(row);
      assignment[row.id] = split;
    });
    return {
      ...splits,
      assignment,
      counts: {
        train: splits.train.length,
        validation: splits.validation.length,
        test: splits.test.length,
      },
      ratios,
      seed,
      threshold,
      clusterCount: clusters.length,
      warnings,
    };
  };

  if (n === 0) {
    warnings.push("Dataset is empty; all splits are empty.");
    return finish([]);
  }

  const clusters: Cluster[] = clusterNearDuplicates(rows, threshold).map((indices) => ({
    indices,
    dominantSource: dominantSource(rows, indices),
  }));

  if (n < 3) {
    warnings.push(
      `Dataset has only ${n} row${n === 1 ? "" : "s"}; everything was assigned to train ` +
        "so no split is a meaningless singleton. Add more rows to get validation/test splits.",
    );
    clusters.forEach((cluster) => (cluster.split = "train"));
    return finish(clusters);
  }

  // Global targets, with a floor of 1 row for every split the user asked
  // for (ratio > 0) when the dataset is big enough to allow it.
  const targets = apportion(n, ratios);
  const positiveSplits = SPLIT_NAMES.filter((name) => ratios[name] > 0);
  for (const name of positiveSplits) {
    if (targets[name] > 0) continue;
    const donor = SPLIT_NAMES.filter((other) => targets[other] > 1).sort(
      (a, b) => targets[b] - targets[a],
    )[0];
    if (!donor) break;
    targets[donor] -= 1;
    targets[name] = 1;
    warnings.push(
      `The ${name} ratio would produce 0 rows out of ${n}; assigned 1 row so the split is not empty.`,
    );
  }

  const largestCluster = Math.max(...clusters.map((c) => c.indices.length));
  const smallestTarget = Math.min(
    ...positiveSplits.map((name) => targets[name]).filter((t) => t > 0),
  );
  if (clusters.length === 1) {
    warnings.push(
      "All rows form a single near-duplicate cluster, so they were kept in one split " +
        "to avoid train/test leakage; the other splits are empty.",
    );
  } else if (largestCluster > smallestTarget) {
    warnings.push(
      `The largest near-duplicate cluster has ${largestCluster} rows, more than the smallest ` +
        `split target (${smallestTarget} rows); split sizes may deviate from the requested ratios ` +
        "because clusters are never divided.",
    );
  }

  // Stratify by dominant source when there is more than one source;
  // a single-source dataset is one stratum, which degenerates gracefully.
  const rng = mulberry32(seed);
  const strata = new Map<string, Cluster[]>();
  for (const cluster of clusters) {
    const stratum = strata.get(cluster.dominantSource);
    if (stratum) stratum.push(cluster);
    else strata.set(cluster.dominantSource, [cluster]);
  }
  const multipleSources = strata.size > 1;

  const assigned: Record<SplitName, number> = { train: 0, validation: 0, test: 0 };
  // Deterministic stratum order regardless of row order.
  for (const source of [...strata.keys()].sort()) {
    const stratumClusters = strata.get(source)!;
    // Seeded shuffle, then largest-first (stable sort keeps shuffle order
    // among equal sizes) so big clusters get placed while there is room.
    for (let i = stratumClusters.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [stratumClusters[i], stratumClusters[j]] = [stratumClusters[j], stratumClusters[i]];
    }
    stratumClusters.sort((a, b) => b.indices.length - a.indices.length);

    const stratumTotal = stratumClusters.reduce((sum, c) => sum + c.indices.length, 0);
    const remaining = multipleSources
      ? apportion(stratumTotal, ratios)
      : { ...targets };

    for (const cluster of stratumClusters) {
      // Split with the largest unmet stratum deficit; ties broken by the
      // largest global deficit, then by SPLIT_NAMES order. Zero-ratio
      // splits are never candidates.
      let best: SplitName | undefined;
      for (const name of positiveSplits) {
        if (
          best === undefined ||
          remaining[name] > remaining[best] ||
          (remaining[name] === remaining[best] &&
            targets[name] - assigned[name] > targets[best] - assigned[best])
        ) {
          best = name;
        }
      }
      cluster.split = best ?? "train";
      remaining[cluster.split] -= cluster.indices.length;
      assigned[cluster.split] += cluster.indices.length;
    }
  }

  // Repair: a requested split must not end up empty if some other split
  // can spare a whole cluster (e.g. per-source rounding starved `test`).
  for (const name of positiveSplits) {
    if (assigned[name] > 0) continue;
    const donorClusters = clusters
      .filter(
        (cluster) =>
          cluster.split !== name &&
          // Donor split stays non-empty if the user asked for it.
          (ratios[cluster.split!] === 0 ||
            assigned[cluster.split!] - cluster.indices.length >= 1),
      )
      .sort(
        (a, b) =>
          // Prefer taking from the split furthest above its target…
          assigned[b.split!] - targets[b.split!] - (assigned[a.split!] - targets[a.split!]) ||
          // …and move the smallest such cluster.
          a.indices.length - b.indices.length ||
          a.indices[0] - b.indices[0],
      );
    const moving = donorClusters[0];
    if (!moving) {
      warnings.push(
        `The ${name} split is empty: no near-duplicate cluster could be moved into it ` +
          "without emptying another split or dividing a cluster.",
      );
      continue;
    }
    assigned[moving.split!] -= moving.indices.length;
    moving.split = name;
    assigned[name] += moving.indices.length;
    warnings.push(
      `Moved a ${moving.indices.length}-row cluster into ${name} so the split is not empty.`,
    );
  }

  const deviating = SPLIT_NAMES.filter(
    (name) => Math.abs(assigned[name] - targets[name]) > Math.max(2, n * 0.1),
  );
  if (deviating.length && clusters.length > 1) {
    warnings.push(
      "Split sizes deviate from the requested ratios (" +
        SPLIT_NAMES.map((name) => `${name} ${assigned[name]}/${targets[name]} target`).join(", ") +
        ") because near-duplicate clusters are kept whole.",
    );
  }

  return finish(clusters);
}
