import { methodFor } from './method-answer.mjs';

// A model command for scripts/distill-eval.mjs: reads the prompt on stdin and answers as `claude -p --output-format json`
// does. Extraction answers two methods per record: one whose strategy has a step marked not in the record and whose
// check is the record's last, and one with too few strategy steps for recall. It refuses a prompt that still holds the
// credential the tests plant in a session. Modes: `lean` answers only the method with too few steps; `error` reports
// an error with exit 0, as a rate-limited `claude -p` does.
const mode = process.argv[2];
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => {
  if (prompt.includes('sk-live-')) process.exit(4);
  process.stdout.write(JSON.stringify(mode === 'error'
    ? { type: 'result', is_error: true, result: 'API Error: 429 rate limited' }
    : { type: 'result', result: answerTo(prompt) }));
});

function answerTo(text) {
  if (!text.includes('WORK RECORD (numbered lines):')) return 'unexpected prompt';
  const method = methodFor(text);
  const sharp = { ...method, gene: { ...method.gene, strategy: [...method.gene.strategy.slice(0, 2), `(not in record) ${method.gene.strategy[2]}`] } };
  const thin = { ...method, gene: { ...method.gene, title: 'Too few steps', strategy: method.gene.strategy.slice(0, 2) } };
  return JSON.stringify({ methods: mode === 'lean' ? [thin] : [sharp, thin] });
}
