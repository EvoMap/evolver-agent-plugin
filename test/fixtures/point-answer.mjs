// What the fake models answer a distillation prompt: one project-bound point that quotes the record's first prompt
// line, so the plugin sends it without a screen and a fake answers one prompt only.

export const POINT = Object.freeze({
  scope: 'project_bound',
  bound_identifiers: ['lib/redis.js'],
  surface: 'ioredis',
  trigger: 'Tests fail with MaxRetriesPerRequestError once the Redis connection drops under load',
  insight: 'The client gives up after a fixed number of retries per request, so a dropped connection fails the test instead of waiting for the reconnect.',
  action: ['Set `maxRetriesPerRequest: null` in the client options and run `npm test` again.'],
  applies_when: 'A test suite talks to a Redis client that drops its connection under load.',
  not_when: 'The Redis URL or credentials are wrong rather than the connection dropping.',
});

export const POINT_TITLE = `${POINT.surface}: ${POINT.trigger}`.slice(0, 79) + '…';

export const firstPromptLineOf = (prompt) => /^R\d+ prompt: (.+)$/m.exec(String(prompt))?.[1] ?? '';

/** The point as the fake models write it for `prompt`. */
export const pointFor = (prompt) => ({ ...POINT, evidence: [firstPromptLineOf(prompt)] });

export const pointAnswerTo = (prompt) => JSON.stringify({ insights: [pointFor(prompt)] });

/** The answer of a fake that does not read its prompt: every host fixture's session starts by asking to fix the flaky redis. */
export const POINT_ANSWER = JSON.stringify({ insights: [{ ...POINT, evidence: ['fix the flaky redis'] }] });
