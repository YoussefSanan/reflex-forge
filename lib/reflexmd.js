'use strict';
/**
 * reflexmd.js — REFLEX.md project memory.
 *
 * A REFLEX.md at the project root is the project's standing
 * brief for Forge: what the project is, its conventions, and
 * the test command to use. It is read at session start and
 * injected into the first message of every run. `forge init`
 * scaffolds one. A test command chosen interactively (when
 * detection finds nothing) is remembered here, on a line:
 *
 *   Test-Command: <command>
 */
const fs = require('fs');
const path = require('path');

const MAX_CHARS = 8000;
const TEST_CMD_RE = /^[ \t]*(?:[-*][ \t])?Test-Command:[ \t]*(.+?)[ \t]*$/mi;

function reflexMdPath(dir) {
  for (const name of ['REFLEX.md', 'Reflex.md', 'reflex.md']) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return path.join(dir, 'REFLEX.md');
}

/** -> { path, content, testCommand } or null when no file exists. */
function loadReflexMd(dir) {
  const p = reflexMdPath(dir);
  if (!fs.existsSync(p)) return null;
  let content = fs.readFileSync(p, 'utf8');
  let truncated = false;
  if (content.length > MAX_CHARS) { content = content.slice(0, MAX_CHARS); truncated = true; }
  const m = content.match(TEST_CMD_RE);
  return { path: p, content, truncated, testCommand: m ? m[1].trim() : null };
}

const TEMPLATE = [
  '# REFLEX.md — ذاكرة المشروع لـ Reflex Code',
  '',
  'هذا الملف يقرأه Reflex Code في بداية كل جلسة. اكتب فيه ما يحتاجه أي',
  'مطوّر جديد: ما هذا المشروع، وكيف يُبنى ويُختبَر، واتفاقيات الكود.',
  '',
  '## المشروع',
  '',
  '<!-- وصف قصير: ما الذي يفعله هذا المشروع؟ -->',
  '',
  '## الأوامر',
  '',
  'Test-Command: ',
  '<!-- مثال: npm test — أو: python3 -m pytest -q — أو: go test ./... -->',
  '',
  '## اتفاقيات الكود',
  '',
  '<!-- أسلوب التسمية، هيكل المجلدات، ما يجب تجنّبه... -->',
  '',
  '## ملاحظات',
  '',
  '<!-- أي شيء آخر يجب أن يعرفه Reflex Code قبل أن يلمس الكود. -->',
  '',
].join('\n');

/** Create REFLEX.md if missing. Returns { created, path }. */
function scaffoldReflexMd(dir) {
  const p = path.join(dir, 'REFLEX.md');
  if (fs.existsSync(p)) return { created: false, path: p };
  fs.writeFileSync(p, TEMPLATE, 'utf8');
  return { created: true, path: p };
}

/** Remember a test command in REFLEX.md (creates the file if needed). */
function rememberTestCommand(dir, cmd) {
  const p = reflexMdPath(dir);
  let content = '';
  if (fs.existsSync(p)) content = fs.readFileSync(p, 'utf8');
  else content = TEMPLATE;
  if (TEST_CMD_RE.test(content)) {
    content = content.replace(TEST_CMD_RE, (m, _old) => m.replace(/:.*$/, ': ' + cmd));
  } else {
    content = content.replace(/\s*$/, '') + '\n\nTest-Command: ' + cmd + '\n';
  }
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

module.exports = { loadReflexMd, scaffoldReflexMd, rememberTestCommand, reflexMdPath, MAX_CHARS };
