// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

// The words only this project has, judged the way the Proxy judges a Gene's portability (core hub/projectTerms.ts):
// where a word comes from, not its shape. The model is told them before it writes and the Gene is checked against
// them after, so a method naming this project is rewritten here instead of refused by the Proxy without a lesson.

const MAX_TERMS = 30;
const MIN_ROOT_WORD_CHARS = 5;

// Folders people keep projects under, and words any repository name may hold: neither names this project.
const GENERIC_WORDS = new Set([
  'users', 'home', 'desktop', 'documents', 'downloads', 'project', 'projects', 'github', 'gitlab', 'code', 'repos',
  'repo', 'src', 'work', 'workspace', 'workspaces', 'dev', 'tmp', 'private', 'var', 'opt', 'plugin', 'plugins',
  'agent', 'agents', 'server', 'client', 'service', 'services', 'frontend', 'backend', 'packages', 'apps', 'core',
  'library', 'tools', 'utils', 'config', 'common', 'shared', 'worktrees',
]);

const CONVENTIONAL_FILES = new Set([
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock', 'tsconfig.json', 'jsconfig.json',
  'pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'Pipfile', 'Pipfile.lock', 'poetry.lock', 'Cargo.toml',
  'Cargo.lock', 'go.mod', 'go.sum', 'Gemfile', 'Gemfile.lock', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Makefile',
  'Dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'README.md', 'CHANGELOG.md', 'LICENSE', '.gitignore',
  '.npmrc', '.nvmrc', '.editorconfig', '.eslintrc.json', 'eslint.config.js', 'eslint.config.mjs', 'vite.config.ts',
  'vitest.config.ts', 'jest.config.js', 'babel.config.js', '.env.example',
]);

const DECLARATIONS = [
  /\b(?:function\*?|class|interface|type|enum|def|func|fn|struct|trait|module|namespace)\s+([A-Za-z_$][\w$]*)/g,
  /\b(?:const|let|var|val)\s+([A-Za-z_$][\w$]*)\s*[:=]/g,
  /\bprocess\.env\.([A-Za-z_][\w]*)/g,
  /\bprocess\.env\[\s*['"]([^'"]+)['"]\s*\]/g,
  /\bos\.(?:environ(?:\.get)?\s*[[(]|getenv\s*\()\s*['"]([^'"]+)['"]/g,
  /\bENV\[\s*['"]([^'"]+)['"]\s*\]/g,
  /\b(?:CREATE|ALTER)\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([A-Za-z_]\w*)/gi,
  /\bADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([A-Za-z_]\w*)/gi,
];
const CONSTANT_NAME = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9]\b/g;
// Variables every runtime, CI or cloud reads: a method may tell another agent to set them.
const PUBLIC_CONSTANT = /^(?:NODE|NPM|GITHUB|GIT|AWS|GCP|GOOGLE|AZURE|CI|DOCKER|KUBE|HTTP|HTTPS|NO|LC|LANG|PYTHON|PIP|JAVA|GO|CARGO|RUST|XDG|SSH|OPENAI|ANTHROPIC)_/;

const isDistinctiveName = (name) => name.length >= 4 && (/_/.test(name) || /[a-z][A-Z]/.test(name) || /^[A-Z][A-Z0-9]{3,}$/.test(name));

const pathSegmentsOf = (path) => String(path ?? '').replaceAll('\\', '/').split('/').filter(Boolean);

// A worktree is named for its task; the repository is the folder holding `.claude/worktrees` or `.worktrees`.
const WORKTREE_TAIL = /[\\/]\.(?:claude[\\/])?worktrees[\\/].*$/;

// The repository's folder and the one holding it, and the distinctive words of their names (`evolver` of `evolver-agent-plugin`).
function rootWordsOf(root) {
  const names = pathSegmentsOf(String(root ?? '').replace(WORKTREE_TAIL, '')).slice(-2).filter((name) => !GENERIC_WORDS.has(name.toLowerCase()));
  const words = names.flatMap((name) => name.split(/[-_.]/))
    .filter((word) => word.length >= MIN_ROOT_WORD_CHARS && /[a-z]/i.test(word) && !GENERIC_WORDS.has(word.toLowerCase()));
  return [...names, ...words];
}

// An edited file by its folder and name (`billing/invoice.ts`) and by its name alone, as a Gene would spell it.
function editedPathTermsOf(record) {
  return record.filter((line) => line.kind === 'edit').flatMap(({ text }) => {
    const segments = pathSegmentsOf(text);
    const name = segments.at(-1);
    if (!name || !/\.\w+$/.test(name) || CONVENTIONAL_FILES.has(name)) return [];
    return segments.length > 1 ? [segments.slice(-2).join('/'), name] : [name];
  });
}

const changedLinesOf = (diff) => (typeof diff === 'string' ? diff.split('\n') : [])
  .filter((line) => /^[+-]/.test(line) && !/^(?:\+\+\+|---) /.test(line)).map((line) => line.slice(1));

const declaredNamesOf = (lines) => lines.flatMap((line) => DECLARATIONS.flatMap((pattern) => [...line.matchAll(pattern)].map((match) => match[1])))
  .filter((name) => name && isDistinctiveName(name));

// Constants the change touched or the agent's answers named; a command or its output quoting one only shows the symptom.
function constantNamesOf(record, diffLines) {
  const texts = [...diffLines, ...record.filter((line) => line.kind === 'answer' || line.kind === 'diff').map((line) => line.text)];
  return texts.flatMap((text) => text.match(CONSTANT_NAME) ?? []).filter((name) => !PUBLIC_CONSTANT.test(name));
}

/**
 * At most MAX_TERMS words only this project has, from a session's record (see `sessionRecordOf`): its directory's names, the
 * names its diff declared, the constants its change or answers named, then the paths it edited.
 */
export function projectTermsOf({ record = [], project = null, projectDir = null }) {
  const diffLines = changedLinesOf(project?.diff);
  const terms = [...rootWordsOf(projectDir), ...declaredNamesOf(diffLines), ...constantNamesOf(record, diffLines), ...editedPathTermsOf(record)];
  const seen = new Set();
  return terms.filter((term) => {
    const key = term.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, MAX_TERMS);
}

const escaped = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const occurs = (text, term) => new RegExp(`(?<![\\w-])${escaped(term)}(?![\\w-])`, 'i').test(text);

const geneTextsOf = (gene) => ['title', 'signals', 'summary', 'strategy', 'validation', 'avoid']
  .flatMap((field) => [gene?.[field]].flat()).filter((text) => typeof text === 'string');

/** The `terms` some field of `gene` names, as whole words, in any case. */
export function projectTermsIn(gene, terms) {
  const texts = geneTextsOf(gene);
  return terms.filter((term) => texts.some((text) => occurs(text, term)));
}
