// A model command for scripts/distill-eval.mjs: reads the prompt on stdin and answers as `claude -p --output-format json`
// does. Extraction answers four points per record: one sharp, one project-bound, one with made-up evidence and one a
// trigger-only answer already covers; `lean` answers only the covered one; `error` reports an error with exit 0, as a
// rate-limited `claude -p` does.
const mode = process.argv[2];
const lean = mode === 'lean';
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => process.stdout.write(JSON.stringify(mode === 'error'
  ? { type: 'result', is_error: true, result: 'API Error: 429 rate limited' }
  : { type: 'result', result: answerTo(prompt) })));

const pointOf = (name, fields) => ({
  scope: 'portable', bound_identifiers: [], surface: 'ioredis', trigger: `${name} trigger`, insight: `${name} insight`,
  action: [`${name} action`], applies_when: 'always', not_when: 'never', ...fields,
});

function answerTo(text) {
  if (text.includes('WORK RECORD (numbered lines):')) {
    const quote = /^R2 [^:]+: (.+)$/m.exec(text)[1];
    const obvious = pointOf('OBVIOUS', { evidence: [quote] });
    if (lean) return JSON.stringify({ insights: [obvious] });
    return JSON.stringify({ insights: [
      pointOf('sharp', { evidence: [quote] }),
      pointOf('bound', { scope: 'project_bound', bound_identifiers: ['lib/redis.js'], evidence: [quote] }),
      pointOf('invented', { evidence: ['this sentence never appears in the record'] }),
      obvious,
    ] });
  }
  if (text.startsWith('You are a senior engineer.')) return 'Raise the retry limit.';
  if (text.includes('TRIGGER-ONLY ANSWER:')) return JSON.stringify({ covered: text.includes('OBVIOUS') });
  if (text.includes('You grade knowledge items')) {
    return `Verdict: ${JSON.stringify({ transferable: 2, novel: 2, actionable: 2, correct: 2, leak: false, boilerplate: false, keep: true, why: 'sharp' })}`;
  }
  if (text.startsWith('Group items')) return JSON.stringify({ groups: [] });
  return 'unexpected prompt';
}
