function normalize(text: string): string {
  return text.toLocaleLowerCase().normalize("NFKC").replace(/\s+/g, " ").trim();
}

function fingerprint(text: string): string {
  let hash = 2166136261;
  for (const char of normalize(text)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function shingles(text: string): Set<number> {
  const words = normalize(text).split(" ").filter(Boolean);
  const grams = new Set<number>();
  for (let i = 0; i <= words.length - 5; i += 1) {
    let hash = 2166136261;
    for (const char of words.slice(i, i + 5).join(" ")) {
      hash ^= char.charCodeAt(0);
      hash = Math.imul(hash, 16777619);
    }
    grams.add(hash >>> 0);
  }
  if (!grams.size && words.length) {
    let hash = 2166136261;
    for (const char of words.join(" ")) {
      hash ^= char.charCodeAt(0);
      hash = Math.imul(hash, 16777619);
    }
    grams.add(hash >>> 0);
  }
  return grams;
}

function jaccard(left: Set<number>, right: Set<number>): number {
  let intersection = 0;
  for (const item of left) if (right.has(item)) intersection += 1;
  const union = left.size + right.size - intersection;
  return union ? intersection / union : 1;
}

function minhashes(grams: Set<number>): number[] {
  const minima = Array.from({ length: 64 }, () => 0xffffffff);
  for (const gram of grams) {
    for (let index = 0; index < minima.length; index += 1) {
      const mixed = Math.imul(gram ^ Math.imul(index + 1, 0x9e3779b1), 0x85ebca6b) >>> 0;
      if (mixed < minima[index]) minima[index] = mixed;
    }
  }
  return minima;
}

export function removeDuplicateChunks<T extends { text: string }>(
  chunks: T[],
  threshold = 0.85,
): { chunks: T[]; removed: number } {
  const kept: T[] = [];
  const fingerprints = new Set<string>();
  const bands = Array.from({ length: 16 }, () => new Map<string, number[]>());

  for (const chunk of chunks) {
    const key = fingerprint(chunk.text);
    if (fingerprints.has(key)) continue;
    const signature = shingles(chunk.text);
    const hashes = minhashes(signature);
    const keys = Array.from({ length: bands.length }, (_, band) =>
      hashes.slice(band * 4, band * 4 + 4).join(":"),
    );
    const candidates = new Set<number>();
    for (let band = 0; band < bands.length; band += 1) {
      for (const index of bands[band].get(keys[band]) ?? []) candidates.add(index);
    }
    const duplicate = [...candidates].some((index) =>
      jaccard(shingles(kept[index].text), signature) > threshold,
    );
    if (duplicate) continue;

    fingerprints.add(key);
    const keptIndex = kept.length;
    for (let band = 0; band < bands.length; band += 1) {
      const posting = bands[band].get(keys[band]) ?? [];
      posting.push(keptIndex);
      bands[band].set(keys[band], posting);
    }
    kept.push(chunk);
  }

  return { chunks: kept, removed: chunks.length - kept.length };
}
