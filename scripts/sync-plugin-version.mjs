#!/usr/bin/env node
/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Synchronize the version from root `package.json` into all agent plugin
 * manifests, pinned `@google-cloud/spannercg@<version>` npx invocations,
 * and `plugin/LICENSE`.
 *
 * Usage:
 *   node scripts/sync-plugin-version.mjs          # update files in place
 *   node scripts/sync-plugin-version.mjs --check  # exit 1 if anything is out of sync
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check');

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;
const pkgName = pkg.name;

if (!version || typeof version !== 'string') {
  console.error('Error: missing "version" in package.json');
  process.exit(1);
}

const PIN_RE = new RegExp(`(${pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@)\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?`, 'g');

const JSON_MANIFESTS_WITH_VERSION = [
  'plugin/plugin.json',
  'plugin/.antigravity-plugin/plugin.json',
  'plugin/.claude-plugin/plugin.json',
  'plugin/.codex-plugin/plugin.json',
  'plugin/gemini-extension.json',
];

const FILES_WITH_NPX_PIN = [
  'plugin/mcp.json',
  'plugin/mcp_config.json',
  'plugin/.claude-plugin/plugin.json',
  'plugin/.codex-plugin/.mcp.json',
  'plugin/gemini-extension.json',
  'plugin/skills/spannercg-setup/SKILL.md',
  'plugin/README.md',
];

const dirty = [];

function updateFile(relPath, transform) {
  const fullPath = path.join(ROOT, relPath);
  const before = fs.readFileSync(fullPath, 'utf8');
  const after = transform(before);
  if (after !== before) {
    dirty.push(relPath);
    if (!checkOnly) {
      fs.writeFileSync(fullPath, after, 'utf8');
    }
  }
}

for (const relPath of JSON_MANIFESTS_WITH_VERSION) {
  updateFile(relPath, (raw) => {
    const data = JSON.parse(raw);
    data.version = version;
    return JSON.stringify(data, null, 2) + '\n';
  });
}

for (const relPath of FILES_WITH_NPX_PIN) {
  updateFile(relPath, (raw) => raw.replace(PIN_RE, `$1${version}`));
}

const rootLicense = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
updateFile('plugin/LICENSE', () => rootLicense);

if (checkOnly) {
  if (dirty.length > 0) {
    console.error(`Plugin files out of sync with package.json (${pkgName}@${version}):`);
    for (const f of dirty) console.error(`  - ${f}`);
    console.error('Run `npm run sync:plugin-version` to update them.');
    process.exit(1);
  }
  console.log(`All plugin files match ${pkgName}@${version}.`);
} else if (dirty.length > 0) {
  console.log(`Synced plugin files to ${pkgName}@${version}:`);
  for (const f of dirty) console.log(`  - ${f}`);
} else {
  console.log(`All plugin files already match ${pkgName}@${version}.`);
}
