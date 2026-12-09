import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { headlessZCode, runtimeDirs } from '../../../hosts/zcode/model.js';
import profile from '../../../hosts/zcode/profile.js';
import { executableOf } from '../../../lib/runtime/process/which.js';

const selection = {
  providerId: 'fixture-responses',
  modelId: 'fixture-model',
  options: { reasoningLevel: 'high' },
};
const modelRule = {
  providerId: 'fixture-responses',
  modelId: 'fixture-model',
  config: {
    enabled: true,
    properties: { contextWindow: 500_000 },
    optionSpecs: { maxOutputTokens: { max: 500_000 } },
  },
};

function config() {
  return { schemaVersion: 1, config: {
    providerOrder: ['other-provider', 'fixture-responses'],
    providerConfigRules: { providerRules: [
      { providerId: 'other-provider', config: { access: { apiKey: 'other-fixture-key' } } },
      { providerId: 'fixture-responses', providerName: 'Fixture', config: {
        group: 'standard-personal',
        access: { type: 'api-key', apiKey: 'selected-fixture-key' },
        api: { type: 'openai-responses', baseUrl: 'https://fixture.example/v1' },
        personalModelIds: ['fixture-model', 'other-model'],
        modelOrder: ['other-model', 'fixture-model'],
      } },
    ] },
    modelConfigRules: {
      providerModelRules: [structuredClone(modelRule), { ...structuredClone(modelRule), modelId: 'other-model' }],
      manualProviderModelRules: [],
    },
  } };
}

const builtin = JSON.stringify({ schemaVersion: 1, config: {
  providerConfigRules: { providerRules: [{ providerId: 'builtin-provider' }] },
  modelConfigRules: { modelRules: [], modelApiRules: [] },
} });
const prepare = (source) => headlessZCode.configFile.prepare([JSON.stringify(source), builtin], { selection });

test('ZCode keeps the native session database when its provider data root changes', () => {
  const home = join(tmpdir(), 'evolver-zcode-native-home');
  const selected = join(tmpdir(), 'evolver-zcode-selected-home');
  const env = { HOME: home, USERPROFILE: home, ZCODE_DATA_BASE_DIR: ` ${selected} ` };
  assert.equal(profile.turnEnd.statusRecord.file(env), join(home, '.zcode', 'cli', 'db', 'db.sqlite'));
  assert.equal(profile.modelRecord.file(env), join(home, '.zcode', 'cli', 'db', 'db.sqlite'));
  assert.equal(headlessZCode.configFile.source(env)[0], join(selected, '.zcode', 'v2', 'provider_config.json'));
  assert.equal(profile.stateDir(env), join(selected, '.zcode', 'cli', 'evolver-plugin'));
});

test('ZCode rejects a relative provider source from a blank data root and preserves explicit file overrides', () => {
  const home = join(tmpdir(), 'evolver-zcode-native-home');
  for (const base of [undefined, '', '   ']) {
    const env = { HOME: home, USERPROFILE: home, ZCODE_DATA_BASE_DIR: base };
    assert.equal(profile.turnEnd.statusRecord.file(env), join(home, '.zcode', 'cli', 'db', 'db.sqlite'));
    assert.equal(headlessZCode.configFile.source(env)[0], base === undefined ? join(home, '.zcode', 'v2', 'provider_config.json') : null);
    const database = join(home, 'custom.sqlite');
    const provider = join(home, 'provider.json');
    const override = { ...env, ZCODE_SESSION_DB_PATH: ` ${database} `, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: ` ${provider} ` };
    assert.equal(profile.turnEnd.statusRecord.file(override), database);
    assert.equal(profile.modelRecord.file(override), database);
    assert.equal(headlessZCode.configFile.source(override)[0], provider);
    assert.equal(profile.turnEnd.statusRecord.file({ ...env, ZCODE_SESSION_DB: database }), database);
  }
});

test('ZCode isolates a personal Responses route with only the selected provider and model rule', () => {
  const { content, files } = prepare(config());
  const isolated = JSON.parse(content).config;
  assert.deepEqual(isolated.defaultModelSelection, selection);
  assert.deepEqual(isolated.providerConfigRules.providerRules, [{
    providerId: 'fixture-responses', providerName: 'Fixture', config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey: 'selected-fixture-key' },
      api: { type: 'openai-responses', baseUrl: 'https://fixture.example/v1' },
      personalModelIds: ['fixture-model'],
    },
  }]);
  assert.deepEqual(isolated.modelConfigRules.providerModelRules, [modelRule]);
  assert.deepEqual(JSON.parse(files['builtin-providers.json']).config.providerConfigRules.providerRules, []);
  assert.doesNotMatch(content, /other-provider|other-model|other-fixture-key/);
});

test('ZCode rejects model overrides that could change the selected Responses route', () => {
  const unsupported = { code: 'MODEL_UNAVAILABLE', reason: 'auth_unsupported' };
  const cases = [
    ['selected model route override', (source) => {
      source.modelConfigRules.providerModelRules[0].config.properties.api = { baseUrl: 'https://other.example/v1' };
    }],
    ['selected provider header override', (source) => {
      source.providerConfigRules.providerRules[1].config.api.headers = { Authorization: 'other-fixture-key' };
    }],
    ['duplicate selected model rule', (source) => {
      source.modelConfigRules.providerModelRules.push(modelRule);
    }],
    ['manual model rule', (source) => {
      source.modelConfigRules.manualProviderModelRules.push(modelRule);
    }],
  ];
  for (const [name, edit] of cases) {
    const document = config();
    edit(document.config);
    assert.throws(() => prepare(document), unsupported, name);
  }
});

test('ZCode isolates a personal Anthropic Messages route as it does an OpenAI one', () => {
  const document = config();
  document.config.providerConfigRules.providerRules[1].config.api = { type: 'anthropic-messages', baseUrl: 'https://api.fixture.example' };
  const { content, files } = prepare(document);
  const isolated = JSON.parse(content).config;
  assert.deepEqual(isolated.providerConfigRules.providerRules[0].config.api, { type: 'anthropic-messages', baseUrl: 'https://api.fixture.example' });
  assert.deepEqual(JSON.parse(files['builtin-providers.json']).config.providerConfigRules, { templateRules: [], providerRules: [] });
});

test('ZCode names an unsupported protocol or an unoffered model on a personal route', () => {
  const cases = [
    ['a protocol outside the supported ones', (source) => {
      source.providerConfigRules.providerRules[1].config.api.type = 'gemini-generate-content';
    }, selection, 'protocol_unsupported'],
    ['a model the provider does not offer', null, { ...selection, modelId: 'unknown-model' }, 'model_unsupported'],
  ];
  for (const [name, edit, chosen, reason] of cases) {
    const document = config();
    edit?.(document.config);
    assert.throws(() => headlessZCode.configFile.prepare([JSON.stringify(document), builtin], { selection: chosen }), { code: 'MODEL_UNAVAILABLE', reason }, name);
  }
});

const templatedSelection = { providerId: 'fixture-anthropic', modelId: 'fixture-pro', options: { reasoningLevel: 'high' } };
// ZCode keeps the provider templates and the rules of their models in its builtin configuration.
const template = {
  templateId: 'fixture-template', templateNameMap: { 'en-US': 'Fixture' }, config: {
    logo: { type: 'builtin', key: 'fixture' },
    access: { type: 'api-key', apiKeyManagementUrl: 'https://fixture.example/keys' },
    api: { type: 'anthropic-messages', baseUrl: 'https://api.fixture.example' },
    builtinModelIds: ['fixture-flash', 'fixture-pro'],
  },
};
function builtinWithTemplates() {
  return { schemaVersion: 1, config: {
    providerConfigRules: {
      templateRules: [structuredClone(template), { ...structuredClone(template), templateId: 'other-template' }],
      providerRules: [{ providerId: 'builtin-provider' }],
    },
    modelConfigRules: { modelRules: [], modelApiRules: [],
      templateModelRules: [{ templateId: 'fixture-template', modelId: 'fixture-pro', config: { enabled: true } },
        { templateId: 'other-template', modelId: 'fixture-pro', config: { enabled: true } }] },
  } };
}
// A provider built on a template names it and adds its key: the API and the models come from the template.
function templatedConfig() {
  return { schemaVersion: 1, config: {
    providerConfigRules: { providerRules: [
      { providerId: 'other-provider', config: { access: { apiKey: 'other-fixture-key' } } },
      { providerId: 'fixture-anthropic', providerName: 'Fixture', templateId: 'fixture-template', config: {
        access: { apiKey: 'selected-fixture-key' }, personalModelIds: [],
      } },
    ] },
    modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
  } };
}
const prepareTemplated = (source, builtinConfig = builtinWithTemplates(), chosen = templatedSelection) =>
  headlessZCode.configFile.prepare([JSON.stringify(source), JSON.stringify(builtinConfig)], { selection: chosen });

test('ZCode isolates a route built on a provider template together with that template alone', () => {
  const { content, files } = prepareTemplated(templatedConfig());
  const isolated = JSON.parse(content).config;
  assert.deepEqual(isolated.defaultModelSelection, templatedSelection);
  assert.deepEqual(isolated.providerConfigRules.providerRules, [{
    providerId: 'fixture-anthropic', providerName: 'Fixture', templateId: 'fixture-template', config: {
      access: { apiKey: 'selected-fixture-key' }, personalModelIds: ['fixture-pro'],
    },
  }]);
  const isolatedBuiltin = JSON.parse(files['builtin-providers.json']).config;
  assert.deepEqual(isolatedBuiltin.providerConfigRules, { templateRules: [template], providerRules: [] });
  assert.deepEqual(isolatedBuiltin.modelConfigRules, builtinWithTemplates().config.modelConfigRules);
  assert.doesNotMatch(content, /other-provider|other-fixture-key/);
  assert.doesNotMatch(files['builtin-providers.json'], /fixture-key/);
});

test('ZCode keeps a personal model added beside the provider template', () => {
  const source = templatedConfig();
  source.config.providerConfigRules.providerRules[1].config.personalModelIds = ['personal-model'];
  const { content, files } = prepareTemplated(source, builtinWithTemplates(), { ...templatedSelection, modelId: 'personal-model' });
  const [rule] = JSON.parse(content).config.providerConfigRules.providerRules;
  assert.deepEqual([rule.templateId, rule.config.personalModelIds], ['fixture-template', ['personal-model']]);
  assert.deepEqual(JSON.parse(files['builtin-providers.json']).config.providerConfigRules.templateRules, [template]);
});

test('ZCode names why a route built on a provider template is unavailable', () => {
  const own = (source) => source.config.providerConfigRules.providerRules[1];
  const selected = (builtinConfig) => builtinConfig.config.providerConfigRules.templateRules[0];
  const cases = [
    ['a template missing from the builtin configuration', (source) => { own(source).templateId = 'missing-template'; }, templatedSelection, 'template_unsupported'],
    ['a template the builtin configuration lists twice', (source, builtinConfig) => {
      builtinConfig.config.providerConfigRules.templateRules.push(structuredClone(template));
    }, templatedSelection, 'template_unsupported'],
    ['a template with more than its access, API and models', (source, builtinConfig) => {
      selected(builtinConfig).config.api.headers = { 'X-Fixture': '1' };
    }, templatedSelection, 'template_unsupported'],
    ['a personal endpoint beside a template', (source) => {
      own(source).config.api = { type: 'openai-chat-completions', baseUrl: 'https://other.example/v1' };
    }, templatedSelection, 'auth_unsupported'],
    ['a template whose access is OAuth, not an API key', (source, builtinConfig) => {
      selected(builtinConfig).config.access = { type: 'oauth' };
    }, templatedSelection, 'auth_unsupported'],
    ['a protocol outside the supported ones', (source, builtinConfig) => {
      selected(builtinConfig).config.api.type = 'gemini-generate-content';
    }, templatedSelection, 'protocol_unsupported'],
    ['a model the provider does not offer', null, { ...templatedSelection, modelId: 'unknown-model' }, 'model_unsupported'],
    ['no key', (source) => { own(source).config.access = {}; }, templatedSelection, 'credential_missing'],
    ['an endpoint that is neither HTTPS nor loopback', (source, builtinConfig) => {
      selected(builtinConfig).config.api.baseUrl = 'http://api.fixture.example';
    }, templatedSelection, 'route_unresolved'],
  ];
  for (const [name, edit, chosen, reason] of cases) {
    const source = templatedConfig();
    const builtinConfig = builtinWithTemplates();
    edit?.(source, builtinConfig);
    assert.throws(() => prepareTemplated(source, builtinConfig, chosen), { code: 'MODEL_UNAVAILABLE', reason }, name);
  }
});

test('standalone ZCode requires an explicit regular CLI bundle', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'evolver-zcode-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'zcode.cjs');
  const command = headlessZCode.command;
  const resolve = (env) => executableOf({ ...command, dirs: command.dirs(env) }, { env });
  assert.equal(resolve({ ZCODE_CLI_PATH: 'zcode.cjs' }), null);
  assert.equal(resolve({ ZCODE_CLI_PATH: file }), null);
  mkdirSync(file);
  assert.equal(resolve({ ZCODE_CLI_PATH: file }), null);
  rmdirSync(file);
  writeFileSync(file, '');
  const onWindows = { PATH: dir, LOCALAPPDATA: dir };
  assert.equal(executableOf({ ...command, dirs: runtimeDirs(onWindows, 'win32') }, { env: onWindows }), null);
  assert.deepEqual(resolve({ ZCODE_CLI_PATH: file }), { file, viaNode: true });
});

test('Desktop runtime lookup follows each platform\'s install location unless a CLI path is explicit', () => {
  const mac = join('ZCode.app', 'Contents', 'Resources', 'glm');
  assert.deepEqual(runtimeDirs({ HOME: '/Users/dev', LOCALAPPDATA: '/ignored' }, 'darwin'),
    [join('/Users/dev', 'Applications', mac), join('/Applications', mac)]);
  assert.deepEqual(runtimeDirs({ LOCALAPPDATA: '/local' }, 'win32'), [join('/local', 'Programs', 'ZCode', 'resources', 'glm')]);
  assert.deepEqual(runtimeDirs({ HOME: '/home/dev' }, 'linux'), []);
  const cli = join('/opt', 'zcode', 'zcode.cjs');
  assert.deepEqual(runtimeDirs({ HOME: '/Users/dev', ZCODE_CLI_PATH: cli }, 'darwin'), [join('/opt', 'zcode')]);
});

test('the prompt recall waits as long as the ZCode prompt hook may run', () => {
  const hooks = JSON.parse(readFileSync(new URL('../../../hosts/zcode/dist/hooks/hooks.json', import.meta.url), 'utf8')).hooks;
  assert.equal(hooks.UserPromptSubmit[0].hooks[0].timeoutMs, profile.budgets.prompt);
});
