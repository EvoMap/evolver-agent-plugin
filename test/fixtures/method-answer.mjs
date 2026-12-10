// What the fake models answer a distillation prompt: one key method whose capsule cites the record's first prompt line
// and, where the record ran one, its last check, so the plugin sends it with the check as the validation.

export const METHOD = Object.freeze({
  gene: Object.freeze({
    title: 'Stop a Redis client from failing tests when its connection drops',
    signals: ['MaxRetriesPerRequestError in test output', 'Tests fail only under load', 'Redis connection resets during the suite'],
    summary: 'The client gives up after a fixed number of retries per request, so a dropped connection fails the test instead of waiting for the reconnect.',
    strategy: [
      'Rerun the failing suite and read the first client error it prints.',
      'Check the client retry options against the error the suite printed.',
      'Set the per-request retry limit to unlimited (`maxRetriesPerRequest: null` in ioredis) and rerun the suite.',
    ],
    validation: 'Rerun the suite under the same load and confirm no retry error is printed.',
    avoid: ['Raising the test timeout, which hides the dropped connection instead of surviving it.'],
  }),
  capsule: Object.freeze({ case: 'The Redis client dropped its connection under load and the tests failed; the retry limit was lifted.', commands: [], check: null, refs: ['R1'] }),
});

export const METHOD_TITLE = METHOD.gene.title;

export const firstPromptLineOf = (prompt) => /^R\d+ prompt: (.+)$/m.exec(String(prompt))?.[1] ?? '';

function lastCheckOf(prompt) {
  const checks = [...String(prompt).matchAll(/^(R\d+) check \([^)]*\): (.+)$/gm)];
  const [, ref, cmd] = checks.at(-1) ?? [];
  return cmd ? { cmd, ref } : null;
}

/** The method as the fake models write it for `prompt`. */
export function methodFor(prompt) {
  const check = lastCheckOf(prompt);
  const capsule = { ...METHOD.capsule, case: `${METHOD.capsule.case} Asked: ${firstPromptLineOf(prompt)}`.slice(0, 600), commands: check ? [check] : [], check };
  return { gene: METHOD.gene, capsule };
}

export const methodAnswerTo = (prompt) => JSON.stringify({ methods: [methodFor(prompt)] });

/** The answer of a fake that does not read its prompt: a method that cites no command. */
export const METHOD_ANSWER = JSON.stringify({ methods: [METHOD] });
