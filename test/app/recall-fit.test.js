import assert from 'node:assert/strict';
import { test } from 'node:test';

import { recallForToolResult, promptSubmitted } from '../../lib/app/prompt.js';
import { turnEnded } from '../../lib/app/turn-end.js';
import { recallStrategy } from '../../lib/recall.js';
import { memoryPorts, RECIPE, RECIPE_STEPS } from './memory-ports.js';

const social = {
  asset_id: 'social', short_title: 'Write social media hooks', signals_match: ['social', 'hook', 'media'],
  strategy: ['Pick a demographic.', 'Write an opening hook.', 'Add a hashtag.', 'Post to TikTok.'],
};
const plugin = {
  asset_id: 'plugin', short_title: 'Check hook output', similarity: 0.4,
  strategy: ['Inspect the Evolver configuration.', 'Run the hook.', 'Capture stdout.', 'Verify the reply.'],
};
const prompt = 'Dùng hook ấy nhé';
const previous = 'Write an Evolver plugin for reuse feedback';
const context = { task: 'Social media', trigger: 'turn_start', recent_turns: [
  { role: 'user', text: previous }, { role: 'assistant', text: 'Try TikTok' },
] };

test('an isolated shared word on a follow-up cannot book a shown or deferred strategy', async () => {
  const { ports, queued } = memoryPorts({ assets: [social] });
  const sessionId = 's';
  await promptSubmitted(ports, { sessionId, prompt: previous, waitMs: 5000 });
  await turnEnded(ports, { sessionId, reason: 'answer', answer: 'Try TikTok' });
  const result = await promptSubmitted(ports, { sessionId, prompt, waitMs: 5000 });
  assert.equal(result.injection, '');
  await recallForToolResult(ports, { sessionId, turn: result.turn, sessionEpoch: result.sessionEpoch });
  const session = await ports.sessions.read(sessionId);
  assert.equal(session.waiting, null);
  assert.deepEqual(session.injected, {});
  assert.deepEqual(session.shown, []);
  await turnEnded(ports, { sessionId, reason: 'answer', answer: 'Done.' });
  assert.equal(queued.length, 0);
  const next = await promptSubmitted(ports, { sessionId, prompt: 'Write a social media hook', waitMs: 5000 });
  assert.match(next.injection, /TikTok/);
});

test('try the next supported strategy without changing the score floor or losing trial controls', async () => {
  const trial_withheld = { asset_id: 'control', withheld_id: 'w1' };
  for (const similarity of [undefined, 0.3, 0.85]) {
    const assets = [{ ...social, similarity }, { ...plugin, asset_id: 'low', similarity: 0.29 }, plugin];
    const proxy = async (_, path) => ({ ok: true, data: path === '/asset/fetch' ? { assets, trial_withheld } : [] });
    const controls = [];
    const trace = [];
    const match = await recallStrategy(proxy, prompt, { context, onTrace: (t) => trace.push(t), onWithheld: (w) => controls.push(w) });
    assert.deepEqual(match.ids, ['plugin']);
    assert.deepEqual(controls, [trial_withheld]);
    assert.equal(trace.at(-1).eligible, 1);
  }
});

test('the same hook fits a social thread, an explicit topic switch, and a manual search', async () => {
  const proxy = async () => ({ ok: true, data: { assets: [social] } });
  for (const [text, sent] of [
    [prompt, { ...context, recent_turns: [{ role: 'user', text: 'TikTok marketing' }] }],
    ['Use that social media hook', context],
    [prompt, { ...context, trigger: 'search' }],
    [prompt, { ...context, trigger: 'check_failed' }],
    [prompt, { ...context, task: 'a'.repeat(17000) }],
  ]) assert.deepEqual((await recallStrategy(proxy, text, { context: sent })).ids, ['social']);
});

test('compound identifiers remain evidence, including when only the title names the project', async () => {
  for (const [before, text, title] of [
    ['Node.js', 'Use that hook', 'Node.js hook'],
    ['请检查Evolver插件的输出', '请重新运行这个hook', '检查Evolver插件的输出'],
    ['Write an Evolver plugin', 'Fix this TypeError', 'Resolve a TypeError'],
  ]) {
    const assets = [{ ...social, short_title: title }];
    const proxy = async () => ({ ok: true, data: { assets } });
    const recent_turns = [{ role: 'user', text: before }];
    const match = await recallStrategy(proxy, text, { context: { ...context, recent_turns } });
    assert.deepEqual(match.ids, [social.asset_id]);
  }
});

test('positive applicability can disambiguate a hook, but an exclusion cannot', async () => {
  const related = { ...plugin, strategy: ['Inspect configuration.', 'Run the hook.', 'Capture stdout.', 'Verify the reply.'],
    preconditions: ['Use when: The Evolver plugin is enabled.'] };
  const unrelated = { ...social, strategy: [...social.strategy, 'Do not use when: Running an Evolver plugin.'],
    preconditions: ['Do not use when: Evolver is enabled.'] };
  for (const text of ['Use that hook, please.', '请重新运行这个hook吧']) {
    for (const assets of [[related], [unrelated, related], [unrelated]]) {
      const proxy = async () => ({ ok: true, data: { assets } });
      const result = await recallStrategy(proxy, text, { context });
      assert.deepEqual(result.ids, assets.includes(related) ? ['plugin'] : [], text);
    }
  }
});

test('an ambiguous single match does not veto a judged recipe', async () => {
  const { ports } = memoryPorts({ assets: [social], recipes: [RECIPE], stepAssets: RECIPE_STEPS });
  const match = await recallStrategy(ports.proxy.request, prompt, { context });
  assert.deepEqual(match.ids, ['sha256:step1', 'sha256:step2']);
});

test('short action verbs do not turn a single ambiguous topic into two topics', async () => {
  const proxy = async () => ({ ok: true, data: { assets: [social] } });
  for (const verb of ['Use', 'Run', 'Fix']) {
    const match = await recallStrategy(proxy, `${verb} that hook`, { context });
    assert.deepEqual(match.ids, [], verb);
  }
});

test('avoid a general word-overlap requirement and preserve local or assigned trial candidates', async () => {
  for (const asset of [
    { asset_id: 'translated', short_title: '检查插件输出', strategy: ['检查配置', '运行钩子', '记录输出', '检查回复'] },
    { ...social, recall: { source: 'local' } },
    { ...social, recall: { trial: true } },
  ]) {
    const proxy = async () => ({ ok: true, data: { assets: [asset] } });
    assert.deepEqual((await recallStrategy(proxy, prompt, { context })).ids, [asset.asset_id]);
  }
});

test('short function words do not turn a follow-up into a different subject', async () => {
  for (const text of ['Use that hook for me', 'Run this hook as is', 'Use that hook on it', 'Can you use that hook too?']) {
    const proxy = async () => ({ ok: true, data: { assets: [{ ...social, similarity: 0.98 }, plugin] } });
    assert.deepEqual((await recallStrategy(proxy, text, { context })).ids, ['plugin'], text);
  }
});

test('inline exclusions give no support, while adjacent positive instructions still do', async () => {
  for (const text of ['Use that hook', '请重新运行这个hook']) {
    for (const field of ['preconditions', 'strategy']) {
      for (const [line, expected] of [
        ['Use when: Filming. Do not use when: Running an Evolver plugin.', []],
        ['Check the topic.\n2. Do not use when: Running an Evolver plugin.', []],
        ['For filming, but do not use when building an Evolver plugin.', []],
        ['适用场景：拍摄短视频。不适用于 Evolver 插件。', []],
        ['Use when: Running an Evolver plugin. Do not use when: Filming.', ['social']],
        ['Do not use when: Filming. Use when: Running an Evolver plugin.', ['social']],
      ]) {
        const asset = { ...social, [field]: field === 'strategy' ? [...social.strategy, line] : [line] };
        const proxy = async () => ({ ok: true, data: { assets: [asset] } });
        assert.deepEqual((await recallStrategy(proxy, text, { context })).ids, expected, line);
      }
    }
  }
});

test('the object of a short request survives longer verbs and time modifiers', async () => {
  const proxy = async () => ({ ok: true, data: { assets: [{ ...social, similarity: 0.98 }, plugin] } });
  for (const text of ['Test that hook', 'Inspect this hook', 'Could you rerun this hook?', 'Use that hook later', 'Validate this hook today']) {
    assert.deepEqual((await recallStrategy(proxy, text, { context })).ids, ['plugin'], text);
  }
  for (const text of ['Write that TikTok hook', 'Test this social media hook', 'Use this hook for TikTok']) {
    assert.deepEqual((await recallStrategy(proxy, text, { context })).ids, ['social'], text);
  }
});

test('a specific action and its object can support a follow-up without an older topic', async (t) => {
  for (const [before, text, title] of [
    ['I finished the billing invoice change', 'Deploy that service', 'Deploy a service with a rolling update'],
    ['The React dropdown loses focus on Safari', 'Test that component', 'Test a component with Testing Library'],
    ['The invoice total is wrong for refunds', 'Refactor that function', 'Refactor a long function into smaller steps'],
    ['The orders page takes eight seconds to load', 'Optimize this query', 'Optimize a slow SQL query with an index'],
    ['Lint fails on every pull request', 'Debug that workflow', 'Debug a GitHub Actions workflow with step logs'],
    ['I added a Flask endpoint for uploads', 'Dockerize this project', 'Dockerize a Python project with a slim image'],
    ['The docs are updated', 'Ship this container', 'Publish a container image from CI'],
    ['The invoices list is done', 'Secure that endpoint', 'Add authentication to an HTTP endpoint'],
  ]) await t.test(text, async () => {
    const asset = { short_title: title, asset_id: 'method',
      strategy: ['Confirm the requested scope.', 'Record the initial state.', 'Apply the method.', 'Verify the result.'] };
    const proxy = async () => ({ ok: true, data: { assets: [asset] } });
    const recent_turns = [{ role: 'user', text: before }];
    const match = await recallStrategy(proxy, text, { context: { ...context, recent_turns } });
    assert.deepEqual(match.ids, [asset.asset_id]);
  });
});

test('generic actions or a verb only in signals do not support an ambiguous subject', async () => {
  for (const [text, title, signals_match] of [
    ['Use that hook', 'Use a hook in a social media video', ['use', 'hook']],
    ['Check that pipeline', 'Check a data pipeline for duplicates', ['check', 'pipeline']],
    ['Inspect that service', 'Analyze a service for bottlenecks', ['inspect', 'service']],
  ]) {
    const asset = { ...social, short_title: title, signals_match };
    const proxy = async () => ({ ok: true, data: { assets: [asset] } });
    assert.deepEqual((await recallStrategy(proxy, text, { context })).ids, [], text);
  }
});
