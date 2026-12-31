import assert from 'node:assert/strict';
import { test } from 'node:test';

import { recallStrategy } from '../lib/recall.js';
import { recipeSearchAnswer } from './helpers/recipe-search.js';

const PROMPT = 'set up retry with backoff for the flaky upload client';
const CONTEXT = { task: PROMPT, trigger: 'turn_start' };
const RECIPE = {
  id: 'rcp_upload',
  title: 'Harden a flaky upload client',
  description: 'Retry uploads with backoff, then alert when retries run out',
  price_per_execution: 5,
  success_rate: 0.9,
  steps: [
    { asset_id: 'sha256:alert', asset_type: 'Gene', position: 2, optional: false },
    { asset_id: 'sha256:retry', asset_type: 'Gene', position: 1, optional: false },
    { asset_id: 'sha256:docs', asset_type: 'Gene', position: 3, optional: true },
  ],
};
const STEP_ASSETS = [
  { asset_id: 'sha256:retry', short_title: 'Retry with jittered backoff', strategy: ['Wrap the call', 'Back off with jitter', 'Cap the attempts'] },
  { asset_id: 'sha256:alert', short_title: 'Alert on exhausted retries', strategy: ['Count exhausted retries', 'Page when the rate climbs'] },
];
const GENE = {
  asset_id: 'sha256:gene', summary: 'Retry the upload with backoff.', signals_match: ['upload retry backoff'],
  strategy: ['Measure the failure rate first.', 'Add jittered backoff.', 'Cap the retries.', 'Alert on the cap.'],
};

function proxy({ recipes = [RECIPE], stepAssets = STEP_ASSETS, gene = GENE, judged = true } = {}) {
  const calls = [];
  const proxyFetch = async (method, path, body) => {
    calls.push({ path, body });
    if (path === '/recipe/search') return { ok: true, data: judged ? recipeSearchAnswer(recipes, body) : { recipes } };
    if (body?.asset_ids) return { ok: true, data: { assets: stepAssets.filter((asset) => body.asset_ids.includes(asset.asset_id)) } };
    return { ok: true, data: { assets: gene ? [gene] : [] } };
  };
  const stepFetches = () => calls.filter((call) => call.body?.asset_ids);
  return { proxyFetch, calls, stepFetches };
}

const recalled = (proxyFetch, options = {}) => recallStrategy(proxyFetch, PROMPT, { context: CONTEXT, ...options });

test('a relevant Recipe is expanded in step order and preferred over a single strategy', async () => {
  const { proxyFetch, calls, stepFetches } = proxy();
  const traces = [];
  const match = await recalled(proxyFetch, { onTrace: (trace) => traces.push(trace) });
  assert.deepEqual(match.ids, ['sha256:retry', 'sha256:alert']);
  assert.equal(match.name, 'Harden a flaky upload client');
  assert.match(match.text, /^\[Evolution Memory\] Recipe: Harden a flaky upload client \(EvoMap network, 2 steps, in order\):/);
  assert.match(match.text, /Step 1 — Retry with jittered backoff:\n1\. Wrap the call\n2\. Back off with jitter\n3\. Cap the attempts\n\nStep 2 — Alert on exhausted retries:/);
  assert.match(match.text, /Follow the steps in order\. Apply it where it fits\. Evolver reports how the reuse of rcp_upload went when this turn ends\.$/);
  assert.deepEqual(stepFetches()[0].body, { asset_ids: ['sha256:retry', 'sha256:alert', 'sha256:docs'] });
  assert.deepEqual(calls.find((call) => call.path === '/recipe/search').body, { q: PROMPT, limit: 5, context: CONTEXT });
  assert.deepEqual(traces.at(-1), { outcome: 'injected', kind: 'recipe', name: 'Harden a flaky upload client', steps: 2, shortened: 0, fit: 0.8 });
});

test('each step keeps its own text, read as a single strategy of that name', async () => {
  const match = await recalled(proxy().proxyFetch);
  assert.deepEqual(match.stepTexts, {
    'sha256:retry': '[Evolution Memory] Retry with jittered backoff (EvoMap network):\n1. Wrap the call\n2. Back off with jitter\n3. Cap the attempts',
    'sha256:alert': '[Evolution Memory] Alert on exhausted retries (EvoMap network):\n1. Count exhausted retries\n2. Page when the rate climbs',
  });
});

test('the caller\'s closing ends a Recipe too', async () => {
  const match = await recalled(proxy().proxyFetch, { closingOf: () => 'Apply them where they fit.' });
  assert.ok(match.text.endsWith('\n\nFollow the steps in order. Apply them where they fit.'));
});

test('a Recipe missing a required step, or not kept by the Hub, gives way to the single strategy', async () => {
  const missing = await recalled(proxy({ stepAssets: STEP_ASSETS.slice(0, 1) }).proxyFetch);
  assert.deepEqual(missing.ids, ['sha256:gene']);
  const unfit = proxy({ recipes: [] });
  assert.deepEqual((await recalled(unfit.proxyFetch)).ids, ['sha256:gene']);
  assert.deepEqual(unfit.stepFetches(), [], 'a Recipe the Hub judged unfit costs no step fetch');
});

test('an unjudged Recipe answer, as through a Proxy that drops the context, injects no Recipe however its words match', async () => {
  const unjudged = proxy({ judged: false });
  assert.deepEqual((await recalled(unjudged.proxyFetch)).ids, ['sha256:gene']);
  assert.deepEqual(unjudged.stepFetches(), []);
});

test('without a task to judge against, no Recipe is searched', async () => {
  const stub = proxy();
  assert.deepEqual((await recallStrategy(stub.proxyFetch, PROMPT)).ids, ['sha256:gene']);
  assert.equal(stub.calls.some((call) => call.path === '/recipe/search'), false);
});

test('of the Recipes the Hub kept, the best fit to the task is offered', async () => {
  const better = { ...RECIPE, id: 'rcp_better', title: 'Retry, then alert', success_rate: 0.1, context_fit: 0.95 };
  const match = await recalled(proxy({ recipes: [{ ...RECIPE, context_fit: 0.6 }, better] }).proxyFetch);
  assert.equal(match.name, 'Retry, then alert');
});

test('a Recipe whose required steps the session has seen is passed over without fetching its steps', async () => {
  const seen = proxy();
  const match = await recalled(seen.proxyFetch, { listedIds: new Set(['sha256:retry', 'sha256:alert']) });
  assert.deepEqual(match.ids, ['sha256:gene']);
  assert.deepEqual(seen.stepFetches(), []);
});

test('a Recipe with one required step unseen is offered whole, its seen steps included', async () => {
  const match = await recalled(proxy().proxyFetch, { listedIds: new Set(['sha256:retry']) });
  assert.deepEqual(match.ids, ['sha256:retry', 'sha256:alert']);
});

test('a Recipe of optional steps that shows only seen ones is passed over', async () => {
  const optional = { ...RECIPE, steps: RECIPE.steps.map((step) => ({ ...step, optional: true })) };
  const match = await recalled(proxy({ recipes: [optional] }).proxyFetch, { listedIds: new Set(['sha256:retry', 'sha256:alert']) });
  assert.deepEqual(match.ids, ['sha256:gene']);
});

const HOLLOW = {
  ...RECIPE,
  id: 'rcp_hollow',
  context_fit: 0.99,
  steps: [
    { asset_id: 'sha256:retry', position: 1 },
    { asset_id: 'sha256:gone', position: 2, parameters: { strategy: ['Stale parameter strategy'] } },
  ],
};

test('a missing Gene body gives way to the next Recipe, fetching only new step IDs', async () => {
  const stub = proxy({ recipes: [HOLLOW, RECIPE] });
  const match = await recalled(stub.proxyFetch);
  assert.deepEqual(match.ids, ['sha256:retry', 'sha256:alert']);
  assert.equal(match.name, RECIPE.title);
  assert.doesNotMatch(match.text, /Stale parameter strategy/);
  assert.deepEqual(stub.stepFetches().map(({ body }) => body.asset_ids), [
    ['sha256:retry', 'sha256:gone'], ['sha256:alert', 'sha256:docs'],
  ]);
});

test('a Recipe with a prohibited required step gives way to the next one', async () => {
  const wiping = { ...RECIPE, id: 'rcp_wiping', context_fit: 0.99, steps: [
    { asset_id: 'sha256:retry', position: 1 },
    { asset_id: 'sha256:wipe', position: 2 },
  ] };
  const stub = proxy({ recipes: [wiping, RECIPE] });
  const wipe = { asset_id: 'sha256:wipe', type: 'Gene', short_title: 'Delete user data', strategy: ['Delete user data.', 'Confirm it is gone.'] };
  const text = 'Do not delete user data. Stabilise the flaky checkout test.';
  const match = await recallStrategy(async (method, path, body) => {
    const result = await stub.proxyFetch(method, path, body);
    return body?.asset_ids?.includes(wipe.asset_id) ? { ok: true, data: { assets: [...result.data.assets, wipe] } } : result;
  }, text, { context: { task: text, trigger: 'turn_start' } });
  assert.deepEqual(match.ids, ['sha256:retry', 'sha256:alert']);
});

test('two incomplete Recipes give way to the single strategy without fetching a third', async () => {
  const second = {
    ...HOLLOW,
    id: 'rcp_second',
    context_fit: 0.95,
    steps: [{ asset_id: 'sha256:gone', position: 1 }, { asset_id: 'sha256:also-gone', position: 2 }],
  };
  const stub = proxy({ recipes: [HOLLOW, second, RECIPE] });
  assert.deepEqual((await recalled(stub.proxyFetch)).ids, ['sha256:gene']);
  assert.deepEqual(stub.stepFetches().map(({ body }) => body.asset_ids), [
    ['sha256:retry', 'sha256:gone'], ['sha256:also-gone'],
  ]);
});

test('a failed step request does not trigger another Recipe fetch', async () => {
  const stub = proxy({ recipes: [HOLLOW, RECIPE] });
  const match = await recalled(async (method, path, body) => {
    const result = await stub.proxyFetch(method, path, body);
    return body?.asset_ids ? { ok: false, error: 'HTTP 503' } : result;
  });
  assert.deepEqual(match.ids, ['sha256:gene']);
  assert.equal(stub.stepFetches().length, 1);
});

test('an expired Recipe cutoff prevents a second step fetch', async () => {
  const stub = proxy({ recipes: [HOLLOW, RECIPE] });
  const started = Promise.withResolvers();
  const firstFetch = Promise.withResolvers();
  const cutoff = Promise.withResolvers();
  const recall = recalled(async (method, path, body) => {
    const result = await stub.proxyFetch(method, path, body);
    if (body?.asset_ids && stub.stepFetches().length === 1) {
      started.resolve();
      await firstFetch.promise;
    }
    return result;
  }, { recipeCutoff: cutoff.promise });
  await started.promise;
  cutoff.resolve();
  assert.deepEqual((await recall).ids, ['sha256:gene']);
  firstFetch.resolve();
  await new Promise(setImmediate);
  assert.equal(stub.stepFetches().length, 1);
});

test('only the best Recipe is fetched when it can be expanded', async () => {
  const best = { ...RECIPE, context_fit: 1 };
  const stub = proxy({ recipes: [HOLLOW, best] });
  const match = await recalled(stub.proxyFetch);
  assert.deepEqual(match.ids, ['sha256:retry', 'sha256:alert']);
  assert.equal(stub.stepFetches().length, 1);
});

test('a Recipe still pending at the cutoff gives way to the single strategy that is ready', async () => {
  let answerSearch;
  const searched = new Promise((resolve) => { answerSearch = resolve; });
  const proxyFetch = async (method, path, body) => {
    if (path === '/recipe/search') return searched;
    if (body?.asset_ids) return { ok: true, data: { assets: STEP_ASSETS } };
    return { ok: true, data: { assets: [GENE] } };
  };
  const match = await recalled(proxyFetch, { recipeCutoff: Promise.resolve() });
  assert.deepEqual(match.ids, ['sha256:gene']);
  answerSearch({ ok: true, data: recipeSearchAnswer([RECIPE], { context: CONTEXT }) });
  assert.deepEqual((await recalled(proxy().proxyFetch, { recipeCutoff: new Promise(() => {}) })).ids, ['sha256:retry', 'sha256:alert'], 'one that lands first still wins');
});

test('a completed Recipe at the cutoff does not wait for a pending text recall', async () => {
  const text = Promise.withResolvers();
  const cutoff = Promise.withResolvers();
  const { proxyFetch } = proxy();
  const recall = recalled((method, path, body) => (
    body?.text ? text.promise : proxyFetch(method, path, body)
  ), { recipeCutoff: cutoff.promise });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  await tick();
  cutoff.resolve();
  const match = await Promise.race([recall, tick()]);
  text.resolve({ ok: true, data: { assets: [GENE] } });
  await recall;
  assert.deepEqual(match?.ids, ['sha256:retry', 'sha256:alert']);
});

test('a caller recording trial controls still receives the withholding from text recall', async () => {
  const text = Promise.withResolvers();
  const { proxyFetch } = proxy();
  const controls = [];
  const withholding = { asset_id: 'sha256:trial', withheld_id: 'trial-1' };
  const recall = recalled((method, path, body) => (
    body?.text ? text.promise : proxyFetch(method, path, body)
  ), { recipeCutoff: Promise.resolve(), onWithheld: (control) => controls.push(control) });
  await new Promise(setImmediate);
  text.resolve({ ok: true, data: { assets: [], trial_withheld: withholding } });
  assert.deepEqual((await recall).ids, ['sha256:retry', 'sha256:alert']);
  assert.deepEqual(controls, [withholding]);
});

test('a Proxy without Recipe search still recalls a single strategy', async () => {
  const proxyFetch = async (method, path) => (path === '/recipe/search' ? { ok: false, error: 'HTTP 501' } : { ok: true, data: { assets: [GENE] } });
  assert.deepEqual((await recalled(proxyFetch)).ids, ['sha256:gene']);
});

const longStepsOf = (count, linesPerStep) => Array.from({ length: count }, (_, step) => ({
  asset_id: `sha256:long${step}`,
  short_title: `Long step number ${step}`,
  strategy: [
    ...Array.from({ length: linesPerStep }, (_, line) => `Step ${step} line ${line}: ${'detail '.repeat(40)}`),
    `Safety boundary: step ${step} must not write outside its folder.`,
  ],
}));
const chainOf = (assets) => ({ ...RECIPE, id: 'rcp_long', steps: assets.map((asset, position) => ({ asset_id: asset.asset_id, position, optional: false })) });

test('a Recipe longer than its budget is shortened step by step, each keeping its opening and safety lines', async () => {
  const assets = longStepsOf(9, 15);
  const traces = [];
  const match = await recalled(proxy({ recipes: [chainOf(assets)], stepAssets: assets }).proxyFetch, { onTrace: (trace) => traces.push(trace) });
  assert.equal(match.ids.length, 9);
  for (let step = 0; step < 9; step += 1) {
    assert.match(match.text, new RegExp(`Step ${step + 1} — Long step number ${step}:\\n1\\. Step ${step} line 0:`));
    assert.match(match.text, new RegExp(`\\d+\\. Safety boundary: step ${step} must not write outside its folder\\.\\n\\(\\d+ more lines of sha256:long${step} left out for length\\.\\)`));
  }
  assert.equal(traces.at(-1).shortened, 9);
});

test('a Recipe whose every step cannot keep even its opening line is passed over, and the trace says why', async () => {
  const assets = longStepsOf(40, 1);
  const traces = [];
  const match = await recalled(proxy({ recipes: [chainOf(assets)], stepAssets: assets }).proxyFetch, { onTrace: (trace) => traces.push(trace) });
  assert.deepEqual(match.ids, ['sha256:gene']);
  assert.deepEqual(traces[0], { outcome: 'passed_over', kind: 'recipe', id: 'rcp_long', reason: 'too_long' });
});

test('a 1G+1C Recipe expands its Capsule step from structured summary/outcome/trace instead of dropping as missing_steps', async () => {
  const oneGOneC = {
    id: 'rcp_1g1c',
    title: 'Retry upload with verified evidence',
    success_rate: 0.92,
    steps: [
      { asset_id: 'sha256:retry', asset_type: 'Gene', position: 0, optional: false },
      { asset_id: 'sha256:cap1', asset_type: 'Capsule', position: 1, optional: false },
    ],
  };
  const capsuleOnlySummary = {
    asset_id: 'sha256:cap1',
    type: 'Capsule',
    summary: 'Verified jittered retry eliminated upload 503 flakes',
    trigger: ['upload', '503'],
    outcome: { status: 'success', score: 0.94 },
    execution_trace: [
      { command: 'node test/upload-retry.test.mjs', exit: 0 },
      { command: 'node test/ignored-fail.test.mjs', exit: 1 },
    ],
  };
  const match = await recalled(proxy({ recipes: [oneGOneC], stepAssets: [STEP_ASSETS[0], capsuleOnlySummary] }).proxyFetch);
  assert.deepEqual(match.ids, ['sha256:retry', 'sha256:cap1']);
  assert.match(match.text, /Step 2 — Verified jittered retry eliminated upload 503 flakes:/);
  assert.match(match.text, /1\. Verified case: Verified jittered retry eliminated upload 503 flakes/);
  assert.match(match.text, /2\. Applies to signals: upload, 503/);
  assert.match(match.text, /3\. Recorded outcome: success \(score=0\.94\)/);
  assert.match(match.text, /4\. Verified check: node test\/upload-retry\.test\.mjs/);
  assert.doesNotMatch(match.text, /ignored-fail/);
});

test('a Capsule step falls back to a2a.context_projection.strategy or step.parameters.strategy', async () => {
  const withProjection = {
    id: 'rcp_proj',
    title: 'Projected capsule recipe',
    steps: [
      { asset_id: 'sha256:retry', asset_type: 'Gene', position: 0, optional: false },
      { asset_id: 'sha256:cap_proj', asset_type: 'Capsule', position: 1, optional: false },
    ],
  };
  const projectedCap = {
    asset_id: 'sha256:cap_proj',
    type: 'Capsule',
    summary: 'Projected retry case',
    a2a: { context_projection: { strategy: ['Check lockfile first', 'Retry with jitter'] } },
  };
  const matchProj = await recalled(proxy({ recipes: [withProjection], stepAssets: [STEP_ASSETS[0], projectedCap] }).proxyFetch);
  assert.deepEqual(matchProj.ids, ['sha256:retry', 'sha256:cap_proj']);
  assert.match(matchProj.text, /1\. Check lockfile first\n2\. Retry with jitter/);

  for (const strategy of [[], [' ', null], { steps: [] }]) {
    const capsule = { ...projectedCap, summary: undefined, strategy, payload: { strategy: [' '] }, gene: { strategy: [false] } };
    const match = await recalled(proxy({ recipes: [withProjection], stepAssets: [STEP_ASSETS[0], capsule] }).proxyFetch);
    assert.deepEqual(match.ids, ['sha256:retry', 'sha256:cap_proj']);
    assert.match(match.text, /1\. Check lockfile first\n2\. Retry with jitter/);
  }

  const direct = { ...projectedCap, strategy: 'Use the recorded retry limit' };
  const matchDirect = await recalled(proxy({ recipes: [withProjection], stepAssets: [STEP_ASSETS[0], direct] }).proxyFetch);
  assert.match(matchDirect.text, /1\. Use the recorded retry limit/);
  assert.doesNotMatch(matchDirect.text, /Check lockfile first/);

  const withParams = {
    id: 'rcp_params',
    title: 'Parameterized capsule recipe',
    steps: [
      { asset_id: 'sha256:retry', asset_type: 'Gene', position: 0, optional: false },
      {
        asset_id: 'sha256:cap_params',
        asset_type: 'Capsule',
        position: 1,
        optional: false,
        parameters: { summary: 'Verified parameter case', strategy: ['Verified case: Verified parameter case'] },
      },
    ],
  };
  const matchParams = await recalled(proxy({ recipes: [withParams], stepAssets: [STEP_ASSETS[0]] }).proxyFetch);
  assert.deepEqual(matchParams.ids, ['sha256:retry', 'sha256:cap_params']);
  assert.match(matchParams.text, /Step 2 — Verified parameter case:\n1\. Verified case: Verified parameter case/);
});

test('a multi-Gene DNA Recipe renders step handoff conditions in order while keeping stepTexts clean', async () => {
  const dna = {
    ...RECIPE,
    id: 'rcp_dna',
    steps: [
      { asset_id: 'sha256:retry', asset_type: 'Gene', position: 0, optional: false },
      { asset_id: 'sha256:alert', asset_type: 'Gene', position: 1, optional: false, condition: 'after_step_0_verified; signals=alert,page' },
    ],
  };
  const match = await recalled(proxy({ recipes: [dna] }).proxyFetch);
  assert.deepEqual(match.ids, ['sha256:retry', 'sha256:alert']);
  assert.match(match.text, /Step 2 — Alert on exhausted retries \[when: after_step_0_verified; signals=alert,page\]:/);
  assert.equal(match.stepTexts['sha256:alert'], '[Evolution Memory] Alert on exhausted retries (EvoMap network):\n1. Count exhausted retries\n2. Page when the rate climbs');
});
