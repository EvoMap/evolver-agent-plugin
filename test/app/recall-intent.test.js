// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { promptSubmitted, recallForToolResult } from '../../lib/app/prompt.js';
import { turnEnded } from '../../lib/app/turn-end.js';
import { recallStrategy } from '../../lib/recall.js';
import { memoryPorts, RECIPE, RECIPE_STEPS } from './memory-ports.js';

const method = (id, title) => ({
  asset_id: id, short_title: title,
  strategy: ['Inspect the target.', 'Check its configuration.', 'Run the requested step.', 'Verify the result.'],
});
const handoff = method('notes', 'Resume a project from a timestamped handoff note');
const resume = 'Tiếp tục công việc đang dở';

test('a bare continuation does not start a handoff workflow or record delivery, including on a late retry', async () => {
  const { ports, queued } = memoryPorts({ assets: [] });
  const sessionId = 'existing';
  await promptSubmitted(ports, { sessionId, prompt: 'Check the proxy restart', waitMs: 5000 });
  await turnEnded(ports, { sessionId, reason: 'answer', answer: 'Try a handoff note.' });
  let calls = 0;
  const request = ports.proxy.request;
  ports.proxy.request = async (verb, path, ...args) => {
    if (path !== '/asset/fetch') return request(verb, path, ...args);
    calls++;
    return { ok: true, data: { assets: [handoff] } };
  };
  const result = await promptSubmitted(ports, { sessionId, prompt: resume, waitMs: 5000 });
  assert.equal(result.injection, '');
  await recallForToolResult(ports, { sessionId, turn: result.turn, sessionEpoch: result.sessionEpoch });
  assert.equal(calls, 2);
  const session = await ports.sessions.read(sessionId);
  assert.deepEqual(session.injected, {});
  assert.deepEqual(session.shown, []);
  assert.equal(session.waiting, null);
  await turnEnded(ports, { sessionId, reason: 'answer', answer: 'Done.' });
  assert.equal(queued.length, 0);
  const explicit = await promptSubmitted(ports, { sessionId, prompt: 'Read the project handoff note', waitMs: 5000 });
  assert.match(explicit.injection, /handoff note/);
});

const context = (before) => ({
  trigger: 'turn_start', task: 'Handoff and Sidekick', title: 'Sidekick',
  recent_turns: [{ role: 'user', text: before }, { role: 'assistant', text: 'Use Sidekick or read the handoff.' }],
});
const choose = async (assets, prompt, sent, options) => {
  const proxy = async (_, path) => ({ ok: true, data: path === '/asset/fetch' ? { assets } : {} });
  return (await recallStrategy(proxy, prompt, { context: sent, ...options })).ids;
};

const restartReport = 'Chưa tắt được, tôi vừa khởi động lại Codex';
const feature = method('feature', 'Deactivate Codex sidekick delegation');
const previous = context('Restart the Evolver Proxy and verify MCP');

test('a host restart report does not request a separate feature change', async () => {
  for (const similarity of [undefined, 0.3, 0.8]) {
    assert.deepEqual(await choose([{ ...feature, similarity }], restartReport, previous), []);
  }
  assert.deepEqual(await choose([feature], restartReport, context('Tắt Sidekick trong Codex')), ['feature']);
  assert.deepEqual(await choose([feature], 'I restarted Codex, now turn Sidekick off', previous), ['feature']);
  assert.deepEqual(await choose([feature], 'I restarted Codex', previous), []);
  assert.deepEqual(await choose([feature], 'Anh mới khởi động lại Codex rồi', previous), []);
  assert.deepEqual(await choose([method('switch', 'Disable Codex Sidekick')], restartReport, previous), []);
  assert.deepEqual(await choose([feature], 'Enable Sidekick, I restarted Codex', previous), ['feature']);
  assert.deepEqual(await choose([feature], 'I restarted Codex', context('Disable Codex Sidekick')), ['feature']);
  for (const [title, before] of [
    ['Disable Codex automatic updates', 'Tắt tự động cập nhật của Codex'],
    ['Disable Codex external MCP integrations', 'Tắt MCP của Codex'],
    ['Turn off Codex safely', 'Exit Codex'],
    ['Enable Codex after restart', 'Check host status'],
  ]) assert.deepEqual(await choose([method('related', title)], restartReport, context(before)), ['related'], title);
  assert.deepEqual(await choose([method('other', 'Enable Studio background indexing')], 'I restarted Studio', previous), []);
  assert.deepEqual(await choose([method('host', 'Verify Codex after restarting')], restartReport, previous), ['host']);
});

const restart = 'Restart Proxy và MCP rồi kiểm tra phiên bản';
const foreign = method('foreign', 'Restart the north-star proxy daemon via Bash');
const current = method('current', 'Restart Evolver Proxy and verify MCP health');

test('an unrelated named daemon cannot displace the requested proxy even at a higher score or a tie', async () => {
  const sent = context('Cập nhật Evolver trên Windows');
  for (const similarity of [0.93, 0.85, undefined]) {
    const other = { ...foreign, similarity };
    const target = { ...current, similarity: 0.85 };
    assert.deepEqual(await choose([other], restart, sent), []);
    assert.deepEqual(await choose([other, target], restart, sent), ['current']);
    assert.deepEqual(await choose([target, other], restart, sent), ['current']);
  }
  assert.deepEqual(await choose([foreign], restart, context('Reinstall North-Star')), ['foreign']);
  assert.deepEqual(await choose([foreign], 'Restart north-star Proxy and MCP', sent), ['foreign']);
  assert.deepEqual(await choose([foreign], 'Restart NORTH-STAR Proxy', sent), ['foreign']);
  assert.deepEqual(await choose([current], 'Restart north-star Proxy and MCP', sent), []);
  assert.deepEqual(await choose([current], 'Restart north-star proxy, không phải Evolver proxy', sent), []);
  assert.deepEqual(await choose([foreign], restart, context('Reinstall north-star-tools')), []);
  assert.deepEqual(await choose([method('general', 'Restart the reverse proxy')], restart, sent), ['general']);
});

test('continuation keeps a requested handoff, other senses of handoff and translations', async () => {
  for (const before of ['Read the handoff notes', 'Đọc tài liệu bàn giao', 'Tài liệu chuyển giao', '请查看交接记录']) {
    assert.deepEqual(await choose([handoff], resume, context(before)), ['notes']);
  }
  for (const title of ['Debug TCP connection handoff', '检查代理进程和服务版本']) {
    assert.deepEqual(await choose([method('topic', title)], 'Continue', previous), ['topic']);
  }
  const fallback = { ...handoff, short_title: 'Resume', nl_summary: handoff.short_title };
  assert.deepEqual(await choose([fallback], 'Continue', previous), []);
  assert.deepEqual(await choose([handoff], 'Em tiếp tục công việc đang dở đi', previous), []);
  assert.deepEqual(await choose([handoff], 'Keep going', { ...context('Read the handoff'), task: 'x'.repeat(17000) }), []);
});

test('polite requests preserve the current action and service across scripts and scores', async () => {
  for (const similarity of [0.93, undefined]) {
    const wrong = { ...foreign, similarity };
    const right = { ...current, similarity: similarity === undefined ? undefined : 0.3 };
    for (const prompt of [
      '可以帮我重启 Evolver Proxy 和 MCP 吗？', '能否重启 Evolver Proxy 和 MCP？',
      '请重启 Evolver Proxy 和 MCP。', '麻烦您帮我重启Evolver Proxy和MCP。',
      'Could you please restart Evolver Proxy and MCP?', 'Please, restart Evolver Proxy.',
    ]) {
      assert.deepEqual(await choose([wrong, right], prompt, previous), ['current'], prompt);
      assert.deepEqual(await choose([wrong], prompt, previous), [], prompt);
    }
    const notes = { ...handoff, similarity };
    for (const prompt of [
      '请继续之前的工作吧。', '可以继续之前的工作吗？', '请继续之前的工作，谢谢。',
      'Would you mind continuing with the previous task?', 'Please resume the previous work.',
      '请继续之前的工作。', '麻烦你继续未完成的工作！', '能否请您继续之前的工作？',
      'Please continue with the previous task.', 'Could you please keep going?', 'Continue with the previous task, please.',
    ]) {
      assert.deepEqual(await choose([notes], prompt, previous), [], prompt);
      assert.deepEqual(await choose([notes], prompt, context('Review the handoff notes')), ['notes'], prompt);
    }
  }
});

test('a second requested service stays eligible without treating an exclusion as a target', async () => {
  for (const text of ['请重启 Evolver Proxy 和 north-star Proxy。', 'Please restart Evolver Proxy and north-star Proxy.']) {
    assert.deepEqual(await choose([foreign], text, previous), ['foreign']);
    assert.deepEqual(await choose([current], text, previous), ['current']);
  }
  for (const text of ['请重启 Evolver Proxy，不是 north-star Proxy。', 'Please restart Evolver Proxy, not north-star Proxy.']) {
    assert.deepEqual(await choose([foreign], text, previous), []);
  }
});

test('keep generic proxy procedures and the requested service when context is limited', async () => {
  const fresh = { trigger: 'turn_start', task: restart };
  for (const title of ['Restart the HTTP proxy', 'Restart Local Proxy', current.short_title, '重启代理和模型上下文服务']) {
    assert.deepEqual(await choose([method('proxy', title)], restart, fresh), ['proxy'], title);
  }
  assert.deepEqual(await choose([foreign, current], 'Restart evolver proxy', context('Restart north-star proxy')), ['current']);
  assert.deepEqual(await choose([foreign], restart, fresh), []);
  assert.deepEqual(await choose([current], 'Restart the proxy and MCP', fresh), ['current']);
  assert.deepEqual(await choose([current], 'Restart the proxy for Evolver and MCP', fresh), ['current']);
  assert.deepEqual(await choose([current], 'Restart Evolver proxy and MCP', fresh), ['current']);
});

test('the trace counts returned assets before screening and eligible assets after the score floor', async () => {
  const traces = [];
  const target = { ...current, similarity: 0.3 };
  const low = { ...target, asset_id: 'low', similarity: 0.29 };
  const result = await choose([foreign, low, target], restart, previous, { onTrace: (trace) => traces.push(trace) });
  assert.deepEqual(result, ['current']);
  assert.deepEqual(traces, [{ outcome: 'injected', recalled: 3, eligible: 1, name: current.short_title }]);
});

test('explicit search, failure, local and trial recall, withheld controls and judged Recipes are independent', async () => {
  for (const trigger of ['search', 'check_failed']) {
    assert.deepEqual(await choose([handoff], resume, { ...previous, trigger }), ['notes']);
  }
  for (const recall of [{ source: 'local' }, { trial: true }]) {
    assert.deepEqual(await choose([{ ...handoff, recall }], resume, previous), ['notes']);
  }
  const control = { asset_id: 'held', withheld_id: 'experiment' };
  const withheld = [];
  const proxy = async () => ({ ok: true, data: { assets: [handoff], trial_withheld: control } });
  const result = await recallStrategy(proxy, resume, { context: previous, onWithheld: (entry) => withheld.push(entry) });
  assert.deepEqual(result.ids, []);
  assert.deepEqual(withheld, [control]);
  const { ports } = memoryPorts({ assets: [handoff], recipes: [RECIPE], stepAssets: RECIPE_STEPS });
  const match = await recallStrategy(ports.proxy.request, resume, { context: previous });
  assert.deepEqual(match.ids, RECIPE_STEPS.map((asset) => asset.asset_id));
});
