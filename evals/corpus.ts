import type { PiiType } from "@/lib/types";

/**
 * Synthetic eval corpus (spec §3.1). Everything is generated
 * deterministically in code — no scraped text, no hand-waved fixtures.
 * PII spans are labeled by construction: documents are assembled from
 * segments, so offsets are exact.
 */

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

export interface LabeledSpan {
  type: PiiType;
  start: number;
  end: number;
  text: string;
}

export interface PiiDoc {
  text: string;
  spans: LabeledSpan[];
}

class DocBuilder {
  text = "";
  spans: LabeledSpan[] = [];
  add(segment: string): this {
    this.text += segment;
    return this;
  }
  entity(type: PiiType, value: string): this {
    this.spans.push({ type, start: this.text.length, end: this.text.length + value.length, text: value });
    this.text += value;
    return this;
  }
}

const FIRST = ["jane", "marcus", "priya", "tom", "aisha", "leo", "nina", "sam", "omar", "emma"];
const LAST = ["doe", "smith", "patel", "garcia", "kim", "novak", "haddad", "brown", "lee", "rossi"];
const DOMAINS = ["example.com", "clinic.org", "university.edu", "legal-aid.net", "newsroom.io"];
const AREAS = ["415", "212", "312", "646", "206", "512", "617", "303", "718", "929"];

function luhnCheckDigit(partial: string): string {
  let sum = 0;
  let double = true;
  for (let i = partial.length - 1; i >= 0; i -= 1) {
    let d = partial.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return String((10 - (sum % 10)) % 10);
}

const IBANS = [
  "DE89 3704 0044 0532 0130 00",
  "GB29 NWBK 6016 1331 9268 19",
  "FR14 2004 1010 0505 0001 3M02 606",
  "DE89370400440532013000",
  "GB29NWBK60161331926819",
];

/** Hard negatives: look like PII, are not (or not valid). Unlabeled on purpose. */
const HARD_NEGATIVES = [
  "the meeting moved to 2026-12-29 at noon",
  "ISBN 978-3-16-148410-0 is on the back cover",
  "order #1234567890 shipped yesterday",
  "the invoice total was $1,234.56 including tax",
  "version 1.2.3 fixed the parser",
  "call the 123-456-7890 extension desk", // invalid area code
  "reference 666-12-3456 is not an SSN", // never-assigned area
  "reference 900-12-3456 is an ITIN range, not an SSN",
  "reference 123-00-6789 has an invalid group",
  "card 4111-1111-1111-1112 fails the checksum",
  "host 999.12.4.1 does not exist",
  "host 256.0.0.1 is not an address",
  "email the list at team@internal for details", // no TLD
  "the ratio improved to 3.14159 in trials",
  "pages 112-118 cover the method",
  "the grant ran 2019-2024 across sites",
  "ticket 415-123-4567 was closed", // invalid exchange
  "DE00 3704 0044 0532 0130 00 is a mistyped IBAN",
];

export function buildPiiCorpus(seed = 42): PiiDoc[] {
  const rand = mulberry32(seed);
  const pick = <T,>(items: T[]): T => items[Math.floor(rand() * items.length)];
  const digits = (n: number) =>
    Array.from({ length: n }, () => Math.floor(rand() * 10)).join("");
  const docs: PiiDoc[] = [];

  for (let docIndex = 0; docIndex < 40; docIndex += 1) {
    const doc = new DocBuilder();
    doc.add(`Case notes ${docIndex + 1} for ${pick(["Jane Doe", "Marcus Smith", "Priya Patel", "Tom Garcia"])}. `);
    // One entity of each structured type per document = 320 labeled spans.
    const email = docIndex % 5 === 4
      ? `${pick(FIRST)}+intake${docIndex}@${pick(DOMAINS)}`
      : `${pick(FIRST)}.${pick(LAST)}${docIndex}@${pick(DOMAINS)}`;
    doc.add("Contact ").entity("email", email).add(" for intake. ");
    const phoneFormats = [
      `(${pick(AREAS)}) ${200 + Math.floor(rand() * 700)}-${digits(4)}`,
      `${pick(AREAS)}-${200 + Math.floor(rand() * 700)}-${digits(4)}`,
      `+1 ${pick(AREAS)} ${200 + Math.floor(rand() * 700)} ${digits(4)}`,
      `+44 20 7946 ${digits(4)}`,
      `${pick(AREAS)}.${200 + Math.floor(rand() * 700)}.${digits(4)}`,
    ];
    doc.add("Phone: ").entity("phone", pick(phoneFormats)).add(". ");
    const area = 1 + Math.floor(rand() * 665);
    doc.add("SSN ").entity("ssn", `${String(area).padStart(3, "0")}-${String(1 + Math.floor(rand() * 99)).padStart(2, "0")}-${String(1 + Math.floor(rand() * 9999)).padStart(4, "0")}`).add(" on file. ");
    const cardPrefix = pick(["4", "55", "37", "6011"]);
    const cardBase = cardPrefix + digits(15 - cardPrefix.length);
    const card = cardBase + luhnCheckDigit(cardBase);
    const grouped = card.replace(/(\d{4})(?=\d)/g, "$1-");
    doc.add("Card ").entity("credit_card", docIndex % 2 ? grouped : card).add(" charged. ");
    const ip = docIndex % 4 === 2
      ? `2001:db8:${Math.floor(rand() * 65535).toString(16)}:0:0:0:0:${1 + Math.floor(rand() * 255)}`
      : `${1 + Math.floor(rand() * 223)}.${Math.floor(rand() * 256)}.${Math.floor(rand() * 256)}.${1 + Math.floor(rand() * 254)}`;
    doc.add("Server ").entity("ip", ip).add(" logged it. ");
    const iban = pick(IBANS);
    doc.add("IBAN ").entity("iban", docIndex % 4 === 3 ? iban.toLowerCase() : iban).add(" for payout. ");
    const keyFormats = [
      `sk-${Array.from({ length: 24 }, () => "abcdefghjkmnpqrstuvwxyz23456789"[Math.floor(rand() * 31)]).join("")}`,
      `ghp_${Array.from({ length: 36 }, () => "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789"[Math.floor(rand() * 56)]).join("")}`,
      `AKIA${Array.from({ length: 16 }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[Math.floor(rand() * 32)]).join("")}`,
    ];
    doc.add("Key ").entity("api_key", pick(keyFormats)).add(" was rotated. ");
    const dobFormats = [
      `${1950 + Math.floor(rand() * 60)}-${String(1 + Math.floor(rand() * 12)).padStart(2, "0")}-${String(1 + Math.floor(rand() * 28)).padStart(2, "0")}`,
      `${1 + Math.floor(rand() * 12)}/${1 + Math.floor(rand() * 28)}/${1950 + Math.floor(rand() * 60)}`,
      `${pick(["January", "March", "June", "September", "November"])} ${1 + Math.floor(rand() * 28)}, ${1950 + Math.floor(rand() * 60)}`,
    ];
    doc.add("DOB: ").entity("dob", pick(dobFormats)).add(". ");
    // Two hard negatives per document.
    doc.add(`Note: ${pick(HARD_NEGATIVES)}. `);
    doc.add(`Also, ${pick(HARD_NEGATIVES)}.`);
    docs.push({ text: doc.text, spans: doc.spans });
  }
  return docs;
}

/** The pre-Phase-1 detector: three regexes, copied faithfully for baseline. */
export function baselineDetect(text: string): LabeledSpan[] {
  const spans: LabeledSpan[] = [];
  const patterns: Array<[PiiType, RegExp]> = [
    ["email", /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi],
    ["ip", /\b(?:\d{1,3}\.){3}\d{1,3}\b/g],
    ["phone", /\b(?:\+?\d[\d\s().-]{7,}\d)\b/g],
  ];
  for (const [type, pattern] of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      spans.push({ type, start: match.index, end: match.index + match[0].length, text: match[0] });
    }
  }
  return spans;
}

export interface SpanScore {
  precision: number;
  recall: number;
  f1: number;
  tp: number;
  fp: number;
  fn: number;
}

export function scoreSpans(
  predicted: LabeledSpan[],
  truth: LabeledSpan[],
): { overall: SpanScore; perType: Record<string, SpanScore> } {
  const key = (s: LabeledSpan) => `${s.type}|${s.start}|${s.end}`;
  const truthKeys = new Set(truth.map(key));
  const predKeys = new Set(predicted.map(key));
  const make = (tp: number, fp: number, fn: number): SpanScore => {
    const precision = tp + fp ? tp / (tp + fp) : 1;
    const recall = tp + fn ? tp / (tp + fn) : 1;
    return {
      precision, recall,
      f1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0,
      tp, fp, fn,
    };
  };
  const types = [...new Set([...truth, ...predicted].map((s) => s.type))];
  const perType: Record<string, SpanScore> = {};
  for (const type of types) {
    const t = truth.filter((s) => s.type === type);
    const p = predicted.filter((s) => s.type === type);
    const tp = p.filter((s) => truthKeys.has(key(s))).length;
    perType[type] = make(tp, p.length - tp, t.length - tp);
  }
  const tp = predicted.filter((s) => truthKeys.has(key(s))).length;
  void predKeys;
  return { overall: make(tp, predicted.length - tp, truth.length - tp), perType };
}

/** Levenshtein character error rate. */
export function cer(hypothesis: string, reference: string): number {
  const a = hypothesis;
  const b = reference;
  if (!b.length) return a.length ? 1 : 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        prev[j] + 1,
        current[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = current;
  }
  return prev[b.length] / b.length;
}
