// The Proxy's intake rules for a key method, as evolver-core states them (packages/evolver-core/src/hub/keyMethod.ts),
// without its credential redaction: what a plugin request must pass to be judged at all.

const MAX_COMMAND_CHARS = 1000;
const RECALL_STRATEGY_BUDGET_CHARS = 4000;
const STEP_MAX_CHARS = 400;
const RECORD_REF = /^R\d{1,5}$/;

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

function text(value, field, { min = 1, max }) {
  const result = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (result.length < min || result.length > max) throw new MethodError('ir_invalid', field);
  return result;
}

function list(value, field, bounds, item) {
  const items = value === undefined ? [] : value;
  if (!Array.isArray(items) || items.length < bounds.min || items.length > bounds.max) throw new MethodError('ir_invalid', field);
  return items.map((raw, index) => item(raw, `${field}[${index}]`));
}

const comparableText = (value) => value.replace(/[\s↵`"'“”‘’*]/gu, '').toLowerCase();

const ranInRecord = (cmd, record) => {
  const wanted = comparableText(cmd);
  return wanted.length > 0 && record.some((line) => comparableText(line.text).includes(wanted));
};

const ref = (value, field) => {
  if (typeof value !== 'string' || !RECORD_REF.test(value)) throw new MethodError('ir_invalid', field);
  return value;
};

function ranCommand(raw, field) {
  const command = asObject(raw, field);
  if (typeof command.cmd !== 'string' || !command.cmd.trim() || command.cmd.length > MAX_COMMAND_CHARS) throw new MethodError('ir_invalid', `${field}.cmd`);
  return { cmd: command.cmd, ref: ref(command.ref, `${field}.ref`) };
}

function parse(raw) {
  const method = asObject(raw, 'method');
  const gene = asObject(method.gene, 'method.gene');
  const capsule = asObject(method.capsule, 'method.capsule');
  return {
    gene: {
      title: text(gene.title, 'method.gene.title', { max: 80 }),
      signals: list(gene.signals, 'method.gene.signals', { min: 3, max: 6 }, (item, at) => text(item, at, { max: 160 })),
      summary: text(gene.summary, 'method.gene.summary', { min: 20, max: 600 }),
      strategy: list(gene.strategy, 'method.gene.strategy', { min: 3, max: Infinity }, (item, at) => text(item, at, { max: 400 })),
      validation: text(gene.validation, 'method.gene.validation', { max: 300 }),
      avoid: list(gene.avoid, 'method.gene.avoid', { min: 0, max: 4 }, (item, at) => text(item, at, { max: 300 })),
    },
    capsule: {
      case: text(capsule.case, 'method.capsule.case', { min: 20, max: 600 }),
      commands: list(capsule.commands, 'method.capsule.commands', { min: 0, max: 5 }, ranCommand),
      check: capsule.check === null || capsule.check === undefined ? null : ranCommand(capsule.check, 'method.capsule.check'),
      refs: list(capsule.refs, 'method.capsule.refs', { min: 0, max: 20 }, ref),
    },
  };
}

const injectedChars = (lines) => lines.reduce((total, line) => total + Math.min(line.trim().length, STEP_MAX_CHARS), 0);
const strategyLinesOf = (gene) => [...gene.strategy, ...gene.avoid.map((move) => `Avoid: ${move}`), `Validate: ${gene.validation}`];

export function checkKeyMethod(raw, record) {
  try {
    const method = parse(raw);
    if (injectedChars(strategyLinesOf(method.gene)) > RECALL_STRATEGY_BUDGET_CHARS) throw new MethodError('ir_invalid', 'method.gene.strategy');
    method.capsule.commands.forEach(({ cmd }, index) => {
      if (!ranInRecord(cmd, record)) throw new MethodError('evidence_not_verbatim', `method.capsule.commands[${index}]`);
    });
    if (method.capsule.check && !ranInRecord(method.capsule.check.cmd, record)) throw new MethodError('evidence_not_verbatim', 'method.capsule.check');
    return { ok: true, method };
  } catch (error) {
    if (error instanceof MethodError) return { ok: false, reason: error.reason, field: error.field };
    throw error;
  }
}
