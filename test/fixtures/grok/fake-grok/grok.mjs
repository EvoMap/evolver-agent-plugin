import { appendFileSync, readFileSync } from 'node:fs';

import { methodAnswerTo } from '../../method-answer.mjs';

const ANSWER = JSON.parse(readFileSync(new URL('../print-answer.json', import.meta.url), 'utf8'));

const args = process.argv.slice(2);
const promptFile = args[args.indexOf('--prompt-file') + 1];
const isolation = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^GROK_/.test(name)));
const prompt = readFileSync(promptFile, 'utf8');
appendFileSync(process.env.FAKE_GROK_LOG, `${JSON.stringify({ args, prompt, cwd: process.cwd(), headless: process.env.EVOLVER_HEADLESS ?? null, isolation })}\n`);
process.stdout.write(`${JSON.stringify({ ...ANSWER, text: methodAnswerTo(prompt), cwd: process.cwd() }, null, 2)}\n`);
