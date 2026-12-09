// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

// Evolver's settings (~/.evolver/settings.json, which the Proxy rewrites keeping every other key) may name, per agent
// and in order, the models a distillation asks before the session's own, each in the shape that agent's session model
// is recorded in:
//   { "distill": { "models": { "<agent>": ["<model>", "<fallback>"], "<other agent>": [{ "model": "<model>" }] } } }

export const MAX_DISTILL_MODELS = 8;
const NAME_MAX_CHARS = 200;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isName = (value) => typeof value === 'string' && value.trim() !== '' && value.length <= NAME_MAX_CHARS && !/[\0-\x1f\x7f]/.test(value);
const isNamedObject = (value) => isObject(value) && Object.keys(value).length > 0 && Object.keys(value).length <= MAX_DISTILL_MODELS && Object.values(value).every(isName);
const isModel = (value) => isName(value) || isNamedObject(value);
const shapeOf = (model) => (isObject(model) ? Object.keys(model).sort().join(',') : typeof model);
const identityOf = (model) => JSON.stringify(isObject(model) ? Object.keys(model).sort().map((key) => [key, model[key]]) : model);

/**
 * The models `settings` names for `agent`'s distillation, `{ models }`; `{ error }` when what it names is not a list of
 * 1 to MAX_DISTILL_MODELS models; null when it names none for `agent`.
 */
export function distillModelsIn(settings, agent) {
  if (settings?.distill === undefined) return null;
  if (!isObject(settings.distill)) return { error: 'distill must be an object holding models' };
  const listed = settings.distill.models;
  if (listed === undefined) return null;
  if (!isObject(listed)) return { error: 'distill.models must map agent names to model lists' };
  if (!Object.hasOwn(listed, agent)) return null;
  const models = listed[agent];
  const isList = Array.isArray(models) && models.length > 0 && models.length <= MAX_DISTILL_MODELS && models.every(isModel);
  return isList ? { models } : { error: `distill.models.${agent} must list 1 to ${MAX_DISTILL_MODELS} models, each a name or an object of names` };
}

/**
 * The models a distillation asks, in order: the `configured` ones (`distillModelsIn`'s answer), then `sessionModel`,
 * each once; `{ error }` when the configuration is wrong or one of its models is not in the session model's shape, which
 * its agent would misread.
 */
export function distillModelsOf(configured, sessionModel) {
  if (configured?.error) return { error: configured.error };
  const named = configured?.models ?? [];
  const misshapen = sessionModel ? named.findIndex((model) => shapeOf(model) !== shapeOf(sessionModel)) : -1;
  if (misshapen >= 0) return { error: `distill.models entry ${misshapen + 1} is not in this agent's model shape (${shapeOf(sessionModel)})` };
  const all = [...named, ...(sessionModel ? [sessionModel] : [])];
  const keys = all.map(identityOf);
  return { models: all.filter((_, index) => keys.indexOf(keys[index]) === index) };
}
