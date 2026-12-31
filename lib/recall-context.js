// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

const CONTINUE = /^(?:(?:continu(?:e|ing)|resum(?:e|ing))(?: (?:with )?(?:the )?(?:(?:unfinished|previous) (?:work|task)|where we left off))?|keep going|继续(?:(?:之前|刚才|未完成)的(?:工作|任务))?)$/u;
const CONTINUE_VI = /^(?:em )?(?:tiếp tục(?: (?:công việc|việc)(?: đang (?:làm|dở))?)?|làm tiếp)(?: đi| nhé)?[.!]?$/u;
const HANDOFF = /\b(?:hand[ -]?off|handover)\b|bàn giao|chuyển giao|交接/u;
const NOTES = /\b(?:notes?|files?|documents?|markdown|md)\b|ghi chú|tài liệu|文档|记录/u;
const RESTARTED = /(?:^|[\s,，])(?:(?:restarted|(?:mới|vừa|đã) (?:khởi động lại|restart))\s+|已重启\s*)([\p{L}\p{N}._-]+?)(?: rồi)?[.!。]?$/u;
const CHANGE_FEATURE = /^(?:deactivate|activate|enable|disable|turn off|turn on) (?:the )?([\w.-]+) (?!after |before |for |in |on |to |via |\w+ly$)([\w-].*)/u;

function terms(text) {
  return new Set(text.match(/[\p{L}\p{M}\p{N}]+(?:[._-][\p{L}\p{M}\p{N}]+)*/gu));
}

// Distinguish a named target from a generic proxy procedure, regardless of casing.
function proxyTarget(text) {
  const match = /(?:^|\s)(?:(?:restart|khởi động lại)\s+|重启\s*)(?:(?:the|luôn)\s+)?(?:([\w.-]+)\s+)?proxy\b/u.exec(text);
  if (!match) return null;
  const target = match[1] ?? '';
  return /^(?:https?|socks|reverse|forward|local|remote|system|server)$/u.test(target) ? '' : target;
}

export function forCurrentTurn(assets, text, context, nameOf) {
  if (context?.trigger !== 'turn_start') return assets;
  const prompt = text.normalize('NFC').trim().toLowerCase();
  const body = requestBody(prompt);
  const resume = CONTINUE.test(body) || CONTINUE_VI.test(body);
  const host = RESTARTED.exec(prompt)?.[1];
  const proxy = proxyTarget(body);
  if (!resume && !host && proxy === null) return assets;
  // The task and title may be stale. An assistant suggestion is not a user request.
  const previous = lastUserText(context);
  const prior = typeof previous === 'string' ? previous.normalize('NFC').toLowerCase() : '';
  const named = terms(prompt + ' ' + prior);
  // Only an additive conjunction introduces another target. An incidental mention can be an exclusion.
  const targets = new Set([proxy]);
  if (proxy) {
    for (const match of body.matchAll(/(?:\s(?:and|và)\s+|[和与及、]\s*)(?:the )?([\w.-]+)\s+proxy\b/gu)) {
      targets.add(match[1]);
    }
  }
  return assets.filter((asset) => {
    if (localOrTrial(asset)) return true;
    const name = nameOf(asset);
    if (typeof name !== 'string') return true;
    const title = name.normalize('NFC').toLowerCase();
    if (resume) return !HANDOFF.test(title) || !NOTES.test(title) || HANDOFF.test(prior);
    if (proxy !== null) {
      const target = proxyTarget(title);
      if (!target) return true;
      if (proxy) return targets.has(target);
      // Without a product name, only a distinct service identifier conflicts with the requested pair.
      return !/[._-]/u.test(target) || !/\bmcp\b/u.test(prompt) || named.has(target) || /\bmcp\b/u.test(title);
    }
    const change = CHANGE_FEATURE.exec(title);
    if (!change || change[1] !== host) return true;
    if ([...terms(change[2])].some((word) => named.has(word))) return true;
    // The feature name itself can be translated in a prior request to change this host.
    return terms(prior).has(host) && /(?:^|\s)(?:enable|disable|activate|deactivate|turn on|turn off|tắt|bật)\s|开启|关闭/u.test(prior);
  });
}

// Remove courtesy markers only for intent checks. Retrieval still receives the original prompt.
export function requestBody(prompt) {
  return prompt.replace(/\s+/gu, ' ')
    .replace(/[.!?。！？]+$/u, '').trimEnd()
    .replace(/^(?:can|could|would|will) you[ ,]+(?:mind )?/u, '')
    .replace(/^(?:please|kindly)[ ,]+/u, '')
    .replace(/,? (?:please|kindly)$/u, '')
    .replace(/^(?:能否|可以|能不能)?(?:(?:请|麻烦)(?:你|您)?)?(?:帮我)?[ ，,]*/u, '')
    .replace(/[，,]? ?谢谢$/u, '').replace(/[吗吧]$/u, '').trimEnd();
}

export function lastUserText(context) {
  return Array.isArray(context?.recent_turns)
    ? context.recent_turns.findLast((item) => item?.role === 'user')?.text : null;
}

export function localOrTrial(asset) {
  return asset.recall?.source === 'local' || asset.recall?.trial === true;
}

export function positiveEvidence(value) {
  return typeof value === 'string' && !/^\s*(?:\d+\.\s*)?(?:Do not use when\b|不适用于|禁止使用)/iu.test(value);
}
