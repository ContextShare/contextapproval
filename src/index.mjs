const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const choicePattern = /^[a-zA-Z0-9_-]{1,64}$/;
const states = new Set(['open', 'clarification', 'answered', 'claimed', 'consumed', 'local', 'expired', 'cancelled', 'offline']);

/** Normalized Shannon entropy, or null if the estimates cannot be used. */
export function uncertainty(options) {
  if (!Array.isArray(options) || options.length < 2 || options.length > 12) return null;
  const weights = [];
  let total = 0;
  for (const option of options) {
    const p = option?.confidence;
    if (!Number.isFinite(p) || p < 0 || p > 1) return null;
    weights.push(p);
    total += p;
  }
  if (Math.abs(1 - total) > 0.0010000001) return null;
  let entropy = 0;
  for (const weight of weights) {
    const normalized = weight / total;
    if (normalized > 0) entropy -= normalized * Math.log2(normalized);
  }
  return Math.min(1, entropy / Math.log2(weights.length));
}

/** Comparator for the core's scored items with ISO UTC creation timestamps. */
export function compareItems(a, b) {
  return (b.uncertainty ?? -1) - (a.uncertainty ?? -1)
    || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
}

// Older clients use an option label or a request for text in the Reason
// field instead of the explicit flags. These choices need an individual reply.
const placeholder = /^(?:other|free[ -]?text|write[ -]?in|clarify|ask[ -]?(?:me|user)|specify|provide[ -]?(?:text|details|input)|none of the above)(?:$|[\s(:.,—-])/iu;
const customReply = /^(?:manual|custom)(?:$|\s*[(:.,—-]| (?:answer|reply|value|url|path|input|text|review|approval)\b)/iu;
const needsInput = /\b(?:in (?:the |your )?(?:reason|comments?|notes?)\b|(?:please )?(?:enter|type|specify|provide|write|paste|supply) (?:a |an |the |your )?(?:custom |specific |exact |new )?(?:answer|details|reason|name|value|text|url|path|email|address|input)\b|(?:reason|text|input) (?:is )?required\b|manual (?:approval|review) (?:only|required)\b)/iu;

export function individualReview(question, choiceId) {
  if (question?.impact !== 'normal' || question.manual_only || !Array.isArray(question.options)) return true;
  const option = question.options.find(entry => entry?.id === choiceId);
  if (choiceId != null) {
    if (!option || typeof choiceId !== 'string' || option.requires_text ||
        (option.label !== undefined && typeof option.label !== 'string')) return true;
    const names = [choiceId.replaceAll(/[_-]/g,' '), option.label?.trim() ?? ''];
    if (names.some(name => placeholder.test(name) || customReply.test(name))) return true;
  }
  return [question.title, question.how, question.why, question.context, option?.label, option?.advantage, option?.drawback]
    .some(value => typeof value === 'string' && needsInput.test(value));
}

/** Read-only selection for a newly opened revision. The writer, ownership,
 * account preference and delivery checks belong to the host transaction. */
export function automaticChoice(question, threshold) {
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1 ||
      Number(threshold.toFixed(3)) !== threshold || uncertainty(question?.options) === null) return null;
  const ids = new Set();
  let best, tied = false;
  for (const option of question.options) {
    if (typeof option.id !== 'string' || !choicePattern.test(option.id) || ids.has(option.id) ||
        typeof option.label !== 'string' || !option.label.trim()) return null;
    ids.add(option.id);
    if (!best || option.confidence > best.confidence) { best = option; tied = false; }
    else if (option.confidence === best.confidence) tied = true;
  }
  // Compare with the decimal complement of the policy. Direct subtraction
  // would incorrectly let a confidence of 0.8 pass a strict 0.2 limit.
  const minimum = (1000 - Math.round(threshold * 1000)) / 1000;
  if (!best || tied || best.confidence <= minimum || individualReview(question, best.id)) return null;
  const places = String(best.confidence).split('.')[1]?.length ?? 0;
  return {choice_id:best.id, confidence:best.confidence, uncertainty:Number((1-best.confidence).toFixed(places))};
}

function selectionKey(entry) {
  if (typeof entry?.id !== 'string' || !idPattern.test(entry.id) ||
      !Number.isSafeInteger(entry.revision) || entry.revision < 1 || entry.revision > 2147483647) {
    throw new TypeError('Cannot review approvals. Each selection requires a UUID and a positive revision.');
  }
  return entry.id.toLowerCase();
}

function exclusion(item, selection, reviewing) {
  if (!item) return 'No longer available to this account';
  if (item.revision !== selection.revision) return 'Changed since review';
  if (!states.has(item.state)) return 'Invalid question state';
  if (item.state !== 'open') return 'Unavailable for bulk review (' + item.state + ')';
  const q = item.question;
  if (q?.impact !== 'normal') return 'Individual review required';
  if (!q.recommended_id) return 'No recommendation';
  if (typeof q.recommended_id !== 'string' || !choicePattern.test(q.recommended_id) ||
      !Array.isArray(q.options) || q.options.length < 2 || q.options.length > 12) return 'Invalid recommendation';
  const choices = new Set();
  for (const option of q.options) {
    if (typeof option?.id !== 'string' || !choicePattern.test(option.id) || choices.has(option.id)) {
      return 'Invalid recommendation';
    }
    choices.add(option.id);
  }
  if (!choices.has(q.recommended_id)) return 'Invalid recommendation';
  if (individualReview(q, q.recommended_id)) return 'Individual review required';
  if (reviewing && q.recommended_id !== selection.choice_id) return 'Recommendation changed';
  return null;
}

// Read only the selected, currently visible candidates. No title or other
// private fields from the board can reach an exclusion or recommendation.
function check(selection, visible, reviewing) {
  if (!Array.isArray(selection) || selection.length < 1 || selection.length > 100 || !Array.isArray(visible)) {
    throw new TypeError('Cannot review approvals. Supply 1–100 selections and a visible item array.');
  }
  const requested = new Set();
  for (const ref of selection) {
    const id = selectionKey(ref);
    if (requested.has(id)) throw new TypeError('Cannot review approvals. Duplicate selection.');
    if (reviewing && (typeof ref.choice_id !== 'string' || !choicePattern.test(ref.choice_id))) {
      throw new TypeError('Cannot recheck approvals. Each preview entry needs its original choice ID.');
    }
    requested.add(id);
  }

  const byId = new Map();
  for (const item of visible) {
    if (typeof item?.id !== 'string') continue;
    const key = item.id.toLowerCase();
    if (!requested.has(key)) continue;
    if (byId.has(key)) throw new TypeError('Cannot review approvals. Multiple visible items have the same ID.');
    byId.set(key, item);
  }
  const eligible = [], skipped = [];
  for (const ref of selection) {
    const id = ref.id.toLowerCase();
    const item = byId.get(id);
    const reason = exclusion(item, ref, reviewing);
    if (reason) skipped.push({ id, reason });
    else eligible.push({ id, revision: ref.revision, choice_id: item.question.recommended_id });
  }
  return { eligible, skipped };
}

/** Advisory preview. The caller supplies already-authorized items with effective state. */
export function previewDefaults(selection, visible) {
  return check(selection, visible, false);
}

/** Restrict a captured preview to recommendations still eligible on a new read. */
export function recheckDefaults(reviewed, visible) {
  return check(reviewed, visible, true);
}
