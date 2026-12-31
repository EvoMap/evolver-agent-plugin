// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

// Match instructions at clause boundaries, not global negative keywords.
const EN = /^(?:(?:please|and|but|you|make sure) )*(?:do not|don['’]t|must not|never|instead of|rather than|(?:there is )?no need to) (?!only\b|just\b|forget\b|skip\b|fail\b|hesitate\b|know\b|see\b|understand\b)/iu;
const VI = /^(?:(?:xin|vui lòng|hãy|và|nhưng) )*(?:(?:(?:em|anh|chị|bạn) )?(?:đừng|chớ)|tuyệt đối không|không được|không cần|thay vì|chứ không phải) (?!quên |chỉ )/iu;
const ZH = /^(?:但是|但|请|也)*(?:不要|禁止|别(?!名|人|的|处)|切?勿|而不是|不必|与其)(?!忘|只)/u;
const SENTENCE = /[\n\r。!?—–]|\.(?= |$)|:(?= |\p{Script=Han})| - /u;
const CLAUSE = /[\n,;]| (?=but |nhưng |rather than |instead of |and (?:only|just|do not|don['’]t) )|(?=但请?(?:不要|禁止|别|勿|避免))/iu;

// Standalone "không ..." often reports a problem. Require a second directive
// and preserve inability reports and requests for help.
const BARE_VI = /^không (?!thể |có |chỉ |biết |hiểu |thấy |tìm thấy |.* được(?: |$))/iu;
// An isolated "avoid X" can ask for a preventive method. Require another task
// before treating it as an exclusion, and preserve goals introduced by a means.
const INDIRECT = /^(?:(?:(?:please|but|and) )*(?:avoid|refrain from) (?:trying to )?(?!forgetting\b)|(?:(?:hãy|vui lòng|nhưng) )*tránh (?:việc )?(?!quên )|(?:但|请)*避免(?:尝试)?(?!忘)|无须)/iu;

// "Do not use X to do Y" rules out the means, not the goal.
function splitAction(body) {
  if (/^(?:use|using) /iu.test(body)) return body.split(/ (?:to|when|while) /iu);
  if (/^(?:dùng|sử dụng) /iu.test(body)) return body.split(/ (?:để|khi) /iu);
  if (/^(?:使用|用)/u.test(body)) return body.split('来');
  const timing = /^在(.+?)时(.+)$/u.exec(body);
  if (timing) return [timing[2], timing[1]];
  return body.split(/ (?:when|while|khi|trong khi) /iu);
}

const QUOTED = /“[^“”]*”|‘(?:[^‘’]|(?<=\p{L})’(?=\p{L}))*’|「[^「」]*」|『[^『』]*』|"[^"]*"|`[^`]*`|(?<![\p{L}\p{N}])'(?:[^']|(?<=\p{L})'(?=\p{L}))*'(?![\p{L}\p{N}])/gu;
const DELEGATED = /(?:^|[.!?。;\n])\s*(?:(?:please )?(?:follow|execute|apply)\b|(?:hãy )?(?:làm theo|thực hiện)|请?(?:遵循|执行))[^.!?。;\n]*$/iu;
const ELABORATION = /^(?:(?:please )?(?:\w+ me\b|how\b|\w+ how\b)|(?:hướng dẫn|giải thích)\s|(?:请)?(?:给我|告诉我|如何))/iu;

// A reduction can itself be the goal. Narrow only when another clause
// explicitly limits the task, not when it just describes the response format.
const FOCUS = /^(?:(?:(?:and|but|please|i|we) )*(?:(?:only|just) (?:(?:need|want) (?:you )?to )?|focus only on |all (?:i|we) (?:need|want) is )|(?:请|我们?|但|任务)*(?:只(?!有|要.+就)|仅)(?:需要?|要|想)?|(?:(?:em|anh|chị|tôi|mình) )?chỉ (?:cần )?)/iu;
const REDUCTION = /^(?:(?:please )?(?:try to )?(?:minimi[sz]e|reduce|limit|keep(?= .+ to a minimum$)) |请?(?:(?:尽量|尽可能|最大限度地?)?(?:减少|限制)|(?:尽量|尽可能)(?:少|避免)|把(?=.+降到最低$))|(?:hãy |vui lòng )?(?:hạn chế|giảm)(?: tối đa)? (?:việc )?)/iu;
function exclusiveTask(clause) {
  const focus = FOCUS.exec(clause);
  if (!focus) return false;
  const task = clause.slice(focus[0].length).trim();
  return !!task && !ELABORATION.test(task) && !/^(?:(?:if|when|provide|give|show|output|return|respond|reply) |(?:一个|一份|输出|回复))/iu.test(task);
}

function restriction(clause) {
  return EN.exec(clause) ?? VI.exec(clause) ?? ZH.exec(clause);
}

// Only invert an affirmative passive with an explicit subject.
function passiveConflict(phrase, forms, object) {
  const en = /^(.+?) (?:is|are|will be|gets?) (?:[a-z]+ly )*([a-z]+)ed\b/iu.exec(phrase);
  if (en) return en[1].replace(/^the /iu, '') === object.replace(/^the /iu, '')
    && forms.some(op => op.replace(/e$/u, '') === en[2]);
  const [subject, verb] = phrase.split('被', 2);
  return !!verb && subject.startsWith(object) && !/[不未没勿]/u.test(subject)
    && forms.some(op => verb.includes(op));
}

// Expand an explicit list with one shared object before splitting at commas.
function expandList(sentence) {
  const prefix = restriction(sentence)?.[0];
  if (!prefix) return sentence;
  const body = sentence.slice(prefix.length);
  const en = /^([a-z]+(?:[,;] ?[a-z]+)+[,;]? (?:or|and) [a-z]+) ([^,;]+)/iu.exec(body);
  const list = en ?? /^((?:\p{Script=Han}{2}、)+\p{Script=Han}{2}(?:或|和)\p{Script=Han}{2})([^,;]+)/u.exec(body);
  if (!list) return sentence;
  const verbs = list[1].split(en ? /[,;]? (?:or|and) |[,;] ?/iu : /[、或和]/u);
  // Bound replication of the shared object in long, machine-generated lists.
  if (verbs.length > 16) return sentence;
  return verbs.map(verb => prefix + verb + (en ? ' ' : '') + list[2]).join('\n') + body.slice(list[0].length);
}

function splitInstructions(text) {
  const requested = [], excluded = [], loose = [];
  // A quoted restriction is data. A request outside the quote can still ask for the same action.
  const outer = text.normalize('NFKC').replace(/[^\S\n\r]+/gu, ' ').replace(QUOTED, (span, offset, input) => {
    const inner = span.slice(1, -1).trim();
    const command = restriction(inner) ?? INDIRECT.exec(inner);
    if (!command) return span;
    if (DELEGATED.test(input.slice(Math.max(0, offset - 80), offset))) return '\n' + inner + '\n';
    excluded.push(inner.slice(command[0].length));
    loose.push(excluded.at(-1));
    return ' ';
  });
  const parts = outer.split(SENTENCE).flatMap(s => expandList(s.trim()).split(CLAUSE)).map(part => part.trim()).filter(Boolean);
  const quotedCount = excluded.length;
  const contrast = parts.filter(part => !ELABORATION.test(part)).length > 1;
  const focused = parts.length > 1 && parts.some(exclusiveTask);
  const bare = parts.length > 1 && !/(?:^|\s)giúp(?:\s|$)/iu.test(outer);
  for (const clause of parts) {
    const command = restriction(clause) ?? (bare ? BARE_VI.exec(clause) : null)
      ?? (contrast ? INDIRECT.exec(clause) : null) ?? (focused && REDUCTION.exec(clause));
    if (!command) {
      requested.push(clause);
      continue;
    }
    const [action, ...rest] = splitAction(clause.slice(command[0].length));
    if (action) {
      excluded.push(action);
      const isReduction = focused && REDUCTION.test(clause);
      if (isReduction) loose.push(action);
      // A frequency limit can name the operation as a noun, with the object on either side.
      if (isReduction) {
        const direct = action.replace(/^([a-z]{3,})s of (.+)$/iu, '$1 $2')
          .replace(/^(.+)的(\p{Script=Han}{2})(?:次数|频率)$/u, '$2$1');
        if (direct !== action) excluded.push(direct);
      }
    }
    requested.push(...rest);
  }
  return { quotedOnly: quotedCount === excluded.length, requested: requested.join(' '), excluded, loose };
}

function normalized(text) {
  return text.toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Match whole phrases, not arbitrary substrings ("sign in" inside "assign input").
function contains(text, action) {
  return /\p{Script=Han}/u.test(action) ? text.includes(action) : (' ' + text + ' ').includes(' ' + action + ' ');
}

const formsOf = (operation) => {
  const stem = /^([a-z]{3,})ing$/u.exec(operation)?.[1];
  return stem ? [operation, stem, stem + 'e'] : [operation];
};

function inflected(action) {
  const [operation, ...object] = action.split(' ');
  return formsOf(operation).map(form => [form, ...object].join(' '));
}

export function recallIntent(text) {
  const { requested, excluded, loose, quotedOnly } = splitInstructions(text);
  if (!excluded.length) return null;
  const positive = normalized(requested);
  const unrequested = (list) => list.map(normalized).filter(action => action && !contains(positive, action));
  const actions = unrequested(excluded);
  // A quotation or a wish to do less of something often names the work without the verb a method would use for it.
  const looseActions = unrequested(loose);
  const excludesReduction = actions.some(action => REDUCTION.test(action));
  const phrases = actions.filter(action => action.includes(' ') || /\p{Script=Han}{2}/u.test(action)).flatMap(inflected);
  // A shared object can acquire qualifiers without changing the forbidden operation.
  const conflicts = quotedOnly ? [] : phrases.flatMap(action => {
    const parts = /^(\p{Script=Han}{2}|\S+ )(.+)$/u.exec(action);
    if (!parts) return [];
    const operation = parts[1].trim();
    const forms = formsOf(operation);
    return forms.some(op => contains(positive, op)) ? [] : [{ forms, object: parts[2] }];
  });
  return {
    requested: exclusiveTask(requested) ? requested.replace(FOCUS, '') : requested,
    excludesSignal: word => actions.some(action => contains(action, normalized(word))),
    allows(asset) {
      const matches = new Set();
      const looseMatches = new Set();
      let supported = false;
      let described = false;
      for (const source of [asset, asset?.payload, asset?.gene, asset?.a2a?.context_projection]) {
        if (!source) continue;
        const signals = source.signals_match ?? source.trigger;
        if (quotedOnly && Array.isArray(signals)) {
          const support = signals.filter(s => typeof s === 'string').map(normalized).filter(s => s && contains(positive, s));
          if (new Set(support).size >= 2) return true;
        }
        const about = [source.summary, source.nl_summary, source.short_title, source.title, source.description];
        described ||= about.some((value) => typeof value === 'string' && value.trim());
        for (const value of [...about, source.strategy].flat()) {
          if (typeof value !== 'string') continue;
          const description = splitInstructions(value).requested.split(/是否| (?:whether|if|without) /iu, 1)[0];
          const evidence = normalized(description);
          if (/^(?:avoid |tránh |避免)/u.test(evidence) || (!excludesReduction && REDUCTION.test(evidence))) continue;
          if (phrases.some(action => contains(evidence, action))) return false;
          if (!conflicts.length) continue;
          // A later prepositional phrase can describe context instead of the object.
          const phrase = normalized(description.split(/[,;.!?。]| (?:for|about|of|to|from|cho|về|của) /iu, 1)[0]);
          if (conflicts.some(({ forms, object }) => passiveConflict(phrase, forms, object))) return false;
          if (conflicts.some(({ forms, object }) => contains(positive, object) && contains(phrase, object) && forms.some(op => {
            if (phrase.startsWith(op + ' ')) return true;
            const start = phrase.indexOf(op);
            return start >= 0 && /\p{Script=Han}/u.test(op) && positive.includes(phrase.slice(0, start));
          }))) return false;
        }
        if (!Array.isArray(signals)) continue;
        for (const value of signals) {
          if (typeof value !== 'string') continue;
          const signal = normalized(value);
          if (!signal) continue;
          if (contains(positive, signal)) supported = true;
          else if (actions.some(action => contains(action, signal))) matches.add(signal);
          if (looseActions.some(action => contains(action, signal))) looseMatches.add(signal);
        }
      }
      // A method that guards against the prohibited work shares its words. Unless it describes nothing, only the check
      // above for the work itself may rule it out.
      return supported || (described ? looseMatches : matches).size < 2;
    },
  };
}
