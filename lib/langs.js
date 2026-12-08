'use strict';
/**
 * langs.js — language-agnostic project + test-command detection.
 *
 * Reflex Code works on ANY programming language. Detection is by
 * project marker files, in a fixed priority order, and returns
 * every candidate it finds (the first is the primary). An
 * explicit --cmd override and a command remembered in REFLEX.md
 * both outrank detection (handled by the caller / detect()).
 *
 *   Node     package.json            npm test | npm run build
 *   Python   pyproject/setup/pytest  python3 -m pytest -q
 *   Go       go.mod                  go test ./...
 *   Rust     Cargo.toml              cargo test
 *   PHP      composer.json/phpunit   composer test | vendor/bin/phpunit
 *   Java     pom.xml / build.gradle  mvn -q test | ./gradlew test
 *   Ruby     Gemfile                 bundle exec rspec | rake test
 */
const fs = require('fs');
const path = require('path');

function exists(dir, name) {
  try { return fs.existsSync(path.join(dir, name)); } catch (_) { return false; }
}

function readJson(dir, name) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch (_) { return null; }
}

function hasAnyFile(dir, names) {
  return names.some((n) => exists(dir, n));
}

function hasGlobFile(dir, re) {
  try {
    return fs.readdirSync(dir).some((n) => re.test(n));
  } catch (_) { return false; }
}

/** All detected candidates: [{ lang, label, testCmd }] in priority order. */
function detectAll(dir) {
  const found = [];

  // Node
  const pkg = readJson(dir, 'package.json');
  if (pkg) {
    if (pkg.scripts && typeof pkg.scripts.test === 'string' && pkg.scripts.test) {
      found.push({ lang: 'node', label: 'Node (npm)', testCmd: 'npm test' });
    } else if (pkg.scripts && typeof pkg.scripts.build === 'string' && pkg.scripts.build) {
      found.push({ lang: 'node', label: 'Node (npm build)', testCmd: 'npm run build' });
    } else {
      found.push({ lang: 'node', label: 'Node', testCmd: null });
    }
  }

  // Python
  const pyMarkers = ['pyproject.toml', 'setup.py', 'setup.cfg', 'pytest.ini', 'tox.ini', 'requirements.txt', 'Pipfile'];
  const pyTests = exists(dir, 'tests') || hasGlobFile(dir, /^test_.*\.py$/) || hasGlobFile(dir, /.*_test\.py$/);
  if (hasAnyFile(dir, pyMarkers) || pyTests || hasGlobFile(dir, /\.py$/)) {
    found.push({
      lang: 'python', label: 'Python (pytest)',
      testCmd: (hasAnyFile(dir, ['pytest.ini', 'pyproject.toml', 'setup.cfg', 'tox.ini']) || pyTests)
        ? 'python3 -m pytest -q' : null,
    });
  }

  // Go
  if (exists(dir, 'go.mod')) {
    found.push({ lang: 'go', label: 'Go', testCmd: 'go test ./...' });
  }

  // Rust
  if (exists(dir, 'Cargo.toml')) {
    found.push({ lang: 'rust', label: 'Rust (cargo)', testCmd: 'cargo test' });
  }

  // PHP
  const composer = readJson(dir, 'composer.json');
  if (composer || hasAnyFile(dir, ['phpunit.xml', 'phpunit.xml.dist'])) {
    let cmd = null;
    if (composer && composer.scripts && typeof composer.scripts.test === 'string') cmd = 'composer test';
    else if (hasAnyFile(dir, ['phpunit.xml', 'phpunit.xml.dist'])) cmd = 'vendor/bin/phpunit';
    found.push({ lang: 'php', label: 'PHP', testCmd: cmd });
  }

  // Java
  if (exists(dir, 'pom.xml')) {
    found.push({ lang: 'java', label: 'Java (Maven)', testCmd: 'mvn -q test' });
  } else if (hasAnyFile(dir, ['build.gradle', 'build.gradle.kts'])) {
    found.push({
      lang: 'java', label: 'Java (Gradle)',
      testCmd: exists(dir, 'gradlew') ? './gradlew test' : 'gradle test',
    });
  }

  // Ruby
  if (exists(dir, 'Gemfile') || hasGlobFile(dir, /\.gemspec$/)) {
    const rspec = exists(dir, 'spec') || exists(dir, '.rspec');
    found.push({
      lang: 'ruby', label: 'Ruby',
      testCmd: rspec ? 'bundle exec rspec' : 'bundle exec rake test',
    });
  }

  return found;
}

/**
 * The single test command to use, or null.
 * Priority: explicit override > remembered (REFLEX.md) > detected.
 */
function detectTestCommand(dir, override, remembered) {
  if (override) return override;
  if (remembered) return remembered;
  const all = detectAll(dir);
  for (const c of all) if (c.testCmd) return c.testCmd;
  return null;
}

/** Short human summary, e.g. "Python (pytest)". */
function detectLabel(dir) {
  const all = detectAll(dir);
  return all.length ? all[0].label : null;
}

module.exports = { detectAll, detectTestCommand, detectLabel };
