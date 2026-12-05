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

function shingles(text: string): Set<string> {
  const words = normalize(text).split(" ").filter(Boolean);
  const grams = new Set<string>();
  for (let i = 0; i <= words.length - 5; i += 1) {
    grams.add(words.slice(i, i + 5).join(" "));
  }
  if (!grams.size && words.length) grams.add(words.join(" "));
  return grams;
}

function jaccard(left: Set<string>, right: Set<string>): number {
  let intersection = 0;
  for (const item of left) if (right.has(item)) intersection += 1;
  const union = left.size + right.size - intersection;
  return union ? intersection / union : 1;
}

export function removeDuplicateChunks<T extends { text: string }>(
  chunks: T[],
  threshold = 0.85,
): { chunks: T[]; removed: number } {
  const kept: T[] = [];
  const fingerprints = new Set<string>();
  const signatures: Set<string>[] = [];

  for (const chunk of chunks) {
    const key = fingerprint(chunk.text);
    if (fingerprints.has(key)) continue;
    const signature = shingles(chunk.text);
    if (signatures.some((existing) => jaccard(existing, signature) > threshold)) continue;
    fingerprints.add(key);
    signatures.push(signature);
    kept.push(chunk);
  }

  return { chunks: kept, removed: chunks.length - kept.length };
}
