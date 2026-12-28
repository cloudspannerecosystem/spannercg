/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import { execFileSync } from 'child_process';
import { realpathSync, statSync } from 'fs';
import { join } from 'path';
import type { FileRecord } from '../types';

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' },
    cwd, input, encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
}

/** A commit alone does not describe a checkout. Decline sparse, dirty,
 * filtered, nested and non-regular trees rather than trusting their HEAD.
 * Untracked additions are still handled by the regular corpus scanner. */
export function cleanCheckout(root: string, files?: Iterable<FileRecord>): string | null {
  try {
    // Hooks can export GIT_DIR/GIT_WORK_TREE for another checkout. An
    // empty --show-prefix alone doesn't prove Git is inspecting our files.
    const top = git(root, ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, '');
    if (realpathSync(top) !== realpathSync(root)) return null;
    const head = git(root, ['rev-parse', '--verify', 'HEAD']).trim();
    const autocrlf = git(root, ['config', '--get-regexp', '^core\\.(autocrlf|repositoryformatversion)$']);
    if (/^core\.autocrlf (?!false$)/im.test(autocrlf)) return null;
    const paths = new Set<string>();
    for (const entry of git(root, ['ls-files', '-v', '-s', '-z']).split('\0')) {
      if (!entry) continue;
      if (!/^H 100(644|755) [0-9a-f]+ 0\t/.test(entry) || entry.includes('\ufffd')) return null;
      paths.add(entry.slice(entry.indexOf('\t') + 1));
    }
    const attrs = git(root, ['check-attr', '--stdin', '-z', '--all'], [...paths].join('\0') + '\0').split('\0');
    for (let i = 1; i < attrs.length; i += 3) {
      if (/^(filter|ident|text|eol|crlf|working-tree-encoding)$/.test(attrs[i]!)) return null;
    }
    if (git(root, ['status', '--porcelain=v1', '--untracked-files=no', '-z'])) return null;
    if (files) for (const f of files) {
      if (!paths.has(f.path)) return null;
      const stat = statSync(join(root, f.path));
      if (stat.size !== f.size || Math.floor(stat.mtimeMs) !== Math.floor(f.modifiedAt)) return null;
    }
    return git(root, ['rev-parse', 'HEAD']).trim() === head ? head : null;
  } catch { return null; }
}

export function changedSinceCleanBase(root: string, base: string | null): Set<string> | null {
  if (!base || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) return null;
  try {
    const head = cleanCheckout(root);
    if (!head) return null;
    git(root, ['merge-base', '--is-ancestor', base, head]);
    return new Set(git(root, ['diff', '--no-renames', '--name-only', '-z', base, head, '--']).split('\0').filter(Boolean));
  } catch { return null; }
}
