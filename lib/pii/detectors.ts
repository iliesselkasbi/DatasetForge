import { parsePhoneNumberFromString } from "libphonenumber-js";
import type { PiiFinding, PiiType } from "@/lib/types";

/**
 * PII detector registry (Phase 1, spec §3.2).
 *
 * Design rule: candidates come from regexes, acceptance comes from
 * validation (libphonenumber isValid, SSA ranges, Luhn, IBAN mod-97,
 * octet ranges). That is what kills the old phone regex's false
 * positives on dates, ISBNs, and order numbers. Names/addresses are
 * deliberately NOT detected: regex cannot do NER honestly, and the
 * compromise.js experiment is gated on eval F1 (see EVALS.md).
 */

export const PII_LABELS: Record<PiiType, string> = {
  email: "[EMAIL]",
  phone: "[PHONE]",
  ssn: "[SSN]",
  credit_card: "[CREDIT_CARD]",
  ip: "[IP]",
  iban: "[IBAN]",
  api_key: "[API_KEY]",
  dob: "[DOB]",
};

interface Candidate {
  type: PiiType;
  start: number;
  end: number;
  text: string;
  confidence: number;
  detector: string;
  /** Lower wins when spans overlap. */
  priority: number;
}

function collect(
  text: string,
  pattern: RegExp,
  make: (match: RegExpExecArray) => Candidate | null,
  out: Candidate[],
): void {
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const candidate = make(match);
    if (candidate) out.push(candidate);
    if (match[0].length === 0) pattern.lastIndex += 1;
  }
}

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

export function ssnValid(area: number, group: number, serial: number): boolean {
  // SSA assignment rules: area 001-665 and 667-899 (666 and 900-999 never
  // assigned as SSNs; 900-999 are ITINs), group 01-99, serial 0001-9999.
  return (
    area >= 1 && area <= 899 && area !== 666 && group >= 1 && group <= 99 &&
    serial >= 1 && serial <= 9999
  );
}

export function ibanValid(raw: string): boolean {
  const iban = raw.replace(/\s/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  if (iban.length < 15 || iban.length > 34) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const value = char >= "A" && char <= "Z" ? String(char.charCodeAt(0) - 55) : char;
    for (const digit of value) remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
  }
  return remainder === 1;
}

const DETECTORS: Array<(text: string, out: Candidate[]) => void> = [
  // API keys: known prefixes, plus explicit "api_key = ..." assignments.
  (text, out) =>
    collect(
      text,
      /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,})\b/g,
      (m) => ({ type: "api_key", start: m.index, end: m.index + m[0].length, text: m[0], confidence: 0.97, detector: "known-prefix", priority: 0 }),
      out,
    ),
  (text, out) =>
    collect(
      text,
      /\bapi[_-]?key\s*[:=]\s*["']?([A-Za-z0-9_\-]{16,})["']?/gi,
      (m) => {
        const start = m.index + m[0].indexOf(m[1]);
        return { type: "api_key", start, end: start + m[1].length, text: m[1], confidence: 0.9, detector: "assignment-context", priority: 0 };
      },
      out,
    ),
  (text, out) =>
    collect(
      text,
      /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
      (m) => ({ type: "email", start: m.index, end: m.index + m[0].length, text: m[0], confidence: 0.98, detector: "email-regex", priority: 1 }),
      out,
    ),
  (text, out) =>
    collect(
      text,
      /\b[A-Za-z]{2}\d{2}(?:\s?[A-Za-z0-9]{4}){2,7}(?:\s?[A-Za-z0-9]{1,3})?\b/g,
      (m) =>
        ibanValid(m[0])
          ? { type: "iban", start: m.index, end: m.index + m[0].length, text: m[0], confidence: 0.99, detector: "iban-mod97", priority: 2 }
          : null,
      out,
    ),
  (text, out) =>
    collect(
      text,
      /\b(?:\d[ -]?){12,18}\d\b/g,
      (m) => {
        const digits = m[0].replace(/\D/g, "");
        if (digits.length < 13 || digits.length > 19) return null;
        // Require grouping or a known issuer prefix so long order IDs
        // that happen to pass Luhn are less likely to be eaten.
        const grouped = /[ -]/.test(m[0].trim());
        const issuer = /^(?:4|5[1-5]|3[47]|6(?:011|5)|2[2-7])/.test(digits);
        if (!grouped && !issuer) return null;
        return luhnValid(digits)
          ? { type: "credit_card", start: m.index, end: m.index + m[0].length, text: m[0], confidence: 0.97, detector: "luhn", priority: 3 }
          : null;
      },
      out,
    ),
  (text, out) =>
    collect(
      text,
      /\b(\d{3})-(\d{2})-(\d{4})\b/g,
      (m) =>
        ssnValid(Number(m[1]), Number(m[2]), Number(m[3]))
          ? { type: "ssn", start: m.index, end: m.index + m[0].length, text: m[0], confidence: 0.95, detector: "ssa-ranges", priority: 4 }
          : null,
      out,
    ),
  // Dates of birth only in explicit context; bare dates are data.
  (text, out) =>
    collect(
      text,
      /\b(?:DOB|date of birth|born(?: on)?)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4})/gi,
      (m) => {
        const start = m.index + m[0].indexOf(m[1]);
        return { type: "dob", start, end: start + m[1].length, text: m[1], confidence: 0.92, detector: "dob-context", priority: 5 };
      },
      out,
    ),
  // Phones: candidates must carry formatting (+, parens, separators) and
  // pass libphonenumber validation. Bare digit runs are order IDs until
  // proven otherwise.
  (text, out) =>
    collect(
      text,
      /(?:\+\d{1,3}[\s().-]?)?(?:\(\d{3}\)\s?|\d{3}[.-])\d{3}[.-]\d{4}\b|\+\d{1,3}(?:[\s().-]\d{2,4}){2,4}\b/g,
      (m) => {
        const parsed = parsePhoneNumberFromString(m[0], "US");
        return parsed?.isValid()
          ? { type: "phone", start: m.index, end: m.index + m[0].length, text: m[0], confidence: 0.96, detector: "libphonenumber", priority: 6 }
          : null;
      },
      out,
    ),
  (text, out) =>
    collect(
      text,
      /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
      (m) =>
        m[0].split(".").every((octet) => Number(octet) <= 255)
          ? { type: "ip", start: m.index, end: m.index + m[0].length, text: m[0], confidence: 0.95, detector: "ipv4-octets", priority: 7 }
          : null,
      out,
    ),
  (text, out) =>
    collect(
      text,
      /\b(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}\b|\b(?:[0-9a-fA-F]{1,4}:){1,7}:[0-9a-fA-F]{1,4}\b/g,
      (m) => ({ type: "ip", start: m.index, end: m.index + m[0].length, text: m[0], confidence: 0.95, detector: "ipv6", priority: 7 }),
      out,
    ),
];

export interface DetectOptions {
  sourceId?: string;
  sourceName?: string;
  page?: number;
  rejectedIds?: ReadonlySet<string> | readonly string[];
}

function findingId(sourceId: string, page: number, candidate: Candidate): string {
  let hash = 2166136261;
  const key = `${sourceId}|${page}|${candidate.start}|${candidate.type}|${candidate.text}`;
  for (const char of key) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return `pii-${(hash >>> 0).toString(16)}`;
}

/** Detect PII spans; overlaps resolved by detector priority, then length. */
export function detectPii(text: string, options: DetectOptions = {}): PiiFinding[] {
  const candidates: Candidate[] = [];
  for (const detector of DETECTORS) detector(text, candidates);
  candidates.sort(
    (a, b) => a.priority - b.priority || (b.end - b.start) - (a.end - a.start) || a.start - b.start,
  );
  const kept: Candidate[] = [];
  for (const candidate of candidates) {
    if (kept.some((k) => candidate.start < k.end && k.start < candidate.end)) continue;
    kept.push(candidate);
  }
  kept.sort((a, b) => a.start - b.start);
  const rejected = new Set(options.rejectedIds ?? []);
  return kept.map((candidate) => {
    const id = findingId(options.sourceId ?? "", options.page ?? 0, candidate);
    return {
      id,
      type: candidate.type,
      start: candidate.start,
      end: candidate.end,
      text: candidate.text,
      context: text.slice(Math.max(0, candidate.start - 40), candidate.end + 40).replace(/\s+/g, " "),
      confidence: candidate.confidence,
      detector: candidate.detector,
      sourceId: options.sourceId,
      sourceName: options.sourceName,
      page: options.page,
      accepted: !rejected.has(id),
    };
  });
}

/** Replace accepted findings with typed labels; rejected spans stay verbatim. */
export function applyRedactions(text: string, findings: PiiFinding[]): string {
  let result = text;
  const accepted = findings.filter((f) => f.accepted).sort((a, b) => b.start - a.start);
  for (const finding of accepted) {
    result = result.slice(0, finding.start) + PII_LABELS[finding.type] + result.slice(finding.end);
  }
  return result;
}
