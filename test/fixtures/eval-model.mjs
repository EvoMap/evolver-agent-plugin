// A model command for scripts/distill-eval.mjs: reads the prompt on stdin and answers as `claude -p --output-format json`
// does. Extraction answers five points per record: one sharp, one project-bound, one with made-up evidence, one a
// trigger-only answer already covers and one whose quote splices two record lines. The judge keeps every point, even
// one its own scores fail, and wraps its verdict in prose and a second object. It refuses a prompt that still holds the
// credential the tests plant in a session. Modes: `lean` answers only the covered point; `error` reports an error with
// exit 0, as a rate-limited `claude -p` does; `novote` answers no vote on coverage; `lax` scores every point less than
// correct; `wild` scores outside the 0 to 2 scale.
const mode = process.argv[2];
const lean = mode === 'lean';
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => {
  if (prompt.includes('sk-live-')) process.exit(4);
  process.stdout.write(JSON.stringify(mode === 'error'
  ? { type: 'result', is_error: true, result: 'API Error: 429 rate limited' }
    : { type: 'result', result: answerTo(prompt) }));
});

const pointOf = (name, fields) => ({
  scope: 'portable', bound_identifiers: [], surface: 'ioredis', trigger: `${name} trigger`, insight: `${name} insight`,
  action: [`${name} action`], applies_when: 'always', not_when: 'never', ...fields,
});

function answerTo(text) {
  if (text.includes('WORK RECORD (numbered lines):')) {
    const [, quote, next] = /^R2 [^:]+: (.+)\n(R3 .+)$/m.exec(text);
    const obvious = pointOf('OBVIOUS', { evidence: [quote] });
    if (lean) return JSON.stringify({ insights: [obvious] });
    return JSON.stringify({ insights: [
      pointOf('sharp', { evidence: [quote] }),
      pointOf('bound', { scope: 'project_bound', bound_identifiers: ['lib/redis.js'], evidence: [quote] }),
      pointOf('invented', { evidence: ['this sentence never appears in the record'] }),
      obvious,
      pointOf('spliced', { evidence: [`${quote}\n${next}`] }),
    ] });
  }
  if (text.startsWith('You are a senior engineer.')) return 'Raise the retry limit.';
  if (text.includes('TRIGGER-ONLY ANSWER:')) return mode === 'novote' ? 'maybe' : JSON.stringify({ covered: text.includes('OBVIOUS') });
  if (text.includes('You grade knowledge items')) {
    const novel = text.includes('OBVIOUS') ? 0 : 2;
    const correct = mode === 'lax' ? 1 : 2;
    const transferable = mode === 'wild' ? 3 : 2;
    return `Verdict: ${JSON.stringify({ transferable, novel, actionable: 2, correct, leak: false, boilerplate: false, keep: true, why: 'a "{" in prose' })} Confidence: {"level": "high"}`;
  }
  if (text.startsWith('Group items')) return JSON.stringify({ groups: [] });
  return 'unexpected prompt';
}
