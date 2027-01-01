import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkCommandOf, checkEvidenceOf, checkIdentityOf, checkKindOf, staleSignalOf } from '../lib/checks.js';

test('every check command maps onto the four kinds the Hub accepts', () => {
  assert.equal(checkKindOf('npx -p typescript tsc -p .'), 'typecheck');
  assert.equal(checkKindOf('npm run lint'), 'lint');
  assert.equal(checkKindOf('claude plugin validate .'), 'lint');
  assert.equal(checkKindOf('node --test test/*.test.js'), 'test');
  assert.equal(checkKindOf('cargo build --release'), 'build');
  assert.equal(checkKindOf('make'), 'build');
});

test('the last check decides, and a failure of that same command earlier marks a turnaround', () => {
  assert.equal(checkEvidenceOf([]), undefined);
  assert.deepEqual(checkEvidenceOf([{ command: 'npm test', failed: true }, { command: 'npm test', failed: false }]), { kind: 'test', passed: true, fail_then_pass: true });
  assert.deepEqual(checkEvidenceOf([{ command: 'npm run lint', failed: true }, { command: 'npm test', failed: false }]), { kind: 'test', passed: true, fail_then_pass: false });
  assert.deepEqual(checkEvidenceOf([{ command: 'npm test', failed: false }, { command: 'npm test', failed: true }]), { kind: 'test', passed: false, fail_then_pass: false });
});

test('an unknown last result is no check evidence; an earlier unknown result is no failure', () => {
  assert.equal(checkEvidenceOf([{ command: 'npm test', failed: false }, { command: 'npm test', failed: null }]), undefined);
  assert.deepEqual(checkEvidenceOf([{ command: 'npm test', failed: null }, { command: 'npm test', failed: false }]),
    { kind: 'test', passed: true, fail_then_pass: false });
});

test('the same check is recognised when only its output trimming differs', () => {
  const checks = [
    { command: 'cd /tmp/lru-e2e && node --test 2>&1 | tail -12', failed: true },
    { command: 'cd /tmp/lru-e2e && node --test 2>&1 | tail -9', failed: false },
  ];
  assert.deepEqual(checkEvidenceOf(checks), { kind: 'test', passed: true, fail_then_pass: true });
  assert.equal(checkIdentityOf('npm test  2>&1 | grep -v "^ok" | head -40'), 'npm test');
  assert.equal(checkIdentityOf('npm run build > build.log 2>&1 && npm test | tail -3'), 'npm run build && npm test');
});

test('different checks stay different, and a logical or is not an output pipe', () => {
  assert.notEqual(checkIdentityOf('npm test | tail -5'), checkIdentityOf('npm run lint | tail -5'));
  assert.notEqual(checkIdentityOf('cd a && npm test'), checkIdentityOf('cd b && npm test'));
  assert.equal(checkIdentityOf('npm test || true'), 'npm test || true');
  assert.equal(checkEvidenceOf([{ command: 'npm run lint | tail -3', failed: true }, { command: 'npm test | tail -3', failed: false }]).fail_then_pass, false);
});

test('check matching preserves whitespace and operators inside quoted arguments', () => {
  assert.equal(checkIdentityOf('node  --test "case  spacing.cjs" 2>&1 | tail -9'), 'node --test "case  spacing.cjs"');
  assert.equal(checkIdentityOf('pytest "case | tail.py" > "test log.txt"'), 'pytest "case | tail.py"');
  for (const runner of ['node --test', 'pytest']) {
    const checks = [
      { command: runner + ' "case  spacing.js"', failed: true },
      { command: runner + ' "case spacing.js"', failed: false },
    ];
    assert.equal(checkEvidenceOf(checks).fail_then_pass, false);
  }
  assert.equal(checkEvidenceOf([
    { command: 'pytest "tests/case spacing.py::test_one"', failed: true },
    { command: 'pytest "tests/case spacing.py"', failed: false },
  ]).fail_then_pass, true);
});

test('a check inside a shell -c argument is matched without its output pipes', () => {
  const recovered = (failing, passing) => checkEvidenceOf([{ command: failing, failed: true }, { command: passing, failed: false }]).fail_then_pass;
  for (const shell of ['bash -lc', 'sh -c', '/bin/zsh -l -c', 'docker exec app bash -c']) {
    assert.equal(recovered(`${shell} 'npm test 2>&1 | tail -20'`, `${shell} 'npm test 2>&1 | tail -5'`), true, shell);
    assert.equal(recovered(`${shell} "cd /p && npm test | tail -20"`, `${shell} "cd /p && npm test" 2>&1 | tail -5`), true, shell);
    assert.equal(recovered(`${shell} 'npm test | tail -20'`, `${shell} 'npm run lint | tail -20'`), false, shell);
  }
  assert.equal(recovered("bash -lc 'pytest \"case  a.py\" | tail -3'", "bash -lc 'pytest \"case a.py\" | tail -3'"), false);
});

test('a failed check whose output names a deprecated endpoint, unknown flag, missing export or missing path yields a sanitized stale signal', () => {
  assert.equal(staleSignalOf({ command: 'npm test', failed: false, output: 'error: unknown option --legacy' }), null);
  assert.equal(staleSignalOf({ command: 'npm test', failed: true, output: 'AssertionError: expected 1 to equal 2' }), null);
  assert.equal(staleSignalOf({ command: 'npm test', failed: true, output: "error: unknown option '--legacy-mode'" }), 'unknown_flag');
  assert.equal(staleSignalOf({ command: 'pytest', failed: true, output: 'pytest: error: unrecognized arguments: --old-flag' }), 'unknown_flag');
  assert.equal(staleSignalOf({ command: 'pytest', failed: true, output: 'error: unrecognized option --old-flag' }), 'unknown_flag');
  assert.equal(staleSignalOf({ command: 'npm test', failed: true, output: 'HTTP/1.1 410 Gone' }), 'http_404_410');
  assert.equal(staleSignalOf({ command: 'npm test', failed: true, output: 'Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: Package subpath ./v1 is not defined' }), 'missing_export');
  assert.equal(staleSignalOf({ command: 'npm test', failed: true, output: "ENOENT: no such file or directory, open '/secret/refactored/path.js'" }), 'missing_target_path');
  assert.equal(staleSignalOf({ command: 'npm test', failed: true, stale_signal: 'unknown_flag' }), 'unknown_flag');
  assert.equal(staleSignalOf({ command: 'npm test', failed: true, stale_signal: 'arbitrary_untrusted_text' }), null);
});

test('stale HTTP signals use the actual status of a failed HTTP assertion', () => {
  const signal = (output) => staleSignalOf({ command: 'npm test', failed: true, output });
  assert.equal(signal('AssertionError: expected status code 404 but received 500'), null);
  assert.equal(signal('AssertionError: expected status 410, got status 503'), null);
  assert.equal(signal('AssertionError: expected status 404, got HTTP/1.1 500 Internal Server Error'), null);
  assert.equal(signal('AssertionError: expected status 404 Not Found, received 500 Internal Server Error'), null);
  assert.equal(signal('AssertionError: expected status 410 Gone but got HTTP/2 503'), null);
  assert.equal(signal('AssertionError: expected status code 200 but received 404'), 'http_404_410');
  assert.equal(signal('AssertionError: expected status code 200, got HTTP/2 410'), 'http_404_410');
  assert.equal(signal('HTTP/2 404 Not Found'), 'http_404_410');
  assert.equal(signal('HTTP/1.1 410 Gone'), 'http_404_410');
  assert.equal(signal('expected status code 404 but received 500\nHTTP/1.1 410 Gone'), 'http_404_410');
  assert.equal(signal('expected status code 404 but received 500\nerror: unknown option --legacy'), 'unknown_flag');
});

test('a shell line reduces to the last check it ran, in the directory it last changed to, without output shaping', () => {
  const rows = [
    ['cd /a/b; npx vitest run x | tail -20', 'cd /a/b && npx vitest run x'],
    ['git status && npm test -- --run && echo ok', 'npm test -- --run'],
    ['cd app && npm i && npx vitest run 2>&1 | grep -E "FAIL"', 'cd app && npx vitest run'],
    ['cd a; cd b\nnpm test', 'cd b && npm test'],
    ['python3 - <<EOF\nprint("npm test")\nEOF\nnpm run lint', 'npm run lint'],
    ['echo hi', 'echo hi'],
    ['node --test test/redact.test.js 2>&1 | grep -E "^(ok|not ok);|fail)" ; echo done', 'node --test test/redact.test.js'],
    ['npm test || echo "failed; see log"', 'npm test'],
    ['cd web && ./node_modules/.bin/vitest run src/a.test.ts 2>&1 | tail -30', 'cd web && npx vitest run src/a.test.ts'],
    ['/Users/me/app/.venv/bin/python -m pytest tests/test_api.py -q', 'python -m pytest tests/test_api.py -q'],
    ['.venv/bin/python3 -m pytest -x', 'python -m pytest -x'],
    ['(cd deploy/api && .venv/bin/python -m pytest tests -q 2>&1 | tail -1) && git push -q', 'cd deploy/api && python -m pytest tests -q'],
    ['npm run -s lint | tail -4; (npm test > /tmp/test.log 2>&1; echo "exit $?" >> /tmp/test.log)', 'npm test'],
    ['npm test -- $(git diff --name-only)', 'npm test -- $(git diff --name-only)'],
  ];
  for (const [command, check] of rows) assert.equal(checkCommandOf(command), check, command);
});
