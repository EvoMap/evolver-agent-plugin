// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

function balancedObjectAt(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let at = start; at < text.length; at += 1) {
    const char = text[at];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, at + 1);
    }
  }
  return null;
}

function parsedOrNull(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The first JSON object in a model's answer, or null: prose, fences and further objects around it are skipped. */
export function jsonIn(text) {
  const source = String(text ?? '');
  for (let start = source.indexOf('{'); start >= 0; start = source.indexOf('{', start + 1)) {
    const candidate = balancedObjectAt(source, start);
    const parsed = candidate === null ? null : parsedOrNull(candidate);
    if (parsed !== null) return parsed;
  }
  return null;
}
