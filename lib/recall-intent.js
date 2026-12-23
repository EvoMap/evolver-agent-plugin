// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

// Match instructions at clause boundaries, not global negative keywords.
const EN = /^(?:(?:please|and|but|you|make sure) )*(?:do not|don['’]t|must not|never|instead of|rather than|(?:there is )?no need to) (?!only\b|just\b|forget\b|skip\b|fail\b|hesitate\b|know\b|see\b|understand\b)/iu;
const VI = /^(?:(?:xin|vui lòng|hãy|và|nhưng) )*(?:(?:(?:em|anh|chị|bạn) )?(?:đừng|chớ)|tuyệt đối không|không được|không cần|thay vì|chứ không phải) (?!quên |chỉ )/iu;
const ZH = /^(?:但是|但|请|也)*(?:不要|禁止|别(?!名|人|的|处)|切?勿|而不是|不必|与其)(?!忘|只)/u;
const CLAUSE = /[\n\r,;。!?]|\.(?= |$)| (?=but |nhưng |rather than |instead of |and (?:do not|don['’]t) )|(?=但请?(?:不要|禁止|别|勿))/iu;

// Standalone "không ..." often reports a problem. Require a second directive
// and preserve inability reports and requests for help.
const BARE_VI = /^không (?!thể |có |chỉ |biết |hiểu |thấy |tìm thấy |.* được(?: |$))/iu;

// "Do not use X to do Y" rules out the means, not the goal.
function splitAction(body) {
  if (/^use /iu.test(body)) return body.split(/ (?:to|when|while) /iu);
  if (/^(?:dùng|sử dụng) /iu.test(body)) return body.split(/ (?:để|khi) /iu);
  if (/^(?:使用|用)/u.test(body)) return body.split('来');
  return body.split(/ (?:when|while|khi|trong khi) /iu);
}

function splitInstructions(text) {
  const requested = [], excluded = [];
  const parts = text.normalize('NFKC').replace(/[^\S\n\r]+/gu, ' ').split(CLAUSE);
  const contrast = parts.filter(part => part.trim()).length > 1 && !/(?:^|\s)giúp(?:\s|$)/iu.test(text);
  for (const part of parts) {
    const clause = part.trim();
    const command = EN.exec(clause) ?? VI.exec(clause) ?? ZH.exec(clause) ?? (contrast && BARE_VI.exec(clause));
    if (!command) {
      requested.push(clause);
      continue;
    }
    const [action, ...rest] = splitAction(clause.slice(command[0].length));
    if (action) excluded.push(action);
    requested.push(...rest);
  }
  return { requested: requested.join(' '), excluded };
}

function normalized(text) {
  return text.toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Match whole phrases, not arbitrary substrings ("sign in" inside "assign input").
function contains(text, action) {
  return /\p{Script=Han}/u.test(action) ? text.includes(action) : (' ' + text + ' ').includes(' ' + action + ' ');
}

export function recallIntent(text) {
  const { requested, excluded } = splitInstructions(text);
  if (!excluded.length) return null;
  const positive = normalized(requested);
  const actions = excluded.map(normalized).filter(action => action && !contains(positive, action));
  const phrases = actions.filter(action => action.includes(' ') || /\p{Script=Han}{2}/u.test(action));
  return {
    requested,
    allows(asset) {
      const matches = new Set();
      let supported = false;
      for (const source of [asset, asset?.payload, asset?.gene, asset?.a2a?.context_projection]) {
        if (!source) continue;
        const fields = [source.summary, source.nl_summary, source.short_title, source.title, source.description, source.strategy];
        for (const value of fields.flat()) {
          if (typeof value !== 'string') continue;
          const evidence = normalized(splitInstructions(value).requested);
          if (/^(?:avoid |tránh |避免)/u.test(evidence)) continue;
          if (phrases.some(action => contains(evidence, action))) return false;
        }
        const signals = source.signals_match ?? source.trigger;
        if (!Array.isArray(signals)) continue;
        for (const value of signals) {
          if (typeof value !== 'string') continue;
          const signal = normalized(value);
          if (!signal) continue;
          if (contains(positive, signal)) supported = true;
          else if (actions.some(action => contains(action, signal))) matches.add(signal);
        }
      }
      // A shared term alone cannot rule out an applicable method.
      return supported || matches.size < 2;
    },
  };
}
