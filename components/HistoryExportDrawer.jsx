"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Archive,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  History,
  Info,
  RefreshCw,
  ShieldAlert,
  X
} from "lucide-react";

const ROW_OPTIONS = [
  {
    value: "all_completed",
    title: "All completed tests",
    description: "Every finished test or test with a reviewer decision."
  },
  {
    value: "current_view",
    title: "Reviewer history",
    description: "Tests with actions, including undone decisions."
  },
  {
    value: "everything",
    title: "Everything",
    description: "Finished, watching, unknown, and app-managed tests."
  }
];

const CONTENT_OPTIONS = [
  {
    value: "workbook",
    title: "Analysis workbook",
    description: "Essential Results plus structured analysis and audit-ready tabs.",
    icon: FileSpreadsheet
  },
  {
    value: "workbook_audit",
    title: "Workbook + audit package",
    description: "Adds raw source links, signals, scans, IDs, and checksums.",
    icon: Archive
  }
];

export default function HistoryExportDrawer({
  actorName,
  inheritedFilters,
  recent,
  onClose,
  onRecentChange,
  onChangeScope
}) {
  const [rows, setRows] = useState("all_completed");
  const [contents, setContents] = useState("workbook");
  const [includeReviewerNotes, setIncludeReviewerNotes] = useState(false);
  const [override, setOverride] = useState(null);
  const [responseState, setResponseState] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [generating, setGenerating] = useState(false);
  const [generationStep, setGenerationStep] = useState("");
  const [downloadError, setDownloadError] = useState("");
  const [downloadNotice, setDownloadNotice] = useState("");
  const dialog = useRef(null);
  const scrollArea = useRef(null);
  const download = useRef(null);
  const filters = override ?? inheritedFilters;
  const request = JSON.stringify({ rows, contents, includeReviewerNotes, filters });
  // Invalidate in render, including the debounce interval before the new fetch.
  const key = `${attempt}:${request}`;
  const current = previewForRequest(responseState, key);
  const preview = current?.preview;
  const previewLoading = !current;
  const previewError = current?.error;
  const rowOptions = useMemo(() => rowOptionsForPreview(preview), [preview]);

  useEffect(() => {
    const node = dialog.current;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    node.showModal();
    return () => {
      download.current?.abort();
      node.close();
      document.body.style.overflow = previous;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setResponseState(null);
    setDownloadError("");
    setDownloadNotice("");
    setGenerationStep("");
    const timer = setTimeout(async () => {
      try {
        const response = await fetch("/api/history/export/preview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: request,
          cache: "no-store",
          signal: controller.signal
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.ok || !validPreview(payload.preview, request)) {
          throw new Error(payload.error || "Could not preview this export.");
        }
        if (!controller.signal.aborted) setResponseState({ key, preview: payload.preview });
      } catch (error) {
        if (!controller.signal.aborted) setResponseState({ key, error: error.message || "Preview failed." });
      }
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request, key]);

  const disabled = !preview || preview.blocking || !preview.logicalTests || generating;

  async function startDownload(item = null) {
    if (download.current || (item ? !item.downloadAvailable : disabled)) return;
    const controller = new AbortController();
    download.current = controller;
    const { signal } = controller;
    setGenerating(true);
    setDownloadError("");
    setDownloadNotice("");
    setGenerationStep(item ? "Retrieving team file" : "Preparing export");
    const timeout = setTimeout(() => controller.abort(), 90000);
    try {
      const response = item
        ? await fetch(`/api/history/export/${encodeURIComponent(item.exportId)}`, { cache: "no-store", signal })
        : await fetch("/api/history/export", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: request,
            signal
          });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || "Export unavailable.");
      }
      const audit = item ? item.fileName?.toLowerCase().endsWith(".zip") : contents === "workbook_audit";
      const blob = await response.blob();
      if (!(await validFile(blob, audit))) throw new Error("Invalid or empty export. No file downloaded.");
      signal.throwIfAborted();
      const fallback = audit ? "YT_AB_Tests_with_audit.zip" : "YT_AB_Tests.xlsx";
      const name = parseDownloadName(response.headers.get("Content-Disposition")) || item?.fileName || "";
      downloadBlob(blob, name.toLowerCase().endsWith(audit ? ".zip" : ".xlsx") ? name : fallback);
      setGenerationStep("Download started");
      setDownloadNotice(response.headers.get("X-Export-Storage-Warning") || "");
      if (!item) await refreshRecent(signal);
    } catch (error) {
      if (dialog.current) {
        setDownloadError(signal.aborted ? "Download timed out. Check recent exports before retrying."
          : error.message || "Download failed.");
        setGenerationStep("");
      }
    } finally {
      clearTimeout(timeout);
      download.current = null;
      if (dialog.current) setGenerating(false);
    }
  }

  async function refreshRecent(signal) {
    try {
      const response = await fetch("/api/history/export/status", { cache: "no-store", signal });
      const payload = await response.json();
      if (!signal.aborted && response.ok && payload.ok) onRecentChange(payload.recent || []);
    } catch {
      // Refreshing the list must not turn a successful download into an error.
    }
  }

  function rerun(item) {
    const next = item.request || {};
    setOverride(next.filters || {});
    setRows(next.rows || "all_completed");
    setContents(next.contents || "workbook");
    setIncludeReviewerNotes(false);
    setAttempt((n) => n + 1);
    scrollArea.current.scrollTop = 0;
  }

  function widenScope() {
    setRows("everything");
    setOverride({});
    setIncludeReviewerNotes(false);
    scrollArea.current.scrollTop = 0;
  }

  return (
    <dialog ref={dialog} className="history-export-layer" aria-labelledby="history-export-title"
      onCancel={(event) => { event.preventDefault(); if (!generating) onClose(); }}
      onClick={(event) => { if (!generating && event.target === event.currentTarget) onClose(); }}>
      <div className="history-export-drawer" aria-busy={generating}>
        <header className="history-export-header">
          <div>
            <p className="eyebrow">History export</p>
            <h2 id="history-export-title">Export tests</h2>
          </div>
          <button className="icon-button" type="button" disabled={generating} onClick={onClose} aria-label="Close export" title="Close export">
            <X size={18} />
          </button>
        </header>

        <div className="history-export-scroll" ref={scrollArea} inert={generating}>
          <section className="export-preview-panel" aria-live="polite">
            <div className="export-section-heading">
              <div>
                <span>Live preview</span>
                <strong>
                  {previewLoading
                    ? "Calculating scope"
                    : previewError ? "Preview unavailable" : scopeCountLabel(
                      preview?.logicalTests,
                      preview?.fullPopulation?.logicalTests,
                      "logical tests"
                    )}
                </strong>
              </div>
              {!previewLoading && preview ? (
                <em>
                  {scopeCountLabel(
                    preview.sourceRecords,
                    preview.fullPopulation?.sourceRecords,
                    "source records"
                  )}
                </em>
              ) : null}
            </div>
            {previewLoading ? <PreviewSkeleton /> : null}
            {previewError ? (
              <div className="export-inline-error">
                <AlertCircle size={17} />
                <span>{previewError}</span>
                <button type="button" className="secondary-button compact-button" onClick={() => setAttempt((n) => n + 1)}>
                  <RefreshCw size={14} /> Retry
                </button>
              </div>
            ) : null}
            {!previewLoading && preview ? <PreviewMetrics preview={preview} /> : null}
          </section>

          {!previewLoading && preview?.warnings?.length ? (
            <section className="export-warning-list" aria-label="Export warnings">
              {preview.warnings.map((warning, index) => (
                <ExportWarning
                  key={`${warning.level}-${warning.message}-${index}`}
                  warning={warning}
                  onChangeScope={() => scrollArea.current.querySelector(".export-choice input:checked")?.focus()}
                  onWidenScope={widenScope}
                />
              ))}
            </section>
          ) : null}

          <section className="export-control-section">
            <div className="export-section-heading">
              <div>
                <span>Filters</span>
                <strong>{override ? "Export only" : "From History"}</strong>
              </div>
              {override ? (
                <button type="button" className="quiet-button compact-button"
                  onClick={() => { setOverride(null); setIncludeReviewerNotes(false); }}>
                  Restore History filters
                </button>
              ) : (
                <button className="quiet-button compact-button" type="button" onClick={onChangeScope}>
                  Edit filters
                </button>
              )}
            </div>
            <div className="export-filter-chips">
              {filterChips(filters).map((chip) => <span key={chip}>{chip}</span>)}
            </div>
          </section>

          <section className="export-control-section">
            <div className="export-section-heading">
              <div>
                <span>Rows</span>
                <strong>Choose the population</strong>
              </div>
            </div>
            <div className="export-choice-grid rows">
              {rowOptions.map((option) => (
                <ChoiceCard
                  key={option.value}
                  option={option}
                  selected={rows === option.value}
                  onSelect={() => setRows(option.value)}
                  name="history-export-rows"
                />
              ))}
            </div>
          </section>

          <section className="export-control-section">
            <div className="export-section-heading">
              <div>
                <span>Contents</span>
                <strong>Choose the file package</strong>
              </div>
            </div>
            <div className="export-choice-grid">
              {CONTENT_OPTIONS.map((option) => (
                <ChoiceCard
                  key={option.value}
                  option={option}
                  selected={contents === option.value}
                  onSelect={() => setContents(option.value)}
                  name="history-export-contents"
                />
              ))}
            </div>
            <label className="export-notes-toggle">
              <input
                type="checkbox"
                checked={includeReviewerNotes}
                onChange={(event) => setIncludeReviewerNotes(event.target.checked)}
              />
              <span>
                <strong>Include reviewer notes</strong>
                <em>Off by default. Reviewer names and actions are always included.</em>
              </span>
            </label>
          </section>

          <section className="recent-export-section">
            <div className="export-section-heading">
              <div>
                <span>Recent exports</span>
                <strong>Last five team files</strong>
              </div>
            </div>
            {recent.length ? (
              <div className="recent-export-list">
                {recent.slice(0, 5).map((item) => (
                  <article key={item.exportId}>
                    <div>
                      <strong>{item.fileName}</strong>
                      <span>
                        {item.actorName} · {formatDateTime(item.createdAt)} · {item.counts?.logicalTests || 0} tests · schema {item.schemaVersion}
                      </span>
                      <em>{describeRecentFilters(item.request?.filters)}</em>
                    </div>
                    <div>
                      <button
                        className="icon-button"
                        type="button"
                        title={item.downloadAvailable ? "Download again" : "File was not stored"}
                        disabled={!item.downloadAvailable}
                        onClick={() => startDownload(item)}
                      >
                        <Download size={16} />
                      </button>
                      <button className="quiet-button compact-button" type="button" onClick={() => rerun(item)}>
                        <RefreshCw size={14} />
                        Reuse settings
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            ) : (
              <div className="export-empty-recent">
                <History size={18} />
                <span>Generated exports will appear here.</span>
              </div>
            )}
          </section>
        </div>

        <footer className="history-export-footer" aria-live="polite">
          <div>
            <strong>{generationStep || (preview?.blocking ? "Review the blocking warning above" :
              `${actorName} will be recorded as creator`)}</strong>
            <span>{contents === "workbook_audit" ? "ZIP with audit records" : "Excel workbook"}
              {includeReviewerNotes ? " · Reviewer notes included" : " · No reviewer notes"}</span>
            {downloadError ? <em>{downloadError}</em> : null}
            {downloadNotice ? <span className="export-storage-notice">{downloadNotice}</span> : null}
          </div>
          <button className="primary-button" type="button" disabled={disabled} onClick={() => startDownload()}>
            {generating ? <RefreshCw className="spin" size={17} /> : <Download size={17} />}
            {generating ? "Please wait" : preview?.blocking ? "Export blocked" : "Download export"}
          </button>
        </footer>
      </div>
    </dialog>
  );
}

function PreviewMetrics({ preview }) {
  const fullTests = preview.fullPopulation?.logicalTests || 0;
  const fullShares = preview.fullPopulation?.sharesPresent || 0;
  const testRate = formatPercent(preview.scopeCoverage?.logicalTests);
  const shareRate = formatPercent(preview.scopeCoverage?.sharesPresent);
  return (
    <>
      <div className="export-preview-metrics">
        <div>
          <span>Tests</span>
          <strong>{formatCount(preview.logicalTests)} <b>of {formatCount(fullTests)}</b></strong>
          <em>{testRate} of the full logical-test population</em>
        </div>
        <div><span>Variants</span><strong>{preview.variants}</strong><em>A/B/C evidence rows</em></div>
        <div className="coverage">
          <span>Shares present</span>
          <strong>{formatCount(preview.sharesPresent)} <b>of {formatCount(fullShares)}</b></strong>
          <em>{shareRate} of all share-bearing tests</em>
        </div>
        <div><span>Actions</span><strong>{preview.actions}</strong><em>review decisions</em></div>
        <div><span>Signals</span><strong>{preview.signals}</strong><em>raw records, including inactive</em></div>
        <div><span>Date span</span><strong>{formatSpan(preview.dateSpan)}</strong><em>available evidence</em></div>
      </div>
      <div className="export-denominator-summary">
        <span>
          <strong>{preview.coveragePopulation?.strictEligibleN ?? 0}</strong>
          terminal-evidence tests
        </span>
        <span>
          <strong>{preview.coveragePopulation?.widerEligibleN ?? 0}</strong>
          wider coverage denominator
        </span>
        <span>
          <strong>{preview.overThreeWeeksCount ?? 0}</strong>
          starts 21+ days old without finish evidence
        </span>
      </div>
      <details className="export-coverage-details">
        <summary>Missing coverage by channel and period</summary>
        <div>
          <CoverageList title="Channels" rows={preview.missingCoverageByChannel} />
          <CoverageList title="Start period" rows={preview.missingCoverageByPeriod} />
        </div>
      </details>
    </>
  );
}

function PreviewSkeleton() {
  return (
    <div className="export-preview-skeleton" aria-hidden="true">
      {Array.from({ length: 6 }, (_, index) => (
        <span key={index}><i /><b /></span>
      ))}
    </div>
  );
}

function CoverageList({ title, rows = [] }) {
  return (
    <div>
      <strong>{title}</strong>
      {(rows || []).map((row) => (
        <span key={`${title}-${row.dimension}`}>
          {row.dimension}
          <em>{row.strictSharesN}/{row.eligibleN} strict shares</em>
        </span>
      ))}
      {!rows?.length ? <span>No eligible rows</span> : null}
    </div>
  );
}

function ExportWarning({ warning, onChangeScope, onWidenScope }) {
  const Icon =
    warning.level === "blocking"
      ? ShieldAlert
      : warning.level === "degrading"
        ? AlertCircle
        : Info;
  const actionLabel = {
    refresh_sources: "Refresh sources",
    review_conflicts: "Review conflicts",
    change_scope: "Change scope",
    widen_scope: "Widen scope"
  }[warning.action] || "Review";
  const href =
    warning.action === "refresh_sources"
      ? "/#scan-health"
      : warning.action === "review_conflicts"
        ? "/review"
        : "";
  const action = warning.action === "widen_scope" ? onWidenScope : onChangeScope;
  return (
    <div className={`export-warning ${warning.level}`}>
      <Icon size={17} />
      <span>{warning.message}</span>
      {warning.action === "none" ? null : href ? (
        <a className="quiet-button compact-button" href={href}>{actionLabel}</a>
      ) : (
        <button className="quiet-button compact-button" type="button" onClick={action}>
          {actionLabel}
        </button>
      )}
    </div>
  );
}

function rowOptionsForPreview(preview) {
  return ROW_OPTIONS.map((option) => {
    const count = preview?.rowScopes?.[option.value]?.logicalTests;
    return Number.isFinite(count) ? { ...option, count: formatCount(count) } : option;
  });
}

function previewForRequest(state, key) {
  return state?.key === key ? state : null;
}

function validPreview(preview, request) {
  const options = JSON.parse(request);
  return Number.isSafeInteger(preview?.logicalTests) && preview.logicalTests >= 0 &&
    typeof preview.blocking === "boolean" && preview.rows === options.rows &&
    preview.contents === options.contents;
}

async function validFile(blob, audit) {
  const type = blob.type.split(";")[0];
  const expected = audit ? "application/zip" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (type && type !== expected && type !== "application/octet-stream") return false;
  const bytes = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
  return bytes[0] === 80 && bytes[1] === 75 && bytes[2] === 3 && bytes[3] === 4;
}

function scopeCountLabel(value, full, unit) {
  if (!Number.isFinite(full)) return `${formatCount(value)} ${unit}`;
  return `${formatCount(value)} of ${formatCount(full)} ${unit}`;
}

function formatCount(value) {
  return Number(value || 0).toLocaleString();
}

function formatPercent(value) {
  return Number.isFinite(value) ? `${Math.round(value * 100)}%` : "No denominator";
}

function ChoiceCard({ option, selected, onSelect, name }) {
  const Icon = option.icon || CheckCircle2;
  return (
    <label className={`export-choice ${selected ? "selected" : ""}`}>
      <input
        type="radio"
        name={name}
        value={option.value}
        checked={selected}
        onChange={onSelect}
      />
      <Icon size={18} />
      <span>
        <strong>{option.title}</strong>
        {name === "history-export-rows" ? <b>{option.count ?? "..."}</b> : null}
        <em>{option.description}</em>
      </span>
    </label>
  );
}

function filterChips(filters) {
  const chips = [];
  if (filters.channel && filters.channel !== "all") chips.push(`Channel: ${filters.channel}`);
  if (filters.testType && filters.testType !== "all") chips.push(`Type: ${titleCase(filters.testType)}`);
  if (filters.action && filters.action !== "all") chips.push(`Outcome: ${titleCase(filters.action)}`);
  if (filters.search) chips.push(`Search: ${filters.search}`);
  return chips.length ? chips : ["All channels", "All test types", "All outcomes"];
}

function describeRecentFilters(filters = {}) {
  return filterChips(filters).join(" · ");
}

function parseDownloadName(header) {
  const match = String(header || "").match(/filename="([^"]+)"/i);
  return match?.[1] || "";
}

function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function formatSpan(span) {
  if (!span?.start && !span?.end) return "No dates";
  if (span.start === span.end) return span.start;
  return `${span.start || "Unknown"} – ${span.end || "Unknown"}`;
}

function formatDateTime(value) {
  if (!value) return "Unknown time";
  return new Date(value).toLocaleString([], {
    dateStyle: "medium",
    timeStyle: "short"
  });
}

function titleCase(value) {
  return String(value || "")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}
