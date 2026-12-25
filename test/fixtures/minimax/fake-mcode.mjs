import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { methodAnswerTo } from '../method-answer.mjs';

const args = process.argv.slice(2);
const config = args[args.indexOf('--config') + 1];
if (!config || !existsSync(join(process.cwd(), '.evolver-headless')) || !readFileSync(config, 'utf8').includes('"tools":[]')) process.exit(3);
appendFileSync(process.env.FAKE_MINIMAX_LOG, JSON.stringify({ args, cwd: process.cwd(), marker: process.env.EVOLVER_HEADLESS, privateConfig: config }) + '\n');
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
if (!prompt.includes('WORK RECORD (numbered lines):')) process.exit(4);
console.log(JSON.stringify({ schemaVersion: 1, type: 'exec.result', status: 'succeeded', output: methodAnswerTo(prompt), usage: { inputTokens: 40, outputTokens: 20 } }));
