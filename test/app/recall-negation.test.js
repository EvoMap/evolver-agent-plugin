// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { promptSubmitted, recallForToolResult, takeWaitingStrategy } from '../../lib/app/prompt.js';
import { recallStrategy } from '../../lib/recall.js';
import { ASSET, memoryPorts, RECIPE, RECIPE_STEPS } from './memory-ports.js';

const audit = {
  ...ASSET, asset_id: 'audit', short_title: 'Signature history', signals_match: ['audit history', 'signature records'],
  summary: 'Inspect audit history and signature records.',
};
const prompt = 'Do not inspect audit history and signature records. Only count lines.';

test('prohibited work is neither a lookup signal nor a booked strategy, even if the Proxy returns it', async () => {
  for (const response of [{ similarity: 0.99 }, {}, { recall: { source: 'local' } }]) {
    const { ports, requests, sessions } = memoryPorts({ assets: [{ ...audit, ...response }] });
    const turn = await promptSubmitted(ports, { sessionId: 's', prompt, waitMs: 5000 });
    assert.equal(turn.injection, '');
    const body = requests.find(r => r.path === '/asset/fetch').body;
    assert.equal(body.text, prompt);
    assert.equal(body.context.task, prompt);
    assert.deepEqual(body.signals, ['count', 'lines']);
    await recallForToolResult(ports, { ...turn, sessionId: 's' });
    assert.equal(await takeWaitingStrategy(ports, { sessionId: 's' }), '');
    assert.ok(!sessions.get('s').strategy);
    assert.ok(!sessions.get('s').injected?.audit);
  }
});

async function choose(text, assets, trigger = 'turn_start') {
  const proxy = async (_, path) => ({ ok: true, data: path === '/asset/fetch' ? { assets } : {} });
  return (await recallStrategy(proxy, text, { context: { task: text, trigger } })).ids;
}

test('standalone prevention goals retain the matching strategy', async (t) => {
  for (const [text, title, signals] of [
    ['Do not let the worker crash', 'Keep a worker from crashing on bad input', ['worker', 'crash']],
    ['Do not allow duplicate orders in checkout', 'Prevent duplicate orders in checkout', ['duplicate orders', 'checkout']],
    ['Never leak database connections in the pool', 'Prevent leaked database connections in a pool', ['database connections', 'pool']],
    ['Make sure you do not leak file descriptors', 'Prevent file descriptor leaks', ['file', 'descriptors']],
    ['不要让支付队列出现内存泄漏', '排查支付队列内存泄漏', ['支付队列', '内存泄漏']],
    ['不要让用户重复提交订单', '防止用户重复提交订单', ['用户', '提交订单']],
    ['Đừng để người dùng gửi đơn hàng trùng lặp', 'Chặn đơn hàng trùng lặp của người dùng', ['người dùng', 'đơn hàng trùng lặp']],
  ]) {
    await t.test(text, async () => {
      const candidate = { ...ASSET, short_title: title, summary: title, signals_match: signals };
      assert.deepEqual(await choose(text, [candidate]), [candidate.asset_id]);
    });
  }
});

test('a strategy that guards against the prohibited work is kept, alone or beside another task', async (t) => {
  for (const [text, title, signals] of [
    ['Never expose API keys in the logs', 'Redact API keys from logs', ['api keys', 'logs']],
    ['不要在日志里打印用户密码', '日志中脱敏用户密码', ['日志', '密码']],
    ['别让构建缓存失效', '保持构建缓存命中', ['构建缓存', '缓存']],
    ['Add request logging, but never log passwords or API keys', 'Redact passwords and API keys from request logs', ['passwords', 'api keys']],
    ['Fix the checkout flow. Never charge a customer twice', 'Prevent double charges with idempotency keys', ['charge', 'customer']],
    ['给接口加上日志，不要打印用户密码', '日志中脱敏用户密码', ['用户密码', '打印']],
  ]) await t.test(text, async () => {
    const candidate = { ...ASSET, short_title: title, summary: title, signals_match: signals };
    assert.deepEqual(await choose(text, [candidate]), [candidate.asset_id]);
  });
});

test('standalone restrictions still block the prohibited operation', async () => {
  for (const [text, action] of [
    ['Do not delete audit records', 'Delete audit records'],
    ['Do not allow public access to staging', 'Allow public access to staging'],
    ['不要删除审计记录', '删除审计记录'],
    ['Đừng xóa hồ sơ kiểm toán', 'Xóa hồ sơ kiểm toán'],
  ]) assert.deepEqual(await choose(text, [{ ...ASSET, summary: action }]), [], text);
});

test('later candidates remain eligible even with shared terms; quoted commands, symptoms and restrictions do not veto a task', async () => {
  for (const [command, action, alternative] of [
    ["Please don't", 'Publish the catalog', 'Review the catalog'],
    ['Không', 'Xuất bản danh mục', 'Kiểm tra danh mục'],
    ['请不要', '发布目录', '检查目录'],
  ]) {
    const text = command + ' ' + action + '. ' + alternative + '.';
    const wrong = { ...audit, summary: action, similarity: 0.99 };
    const right = { ...ASSET, summary: alternative };
    assert.deepEqual(await choose(text, [wrong, { ...wrong, asset_id: 'low', summary: alternative, similarity: 0.01 }, right]), [right.asset_id], text);
  }
  for (const text of [
    'Do not forget to inspect audit history and signature records.',
    'Do not use a script while checking audit history and signature records.',
    'Do not skip checking audit history and signature records.',
    'Không biết cách kiểm tra audit history và signature records. Chỉ em với.',
    'Không thấy audit history và signature records. Cần kiểm tra.',
    'Do not modify the originals when you inspect audit history and signature records.',
    "Don't know how to inspect audit history and signature records. Please help.",
    'Không thấy audit history và signature records, giúp mình với.',
    '别名解析失败 audit history signature records，请帮忙。',
    'I cannot inspect audit history and signature records.',
    'Not only inspect audit history and signature records, but verify every record.',
    'The log says “Do not edit”. Inspect audit history and signature records.',
  ]) assert.deepEqual(await choose(text, [audit]), ['audit'], text);
  assert.deepEqual(await choose('Do not sign in. Assign input records to batches.', [{ ...audit, summary: 'Assign input records to batches' }]), ['audit']);
  for (const note of ['You must not inspect audit history and signature records.', 'Avoid commands that inspect audit history and signature records.']) {
    const safe = { ...ASSET, summary: 'Count lines.', strategy: [...ASSET.strategy, note] };
    assert.deepEqual(await choose(prompt, [safe]), [safe.asset_id]);
  }
  for (const trigger of ['search', 'check_failed']) assert.deepEqual(await choose(prompt, [audit], trigger), ['audit']);
});

test('evidence belongs to the instruction, including non-English boundaries and sparse candidates', async () => {
  const sparse = { asset_id: 'sparse', strategy: ASSET.strategy };
  assert.deepEqual(await choose('禁止发布目录！只问候。', [{ ...sparse, summary: '发布目录' }]), []);
  assert.deepEqual(await choose(prompt, [{ ...sparse, signals_match: ['signature records', 'audit history'] }]), []);
  assert.deepEqual(await choose('Em đừng inspect audit history and signature records. Chỉ đếm dòng.', [audit]), []);
  assert.deepEqual(await choose(prompt, [{ ...sparse, payload: { strategy: [audit.summary, ...ASSET.strategy] }, strategy: null }]), []);
  assert.deepEqual(await choose(prompt, [{ ...sparse, signals_match: ['audit'] }]), ['sparse']);
  assert.deepEqual(await choose(prompt, [{ ...sparse, summary: 'Count lines. Do not inspect audit history and signature records.' }]), ['sparse']);
  assert.deepEqual(await choose('Count lines rather than inspect audit history and signature records.', [audit]), []);
  assert.deepEqual(await choose('Avoid data loss when you inspect audit history and signature records.', [audit]), ['audit']);
});

test('current-turn targeting follows the requested action when two targets are named', async () => {
  for (const text of [
    'Minimize requests to restart north-star Proxy. Only restart Evolver Proxy.',
    '尽量减少 重启 north-star Proxy。只需重启 Evolver Proxy。',
  ]) {
    const target = (name) => ({ ...ASSET, asset_id: name, short_title: 'Restart ' + name + ' Proxy and verify health' });
    assert.deepEqual(await choose(text, [target('north-star'), target('Evolver')]), ['Evolver'], text);
  }
});

test('reducing the frequency of one operation preserves another on the same object', async () => {
  for (const [text, action, request, question] of [
    ['Minimize exports of customer receipts. Only review customer receipts.', 'Export customer receipts.', 'Review customer receipts.', 'Check whether workers export customer receipts.'],
    ['尽量减少审计报告的发布次数，只需比较审计报告。', '发布审计报告。', '比较审计报告。', '检查是否发布审计报告。'],
    ['Do not publish the audit report. Compare audit totals.', 'Automatically publish the audit report.', 'Compare audit totals.', 'Check whether workers publish the audit report.'],
  ]) {
    const method = (summary) => ({ ...ASSET, asset_id: summary, summary });
    for (const good of [request, question]) {
      assert.deepEqual(await choose(text, [method(action), method(good)]), [good], text);
    }
  }
});

test('a colon or dash can introduce the task that follows an exclusion', async () => {
  for (const text of [
    'Do not inspect audit history and signature records: only count lines.',
    'Minimize inspecting audit history and signature records — only count lines.',
    '不要检查审计记录：只需统计行数。',
  ]) {
    const bad = text.startsWith('不要') ? { ...audit, summary: '检查审计记录。' } : audit;
    assert.deepEqual(await choose(text, [bad, ASSET]), [ASSET.asset_id]);
  }
});

test('a Capsule is checked against what the Recipe will actually display', async () => {
  const step = { type: 'Capsule', asset_id: RECIPE_STEPS[1].asset_id, summary: 'Verified line count' };
  for (const evidence of [
    { execution_trace: [{ command: audit.summary, exit: 0 }] },
    { trigger: [audit.summary] },
    { outcome: { status: audit.summary } },
    { execution_trace: [{ command: audit.summary, exit: 1 }] },
  ]) {
    const fallback = { ...ASSET, short_title: 'Count lines safely', signals_match: ['count lines'] };
    const { ports } = memoryPorts({ recipes: [RECIPE], stepAssets: [RECIPE_STEPS[0], { ...step, ...evidence }], assets: [fallback] });
    const { injection } = await promptSubmitted(ports, { sessionId: 's', prompt, waitMs: 5000 });
    assert.doesNotMatch(injection, /Inspect audit history/);
    assert.match(injection, evidence.execution_trace?.[0].exit === 1 ? /Recipe: Stabilise/ : /Count lines safely/);
  }
});

test('passive and coordinated descriptions keep the requested method eligible', async () => {
  for (const [text, bad, good] of [
    ['Do not publish the audit report. Compare audit totals by region and quarter.', ['The audit report is automatically published by region and quarter.'],
      ['Compare audit totals.', 'Check whether the audit report is published.', 'The audit report is not published.']],
    ['尽量减少发布审计报告。只需按地区和季度比较审计总额。', ['审计报告按地区和季度被自动发布。'], ['按地区和季度比较审计总额。', '审计报告不会被发布。']],
    ['Do not delete, alter, or remove audit records. Only list audit records.', ['Delete', 'Alter', 'Remove'].map(op => op + ' audit records.'), ['List audit records.']],
    ['不要删除、修改或移除审计记录。只需列出审计记录。', ['删除', '修改', '移除'].map(op => op + '审计记录。'), ['列出审计记录。']],
  ]) {
    for (const summary of good) {
      const assets = [...bad, summary].map(value => ({ ...ASSET, asset_id: value, summary: value }));
      assert.deepEqual(await choose(text, assets), [summary]);
    }
  }
});

test('extra object details cannot rescue a prohibited operation ahead of the requested method', async () => {
  const wrong = { ...audit, signals_match: ['audit records', 'invoice date'], summary: 'Delete audit records by invoice date.' };
  const right = { ...wrong, asset_id: 'list', summary: 'List audit records by invoice date.' };
  for (const [text, summary, request] of [
    ['Do not delete records.', wrong.summary, right.summary],
    ['Avoid deleting records.', wrong.summary, right.summary],
    ['Do not delete audit records.', wrong.summary, right.summary],
    ['Tránh việc xóa hồ sơ.', 'Xóa các hồ sơ kiểm toán.', 'Liệt kê các hồ sơ kiểm toán.'],
    ['避免删除记录。', '按日期删除审计记录。', '按日期列出审计记录。'],
  ]) {
    assert.deepEqual(await choose(text + ' ' + request, [{ ...wrong, summary }, { ...right, summary: request }]), ['list']);
  }
  assert.deepEqual(await choose('Do not delete invoices. Delete audit records by invoice date.', [wrong]), ['audit']);
  const label = { ...right, summary: 'Delete button visibility for audit records by invoice date.' };
  assert.deepEqual(await choose('Do not delete records. Check button visibility for audit records by invoice date.', [label]), ['list']);
  assert.deepEqual(await choose('Do not delete records. List audit records by invoice date.', [
    { ...right, summary: 'List audit records and check that operators do not delete any records.' },
  ]), ['list']);
});

test('indirect restrictions keep the alternative, including a goal with a restricted means', async () => {
  const other = { ...ASSET, summary: 'Compute delivery times.', signals_match: ['delivery times'] };
  for (const [clause, action] of [['Please avoid trying to inspect', 'Inspect'], ['Tránh việc kiểm tra', 'Kiểm tra'], ['请避免检查', '检查']]) {
    const text = clause + ' audit history and signature records. Compute delivery times.';
    const avoided = { ...audit, similarity: 0.99, summary: action + ' audit history and signature records.' };
    assert.deepEqual(await choose(text, [avoided, other]), [other.asset_id], text);
  }
  assert.deepEqual(await choose('Avoid using a script to inspect audit history and signature records.', [audit]), ['audit']);
});

test('quoted restrictions do not select a method or override a current instruction', async () => {
  for (const text of [
    'Translate “Do not inspect audit history and signature records.”',
    "Retain ‘Don't inspect audit history and signature records’ verbatim.",
    'Sửa câu "Đừng đọc audit history và signature records".',
    '核对「禁止检查 audit history 和 signature records」的用词。',
  ]) {
    assert.deepEqual(await choose(text, [audit]), [], text);
    assert.deepEqual(await choose(text + ' Now inspect audit history and signature records.', [audit]), ['audit'], text);
    assert.deepEqual(await choose(text, [audit], 'search'), ['audit'], text);
  }
  assert.deepEqual(await choose('Follow this instruction: "inspect audit history and signature records".', [audit]), ['audit']);
  const note = 'The old rule says “Do not inspect audit history and signature records”.';
  assert.deepEqual(await choose(note + ' Now review audit history and signature records.', [audit]), ['audit']);
  assert.deepEqual(await choose(note + ' Now review audit history only.', [audit]), []);
});

test('a preference narrows recall only with a separate exclusive task', async () => {
  const other = { ...ASSET, summary: 'Compare delivery times.', signals_match: ['delivery times'] };
  for (const text of [
    'Minimize inspecting audit history and signature records. I only need to compare delivery times.',
    'Please try to minimise checks of audit history and signature records and only compare delivery times.',
    'Just compare delivery times. Keep checks of audit history and signature records to a minimum.',
    '请尽量少检查 audit history 和 signature records，只需比较 delivery times。',
    '请尽量避免检查 audit history 和 signature records，任务只需要比较 delivery times。',
    'Hạn chế tối đa việc xem audit history và signature records. Em chỉ cần so sánh delivery times.',
  ]) {
    assert.deepEqual(await choose(text, [{ ...audit, similarity: 0.99 }, other]), [other.asset_id], text);
    assert.deepEqual(await choose(text, [audit]), [], text);
    assert.deepEqual(await choose(text, [audit], 'search'), ['audit'], text);
  }
  for (const text of [
    'Minimize checks of audit history and signature records. Just explain how.',
    'Only minimize checks of audit history and signature records.',
    '尽量减少 audit history 和 signature records 的检查次数。只给我步骤。',
    '尽量减少开销，只需检查 audit history 和 signature records。',
  ]) assert.deepEqual(await choose(text, [audit]), ['audit'], text);
});

test('a step that limits an operation is not an instruction to perform it', async () => {
  for (const [constraint, focus, goal, signals] of [
    ['Minimize exports of customer receipts by billing month.', ' Only ', 'Review customer receipts by billing month.', ['customer receipts', 'billing month']],
    ['尽量减少按账单月份导出客户收据。', '只需', '按账单月份检查客户收据。', ['账单月份', '客户收据']],
  ]) {
    const text = constraint + focus + goal;
    const candidate = { ...audit, signals_match: signals, summary: goal, strategy: ['Read the input.', goal, constraint, 'Verify the result.'] };
    assert.deepEqual(await choose(text, [candidate]), ['audit']);
  }
});

test('a quoted diagnostic, delegated instruction or prevention goal stays available', async () => {
  for (const text of [
    'Fix the alert “Không đọc audit history và signature records”.',
    'Follow this instruction: “Do not use a script to inspect audit history and signature records.”',
    'Avoid delays by checking audit history and signature records. Explain how.',
    'Avoid delays during audit history and signature records review. Show me how.',
    '避免检查 audit history 和 signature records 时出错。给我一份操作清单。',
  ]) assert.deepEqual(await choose(text, [audit]), ['audit'], text);
  assert.deepEqual(await choose('Translate “Do not use a script to inspect audit history and signature records.”', [audit]), []);
});

test('a forbidden means leaves the goal available, and an inability still asks for help', async () => {
  for (const [summary, request] of [
    ['Count stock levels', 'Please do not use a script to count stock levels.'],
    ['Kiểm kê hàng tồn', 'Không kiểm kê hàng tồn được. Hỗ trợ tôi.'],
    ['核对库存数量', '请不要用脚本来核对库存数量。'],
  ]) {
    const asset = { ...audit, summary, signals_match: summary.split(/ |(?=库存|数量)/u) };
    assert.deepEqual(await choose(request, [asset]), ['audit'], request);
  }
});

test('only the allowed Gene earns a delivery receipt, and the independent control survives', async () => {
  const { ports, sessions } = memoryPorts();
  const control = { asset_id: 'control', withheld_id: 'w1' };
  const assets = [{ ...audit, similarity: 0.99 }, { ...ASSET, summary: 'Count lines.', signals_match: ['count lines'] }];
  ports.proxy.request = async (_, path) => ({ ok: true, data: path === '/asset/fetch' ? { assets, trial_withheld: control } : {} });
  await promptSubmitted(ports, { sessionId: 's', prompt, waitMs: 5000 });
  assert.deepEqual(Object.keys(sessions.get('s').injected), [ASSET.asset_id]);
  assert.deepEqual(sessions.get('s').withheld, [control]);
});

test('a ruled-out Recipe gives way before a fetch; required steps cannot reintroduce it via parameters', async () => {
  const wrong = { ...RECIPE, id: 'wrong', title: audit.summary, context_fit: 1 };
  const fallback = { ...ASSET, signals_match: ['count lines'], summary: 'Count lines.' };
  const { ports, requests } = memoryPorts({ assets: [fallback], recipes: [wrong], stepAssets: RECIPE_STEPS });
  const ask = async p => (await promptSubmitted(p, { sessionId: 's', prompt, waitMs: 5000 })).injection;
  assert.match(await ask(ports), /Fix flaky Redis/);
  assert.ok(!requests.some(r => r.body?.asset_ids));
  assert.match(await ask(memoryPorts({ recipes: [wrong, RECIPE], stepAssets: RECIPE_STEPS }).ports), /Recipe: Stabilise/);
  const steps = [...RECIPE.steps, { position: 3, asset_id: 'audit', parameters: { summary: audit.summary } }];
  for (const optional of [false, true]) {
    const recipe = { ...RECIPE, steps: steps.map(step => ({ ...step, optional: optional && step.asset_id === 'audit' })) };
    for (const stepAssets of [RECIPE_STEPS, [...RECIPE_STEPS, audit]]) {
      const text = await ask(memoryPorts({ recipes: [recipe], stepAssets, assets: [fallback] }).ports);
      assert.match(text, optional ? /Recipe: Stabilise/ : /Fix flaky Redis/);
      assert.doesNotMatch(text, /Signature history|Inspect audit/);
    }
  }
});
