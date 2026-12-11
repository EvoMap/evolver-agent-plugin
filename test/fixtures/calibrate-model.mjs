import { methodFor } from './method-answer.mjs';

// A model command for scripts/distill-calibrate.mjs: reads the prompt on stdin and answers as `claude -p --output-format json`
// does. It writes two methods: one whose check ran in the record, and one that names a check the record never ran.
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => process.stdout.write(JSON.stringify({ type: 'result', result: answerTo(prompt), prompt_chars: prompt.length })));

function answerTo(text) {
  const ran = methodFor(text);
  const unchecked = { gene: { ...ran.gene, title: 'Survive a dropped Redis connection in tests' }, capsule: { ...ran.capsule, commands: [], check: { cmd: 'npm run test:redis -- --load', ref: 'R9' } } };
  return JSON.stringify({ methods: [ran, unchecked] });
}
