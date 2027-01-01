import { METHOD_ANSWER, firstPromptLineOf, methodAnswerTo } from '../../app/work-turns.js';

export function nativeModel() {
  const model = {
    id: 'fixture-model', provider: 'fixture', api: 'openai-completions',
    baseUrl: 'https://fixture.example/v1', maxTokens: 512, reasoning: true,
  };
  const auth = { ok: true, apiKey: 'private-fixture-key', headers: { 'X-Account': 'private-account' } };
  const calls = [];
  const reply = {
    role: 'assistant', provider: model.provider, model: model.id, api: model.api, stopReason: 'stop',
    content: [{ type: 'text', text: METHOD_ANSWER }], usage: { input: 12, output: 3 },
  };
  const provider = {
    id: model.provider,
    streamSimple(model, context, options) {
      calls.push({ model, context, options });
      const prompt = context.messages[0].content[0].text;
      return { result: async () => firstPromptLineOf(prompt) ? { ...reply, content: [{ type: 'text', text: methodAnswerTo(prompt) }] } : reply };
    },
  };
  const ctx = {
    model, thinkingLevel: 'high',
    modelRegistry: {
      getProvider: (id) => id === provider.id ? provider : undefined,
      getApiKeyAndHeaders: async () => auth,
      streamSimple() { throw new Error('The registry must not resolve a second set of credentials'); },
    },
  };
  return { ctx, auth, provider, calls, reply, get variant() { return ctx.thinkingLevel; } };
}
