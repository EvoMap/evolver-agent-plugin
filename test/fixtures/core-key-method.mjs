// The Proxy's intake rules for a key method (packages/evolver-core/src/hub/keyMethod.ts), without its credential
// redaction, keeping only the limits recall imposes (assetstore/localRecall.ts): what a plugin request must pass.

const RECALL_STRATEGY_BUDGET_CHARS = 4000;
const STEP_MAX_CHARS = 400;
const RECORD_REF = /^R\d+$/;
const MIN_STRATEGY_STEPS = 3;

class MethodError extends Error {
  constructor(reason, field) {
    super(`${reason}: ${field}`);
    Object.assign(this, { reason, field });
  }
}

const asObject = (value, field) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MethodError('ir_invalid', field);
  return value;
};

function text(value, field) {
  const result = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!result) throw new MethodError('ir_invalid', field);
  return result;
}

function list(value, field, min, item) {
  const items = value === undefined ? [] : value;
  if (!Array.isArray(items) || items.length < min) throw new MethodError('ir_invalid', field);
  return items.map((raw, index) => item(raw, `${field}[${index}]`));
}

const comparableText = (value) => ` ${value.replace(/[`"'“”‘’*]/gu, '').replace(/[\s↵]+/gu, ' ').trim().toLowerCase()} `;

const RAN_KINDS = new Set(['command', 'check']);
const CHECK_KINDS = new Set(['check']);

const ranInRecord = (cmd, record, kinds) => {
  const wanted = comparableText(cmd);
  return wanted.trim().length > 0 && record.some((line) => kinds.has(line.kind) && comparableText(line.text).includes(wanted));
};

const isPastRecord = (value, record) => Number(value.slice(1)) < 1 || Number(value.slice(1)) > record.length;

const ref = (value, field) => {
  if (typeof value !== 'string' || !RECORD_REF.test(value)) throw new MethodError('ir_invalid', field);
  return value;
};

function ranCommand(raw, field) {
  const command = asObject(raw, field);
  if (typeof command.cmd !== 'string' || !command.cmd.trim()) throw new MethodError('ir_invalid', `${field}.cmd`);
  return { cmd: command.cmd, ref: ref(command.ref, `${field}.ref`) };
}

function parse(raw) {
  const method = asObject(raw, 'method');
  const gene = asObject(method.gene, 'method.gene');
  const capsule = asObject(method.capsule, 'method.capsule');
  return {
    gene: {
      title: text(gene.title, 'method.gene.title'),
      signals: list(gene.signals, 'method.gene.signals', 1, text),
      summary: text(gene.summary, 'method.gene.summary'),
      strategy: list(gene.strategy, 'method.gene.strategy', MIN_STRATEGY_STEPS, text),
      validation: text(gene.validation, 'method.gene.validation'),
      avoid: list(gene.avoid, 'method.gene.avoid', 0, text),
      ...(gene.preconditions !== undefined && { preconditions: list(gene.preconditions, 'method.gene.preconditions', 0, text) }),
      ...(gene.failure_reasons !== undefined && { failure_reasons: list(gene.failure_reasons, 'method.gene.failure_reasons', 0, text) }),
    },
    capsule: {
      case: text(capsule.case, 'method.capsule.case'),
      commands: list(capsule.commands, 'method.capsule.commands', 0, ranCommand),
      check: capsule.check === null || capsule.check === undefined ? null : ranCommand(capsule.check, 'method.capsule.check'),
      refs: list(capsule.refs, 'method.capsule.refs', 0, ref),
      ...(capsule.failures !== undefined && { failures: list(capsule.failures, 'method.capsule.failures', 0, asObject) }),
    },
  };
}

const injectedChars = (lines) => lines.reduce((total, line) => total + Math.min(line.trim().length, STEP_MAX_CHARS), 0);
const strategyLinesOf = (gene) => [
  ...(gene.preconditions ?? []).map((when) => `Condition: ${when}`),
  ...gene.strategy,
  ...gene.avoid.map((move, i) => `Avoid: ${move}` + (gene.failure_reasons?.[i] ? ` Reason: ${gene.failure_reasons[i]}` : '')),
  `Validate: ${gene.validation}`,
];

function checkFailures({ gene, capsule }, record) {
  if (!gene.preconditions && !gene.failure_reasons && !capsule.failures) return;
  const failures = capsule.failures ?? [];
  if (failures.length > 3 || failures.length !== gene.avoid.length || failures.length !== (gene.failure_reasons?.length ?? 0)) {
    throw new MethodError('ir_invalid', 'method.capsule.failures');
  }
  const failedLines = new Set();
  let failed = false;
  record.forEach((line, i) => {
    if (line.kind !== 'output') failed = RAN_KINDS.has(line.kind) && (line.failed === true || (line.exit ?? 0) !== 0);
    if (line.kind === 'correction' || (line.kind === 'output' && failed)) failedLines.add(`R${i + 1}`);
  });
  failures.forEach(({ ref, quote }, i) => {
    if (!failedLines.has(ref) || typeof quote !== 'string' || !quote.trim() || record[Number(ref.slice(1)) - 1].text !== quote) {
      throw new MethodError('evidence_not_verbatim', `method.capsule.failures[${i}]`);
    }
  });
}

export function checkKeyMethod(raw, record) {
  try {
    const method = parse(raw);
    checkFailures(method, record);
    const { commands, check, refs } = method.capsule;
    [...commands.map((command, index) => [command.ref, `method.capsule.commands[${index}].ref`]),
      ...(check ? [[check.ref, 'method.capsule.check.ref']] : []),
      ...refs.map((value, index) => [value, `method.capsule.refs[${index}]`])]
      .forEach(([value, field]) => { if (isPastRecord(value, record)) throw new MethodError('ir_invalid', field); });
    if (injectedChars(strategyLinesOf(method.gene)) > RECALL_STRATEGY_BUDGET_CHARS) throw new MethodError('ir_invalid', 'method.gene.strategy');
    method.capsule.commands.forEach(({ cmd }, index) => {
      if (!ranInRecord(cmd, record, RAN_KINDS)) throw new MethodError('evidence_not_verbatim', `method.capsule.commands[${index}]`);
    });
    if (method.capsule.check && !ranInRecord(method.capsule.check.cmd, record, CHECK_KINDS)) throw new MethodError('evidence_not_verbatim', 'method.capsule.check');
    return { ok: true, method };
  } catch (error) {
    if (error instanceof MethodError) return { ok: false, reason: error.reason, field: error.field };
    throw error;
  }
}
