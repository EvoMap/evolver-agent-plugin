// The Proxy's intake rules for an atomic point, as evolver-core states them (packages/evolver-core/src/hub/atomicPoint.ts
// and failureSignature.ts), without its credential redaction: what a plugin request must pass to be judged at all.

const SCREEN_SAMPLES = 3;
const MIN_QUOTE_CHARS = 8;
const MAX_QUOTE_CHARS = 400;
const MAX_ANSWER_CHARS = 8000;
const SENTENCE_BREAK = /(?<=[.!?])\s+(?=[A-Z\p{Script=Han}`"'(])|(?<=[。！？])\s*(?=\S)/u;
const CONCRETE_TOKEN = /`[^`]+`|(?:^|\s)--?[A-Za-z][\w-]*|\w[\w-]*[.:/=@]\w|\w\(|<[\w-]+>|\b[a-z]+[A-Z]\w*|\b\w+_\w+/;

class PointError extends Error {
  constructor(reason, field) {
    super(`${reason}: ${field}`);
    Object.assign(this, { reason, field });
  }
}

const asObject = (value, field) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PointError('ir_invalid', field);
  return value;
};

const sentencesIn = (text) => text.split(SENTENCE_BREAK).filter((part) => part.trim()).length;

function text(value, field, { min = 1, max, sentences }) {
  const result = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (result.length < min || result.length > max) throw new PointError('ir_invalid', field);
  if (sentences !== undefined && sentencesIn(result) > sentences) throw new PointError('ir_invalid', field);
  return result;
}

function list(value, field, bounds, item) {
  const items = value === undefined ? [] : value;
  if (!Array.isArray(items) || items.length < bounds.min || items.length > bounds.max) throw new PointError('ir_invalid', field);
  return items.map((raw, index) => item(raw, `${field}[${index}]`));
}

const comparableText = (value) => value.replace(/[\s↵`"'“”‘’*]/gu, '').toLowerCase();

const isVerbatimEvidence = (quote, record) => {
  const wanted = comparableText(quote);
  return wanted.length >= MIN_QUOTE_CHARS && record.some((line) => comparableText(line.text).includes(wanted));
};

function actions(raw) {
  const steps = list(raw, 'point.action', { min: 1, max: 3 }, (item, at) => text(item, at, { max: 400 }));
  if (!steps.some((step) => CONCRETE_TOKEN.test(step))) throw new PointError('ir_invalid', 'point.action');
  return steps;
}

function parse(raw) {
  const point = asObject(raw, 'point');
  const { scope } = point;
  if (scope !== 'portable' && scope !== 'project_bound') throw new PointError('ir_invalid', 'point.scope');
  const bound = list(point.bound_identifiers, 'point.bound_identifiers', scope === 'project_bound' ? { min: 1, max: 12 } : { min: 0, max: 0 }, (item, at) => text(item, at, { max: 200 }));
  return {
    scope,
    bound_identifiers: bound,
    surface: text(point.surface, 'point.surface', { max: 80 }),
    trigger: text(point.trigger, 'point.trigger', { max: 160 }),
    insight: text(point.insight, 'point.insight', { min: 20, max: 600, sentences: 3 }),
    action: actions(point.action),
    applies_when: text(point.applies_when, 'point.applies_when', { max: 300, sentences: 1 }),
    not_when: text(point.not_when, 'point.not_when', { max: 300, sentences: 1 }),
    evidence: list(point.evidence, 'point.evidence', { min: 1, max: 3 }, (item, at) => {
      if (typeof item !== 'string' || !item.trim() || item.length > MAX_QUOTE_CHARS) throw new PointError('ir_invalid', at);
      return item;
    }),
  };
}

function noveltyOf(raw) {
  const screen = asObject(raw, 'screen');
  const samples = list(screen.samples, 'screen.samples', { min: SCREEN_SAMPLES, max: SCREEN_SAMPLES }, (item, at) => {
    const sample = asObject(item, at);
    if (typeof sample.answer !== 'string' || !sample.answer.trim() || sample.answer.length > MAX_ANSWER_CHARS) throw new PointError('ir_invalid', `${at}.answer`);
    if (typeof sample.covered !== 'boolean') throw new PointError('ir_invalid', `${at}.covered`);
    return sample.covered;
  });
  const covered = samples.filter(Boolean).length;
  if (covered * 2 > SCREEN_SAMPLES) throw new PointError('not_novel', 'screen.samples');
  return Math.round(((SCREEN_SAMPLES - covered) / SCREEN_SAMPLES) * 100) / 100;
}

export function checkAtomicPoint(raw, screen, record) {
  try {
    const point = parse(raw);
    point.evidence.forEach((quote, index) => {
      if (!isVerbatimEvidence(quote, record)) throw new PointError('evidence_not_verbatim', `point.evidence[${index}]`);
    });
    if (point.scope === 'project_bound') return { ok: true, point };
    return { ok: true, point, novelty_score: noveltyOf(screen) };
  } catch (error) {
    if (error instanceof PointError) return { ok: false, reason: error.reason, field: error.field };
    throw error;
  }
}

const CHECK_KINDS = [
  ['typecheck', /\btsc\b|\btype-?check\b|\bmypy\b|\bcargo\s+check\b|\bgo\s+vet\b/],
  ['lint', /\blint\b|\beslint\b|\bruff\b|\bclippy\b|\bvalidate\b/],
  ['test', /\btest\b|\bjest\b|\bvitest\b|\bmocha\b|\bpytest\b|\brspec\b|\bphpunit\b/],
];
const CODES = /\bTS\d{4,5}\b|\bERR_[A-Z0-9_]{3,}\b|\b[A-Z][A-Za-z0-9]*(?:Error|Exception)\b/g;
const isFailed = (line) => line.failed === true || (typeof line.exit === 'number' && line.exit !== 0);

function checkRuns(record) {
  const runs = [];
  let current;
  for (const line of record) {
    if (line.kind === 'check') {
      current = { command: line.text.trim().replace(/\s+2>&1$/, ''), failed: isFailed(line), output: '' };
      runs.push(current);
    } else if (line.kind === 'output' && current) {
      current.output += `${line.text}\n`;
    } else {
      current = undefined;
    }
  }
  return runs;
}

/** The kind of the failing check the evidence quotes and the error codes it printed that its passing run did not. */
export function failureSignatureOf(record, evidence) {
  const runs = checkRuns(record);
  const quotes = evidence.map(comparableText);
  const red = runs.find((run) => run.failed && quotes.some((quote) => comparableText(run.output).includes(quote)));
  if (!red) return undefined;
  const green = runs.filter((run) => !run.failed && run.command === red.command).map((run) => new Set(run.output.match(CODES) ?? []));
  const codes = [...new Set(red.output.match(CODES) ?? [])].filter((code) => !green.some((passing) => passing.has(code))).sort();
  return codes.length > 0 ? { check: CHECK_KINDS.find(([, pattern]) => pattern.test(red.command))?.[0] ?? 'build', codes } : undefined;
}
