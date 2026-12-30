"use client";

import type { PiiFinding, PiiType } from "@/lib/types";

const TYPE_LABELS: Record<PiiType, string> = {
  email: "Emails",
  phone: "Phones",
  ssn: "SSNs",
  credit_card: "Credit cards",
  ip: "IP addresses",
  iban: "IBANs",
  api_key: "API keys",
  dob: "Dates of birth",
};

/**
 * PII review panel (spec §3.2): every redaction is listed with context;
 * rejecting a finding rebuilds the dataset with that span kept verbatim.
 * No redaction without a listed finding.
 */
export function PiiReview({
  findings,
  disabled,
  onToggle,
  onBulk,
}: {
  findings: PiiFinding[];
  disabled: boolean;
  onToggle: (finding: PiiFinding) => void;
  onBulk: (type: PiiType, accept: boolean) => void;
}) {
  if (!findings.length) return null;
  const byType = new Map<PiiType, PiiFinding[]>();
  for (const finding of findings) {
    const list = byType.get(finding.type) ?? [];
    list.push(finding);
    byType.set(finding.type, list);
  }
  const accepted = findings.filter((finding) => finding.accepted).length;

  return (
    <section className="card pii-review" aria-label="PII review">
      <div className="section-heading">
        <h2>PII review</h2>
      </div>
      <div className="pii-summary">
        <span className="pii-chip">{findings.length} found</span>
        <span className="pii-chip is-redacted">{accepted} redacted</span>
        <span className="pii-chip is-kept">{findings.length - accepted} kept</span>
      </div>
      <p className="muted-note">
        Uncheck anything that should stay verbatim. Names and addresses are
        not detected — check those manually.
      </p>
      {[...byType.entries()].map(([type, list]) => (
        <details className="pii-group" key={type} open={list.length <= 8}>
          <summary>
            {TYPE_LABELS[type]} ({list.length})
          </summary>
          <div className="pii-bulk">
            <button type="button" className="text-link" disabled={disabled} onClick={() => onBulk(type, true)}>
              Redact all
            </button>
            <button type="button" className="text-link" disabled={disabled} onClick={() => onBulk(type, false)}>
              Keep all
            </button>
          </div>
          <ul className="pii-list">
            {list.slice(0, 100).map((finding) => (
              <li key={finding.id} className={finding.accepted ? "" : "pii-kept"}>
                <label>
                  <input
                    type="checkbox"
                    checked={finding.accepted}
                    disabled={disabled}
                    onChange={() => onToggle(finding)}
                  />
                  <span className="pii-text">{finding.text}</span>
                  <span className="pii-state">{finding.accepted ? "Redacted" : "Kept"}</span>
                </label>
                <span className="pii-context pii-context-meta" title={finding.context}>
                  {finding.sourceName}
                  {finding.page ? ` p.${finding.page}` : ""} · {finding.detector} ·{" "}
                  {Math.round(finding.confidence * 100)}%
                </span>
                <span className="pii-context">…{finding.context}…</span>
              </li>
            ))}
          </ul>
          {list.length > 100 && <p className="muted-note">Showing first 100 of {list.length}.</p>}
        </details>
      ))}
    </section>
  );
}
