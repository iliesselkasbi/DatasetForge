import { describe, expect, it } from "vitest";
import { cleanTextWithStats } from "@/lib/cleaning/cleaner";
import { applyRedactions, detectPii, ibanValid, luhnValid, ssnValid } from "@/lib/pii/detectors";
import { scoreChunk } from "@/lib/quality/score";

const scrub = {
  removeHeaders: false, removeUrls: false, dehyphenate: true,
  deduplicate: true, scrubPii: true,
};

describe("PII detectors v2", () => {
  it("validates structured identifiers instead of trusting shape", () => {
    expect(luhnValid("4111111111111111")).toBe(true);
    expect(luhnValid("4111111111111112")).toBe(false);
    expect(ssnValid(123, 45, 6789)).toBe(true);
    expect(ssnValid(666, 12, 3456)).toBe(false);
    expect(ssnValid(900, 12, 3456)).toBe(false);
    expect(ibanValid("DE89 3704 0044 0532 0130 00")).toBe(true);
    expect(ibanValid("DE00 3704 0044 0532 0130 00")).toBe(false);
  });

  it("does not eat dates, ISBNs, order numbers, or invalid lookalikes", () => {
    const text =
      "Meeting 2026-12-29, ISBN 978-3-16-148410-0, order #1234567890, " +
      "total $1,234.56, ref 666-12-3456, host 999.1.1.1, version 1.2.3.";
    expect(detectPii(text)).toEqual([]);
  });

  it("finds each structured type with context and confidence", () => {
    const text =
      "Email jane.doe@example.com, call (415) 234-5678, SSN 123-45-6789, " +
      "card 4111-1111-1111-1111, host 192.168.1.10, DOB: 1990-04-12.";
    const findings = detectPii(text);
    expect(findings.map((f) => f.type)).toEqual([
      "email", "phone", "ssn", "credit_card", "ip", "dob",
    ]);
    for (const finding of findings) {
      expect(text.slice(finding.start, finding.end)).toBe(finding.text);
      expect(finding.context).toContain(finding.text);
      expect(finding.accepted).toBe(true);
    }
  });

  it("rejected findings stay verbatim; accepted redact with typed labels", () => {
    const text = "Contact jane@example.com or (415) 234-5678 today.";
    const findings = detectPii(text, { sourceId: "s", page: 1 });
    const rejected = detectPii(text, {
      sourceId: "s", page: 1, rejectedIds: [findings[0].id],
    });
    expect(applyRedactions(text, rejected)).toBe(
      "Contact jane@example.com or [PHONE] today.",
    );
    const cleaned = cleanTextWithStats(text, { ...scrub, rejectedPiiIds: [findings[0].id] }, undefined, {
      sourceId: "s", page: 1,
    });
    expect(cleaned.text).toContain("jane@example.com");
    expect(cleaned.text).toContain("[PHONE]");
    expect(cleaned.piiRedactions).toBe(1);
    expect(cleaned.piiFindings).toHaveLength(2);
  });
});

describe("chunk quality scoring", () => {
  it("scores clean prose high and garbage low with reason codes", () => {
    const clean = scoreChunk(
      "The research team measured the flow of water through the river channel " +
        "and recorded the results in the report for the study of the valley.",
    );
    expect(clean.score).toBeGreaterThan(0.7);
    const garbage = scoreChunk("x9#k $% ^&* @@ !! zz qq 12345 ### $$$ %%%");
    expect(garbage.score).toBeLessThan(0.4);
    expect(garbage.reasons.length).toBeGreaterThan(0);
  });

  it("low OCR confidence caps the score and is named", () => {
    const text =
      "The research team measured the flow of water through the river channel " +
      "and recorded the results in the report for the study of the valley.";
    const low = scoreChunk(text, 40);
    expect(low.score).toBeLessThan(scoreChunk(text, 98).score);
    expect(low.reasons).toContain("OCR_LOW_CONF");
  });
});
