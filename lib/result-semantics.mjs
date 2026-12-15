export const RESULT_SEMANTICS_VERSION = "2.0";

export const RESULT_VALUES = Object.freeze([
  "winner",
  "performed_same",
  "inconclusive",
  "cancelled",
  "running",
  "unknown"
]);

export const RESULT_EVIDENCE_VALUES = Object.freeze([
  "studio_explicit",
  "sheet_explicit",
  "inferred_legacy",
  "unknown"
]);

const INSUFFICIENT_RE = /\b(?:not enough|insufficient) (views|impressions|data|traffic)\b/i;
const BELL_RE = /^(?:new notification[.:]?\s*)?(?:(?:your )?(?:title|thumbnail) )?a\/b test (won|performed well for all|inconclusive)\b/i;
const NO_WINNER_RE =
  /no (?:clear )?winner|inconclusive|could(?:\s+not|n't) determine|test completed with no winner/i;
const PERFORMED_SAME_RE =
  /performed well for all|performed (?:similarly|the same)|results? with very similar performance|very similar performance/i;
const STUDIO_WINNER_RE =
  /\ba\/b\s+test\s+won\b|\bwe updated your video to use the winner\b/i;

// Generic A/B notifications put the video title immediately after the result.
// Words in that title are not evidence of which kind of test ran.
export function explicitFinishEventTestType(event = {}) {
  const supplied = String(event.explicitTestType || event.testType || event.test_type || "").trim().toLowerCase();
  if (["thumbnail", "title"].includes(supplied)) return supplied;
  const text = String(event.rawText || event.raw_text || "").trim();
  const match = text.match(/^(?:your\s+)?(title|thumbnail)\s+(?:a\/b\s+)?test\b/i)
    || text.match(/^(title|thumbnail) only\s+a\/b test report\b/i)
    || text.match(/^test (?:&|and) compare results? (?:are|is) ready for your (title|thumbnail) test\b/i);
  return match?.[1].toLowerCase() || "";
}

function insufficientReason(text, bell) {
  // A bell title may itself contain colons or words such as "not enough views".
  if (bell) {
    if (bell[1].toLowerCase() !== "inconclusive" || !text.includes(":")) return "";
    text = text.slice(text.lastIndexOf(":") + 1).trim();
  }
  const match = text.match(INSUFFICIENT_RE);
  if (!match || (bell && match.index !== 0)) return "";
  return "insufficient_" + match[1].toLowerCase();
}

export function classifyStudioResult(rawText = "") {
  const text = String(rawText || "").replace(/\s+/g, " ").trim();
  if (!text) return unknownResult();
  const bell = text.match(BELL_RE);
  if (bell) {
    const prefix = bell[1].toLowerCase();
    const reason = insufficientReason(text, bell);
    return {
      ...unknownResult(),
      result: prefix === "won" ? "winner" : prefix === "inconclusive" ? "inconclusive" : "performed_same",
      resultEvidence: "studio_explicit",
      inconclusiveReason: reason,
      inconclusiveReasonEvidence: reason ? "studio_explicit" : ""
    };
  }
  // Option titles and "Now visible to all viewers" are not report verdicts.
  const report = text.match(/^(?:(?:title|thumbnail) only )?a\/b test report\b[.:]?\s*(.*)$/i);
  if (report) {
    const verdict = report[1].match(/^(?:not enough (?:impressions|views|traffic|data) to (?:declare|determine) a winner|performed similarly|performed the same|no clear winner)\b/i);
    return verdict ? classifyStudioResult(verdict[0]) : unknownResult();
  }
  const explicitWinnerVariant = extractExplicitWinnerVariant(text);

  if (
    STUDIO_WINNER_RE.test(text) ||
    (
      explicitWinnerVariant &&
      /\b(?:test|a\/b|thumbnail|title)\b/i.test(text) &&
      /\b(?:winner|won|winning|selected|applied)\b/i.test(text)
    )
  ) {
    return {
      ...unknownResult(),
      result: "winner",
      resultEvidence: "studio_explicit",
      explicitWinnerVariant
    };
  }

  if (PERFORMED_SAME_RE.test(text)) {
    return {
      ...unknownResult(),
      result: "performed_same",
      resultEvidence: "studio_explicit"
    };
  }

  const reason = insufficientReason(text);
  if (reason || NO_WINNER_RE.test(text)) {
    return {
      ...unknownResult(),
      result: "inconclusive",
      resultEvidence: "studio_explicit",
      inconclusiveReason: reason,
      inconclusiveReasonEvidence: reason ? "studio_explicit" : ""
    };
  }

  return unknownResult();
}

export function classifySheetResult({ shares = {}, rawValues = [] } = {}) {
  const shareWinner = Object.entries(shares || {}).find(
    ([variant, value]) =>
      ["A", "B", "C"].includes(normalizeVariant(variant)) &&
      typeof value === "string" &&
      /^(?:winner|won|selected|applied)$/i.test(value.trim())
  );
  const rawText = [
    ...Object.values(shares || {}).filter((value) => typeof value === "string"),
    ...(rawValues || [])
  ]
    .map(String)
    .join(" ");
  const explicitWinnerVariant =
    normalizeVariant(shareWinner?.[0]) || extractExplicitWinnerVariant(rawText);

  if (
    explicitWinnerVariant &&
    /\b(?:winner|won|winning|selected|applied)\b/i.test(rawText)
  ) {
    return {
      ...unknownResult(),
      result: "winner",
      resultEvidence: "sheet_explicit",
      explicitWinnerVariant
    };
  }

  if (PERFORMED_SAME_RE.test(rawText)) {
    return {
      ...unknownResult(),
      result: "performed_same",
      resultEvidence: "sheet_explicit"
    };
  }

  const reason = insufficientReason(rawText);
  if (
    Object.values(shares || {}).some((value) => value === "no_clear_winner") ||
    reason ||
    NO_WINNER_RE.test(rawText)
  ) {
    return {
      ...unknownResult(),
      result: "inconclusive",
      resultEvidence: "sheet_explicit",
      inconclusiveReason: reason,
      inconclusiveReasonEvidence: reason ? "sheet_explicit" : ""
    };
  }

  return unknownResult();
}

export function analyzeShares({ shares = {}, options = {} } = {}) {
  const configuredVariants = ["A", "B", "C"].filter((variant) =>
    hasConfiguredOption(options?.[variant])
  );
  const allNumericEntries = Object.entries(shares || {}).filter(
    ([variant, value]) =>
      ["A", "B", "C"].includes(normalizeVariant(variant)) && Number.isFinite(value)
  );
  const configuredNumericEntries = allNumericEntries.filter(
    ([variant, value]) => configuredVariants.includes(variant) && Number.isFinite(value)
  );
  const complete =
    configuredVariants.length >= 2 &&
    configuredNumericEntries.length === configuredVariants.length;
  const shareSum = complete
    ? configuredNumericEntries.reduce((total, [, value]) => total + Number(value), 0)
    : null;
  const shareSumValid =
    complete &&
    Number.isFinite(shareSum) &&
    Math.abs(shareSum - 1) <= 0.01;

  let highestShareVariant = "";
  if (allNumericEntries.length) {
    const sorted = [...allNumericEntries].sort((left, right) => right[1] - left[1]);
    const tied =
      sorted.length > 1 &&
      Math.abs(Number(sorted[0][1]) - Number(sorted[1][1])) < 0.000001;
    if (!tied) highestShareVariant = sorted[0][0];
  }

  return {
    configuredVariantCount: configuredVariants.length,
    populatedShareCount: allNumericEntries.length,
    shareSum,
    shareSumValid,
    highestShareVariant,
    quality:
      configuredVariants.length < 2
        ? "configured_variants_unknown"
        : !complete
          ? "incomplete"
          : shareSumValid
            ? "valid"
            : "invalid_sum"
  };
}

export function hasConflictingStudioResults(events = []) {
  const outcomes = new Set();
  const winners = new Set();
  for (const event of events) {
    const status = event.processingStatus || event.processing_status;
    if ((status && status !== "matched") || event.source === "metadata") continue;
    const parsed = classifyStudioResult(event.rawText || event.raw_text);
    const explicit = (event.resultEvidence || event.result_evidence) === "studio_explicit";
    const result = explicit ? event.result : parsed.result;
    if (!["winner", "performed_same", "inconclusive"].includes(result)) continue;
    outcomes.add(result);
    const variant = normalizeVariant(event.explicitWinnerVariant || event.explicit_winner_variant || parsed.explicitWinnerVariant);
    if (result === "winner" && variant) winners.add(variant);
  }
  return outcomes.size > 1 || winners.size > 1;
}

export function projectCanonicalResult({
  studioConflict = false,
  finishEventStatus = "",
  result = "",
  resultEvidence = "",
  resultSemanticsVersion = "",
  explicitWinnerVariant = "",
  inconclusiveReason = "",
  inconclusiveReasonEvidence = "",
  detectedOutcome = "",
  suggestedWinner = "",
  winnerReason = "",
  finishEventText = "",
  finishEventOutcome = "",
  finishEventSource = "",
  shares = {},
  options = {}
} = {}) {
  const discarded = finishEventStatus && finishEventStatus !== "matched";
  if (studioConflict) {
    return { ...unknownResult(), ...analyzeShares({ shares, options }), studioConflict: true };
  }
  const studio = classifyStudioResult(discarded || finishEventSource === "metadata" ? "" : finishEventText);
  if (studio.result !== "unknown") {
    return { ...studio, ...analyzeShares({ shares, options }) };
  }
  if (RESULT_VALUES.includes(result) && resultSemanticsVersion &&
      !(discarded && resultEvidence === "studio_explicit")) {
    return {
      result,
      resultEvidence: RESULT_EVIDENCE_VALUES.includes(resultEvidence) ? resultEvidence : "unknown",
      resultSemanticsVersion,
      explicitWinnerVariant: normalizeVariant(explicitWinnerVariant),
      inconclusiveReason: result === "inconclusive" ? String(inconclusiveReason || "") : "",
      inconclusiveReasonEvidence: result === "inconclusive" && inconclusiveReason ? String(inconclusiveReasonEvidence || "") : "",
      ...analyzeShares({ shares, options })
    };
  }

  const sheet = classifySheetResult({ shares });
  if (sheet.result !== "unknown") {
    return {
      ...sheet,
      ...analyzeShares({ shares, options })
    };
  }

  if (discarded || finishEventSource === "metadata") {
    return {
      ...unknownResult(),
      ...analyzeShares({ shares, options })
    };
  }

  const legacyOutcome = String(finishEventOutcome || detectedOutcome || "").toLowerCase();
  const descriptiveShares = analyzeShares({ shares, options });
  const legacyWasShareInference =
    /^winner_[abc]$/.test(legacyOutcome) &&
    /highest watch-time share/i.test(String(winnerReason || ""));

  if (/^winner_[abc]$/.test(legacyOutcome) && !legacyWasShareInference) {
    return {
      ...unknownResult(),
      result: "winner",
      resultEvidence: "inferred_legacy",
      explicitWinnerVariant: normalizeVariant(
        legacyOutcome.slice(-1) || suggestedWinner
      ),
      ...descriptiveShares
    };
  }

  if (legacyOutcome === "no_clear") {
    return {
      ...unknownResult(),
      result: "inconclusive",
      resultEvidence: "inferred_legacy",
      ...descriptiveShares
    };
  }

  return {
    ...unknownResult(),
    ...descriptiveShares
  };
}

export function displayInconclusiveReason(run) {
  if (run.result !== "inconclusive" || run.evidenceDisputed) return "";
  // Older rows grouped impressions, data and traffic under insufficient_views.
  // Current Studio wording takes precedence, even for an explicit no-winner.
  if (run.finishEventValid !== false && run.finishEventSource !== "metadata" && run.finishEventText) {
    const parsed = classifyStudioResult(run.finishEventText);
    if (parsed.result !== "unknown") return parsed.inconclusiveReason;
  }
  return run.inconclusiveReason || "";
}

export function resultDisplayLabel(result = "", run = {}) {
  if (result === "inconclusive") {
    const reason = displayInconclusiveReason(run);
    const unit = reason.match(/^insufficient_(views|impressions|data|traffic)$/)?.[1];
    return unit ? "Not enough " + unit : "Inconclusive";
  }
  return {
    winner: "YouTube winner",
    performed_same: "Performed similarly",
    cancelled: "Cancelled",
    running: "Running",
    unknown: "Result unknown"
  }[result] || "Result unknown";
}

export function highestShareDescription(variant = "") {
  const normalized = normalizeVariant(variant);
  return normalized
    ? `Highest share ${normalized} · descriptive, not a YouTube result`
    : "";
}

function extractExplicitWinnerVariant(text) {
  const winner =
    text.match(/\boption\s*([ABC])\b/i) ||
    text.match(/\b(?:winner|winning option|selected option|applied option)\s*(?:is|:|-)?\s*([ABC])\b/i) ||
    text.match(/\bvariant\s*([ABC])\b/i) ||
    text.match(/\b([ABC])\s+(?:won|is the winner|was selected|was applied)\b/i);
  return normalizeVariant(winner?.[1]);
}

function normalizeVariant(value) {
  const normalized = String(value || "").trim().toUpperCase();
  return ["A", "B", "C"].includes(normalized) ? normalized : "";
}

function hasConfiguredOption(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return String(value).trim() !== "";
}

function unknownResult() {
  return {
    result: "unknown",
    resultEvidence: "unknown",
    resultSemanticsVersion: RESULT_SEMANTICS_VERSION,
    explicitWinnerVariant: "",
    inconclusiveReason: "",
    inconclusiveReasonEvidence: ""
  };
}
