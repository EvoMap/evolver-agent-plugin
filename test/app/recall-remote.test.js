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
const mixedLanguage = 'Tạo Issue và sửa bug P1 recall còn sót, tránh chặn nhầm Gene phù hợp.';
const context = { trigger: 'turn_start', task: 'Review the repository' };

async function choose(text, assets, sent = context, options = {}) {
  const proxy = async (_, path) => ({ ok: true, data: path === '/asset/fetch' ? { assets } : {} });
  return (await recallStrategy(proxy, text, { context: sent, ...options })).ids;
}

test('a high, borderline or absent score does not make parser instructions fit recall work', async () => {
  for (const similarity of [0.93, 0.30, undefined]) {
    const asset = { ...parser, similarity };
    for (const prompt of [work, question, mixedLanguage, 'Sửa bug recall của Evolver v2']) {
      assert.deepEqual(await choose(prompt, [asset]), [], prompt);
    }
    assert.deepEqual(await choose('Reject an empty header field in the parser', [asset]), ['fields']);
  }
});

test('a named constraint cannot veto a translation of a separate request', async () => {
  const method = {
    asset_id: 'cert', short_title: 'Renew server certificate', summary: 'Rotate the certificate for the current server.',
    signals_match: ['server', 'certificate', 'renewal'],
    strategy: ['Inspect expiry.', 'Confirm ownership.', 'Renew credentials.', 'Verify the endpoint.'],
  };
  for (const text of ['请勿修改 Kubernetes manifests。更新证书。', '更新证书，不要修改 Kubernetes manifests。']) {
    assert.deepEqual(await choose(text, [method]), ['cert'], text);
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
  const csv = { ...parser, short_title: 'Validate CSV records', signals_match: [...parser.signals_match, 'csv'] };
  for (const [prompt, wrong, right, eligible] of [
    [work, social, retrieval, 1],
    ['Plan a social media campaign with short videos', parser, social, 2],
    ['排查 CSV 解析器的空字段名', retrieval, csv, 2],
    ['排查 CSV 解析器的空字段名 (CSV parser for blank field names)', failover, parser, 1],
  ]) {
    for (const similarity of [0.99, undefined]) {
      const high = { ...wrong, similarity };
      const traces = [];
      const found = await choose(prompt, [high, { ...right, asset_id: 'below', similarity: 0.29 }, right], context, {
        onTrace: (trace) => traces.push(trace),
      });
      assert.deepEqual(found, [right.asset_id], prompt);
      assert.equal(traces[0].recalled, 3);
      assert.equal(traces[0].eligible, eligible);
    }
  }
});

test('uncertain evidence preserves the Hub decision, including translations and methods spanning subjects', async () => {
  for (const [prompt, asset] of [
    ['排查 CSV 解析器的空字段名', parser],
    ['排查 CSV 解析器的空字段名', { ...parser, short_title: 'Validate CSV records' }],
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

async function assertNoDelivery(prompt, asset = parser, followUp = 'Fix the CSV parser') {
  const { ports, queued } = memoryPorts({ assets: [] });
  const request = ports.proxy.request;
  const calls = [];
  ports.proxy.request = async (verb, path, ...args) => {
    calls.push(path);
    if (path === '/asset/fetch') return { ok: true, data: { payload: { results: [asset] } } };
    return request(verb, path, ...args);
  };
  const sessionId = 'scope';
  const first = await promptSubmitted(ports, { sessionId, prompt, waitMs: 5000 });
  assert.equal(first.injection, '');
  await recallForToolResult(ports, { sessionId, turn: first.turn, sessionEpoch: first.sessionEpoch });
  assert.equal(calls.filter((path) => path === '/asset/fetch').length, 2);
  const session = await ports.sessions.read(sessionId);
  assert.equal(session.waiting, null);
  assert.deepEqual(session.shown, []);
  assert.deepEqual(session.injected, {});
  await turnEnded(ports, { sessionId, reason: 'answer', answer: 'Done.' });
  assert.equal(queued.length, 0);
  const next = await promptSubmitted(ports, { sessionId, prompt: followUp, waitMs: 5000 });
  assert.ok(next.injection.includes(asset.strategy[1]), next.injection);
}

test('irrelevant remote results leave no delivery or feedback, including after a background retry', async () => {
  await assertNoDelivery(work);
  await assertNoDelivery('Normalize audio loudness for a podcast');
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

const renewal = {
  asset_id: 'certificate', summary: 'Rotate expiring client certificates before renewal.',
  signals_match: ['client certificate expired', 'certificate renewal', 'client handshake'],
  strategy: ['Inspect the chain.', 'Request a renewal.', 'Deploy the certificate.', 'Verify the handshake.'],
};
const failover = {
  asset_id: 'failover', summary: 'Recover PostgreSQL after Patroni failover.',
  signals_match: ['PostgreSQL replica', 'Patroni failover'],
  strategy: ['Check the leader.', 'Read replica status.', 'Repair replication.', 'Verify the cluster.'],
};

test('unseen tasks work in both directions even without a better candidate or a score', async () => {
  for (const [prompt, wrong, right] of [
    ['Recover PostgreSQL after Patroni failover', renewal, failover],
    ['Renew the client certificate before expiry', failover, renewal],
  ]) {
    for (const similarity of [0.97, undefined]) {
      const bad = { ...wrong, similarity };
      assert.deepEqual(await choose(prompt, [bad]), []);
      assert.deepEqual(await choose(prompt, [bad, right]), [right.asset_id]);
      assert.deepEqual(await choose(prompt, [right]), [right.asset_id]);
    }
  }
});

test('shared evidence, translations and sparse or ambiguous declarations keep the method', async () => {
  for (const [prompt, candidate] of [
    ['Debug recall when importing parser results', retrieval],
    ['Khôi phục cơ sở dữ liệu sau khi đổi máy chủ', failover],
    ['修复客户端凭据轮换失败的问题', renewal],
    ['Reissue credentials before they lapse', renewal],
    ['Rotate the PostgreSQL client credentials', renewal],
    ['Investigate PostgreSQL replica corruption', { ...renewal, strategy: ['Check the PostgreSQL driver.', ...renewal.strategy] }],
    ['Investigate PostgreSQL replica corruption', { ...renewal, signals_match: ['certificate', 'certificate'] }],
    ['Recover PostgreSQL replicas after failover', {
      ...failover, summary: 'Восстановить репликацию после сбоя',
      signals_match: ['восстановить репликацию', 'после сбоя'],
      strategy: ['Проверить лидера', 'Сравнить позиции', 'Возобновить репликацию', 'Проверить статус'],
    }],
  ]) assert.deepEqual(await choose(prompt, [candidate]), [candidate.asset_id], prompt);
});

test('completed user messages support a reference but do not override a new task', async () => {
  const sessionId = 'previous';
  const { ports } = memoryPorts();
  const contexts = [];
  const request = ports.proxy.request;
  ports.proxy.request = async (verb, path, body, ...rest) => {
    if (path !== '/asset/fetch') return request(verb, path, body, ...rest);
    contexts.push(body.context);
    return { ok: true, data: { assets: contexts.length === 1 ? [] : [parser] } };
  };
  await promptSubmitted(ports, { sessionId, prompt: 'Fix the empty header field', waitMs: 5000 });
  await turnEnded(ports, { sessionId, reason: 'answer', answer: 'Ready.' });
  const res = await promptSubmitted(ports, { sessionId, prompt: 'Check the plugin for that same case', waitMs: 5000 });
  assert.deepEqual(contexts[1].recent_turns[0], { role: 'user', text: 'Fix the empty header field' });
  assert.match(res.injection, /Split at the first separator/);

  const prior = { ...context, recent_turns: [{ role: 'user', text: 'I recall a product announcement' }] };
  const method = { ...retrieval, signals_match: ['recall precision', 'ranking candidates', 'memory retrieval'] };
  assert.deepEqual(await choose('Fix the CSV parser for empty header fields', [method], prior), []);
  for (const prompt of ['Switch back to plugin recall and ranking', 'Switching to plugin recall and ranking']) {
    const recent_turns = [{ role: 'user', text: 'Fix the CSV parser' }];
    assert.deepEqual(await choose(prompt, [parser, retrieval], { ...context, recent_turns }), ['retrieval']);
  }
});

test('casing, incidental names and unrenderable alternatives cannot veto a valid translation', async () => {
  const short = { asset_id: 'short', signals_match: ['repair'], strategy: ['One step'] };
  for (const prompt of [
    'Sửa lỗi recall của plugin khi tên cột bị rỗng trên Windows',
    'Tạo Issue và sửa Gene khi tên cột bị rỗng.',
    'Repair null column labels in CSV',
    'Repair null column labels in csv',
  ]) assert.deepEqual(await choose(prompt, [parser, short]), ['fields'], prompt);

  const signal = 'PipelineError on CSV records';
  const diagnostic = { ...parser, signals_match: [...parser.signals_match, signal] };
  assert.deepEqual(await choose('Investigate PipelineError on Windows', [diagnostic]), ['fields']);
  assert.deepEqual(await choose('Check CSV records in PostgreSQL', [diagnostic]), ['fields']);
  const repeated = { ...parser, signals_match: ['blank field name', 'Blank field name.'] };
  assert.deepEqual(await choose('Diagnose DNS resolution on Windows', [repeated]), ['fields']);
});

test('a verbose previous request and generic test steps do not override the current prompt', async () => {
  const recent_turns = [{ role: 'user', text: 'Fix the CSV parser for empty header fields' }];
  assert.deepEqual(await choose('Switch back to plugin recall and ranking', [parser], { ...context, recent_turns }), []);
  assert.deepEqual(await choose('Investigate PostgreSQL failover, run the tests', [parser]), []);
});

test('a repeated named task phrase can carry an explicit request across a short follow-up', async () => {
  const user = (text) => ({ role: 'user', text });
  const previous = user('Sửa bug recall của plugin để không chặn nhầm Gene phù hợp.');
  const follow = 'Làm tổng quát hơn để không chặn nhầm Gene phù hợp.';
  const sent = { ...context, recent_turns: [previous, { role: 'assistant', text: 'Check the parser.' }] };
  for (const similarity of [0.93, undefined]) {
    const first = { ...parser, similarity };
    assert.deepEqual(await choose(follow, [first], sent), []);
    assert.deepEqual(await choose(follow, [first, retrieval], sent), ['retrieval']);
    assert.deepEqual(await choose(follow + ' Validate field names.', [first], sent), ['fields']);
    assert.deepEqual(await choose(follow, [first], { ...context, recent_turns: [user('Check the Gene in the plugin')] }), ['fields']);
    assert.deepEqual(await choose(follow, [first], { ...context, recent_turns: [{ ...previous, role: 'assistant' }] }), ['fields']);
    assert.deepEqual(await choose(follow, [first], { ...context, recent_turns: [previous, user('Một yêu cầu khác')] }), ['fields']);
  }
});

test('a second shared phrase can anchor a further follow-up without adjacent English words', async () => {
  const sent = { ...context, recent_turns: [
    { role: 'user', text: 'Làm tổng quát hơn để không chặn nhầm Gene phù hợp.' },
  ] };
  const next = 'Kiểm tra lại các trường hợp còn lọt, tìm giải pháp tổng quát để không chặn nhầm Gene phù hợp.';
  for (const similarity of [0.93, undefined]) {
    const first = { ...parser, similarity };
    assert.deepEqual(await choose(next, [first], sent), []);
    assert.deepEqual(await choose(next, [first, retrieval], sent), ['retrieval']);
    assert.deepEqual(await choose(next + ' Check header fields.', [first], sent), ['fields']);
    assert.deepEqual(await choose('Kiểm tra tên cột để không chặn nhầm Gene phù hợp.', [first], sent), ['fields']);
  }
});

test('an action colliding with a plural noun alone does not support a different task', async () => {
  const plans = {
    ...failover, summary: 'Inspect PostgreSQL execution plans for slow queries',
    signals_match: ['PostgreSQL execution', 'query plans'],
  };
  const water = {
    asset_id: 'water', summary: 'Schedule irrigation for tomato seedlings',
    signals_match: ['irrigation schedule', 'tomato seedlings'],
    strategy: ['Check moisture.', 'Measure the flow.', 'Water the plants.', 'Check drainage.'],
  };
  const prompt = 'Plan irrigation for tomato seedlings';
  for (const similarity of [0.96, undefined]) {
    const first = { ...plans, similarity };
    assert.deepEqual(await choose(prompt, [first]), []);
    assert.deepEqual(await choose(prompt, [first, water]), [water.asset_id]);
    assert.deepEqual(await choose(prompt, [first, { ...water, strategy: ['One step.'] }]), []);
    assert.deepEqual(await choose('Inspect query plans for slow statements', [first]), [plans.asset_id]);
    assert.deepEqual(await choose('Plan irrigation for PostgreSQL reports', [first]), [plans.asset_id]);
    assert.deepEqual(await choose('What about those plans?', [first]), [plans.asset_id]);
  }
});

test('a paraphrase need not share a keyword, even when a competing strategy cannot be displayed', async () => {
  const method = {
    ...parser, asset_id: 'starter', summary: 'Feed a sourdough starter with whole wheat flour.',
    signals_match: ['wheat flour', 'sourdough starter'], preconditions: [],
    strategy: ['Weigh flour.', 'Add water.', 'Feed the starter.', 'Check its rise.'],
  };
  const text = 'Keep my bread culture alive using unrefined grain';
  const short = { ...method, asset_id: 'thin', summary: text, signals_match: ['bread culture', 'unrefined grain'], strategy: ['One step'] };
  assert.deepEqual(await choose(text, [method, short]), ['starter']);
  assert.deepEqual(await choose(text, [method, { ...short, strategy: method.strategy }]), ['thin']);
  for (const [prompt, summary, signals_match] of [
    ['Measure precipitation using the backyard gauge', 'Estimate rainfall at a weather station', ['weather station', 'rainfall calibration']],
    ['Debug K8s workloads stuck in Pending', 'Investigate Kubernetes scheduling on tainted nodes', ['tainted nodes', 'Kubernetes scheduling']],
    ['Notify the team about slow requests from Grafana', 'Configure Prometheus latency alerts', ['Prometheus alerts', 'latency threshold']],
  ]) assert.deepEqual(await choose(prompt, [{ ...method, asset_id: 'method', summary, signals_match }]), ['method']);
});

test('a specific task need not name a product to exclude a well-described unrelated method', async () => {
  const request = 'Calibrate bicycle derailleur indexing';
  const method = {
    asset_id: 'gears', summary: 'Adjust bicycle gear indexing on a rear derailleur',
    signals_match: ['bicycle gear', 'derailleur indexing'],
    strategy: ['Inspect the gear cable.', 'Shift gears.', 'Adjust cable tension.', 'Verify indexing.'],
  };
  for (const prompt of [request, request.toLowerCase(), 'Calibrate Bicycle Derailleur Indexing']) {
    for (const similarity of [0.96, undefined]) {
      const wrong = { ...renewal, similarity };
      assert.deepEqual(await choose(prompt, [wrong]), [], prompt);
      assert.deepEqual(await choose(prompt, [wrong, method]), ['gears']);
      assert.deepEqual(await choose(prompt, [method]), ['gears']);
    }
  }
});

const coffee = {
  asset_id: 'espresso', short_title: 'Fix uneven espresso extraction',
  summary: 'Adjust grind size for uneven espresso flow.',
  signals_match: ['espresso extraction', 'grind size', 'uneven flow'],
  strategy: ['Weigh beans.', 'Time extraction.', 'Adjust grinder finer for fast flow.', 'Retest the same dose.'],
};

test('describing a symptom inside a named product need not name the method', async () => {
  for (const prompt of ['Why is my brew so sour?', 'Help me slow down the sour shots on a Breville Barista.',
    'Make the bitter drinks taste better on a Barista Pro', 'My morning coffee pours too quickly and tastes acidic.']) {
    assert.deepEqual(await choose(prompt, [coffee]), ['espresso'], prompt);
  }
});

test('avoid vetoing an exact trigger, related word forms or an ambiguous paraphrase', async () => {
  const cases = [
    ['Improve application startup speed', 'Reduce cold start latency',
      ['startup', 'cold start', 'start latency'], ['Profile boot.', 'Defer imports.', 'Trace cold start.', 'Compare latency.']],
    ['Repair bicycle gear shifting', 'Adjust rear derailleur indexing',
      ['rear derailleur', 'chain slipping', 'indexing adjustment'], ['Inspect chain tension.', 'Rotate barrel adjuster.', 'Check limit screws.', 'Verify shifts.']],
    ['Improve relational database performance', 'Reduce query latency by adding missing indexes',
      ['query latency', 'missing indexes'], ['Compare timings.', 'Collect plans.', 'Build indexes.', 'Verify latency.']],
    ['Controlar riego para plantas nuevas', 'Schedule irrigation for tomato seedlings',
      ['irrigation schedule', 'tomato seedlings'], ['Check moisture.', 'Measure the flow.', 'Water the plants.', 'Check drainage.']],
    ['Measure application delay for startup', 'Reduce cold start latency',
      ['startup', 'cold start', 'start latency'], ['Profile boot.', 'Defer imports.', 'Trace cold start.', 'Compare latency.']],
    ['Adjust chain tension for shifting', 'Align rear derailleur indexing',
      ['rear derailleur', 'indexing adjustment'], ['Inspect pivots.', 'Reset stops.', 'Set limits.', 'Verify shifts.']],
  ];
  for (const [prompt, summary, signals_match, strategy] of cases) {
    const asset = { asset_id: 'method', summary, signals_match, strategy };
    assert.deepEqual(await choose(prompt, [asset]), ['method'], prompt);
  }
});

const dns = {
  asset_id: 'resolver', short_title: 'Repair stale DNS records',
  summary: 'Diagnose resolver cache entries after a hostname migration.',
  signals_match: ['DNS records', 'resolver cache', 'hostname migration'],
  strategy: ['Query authoritative nameservers.', 'Compare public resolvers.', 'Inspect stale record lifetimes.', 'Expire affected cache entries.'],
};

test('repeated unknown terms count once and short paraphrases can still match', async () => {
  const menu = {
    asset_id: 'menu', short_title: 'Reflow narrow viewport navigation',
    summary: 'Prevent navigation overflow at mobile viewport widths.',
    signals_match: ['mobile navigation', 'viewport overflow', 'narrow breakpoint'],
    strategy: ['Measure the viewport.', 'Find the widest navigation item.', 'Wrap links below the breakpoint.', 'Check horizontal scrolling.'],
  };
  for (const query of ['Refresh domain lookups', '域名换了服务器，但是访问还会跳到旧地址。']) {
    assert.deepEqual(await choose(query, [menu]), [], query);
    assert.deepEqual(await choose(query, [menu, dns]), [dns.asset_id], query);
  }
  assert.deepEqual(await choose('Make the React menu fit in portrait mode on an iPhone.', [menu]), [menu.asset_id]);
  for (const similarity of [0.97, undefined]) {
    const other = { ...dns, similarity };
    assert.deepEqual(await choose('Fit menus on phones', [other]), []);
    assert.deepEqual(await choose('Fit menus on phones', [other, menu]), [menu.asset_id]);
  }
  assert.deepEqual(await choose('Refresh cached domain lookups', [dns]), [dns.asset_id]);
  for (const text of ['The new machine is up but the name points at the old one', '把旧服务器关了，现在有人打不开网站']) {
    assert.deepEqual(await choose(text, [dns]), [dns.asset_id], text);
  }
  assert.deepEqual(await choose('Fix overflowing mobile menus', [coffee, menu]), [menu.asset_id]);
  const shirt = 'Áo thun đen bị bạc màu thì làm thế nào cho đậm trở lại?';
  for (const similarity of [0.97, undefined]) {
    assert.deepEqual(await choose(shirt, [{ ...menu, similarity }, dye]), [dye.asset_id]);
  }
});

test('a product name does not outweigh a translated trigger corroborated by the steps', async () => {
  const pages = {
    asset_id: 'pages', short_title: 'Restart page numbering after the title page',
    summary: 'Leave the cover unnumbered and start the following document section at page one.',
    signals_match: ['page numbering', 'document sections', 'cover page', 'footer links'],
    strategy: ['Insert a section break after the cover.', 'Unlink the new footer from the previous section.',
      'Set the new section to start at one.', 'Check the first three pages in print preview.'],
  };
  const text = 'Cho mình bỏ số trang ở bìa và đánh số từ 1 ở tờ ngay sau bìa trong Word nhé.';
  for (const similarity of [0.97, undefined]) {
    const candidate = { ...pages, similarity };
    assert.deepEqual(await choose(text, [candidate]), ['pages']);
    assert.deepEqual(await choose(text.normalize('NFD'), [candidate]), ['pages']);
    for (const suffix of ['LibreOffice', 'V2']) {
      const variant = { ...candidate, signals_match: pages.signals_match.map((s) => s + ' ' + suffix) };
      assert.deepEqual(await choose(text, [variant]), []);
    }
    assert.deepEqual(await choose('Fix mobile navigation overflow in React', [candidate]), []);
  }
});

test('an unaccented request can recover a complete trigger corroborated by the description', async () => {
  const item = {
    asset_id: 'export', short_title: 'Đóng gói thư mục dự án',
    summary: 'Đóng gói thư mục để chuyển dữ liệu sang máy khác.',
    signals_match: ['đóng gói thư mục', 'chuyển dự án'],
    strategy: ['Chọn thư mục.', 'Kiểm tra dung lượng.', 'Tạo tệp nén.', 'Mở thử tệp.'],
  };
  const prompt = 'Huong dan dong goi thu muc de chuyen sang may khac.';
  for (const similarity of [0.97, undefined]) {
    const other = { ...coffee, similarity };
    assert.deepEqual(await choose(prompt, [other, item]), ['export']);
    assert.deepEqual(await choose(prompt, [item, other]), ['export']);
    assert.deepEqual(await choose('Anh ơi, ' + prompt + '…', [other, item]), ['export']);
    assert.deepEqual(await choose(prompt.replace('.', '。'), [other, item]), ['export']);
    const broad = { ...item, short_title: 'Hướng dẫn sử dụng phần mềm nén thư mục',
      signals_match: ['Hướng dẫn sử dụng', 'chuyển dự án'] };
    assert.deepEqual(await choose('Huong dan su dung may pha ca phe bi chua', [other, broad]), ['espresso']);
    const repeated = { ...broad, summary: 'Hướng dẫn sử dụng phần mềm nén tệp để chuyển dữ liệu sang máy khác.' };
    assert.deepEqual(await choose('Huong dan su dung may pha ca phe bi chua', [other, repeated]), ['espresso']);
  }
});

test('a translated request can name multiple concepts of a lower-ranked method', async () => {
  const contacts = {
    asset_id: 'contacts', short_title: 'Deduplicate customer contacts',
    summary: 'Merge duplicate address book entries by normalized phone number.',
    signals_match: ['customer contacts', 'duplicate entries', 'phone number'],
    strategy: ['Canonicalize phone numbers.', 'Group matching contacts.', 'Compare conflicting names.', 'Merge confirmed duplicates.'],
  };
  const text = '帮我合并通讯录里号码相同的重复人员。';
  for (const request of ['Fix mobile navigation overflow', 'Fix  mobile  navigation  overflow']) {
    assert.deepEqual(await choose(request, [contacts]), []);
  }
  const mobile = 'Make the React menu fit in portrait mode on an iPhone.';
  for (const similarity of [0.97, undefined]) {
    const unrelated = { ...contacts, similarity };
    await assertNoDelivery(mobile, unrelated, 'Merge duplicate customer contacts');
    assert.deepEqual(await choose(mobile, [unrelated]), []);
  }
  const preferred = {
    ...contacts, asset_id: 'directory', short_title: 'Clean business directory',
    summary: 'Merge address book entries.', signals_match: ['client list', 'business directory'],
  };
  for (const repeat of ['number phone', 'phone number.']) {
    const repeated = { ...contacts, signals_match: ['phone number', 'duplicate entries', repeat] };
    assert.deepEqual(await choose(text, [preferred, repeated]), [preferred.asset_id]);
  }
  for (const similarity of [0.97, undefined]) {
    const unrelated = { ...coffee, similarity };
    assert.deepEqual(await choose(text, [unrelated, contacts]), [contacts.asset_id]);
    assert.deepEqual(await choose(text, [contacts, unrelated]), [contacts.asset_id]);
  }
});

test('a long translation keeps its meaning when equally weighted words compete for the last slot', async () => {
  const standby = {
    asset_id: 'tickets', short_title: 'Release unclaimed theatre tickets to the standby queue',
    summary: 'Handle uncollected theatre reservations at the check-in cutoff and assign released tickets to waiting patrons in queue order.',
    signals_match: ['theatre standby queue', 'unclaimed reservations after check-in cutoff', 'release no-show tickets to waiting patrons'],
    strategy: [
      'Publish a clear check-in cutoff and explain the standby queue rules.',
      'Compare the reservation list with recorded arrivals when the cutoff passes.',
      'Offer each confirmed vacancy to the next eligible person in the waiting line.',
      'Record acceptance before issuing the ticket and reconcile the final attendance list.',
    ],
  };
  assert.deepEqual(await choose('面包顶部刚上色底部就焦黑，怎么调整烤架和烤盘减少底部受热？', [standby]), []);
});

test('title case does not turn a stopword into a product name', async () => {
  for (const query of ['Fix this sour coffee', 'Fix This sour coffee']) {
    assert.deepEqual(await choose(query, [coffee]), [coffee.asset_id]);
  }
});

const video = {
  asset_id: 'timing', short_title: 'Correct subtitle drift', summary: 'Align subtitle timing with the video frame rate.',
  signals_match: ['subtitle timing', 'frame rate', 'subtitle drift'],
  strategy: ['Inspect video rate.', 'Measure drift at two timestamps.', 'Scale cue intervals.', 'Verify timing at both ends.'],
};

const dye = {
  asset_id: 'textile', short_title: 'Restore faded textile color', summary: 'Refresh faded cotton fabric using a compatible dye.',
  signals_match: ['cotton fabric', 'textile color', 'faded cotton'],
  strategy: ['Check fiber composition.', 'Clean fabric thoroughly.', 'Apply compatible dye.', 'Rinse until water is clear.'],
};

test('partly represented triggers can distinguish unrelated methods but preserve related procedures', async () => {
  const question = 'My morning coffee pours too quickly and tastes acidic. How can I get a fuller cup?';
  const speed = {
    asset_id: 'speed', short_title: 'Improve website performance',
    summary: 'Reduce how long people wait for a site to open.',
    signals_match: ['slow website', 'website performance', 'page response'],
    strategy: ['Measure page speed.', 'Identify slow requests on the server.', 'Reduce image sizes.', 'Check site speed again.'],
  };
  const moved = 'Please help. I switched hosts yesterday, but some visitors still see the old page';
  for (const similarity of [0.97, undefined]) {
    const first = { ...dns, similarity };
    assert.deepEqual(await choose(question, [first, coffee]), [coffee.asset_id]);
    assert.deepEqual(await choose(question, [coffee, first]), [coffee.asset_id]);
    assert.deepEqual(await choose(moved, [first, speed]), [dns.asset_id]);
    assert.deepEqual(await choose(moved, [{ ...first, summary: 'Records DNS.' }, speed]), [dns.asset_id]);
  }
});

test('a leading action does not cancel a symptom or a translation', async () => {
  for (const prompt of ['Correct this: The words run ahead of the actors', 'Correct Phụ đề cứ trôi dần', 'Correct Stop captions creeping ahead', 'Correct 屏幕下方的字幕延迟了']) {
    assert.deepEqual(await choose(prompt, [video]), [video.asset_id]);
  }
  assert.deepEqual(await choose('Fix Both spouts should pour together', [coffee]), [coffee.asset_id]);
});

test('an unfamiliar lead can still leave a comparable object in a short request', async () => {
  for (const similarity of [0.30, 0.97, undefined]) {
    const unrelated = { ...dye, similarity };
    assert.deepEqual(await choose('Synchronize captions', [unrelated]), []);
    assert.deepEqual(await choose('Synchronize captions', [unrelated, video]), ['timing']);
    assert.deepEqual(await choose('Synchronize captions', [video]), ['timing']);
    assert.deepEqual(await choose('Recolor garments', [unrelated]), ['textile']);
  }
});

test('a product name outside the word table can carry the request', async () => {
  const recorder = {
    asset_id: 'recorder', short_title: 'LibreOffice reusable command recording',
    summary: 'Record a series of actions in a document and replay them.',
    signals_match: ['record actions', 'command sequence', 'repeat document tasks'],
    strategy: ['Start the recorder.', 'Run the commands.', 'Save the recorded sequence.', 'Test on a document copy.'],
  };
  for (const prompt of ['LibreOffice macros', 'libreoffice macros', 'LibreOffice writer macros']) {
    assert.deepEqual(await choose(prompt, [recorder]), ['recorder']);
    for (const similarity of [0.30, 0.97, undefined]) {
      const generic = { ...recorder, similarity, short_title: 'Document command recording' };
      assert.deepEqual(await choose(prompt, [generic]), ['recorder']);
    }
  }
});

test('an explicit exclusion of the whole request outweighs a shared topic', async () => {
  for (const text of ['Keep photo metadata', '保留照片中的位置信息', 'Giữ thông tin vị trí của ảnh']) {
    const other = { asset_id: 'strip', short_title: text, signals_match: [text, 'photo metadata'],
      summary: 'Strip location tags.', strategy: ['Read image.', 'Inspect tags.', 'Remove location.', 'Save a copy.'],
      preconditions: ['Do not use when: ' + text] };
    const match = { ...other, asset_id: 'keep', summary: 'Preserve location tags.',
      strategy: ['Read image.', 'Inspect tags.', 'Copy location.', 'Verify the tags.'], preconditions: ['Use when: ' + text] };
    for (const similarity of [0.97, undefined]) {
      const first = { ...other, similarity };
      assert.deepEqual(await choose(text, [first]), []);
      assert.deepEqual(await choose(text, [first, match]), ['keep']);
      assert.deepEqual(await choose(text, [match, first]), ['keep']);
      assert.deepEqual(await choose(text, [{ ...first, recall: { source: 'local' } }]), ['strip']);
      assert.deepEqual(await choose(text, [first], { trigger: 'search' }), ['strip']);
    }
    assert.deepEqual(await choose(text, [{ ...other, preconditions: ['Do not use when: ' + text + ' in previews'] }]), ['strip']);
  }
});

test('a stated use case or requested outcome can distinguish methods for the same subject', async () => {
  const text = 'Export invoice history';
  const first = { asset_id: 'unknown', short_title: 'Manage invoice history', summary: 'Work with invoice history.',
    signals_match: ['invoice history', 'invoices'], strategy: ['Select account.', 'Select items.', 'Import.', 'Check totals.'] };
  for (const fields of [
    { preconditions: ['Use when: Export invoice history'] },
    { claims: [{ kind: 'behavioral', predicate: text }] },
  ]) {
    const exact = { ...first, asset_id: 'out', strategy: ['List invoices.', 'Select dates.', 'Export.', 'Check totals.'], ...fields };
    assert.deepEqual(await choose(text, [first, exact]), ['out']);
    assert.deepEqual(await choose(text, [first, { ...exact, strategy: [] }]), ['unknown']);
  }
  const other = { ...first, asset_id: 'other', claims: [{ kind: 'behavioral', predicate: 'Do not export invoice history.' }] };
  assert.deepEqual(await choose(text, [first, other]), ['unknown']);
  const conflicting = { ...first, asset_id: 'in', preconditions: ['Use when: ' + text, 'Do not use when: ' + text] };
  assert.deepEqual(await choose(text, [first, conflicting]), ['unknown']);
  const unrelated = { ...parser, signals_match: [], preconditions: ['Use when: ' + text] };
  assert.deepEqual(await choose(text, [first, unrelated]), ['unknown']);
  const column = 'Extract column Name';
  const sensitive = { ...first, preconditions: ['Use when: ' + column, 'Do not use when: Extract column name'] };
  assert.deepEqual(await choose(column, [sensitive]), ['unknown']);
});

test('a specific action and object distinguish related methods in any order', async () => {
  for (const [query, other, target, shared] of [
    ['Export invoice history', 'Import invoice history', 'Export invoice history', 'invoice history'],
    ['请导出月度账单记录', '导入月度账单记录', '导出月度账单记录', '月度账单记录'],
    ['Xuất lịch sử hóa đơn', 'Nhập lịch sử hóa đơn', 'Xuất lịch sử hóa đơn', 'lịch sử hóa đơn'],
  ]) {
    const method = (id, title) => ({
      asset_id: id, short_title: title, summary: title, signals_match: [title, shared],
      strategy: ['Verify the account.', 'Select dates.', 'Run the operation.', 'Check totals.'],
    });
    const correct = method('out', target);
    const wrong = method('in', other);
    assert.deepEqual(await choose(query, [wrong, correct]), ['out']);
    assert.deepEqual(await choose(query, [correct, wrong]), ['out']);
    assert.deepEqual(await choose(other, [correct, wrong]), ['in']);
    assert.deepEqual(await choose(query, [wrong, { ...correct, similarity: 0.29 }]), ['in']);
    assert.deepEqual(await choose(query, [wrong, { ...correct, strategy: [] }]), ['in']);
    assert.deepEqual(await choose(query, [wrong, correct], { trigger: 'search' }), ['in']);
    for (const recall of [{ source: 'local' }, { trial: true }]) {
      assert.deepEqual(await choose(query, [{ ...wrong, recall }, correct]), ['in']);
    }
  }
});

test('a completed operation on the same object cannot displace the requested one', async () => {
  const rotate = {
    asset_id: 'rotate', short_title: '旋转视频方向', summary: '校正视频播放方向，让倒置或侧着拍的影片直立播放。',
    signals_match: ['视频旋转', '视频方向', '影片倒置'],
    strategy: ['读取视频轨的旋转信息。', '对整段视频应用合适的旋转滤镜。', '导出后检查播放方向。', '确认声音同步。'],
  };
  const crop = {
    asset_id: 'crop', short_title: '裁剪视频画面', summary: '调整整段视频每一帧的画面范围，保留片长与声音。',
    signals_match: ['视频裁剪', '调整视频画幅', '去掉影片黑边'],
    strategy: ['查看视频分辨率。', '选择有代表性的帧。', '设置视频裁剪滤镜的宽高与偏移。', '重新编码并检查片长和音轨。'],
  };
  for (const prompt of ['视频裁剪好了，帮我转正。', '帮我转正已经裁剪好的视频。']) {
    assert.deepEqual(await choose(prompt, [rotate, crop]), ['rotate']);
  }
});

test('an operation already completed cannot win on a single repeated term', async () => {
  const remove = {
    asset_id: 'clear', short_title: 'Gỡ hình mờ trong tài liệu',
    summary: 'Bỏ lớp dấu bản nháp nằm sau chữ trong mẫu báo cáo có thể chỉnh sửa.',
    signals_match: ['xóa watermark', 'bỏ dấu bản nháp', 'gỡ hình mờ'],
    strategy: ['Mở tài liệu nguồn.', 'Chọn lớp dấu mờ.', 'Xóa dấu nháp trong mẫu.', 'Xem trước nền các trang.'],
  };
  const number = {
    asset_id: 'number', short_title: 'Đánh số trang báo cáo',
    summary: 'Chèn số trang tự tăng vào chân mỗi trang của tài liệu.',
    signals_match: ['thêm số trang', 'đánh số trang', 'chèn số ở chân trang'],
    strategy: ['Mở mẫu báo cáo.', 'Bật chế độ sửa chân trang.', 'Chèn trường số trang tự động.', 'Kiểm tra trang đầu và trang cuối trước khi in.'],
  };
  for (const separator of [', ', ' ']) {
    const text = 'Anh vừa thêm số trang' + separator + 'em bỏ dấu chìm và giữ nguyên phần footer nhé.';
    assert.deepEqual(await choose(text, [remove, number]), ['clear']);
  }
});

test('a shared operation does not make unrelated objects interchangeable', async () => {
  const cache = {
    asset_id: 'cache', short_title: 'Refresh domain records', summary: 'Update stale name server records.',
    signals_match: ['domain records', 'domain lookups', 'stale cache'],
    strategy: ['Check the domain.', 'Query the server.', 'Expire cached records.', 'Verify the lookup.'],
  };
  for (const similarity of [0.97, undefined]) {
    const first = { ...dye, similarity };
    assert.deepEqual(await choose('Refresh domain lookups', [first]), []);
    assert.deepEqual(await choose('Refresh domain lookups', [first, cache]), ['cache']);
    assert.deepEqual(await choose('Refresh the color of my shirt', [first]), [dye.asset_id]);
  }
});

test('independent object, trigger and procedure evidence can break a tie between fallbacks', async () => {
  const prompt = 'My once black shirt now looks grey from repeated washing. How do I get its original shade back?';
  for (const similarity of [0.97, undefined]) {
    const first = { ...coffee, similarity };
    assert.deepEqual(await choose(prompt, [first, dye]), [dye.asset_id]);
    assert.deepEqual(await choose(prompt, [dye, first]), [dye.asset_id]);
    assert.deepEqual(await choose(prompt, [first, { ...dye, strategy: ['Too short'] }]), [coffee.asset_id]);
  }
});

test('a match in a step alone cannot establish the subject of a detailed request', async () => {
  const dates = {
    asset_id: 'dates', short_title: 'Repair spreadsheet date parsing',
    summary: 'Convert imported date strings according to regional settings.',
    signals_match: ['date strings', 'spreadsheet parsing', 'regional settings'],
    strategy: ['Identify source region.', 'Inspect ambiguous dates.', 'Parse with an explicit locale.', 'Validate calendar order.'],
  };
  const roses = {
    asset_id: 'roses', short_title: 'Train climbing roses',
    summary: 'Guide rose canes horizontally across a trellis to increase flowering.',
    signals_match: ['rose canes', 'climbing roses', 'trellis flowering'],
    strategy: ['Choose flexible canes.', 'Bend toward the trellis.', 'Secure loose ties.', 'Check new flowering shoots.'],
  };
  const shirt = 'My once black shirt now looks grey from repeated washing. How do I get its original shade back?';
  for (const similarity of [0.97, undefined]) {
    const other = { ...roses, similarity };
    const dateCandidate = { ...dates, similarity };
    assert.deepEqual(await choose('Chia gói nén thành nhiều phần nhỏ để gửi qua thư.', [dateCandidate]), []);
    const contacts = '帮我合并通讯录里号码相同的重复人员。';
    assert.deepEqual(await choose(contacts, [other]), []);
    const extended = [...roses.strategy, 'Look for additional details in the original document and write clear instructions.'];
    assert.deepEqual(await choose(contacts, [{ ...other, strategy: extended }]), []);
    assert.deepEqual(await choose(shirt, [other]), []);
    assert.deepEqual(await choose(shirt, [other, dye]), [dye.asset_id]);
    assert.deepEqual(await choose(shirt, [dye, other]), [dye.asset_id]);
    assert.deepEqual(await choose('Cách uốn cành hồng leo dọc giàn để cây ra thêm hoa.', [other]), [roses.asset_id]);
    const query = 'Bảng tính đang đảo ngày với tháng sau khi nhập dữ liệu.';
    assert.deepEqual(await choose(query, [dateCandidate]), [dates.asset_id]);
    const piano = {
      asset_id: 'piano', similarity, short_title: 'Quantize piano performance',
      summary: 'Align MIDI notes with a rhythmic grid while preserving dynamics.',
      signals_match: ['MIDI notes', 'rhythmic grid', 'piano performance'],
      strategy: ['Choose the grid interval.', 'Select offbeat notes.', 'Quantize starts gently.', 'Compare original velocities.'],
    };
    assert.deepEqual(await choose(query, [piano, dates]), [dates.asset_id]);
    assert.deepEqual(await choose(query, [dateCandidate, piano]), [dates.asset_id]);
    const rhythm = '请在不改变力度的情况下，把演奏节奏对齐到拍子。';
    assert.deepEqual(await choose(rhythm, [other, piano]), [piano.asset_id]);
    assert.deepEqual(await choose('域名换了服务器，但是访问还会跳到旧地址。', [{ ...dns, similarity }, piano]), [dns.asset_id]);
    assert.deepEqual(await choose(rhythm, [piano, other]), [piano.asset_id]);
    const flowers = 'Cách uốn cành hồng leo dọc giàn để cây ra thêm hoa.';
    assert.deepEqual(await choose(flowers, [piano, other]), [roses.asset_id]);
    assert.deepEqual(await choose(flowers, [other, piano]), [roses.asset_id]);
    const short = 'Shape rambling stems';
    assert.deepEqual(await choose(short, [{ ...dye, similarity }]), []);
    assert.deepEqual(await choose(short, [dye, other]), [roses.asset_id]);
    assert.deepEqual(await choose('Improve morning foaming shots', [coffee]), [coffee.asset_id]);
  }
});

test('one incidental word cannot outweigh unrelated triggers and steps', async () => {
  const late = 'Phụ đề càng về cuối phim càng lệch tiếng, em chỉnh giúp anh.';
  for (const similarity of [0.97, undefined]) {
    const unrelated = { ...dye, similarity };
    assert.deepEqual(await choose(late, [unrelated]), []);
    assert.deepEqual(await choose(late, [{ ...unrelated, signals_match: ['cotton fabric', 'fabric cotton.'] }]), [dye.asset_id]);
    assert.deepEqual(await choose(late, [unrelated, video]), [video.asset_id]);
    assert.deepEqual(await choose(late, [video, unrelated]), [video.asset_id]);
    assert.deepEqual(await choose('域名换了服务器，但是访问还会跳到旧地址。', [unrelated]), []);
    assert.deepEqual(await choose('Excel displays the wrong month for British timestamps.', [{ ...coffee, similarity }]), []);
  }
});

test('a symptom can name the right method in another language without sharing its vocabulary', async () => {
  // The resemblance to "Correct" in the title does not extend to a trigger or step.
  for (const query of ['Fix mobile navigation overflow', '帮我合并通讯录里号码相同的重复人员。', 'Sửa ngăn kéo gỗ bị kẹt khi mở ra.']) {
    for (const similarity of [0.97, undefined]) {
      assert.deepEqual(await choose(query, [{ ...video, similarity }]), [], query);
    }
  }
  for (const text of [
    'Please tell me what to do next.',
    'Synchronize delayed movie captions', '说话和屏幕上的文字不一致', '接下来该怎么做？', 'Can you do it now?',
    'The lines on screen are way behind what people are saying.',
    'The actors speak first and I only see the words a few seconds later.',
    'The words show up after people have finished talking.',
    'Chuyện là thế này, Cách chỉnh phụ đề bị lệch',
    'Chuyện là thế này anh muốn hỏi cách chỉnh phụ đề bị lệch',
    'Càng về cuối chữ trên màn hình đi trước tiếng nói',
    'Em gặp tình trạng này. Cách chỉnh khi chữ chạy trước lời',
    'Chỉnh lại phụ đề cho khớp với lời thoại.', 'Sửa phụ đề bị lệch tiếng.', 'Căn thời gian phụ đề theo lời thoại.',
  ]) assert.deepEqual(await choose(text, [video]), [video.asset_id], text);
  const recent_turns = [{ role: 'user', text: '电影播放到后面，屏幕上的字幕和演员说话的声音越来越不同步。' }];
  for (const text of ['怎么解决这个问题？', 'Please tell me what to do next.']) {
    assert.deepEqual(await choose(text, [video], { ...context, recent_turns }), [video.asset_id], text);
  }
  const drawer = {
    asset_id: 'drawer', short_title: 'Prevent wooden drawer friction',
    summary: 'Correct drawer alignment and reduce friction on wooden runners.',
    signals_match: ['drawer alignment', 'wooden runners', 'drawer friction'],
    strategy: ['Remove the drawer.', 'Inspect runner alignment.', 'Realign loose runners.', 'Wax wooden contact points.'],
  };
  for (const similarity of [0.30, 0.97, undefined]) {
    for (const query of ['Fix my sticking kitchen cabinet slides', 'Fix stuck cabinet pullout']) {
      assert.deepEqual(await choose(query, [{ ...drawer, similarity }]), [drawer.asset_id], query);
    }
  }
  assert.deepEqual(await choose('My customer reported this issue. The top one is smooth but this one jams', [drawer]), [drawer.asset_id]);
  for (const query of ['刚收到下面的反馈：抽屉推不到底了', '刚收到反馈：抽屉推到一半就卡住了']) {
    assert.deepEqual(await choose(query, [drawer]), [drawer.asset_id]);
  }
  assert.deepEqual(await choose('Anh xem giùm mình chuyện này. Ray tủ bị cạ', [drawer]), [drawer.asset_id]);
  assert.deepEqual(await choose('I cannot pull it open', [drawer]), [drawer.asset_id]);
  assert.deepEqual(await choose('木柜子拉起来很吃力', [drawer]), [drawer.asset_id]);
  assert.deepEqual(await choose('Our website moved yesterday, yet some visitors are still being sent to the old IP address.', [drawer]), []);
  assert.deepEqual(await choose('Fix reversed months', [drawer]), []);
  assert.deepEqual(await choose('Feedback received why is my morning cup so sour?', [coffee]), [coffee.asset_id]);
  assert.deepEqual(await choose('Chinh lai giup toi: cai khay keo ra bi lech han sang trai', [drawer]), [drawer.asset_id]);
  for (const intro of ['My customer reported this. ', 'My customer reported this earlier this morning ']) {
    assert.deepEqual(await choose(intro + 'The pullout is crooked and keeps catching', [drawer]), [drawer.asset_id]);
  }
  assert.deepEqual(await choose('请帮忙处理下面这种情况：机器做出来的浓缩又酸又稀', [coffee]), [coffee.asset_id]);
  assert.deepEqual(await choose("My customer reported that the sliding box in the cabinet won't budge", [drawer]), [drawer.asset_id]);
  assert.deepEqual(await choose('请帮忙处理下面这种情况… 机器做出来的浓缩又酸又稀', [coffee]), [coffee.asset_id]);
  const symptom = 'My morning coffee pours too quickly and tastes acidic. How can I get a fuller cup?';
  assert.deepEqual(await choose(symptom, [video]), []);
  assert.deepEqual(await choose(symptom, [drawer]), []);
  assert.deepEqual(await choose(symptom, [drawer, coffee]), [coffee.asset_id]);
  assert.deepEqual(await choose(symptom, [video, coffee]), [coffee.asset_id]);
  assert.deepEqual(await choose('域名换了服务器，但是访问还会跳到旧地址。', [video]), []);
  const translated = '电影播放到后面，屏幕上的字幕和演员说话的声音越来越不同步。';
  assert.deepEqual(await choose(translated, [drawer, video]), [video.asset_id]);
  const movie = 'The lines shown below a movie lag further behind the dialogue as playback continues.';
  const fadedCotton = { ...dye, preconditions: ['Use when: The cotton fabric has faded.'] };
  const delayed = 'Please help me fix the words that lag behind the voices.';
  assert.deepEqual(await choose(delayed, [{ ...video, preconditions: ['Use when: ' + video.summary] }]), [video.asset_id]);
  const extraction = { ...coffee, preconditions: ['Use when: ' + coffee.summary] };
  for (const prefix of ['Use when: ', '1. Use when: ']) {
    const declared = { ...extraction, preconditions: [prefix + coffee.summary] };
    assert.deepEqual(await choose(symptom, [fadedCotton, declared]), [coffee.asset_id]);
  }
  assert.deepEqual(await choose(symptom, [extraction, fadedCotton]), [coffee.asset_id]);
  assert.deepEqual(await choose(symptom, [fadedCotton, { ...extraction, strategy: [] }]), [dye.asset_id]);
  assert.deepEqual(await choose('Refresh faded cotton fabric color', [fadedCotton]), [dye.asset_id]);
  const question = 'Please diagnose the following. The words lag behind';
  assert.deepEqual(await choose(question, [{ ...video, preconditions: ['Use when: ' + video.summary] }]), [video.asset_id]);
  for (const similarity of [0.97, undefined]) {
    const wrong = { ...drawer, similarity };
    assert.deepEqual(await choose(movie, [wrong]), []);
    assert.deepEqual(await choose(movie, [wrong, video]), [video.asset_id]);
    assert.deepEqual(await choose(movie, [{ ...wrong, short_title: undefined }]), []);
    assert.deepEqual(await choose(movie, [{ ...video, short_title: undefined }]), [video.asset_id]);
    assert.deepEqual(await choose(movie, [wrong], { ...context, recent_turns: [
      { role: 'user', text: 'Adjust the wooden runners inside the drawer.' },
    ] }), [drawer.asset_id]);
  }
  const faded = 'Áo thun đen bị bạc màu thì làm thế nào cho đậm trở lại?';
  assert.deepEqual(await choose(faded, [drawer]), []);
  assert.deepEqual(await choose(faded, [drawer, dye]), [dye.asset_id]);
  const screen = 'Make the React menu fit in portrait mode on an iPhone.';
  assert.deepEqual(await choose(screen, [dye]), []);
  assert.deepEqual(await choose(screen, [{ ...dye, short_title: undefined }]), []);
  for (const text of [movie, translated]) {
    for (const similarity of [0.97, undefined]) {
      const wrong = { ...dye, similarity };
      assert.deepEqual(await choose(text, [wrong]), [], text);
      assert.deepEqual(await choose(text, [video]), [video.asset_id], text);
      assert.deepEqual(await choose(text, [wrong, video]), [video.asset_id], text);
      assert.deepEqual(await choose(text, [video, dye]), [video.asset_id], text);
      for (const partial of [
        { signals_match: ['cotton fabric', 'Cotton fabric.'] },
        { summary: null },
        { strategy: video.strategy },
        { preconditions: ['Use when: the movie subtitles lag behind the dialogue.'] },
        { recall: { source: 'local' } }, { recall: { trial: true } },
      ]) assert.deepEqual(await choose(text, [{ ...wrong, ...partial }]), [dye.asset_id], text);
    }
  }
});

test('a semantic hint cannot outrank a corroborated direct request', async () => {
  const menu = {
    asset_id: 'menu', summary: 'Prevent navigation overflow at mobile viewport widths.',
    signals_match: ['mobile navigation', 'viewport overflow'],
    strategy: ['Measure widths.', 'Wrap links.', 'Test the menu.', 'Inspect overflow.'],
  };
  assert.deepEqual(await choose('Fix mobile navigation overflow', [coffee, menu]), ['menu']);
});

test('a plausible translation keeps its place ahead of an unrelated method in the prompt language', async () => {
  const soil = {
    asset_id: 'soil', short_title: 'Flush fertilizer salts from potted houseplants',
    summary: 'Remove excess soluble fertilizer from free-draining potting soil when a white mineral crust appears and leaf tips turn brown after frequent feeding.',
    signals_match: ['white fertilizer crust on potting soil', 'brown leaf tips after overfeeding houseplants', 'flush excess salts through a plant pot'],
    strategy: [
      'Confirm the deposits are grainy, appeared after repeated feeding, and are concentrated on the soil surface or pot rim.',
      'Pause fertilizer and check that the drainage holes are open before moving the pot to a sink.',
      'Lift off the crusted top layer, then gently pour plain water through the soil in several passes and let it run out freely.',
      'Empty the saucer and wait for the usual watering interval before reassessing new growth and resuming a lighter feeding schedule.',
    ],
  };
  const kettle = {
    asset_id: 'kettle', short_title: '清除电热水壶内壁的硬水水垢',
    summary: '硬水反复烧开后，电热水壶底部和内壁出现白色石灰状沉积物，可按产品说明用食品级柠檬酸除垢并冲洗。',
    signals_match: ['电热水壶底部结了一层白色水垢', '烧水后漂出白色硬水碎屑', '用柠檬酸给水壶除垢'],
    strategy: [
      '拔掉电源，等壶体冷却后倒空余水，检查说明书是否允许使用柠檬酸以及适用的浓度。',
      '将壶身移离底座，按说明书调配除垢液，让结垢处浸在液面下并保持在最高水位线以内。',
      '按规定时间浸泡，倒出溶液后用软布擦掉松动的沉积物，避免刮伤内壁或弄湿电气接口。',
      '用清水反复冲洗并擦干外部，按照说明书烧一壶清水倒掉，再检查壶底和滤网是否干净。',
    ],
  };
  assert.deepEqual(await choose('CSV quoted multiline fields', [kettle]), []);
  assert.deepEqual(await choose('Remove hard water deposits from my electric kettle.', [coffee, kettle]), [kettle.asset_id]);
  const text = '最近给室内盆栽施肥太勤，盆土表面结了一层白色盐霜，叶尖也焦了，怎么把多余的肥冲掉？';
  assert.deepEqual(await choose(text, [soil, kettle]), ['soil']);
});

test('a missing representation is not evidence against technical terms in a translation', async () => {
  const canvas = {
    asset_id: 'canvas', short_title: 'Keep a high-DPI drawing canvas sharp after resize',
    summary: 'Scale the backing bitmap with devicePixelRatio while preserving CSS coordinates.',
    signals_match: ['canvas blur', 'devicePixelRatio', 'backing bitmap'],
    strategy: [
      'Measure the element in CSS pixels.',
      'Multiply both bitmap dimensions by the screen ratio.',
      'Reset the drawing transform.',
      'Redraw from the source paths after each resize.',
    ],
  };
  const panorama = {
    asset_id: 'panorama', short_title: '消除照片拼接处的亮度断层',
    summary: '对齐全景照片的曝光并柔化相邻画面的明暗接缝。',
    signals_match: ['全景拼接', '曝光补偿', '接缝亮度'],
    strategy: [
      '找出相邻图像重叠的区域。',
      '避开运动物体比较亮度。',
      '校正各张照片的曝光。',
      '沿接缝混合并检查天空渐变。',
    ],
  };
  const text = '浏览器画板在高分屏上调整窗口大小后线条很模糊，怎样按设备像素比重绘？';
  assert.deepEqual(await choose(text, [canvas, panorama]), ['canvas']);
});

test('a named day or place in a symptom need not exclude the underlying method', async () => {
  const calendar = {
    asset_id: 'calendar', short_title: 'Correct daylight saving shifts in recurring calendar events',
    summary: 'Preserve the local wall time of weekly meetings when the clocks change.',
    signals_match: ['daylight saving', 'weekly recurrence', 'calendar timezone'],
    strategy: [
      "Identify the organizer's timezone.",
      'Store the recurrence in local time.',
      'Expand dates before converting to UTC.',
      'Check the two weeks spanning the clock change.',
    ],
  };
  const text = 'My Tuesday appointment moves an hour forward every March. Keep it at nine in the morning all year for the office in Paris, even if the server is in London.';
  assert.deepEqual(await choose(text, [calendar]), ['calendar']);
});
