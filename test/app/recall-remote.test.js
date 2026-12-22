// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { promptSubmitted, recallForToolResult } from '../../lib/app/prompt.js';
import { turnEnded } from '../../lib/app/turn-end.js';
import { recallStrategy } from '../../lib/recall.js';
import { memoryPorts, RECIPE, RECIPE_STEPS } from './memory-ports.js';

const parser = {
  asset_id: 'fields',
  summary: 'Reject missing field names in a delimiter-based parser.',
  signals_match: ['empty header field', 'missing header name', 'separator inside a value', 'blank field name', 'invalid header value'],
  preconditions: ['Use when: the parser accepts whitespace-only names.'],
  strategy: ['Add a failing test.', 'Split at the first separator.', 'Check the field name.', 'Run the tests.'],
};
const work = 'Sửa bug recall của plugin, giữ Gene đúng chủ đề và mở PR riêng.';
const question = 'Vì sao vẫn inject Gene xử lý chuỗi khi sửa recall?';
const context = { trigger: 'turn_start', task: 'Review the repository' };

async function choose(text, assets, sent = context, options = {}) {
  const proxy = async (_, path) => ({ ok: true, data: path === '/asset/fetch' ? { assets } : {} });
  return (await recallStrategy(proxy, text, { context: sent, ...options })).ids;
}

test('a high, borderline or absent score does not make parser instructions fit recall work', async () => {
  for (const similarity of [0.93, 0.30, undefined]) {
    const asset = { ...parser, similarity };
    for (const prompt of [work, question, 'Sửa bug recall của Evolver v2']) {
      assert.deepEqual(await choose(prompt, [asset]), [], prompt);
    }
    assert.deepEqual(await choose('Reject an empty header field in the parser', [asset]), ['fields']);
  }
});

test('positive applicability and the latest user context can connect two subjects', async () => {
  const user = (text) => ({ role: 'user', text });
  const request = 'Check recall in the plugin for that same case';
  for (const prompt of [
    'Fix recall to parse values separated by commas',
    'Sửa recall khi tách chuỗi bằng dấu phẩy trong response',
    'Sửa lỗi recall của plugin khi tên cột bị rỗng',
    '修复召回插件中的字段名解析问题',
  ]) assert.deepEqual(await choose(prompt, [parser]), ['fields'], prompt);
  for (const text of ['Fix the header field parser', 'Xử lý tên trường trống', '处理空字段名', 'Validate CSV rows']) {
    const recent_turns = [user(text), { role: 'assistant', text: 'Checking the plugin' }];
    assert.deepEqual(await choose(request, [parser], { ...context, recent_turns }), ['fields'], text);
  }
  const useful = { ...parser, preconditions: ['Use when: the index parser breaks memory retrieval.'] };
  assert.deepEqual(await choose(work, [useful]), ['fields']);
  const unrelated = { ...parser, preconditions: ['Do not use when: testing memory retrieval.'] };
  assert.deepEqual(await choose(work, [unrelated]), []);
  const stale = { ...context, task: 'Fix parser', title: 'CSV', recent_turns: [
    user('Check the CSV parser'), user('Review plugin recall'), { role: 'assistant', text: 'Try a parser.' },
  ] };
  assert.deepEqual(await choose(work, [parser], stale), []);
  const cropped = { ...context, task: 'x'.repeat(17000), recent_turns: [user('Review the parser')] };
  assert.deepEqual(await choose(work, [parser], cropped), []);
});

const social = {
  ...parser, asset_id: 'social', summary: 'Plan short videos for a social media campaign.',
  signals_match: ['audience', 'social media', 'video hooks'], preconditions: [],
  strategy: ['Choose viewers.', 'Write an opening.', 'Record a clip.', 'Publish the video.'],
};
const retrieval = {
  ...parser, asset_id: 'retrieval', summary: 'Check memory retrieval when ranking candidates.',
  signals_match: ['irrelevant memories', 'recall precision'], preconditions: [],
  strategy: ['Prepare a query.', 'Record candidates.', 'Inspect scores.', 'Verify relevance.'],
};

test('skip conflicting topics in either direction and keep the next eligible candidate and trace', async () => {
  for (const [prompt, wrong, right] of [
    [work, social, retrieval],
    ['Plan a social media campaign with short videos', parser, social],
    ['排查 CSV 解析器的空字段名', retrieval, parser],
  ]) {
    for (const similarity of [0.99, undefined]) {
      const high = { ...wrong, similarity };
      const traces = [];
      const found = await choose(prompt, [high, { ...right, asset_id: 'below', similarity: 0.29 }, right], context, {
        onTrace: (trace) => traces.push(trace),
      });
      assert.deepEqual(found, [right.asset_id], prompt);
      assert.equal(traces[0].recalled, 3);
      assert.equal(traces[0].eligible, 1);
    }
  }
});

test('uncertain evidence preserves the Hub decision, including translations and methods spanning subjects', async () => {
  for (const [prompt, asset] of [
    ['I recall the client failed on an empty name', parser],
    ['Review the product recall announcement', social],
    ['帮我规划一下新开的小红书账号，前三个月该怎么做内容', social],
    ['Tìm cách loại nội dung không liên quan trong bộ nhớ', retrieval],
    [work, { ...parser, summary: 'Inspect the returned records', preconditions: [] }],
    [work, { ...parser, signals_match: ['empty', 'validation', 'missing name'] }],
    [work, { ...parser, signals_match: 'csv' }],
    [work, { ...parser, signals_match: [null, 3], preconditions: [null] }],
    [work, { ...parser, short_title: 'Validate retrieval data' }],
    [work, { ...parser, strategy: ['Parse the results of memory retrieval.', ...parser.strategy] }],
    [work, { ...parser, strategy: null, payload: { strategy: ['Parse the memory retrieval results.', ...parser.strategy] } }],
    ['Improve Gene recall when importing records with missing column headers', parser],
  ]) assert.deepEqual(await choose(prompt, [asset]), [asset.asset_id], prompt);
});

test('irrelevant remote results leave no delivery or feedback, including after a background retry', async () => {
  const { ports, queued } = memoryPorts({ assets: [] });
  const request = ports.proxy.request;
  const calls = [];
  ports.proxy.request = async (verb, path, ...args) => {
    calls.push(path);
    if (path === '/asset/fetch') return { ok: true, data: { payload: { results: [parser] } } };
    return request(verb, path, ...args);
  };
  const sessionId = 'scope';
  const first = await promptSubmitted(ports, { sessionId, prompt: work, waitMs: 5000 });
  assert.equal(first.injection, '');
  await recallForToolResult(ports, { sessionId, turn: first.turn, sessionEpoch: first.sessionEpoch });
  assert.equal(calls.filter((path) => path === '/asset/fetch').length, 2);
  const session = await ports.sessions.read(sessionId);
  assert.equal(session.waiting, null);
  assert.deepEqual(session.shown, []);
  assert.deepEqual(session.injected, {});
  await turnEnded(ports, { sessionId, reason: 'answer', answer: 'Done.' });
  assert.equal(queued.length, 0);
  const next = await promptSubmitted(ports, { sessionId, prompt: 'Fix the CSV parser', waitMs: 5000 });
  assert.match(next.injection, /Split at the first separator/);
});

test('search, failure, local, trial, control receipts and judged Recipes keep their own decisions', async () => {
  for (const trigger of ['search', 'check_failed']) {
    assert.deepEqual(await choose(work, [parser], { ...context, trigger }), ['fields']);
  }
  for (const recall of [{ source: 'local' }, { trial: true }]) {
    assert.deepEqual(await choose(work, [{ ...parser, recall }]), ['fields']);
  }
  const control = { asset_id: 'held', withheld_id: 'group' };
  const withheld = [];
  const proxy = async () => ({ ok: true, data: { results: [parser], trial_withheld: control } });
  const result = await recallStrategy(proxy, work, { context, onWithheld: (entry) => withheld.push(entry) });
  assert.deepEqual(result.ids, []);
  assert.deepEqual(withheld, [control]);
  const { ports } = memoryPorts({ assets: [parser], recipes: [RECIPE], stepAssets: RECIPE_STEPS });
  const match = await recallStrategy(ports.proxy.request, work, { context });
  assert.deepEqual(match.ids, RECIPE_STEPS.map((step) => step.asset_id));
});

test('an explicit topic change can displace the previous subject, even with a higher-scored old answer', async () => {
  const previous = { ...context, recent_turns: [{ role: 'user', text: 'Fix the CSV parser' }] };
  const older = { ...parser, similarity: 0.99 };
  assert.deepEqual(await choose('Switch to plugin recall and ranking', [older, retrieval], previous), ['retrieval']);
  assert.deepEqual(await choose('Chuyển sang xử lý lỗi recall của plugin', [older, retrieval], previous), ['retrieval']);
  assert.deepEqual(await choose('Check recall in the plugin for this case', [older], previous), ['fields']);
});

test('a shared diagnostic can connect subjects, different codes or wrappers alone cannot exclude a method', async () => {
  const storage = {
    asset_id: 'storage', summary: 'Recover an import after an ENOSPC write failure.',
    signals_match: ['ENOSPC', 'disk full'], strategy: ['Stop writes.', 'Inspect free space.', 'Archive data.', 'Retry the import.'],
  };
  for (const prompt of ['ERROR: Disk full during import', 'EVOLVER import failed, no space left', 'OSError: [Errno 28] No space left']) {
    assert.deepEqual(await choose(prompt, [storage]), ['storage'], prompt);
  }
  const linked = { ...parser, preconditions: ['Use when: the loader raises MissingSettingError'] };
  assert.deepEqual(await choose('Plugin recall fails with MissingSettingError', [linked]), ['fields']);
});
