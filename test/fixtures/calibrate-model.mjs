import { pointFor } from './point-answer.mjs';

// A model command for scripts/distill-calibrate.mjs: reads the prompt on stdin and answers as `claude -p --output-format json`
// does. It writes one portable and one project-bound point, and screens the portable one as no trigger-only answer covers.
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => process.stdout.write(JSON.stringify({ type: 'result', result: answerTo(prompt), prompt_chars: prompt.length })));

function answerTo(text) {
  if (text.startsWith('You are a senior engineer.')) return 'Check the client options and retry.';
  if (text.includes('TRIGGER-ONLY ANSWER:')) return JSON.stringify({ covered: false });
  const bound = pointFor(text);
  return JSON.stringify({ insights: [{ ...bound, scope: 'portable', bound_identifiers: [], trigger: 'A dropped Redis connection fails the tests' }, bound] });
}
