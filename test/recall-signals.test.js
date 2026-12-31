import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MAX_RECALL_SIGNALS, recallSignalsOf } from '../lib/recall-signals.js';
import { recallStrategy, recentTurnsOf } from '../lib/recall.js';

async function recallRequests(text, context) {
  const requests = [];
  await recallStrategy(async (_method, path, body) => {
    requests.push([path, body]);
    return { ok: true, data: {} };
  }, text, { context });
  assert.deepEqual(requests.map(([path]) => path).sort(), context ? ['/asset/fetch', '/recipe/search'] : ['/asset/fetch']);
  return Object.fromEntries(requests);
}

test('text recall keeps accented words whole and gives equivalent spellings the same signals', async () => {
  const prompt = 'écran mémoire Kiểm tra bất thường đăng nhập';
  for (const text of [prompt, prompt.normalize('NFD')]) {
    const requests = await recallRequests(text);
    assert.deepEqual(requests['/asset/fetch'], { text, signals: ['écran', 'mémoire', 'kiểm', 'thường', 'đăng', 'nhập'] });
  }
});

test('error names lead, then the most repeated task terms', () => {
  const text = 'Fix TypeError in the React component; npm test fails with ENOENT. The react hook runs twice in react strict mode.';
  const signals = recallSignalsOf(text);
  assert.deepEqual(signals.slice(0, 3), ['TypeError', 'ENOENT', 'react']);
});

test('preamble words and short words never become signals', () => {
  const signals = recallSignalsOf('You are an agent. Your task is to help the user with the airline reservation and the airline policy.');
  assert.deepEqual(signals, ['airline', 'reservation', 'policy']);
});

test('Vietnamese follow-ups and redaction markers leave the actual topic in the lead', () => {
  assert.deepEqual(recallSignalsOf('không, phản hồi về hook ấy nhé'), ['hook']);
  assert.deepEqual(recallSignalsOf('Dùng hook ấy nhé [redacted]'.normalize('NFD')), ['hook']);
});

test('a short follow-up adds one recent user term to asset signals only', async () => {
  const context = {
    task: 'Database migration', title: 'Redis upload', trigger: 'turn_start',
    recent_turns: recentTurnsOf([
      { prompt: 'Write a TikTok post' },
      { prompt: 'Evolver reuse: unused | path: same | tokens: same | quality: same', answer: 'Mention Instagram instead' },
    ]),
  };
  for (const text of ['Dùng hook ấy nhé', 'không, phản hồi về hook ấy nhé'.normalize('NFD')]) {
    const requests = await recallRequests(text, context);
    assert.deepEqual(requests['/asset/fetch'], { text, context, signals: ['hook', 'evolver'] });
    assert.deepEqual(requests['/recipe/search'], { q: text, context, limit: 5 });
  }
});

test('topic changes, explicit searches and failed checks keep their own signals', async () => {
  const context = { task: 'Evolver reuse', trigger: 'turn_start', recent_turns: [{ role: 'user', text: 'Write an Evolver plugin' }] };
  const sparse = await recallRequests('Use that hook', context);
  assert.deepEqual(sparse['/asset/fetch'].signals, ['hook', 'evolver']);
  const specific = await recallRequests('Fix this TypeError', context);
  assert.deepEqual(specific['/asset/fetch'].signals, ['TypeError']);
  const changed = await recallRequests('Write that TikTok hook', context);
  assert.deepEqual(changed['/asset/fetch'].signals, ['write', 'tiktok', 'hook']);
  for (const trigger of ['search', 'check_failed']) {
    const requests = await recallRequests('Use that TypeError', { ...context, trigger });
    assert.deepEqual(requests['/asset/fetch'].signals, ['TypeError']);
  }
});

test('a missing, redacted or trimmed user turn supplies no signal, even when the task or answer names a topic', async () => {
  const base = { task: 'Redis upload', title: 'Evolver reuse', trigger: 'turn_start' };
  const recent_turns = recentTurnsOf([{ prompt: 'Bearer abcdefghijklmnopqrstuvwxyz', answer: 'Instagram videos' }]);
  assert.equal(recent_turns[0].text, '[redacted]');
  for (const context of [base, { ...base, recent_turns }]) {
    const requests = await recallRequests('Use that hook', context);
    assert.deepEqual(requests['/asset/fetch'].signals, ['hook']);
  }
  const trimmed = await recallRequests('Use that hook', {
    ...base, task: '字'.repeat(4000), recent_turns: recentTurnsOf([{ prompt: 'Evolver reuse', answer: '\u0001'.repeat(800) }]),
  });
  assert.equal(trimmed['/asset/fetch'].context.recent_turns, undefined);
  assert.deepEqual(trimmed['/asset/fetch'].signals, ['hook']);
});

test('at most the Hub limit, each term once regardless of case', () => {
  const text = Array.from({ length: 20 }, (_, i) => `term${String.fromCharCode(97 + i)}word`).join(' ') + ' Termaword TERMAWORD';
  const signals = recallSignalsOf(text);
  assert.equal(signals.length, MAX_RECALL_SIGNALS);
  assert.equal(signals.filter((s) => s.toLowerCase() === 'termaword').length, 1);
  assert.deepEqual(recallSignalsOf('é'.repeat(81) + ' ' + 'É'.repeat(80)), ['é'.repeat(80)]);
});

test('a follow-up anchor cannot restore the operation excluded by a different clause', async () => {
  const context = { task: 'Audit', trigger: 'turn_start', recent_turns: recentTurnsOf([{ prompt: 'Publish receipts' }]) };
  for (const text of ['Minimize publish attempts. Only check this.', '尽量减少 publish 操作，只需核对这个。']) {
    const body = (await recallRequests(text, context))['/asset/fetch'];
    assert.equal(body.text, text);
    assert.equal(body.signals.at(-1), 'receipts');
    assert.ok(!body.signals.includes('publish'));
  }
});

test('a prior compound identifier cannot supply several otherwise absent local keywords', async () => {
  const recent_turns = recentTurnsOf([{ prompt: 'social-media-tiktok' }]);
  const requests = await recallRequests('Use that hook', { task: 'Code review', trigger: 'turn_start', recent_turns });
  assert.deepEqual(requests['/asset/fetch'].signals, ['hook']);
});

test('mixed scripts preserve identifiers and never extract a partial error name from an accented word', () => {
  const text = '修复Node.js错误 CléCacheError база-данных TypeError 报错ENOENT后 node.js';
  assert.deepEqual(recallSignalsOf(text), ['TypeError', 'ENOENT', 'node.js', 'clécacheerror', 'база-данных']);
});

test('unsegmented CJK text or no text sends no signals', () => {
  assert.deepEqual(recallSignalsOf('修复内存泄漏'), []);
  assert.deepEqual(recallSignalsOf(undefined), []);
});

test('a reference inside a more specific request does not borrow an unrelated topic', async () => {
  const context = { task: 'Campaign', trigger: 'turn_start', recent_turns: recentTurnsOf([{ prompt: 'Instagram marketing captions' }]) };
  for (const [text, expected] of [
    ['检查这个函数出现的编译器内存错误', []],
    ['请继续检查这个编译器错误', []],
    ['请帮忙检查这个表', []],
    ['请重新测试那个库', []],
    ['Check this X', ['check']],
    ['Review this 7', ['review']],
    ['Review this API', ['review']],
    ['Check this hook for SQL', ['check', 'hook']],
    ['Review this api', ['review']],
    ['请检查这个函数的 LLVM 编译错误', ['llvm']],
    ['检查这个LLVM编译错误', ['llvm']],
    ['检查LLVM的这个编译错误', ['llvm']],
    ['Review gateway for this API', ['review', 'gateway']],
    ['Review this API gateway', ['review', 'gateway']],
    ['Check this function for compiler memory errors', ['check', 'function', 'compiler', 'memory', 'errors']],
  ]) {
    const requests = await recallRequests(text, context);
    const body = requests['/asset/fetch'];
    assert.deepEqual(body.signals ?? [], expected, text);
    assert.equal(body.text, text);
    assert.deepEqual(requests['/recipe/search'], { q: text, context, limit: 5 });
  }
});

test('a bare reference and a single explicit object can still borrow a recent topic', async () => {
  const context = { task: 'Work', trigger: 'turn_start', recent_turns: recentTurnsOf([{ prompt: 'Evolver plugin' }]) };
  for (const [text, expected] of [
    ['请继续核对这个。', ['evolver']],
    ['Check this.', ['check', 'evolver']],
    ['请重新运行这个hook', ['hook', 'evolver']],
    ['Please use that hook', ['hook', 'evolver']],
    ['Run that same hook', ['hook', 'evolver']],
    ['Use that hook, please.', ['hook', 'evolver']],
    ['Use that hook again', ['hook', 'evolver']],
    ['请重新运行这个hook吧', ['hook', 'evolver']],
    ['请用上面的hook', ['hook', 'evolver']],
    ['请重新运行这个hook，谢谢。', ['hook', 'evolver']],
  ]) assert.deepEqual((await recallRequests(text, context))['/asset/fetch'].signals, expected, text);
});

test('a request that only states a prohibition still looks up its own words', async () => {
  const text = 'Never expose API keys in the logs';
  const context = { task: text, trigger: 'turn_start' };
  assert.deepEqual((await recallRequests(text, context))['/asset/fetch'].signals, ['expose', 'keys', 'logs']);
});
