/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import fs, { readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { createDatabase } from '../src/db/sqlite-adapter';
import { CodeGraph, QueryBuilder } from '../src';
import { hydrateScratchFromRemote } from '../src/db/spanner-hydrate';
import { computePushDiff } from '../src/db/spanner-push';
import { SpannerStore } from '../src/db/spanner-store';

vi.mock('fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('fs')>();
  return { ...original, readFileSync: vi.fn(original.readFileSync) };
});

const cleanup: Array<() => void> = [];
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); while (cleanup.length) cleanup.pop()!(); });

async function fixture(count = 2) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scg-git-base-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git',
    ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', ...args],
    { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  const extractorVersion = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;
  const files = Array.from({ length: count }, (_, i) => {
    const file = `source${i}.ts`, abs = path.join(root, file);
    const body = `export const n${i} = 1;\n`;
    fs.writeFileSync(abs, body);
    return { path: file, contentHash: createHash('sha256').update(body).digest('hex'),
      language: 'typescript', extractorVersion, size: body.length, modifiedAt: fs.statSync(abs).mtimeMs, indexedAt: 1, nodeCount: 2 };
  });
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  const cg = await CodeGraph.init(root, { index: false });
  cleanup.push(() => cg.close());
  const queries = (cg as unknown as { queries: QueryBuilder }).queries;
  const raw = (queries as unknown as { db: Parameters<typeof computePushDiff>[0] }).db;
  const inventory = vi.fn(async () => files);
  const orphans = vi.fn(async (): Promise<string[]> => []);
  let generation = 'ready:first';
  const store = {
    publicationId: generation, pinPublication: async () => {}, getAllFiles: inventory, getUnreceiptedPaths: orphans,
    getMetadata: async (key: string) => key === 'clean_git_base' ? base : generation,
    getIncomingEdgesForFiles: async () => [], getFailedRefsByTails: async () => [],
    streamNodesByFilePaths: async () => ({ rows: 0, firstRowMs: 0, procMs: 0 }),
  } as unknown as SpannerStore;
  const hydrate = () => hydrateScratchFromRemote({ queries, store, projectRoot: root });
  const diff = () => computePushDiff(raw, queries, store);
  const advance = (next = 'ready:second') => { generation = next; };
  return { root, git, files, base, hydrate, diff, inventory, orphans, advance, cg };
}

describe('stateless inventory', () => {
  it('reads just the committed delta and reuses the pinned inventory once', async () => {
    const { root, git, hydrate, diff, inventory, cg } = await fixture(256);
    fs.writeFileSync(path.join(root, 'source7.ts'), 'export const n7 = 2;\n');
    git('commit', '-qam', 'edit');
    const reads = vi.mocked(readFileSync).mockClear();
    const result = await hydrate();
    const sourceReads = reads.mock.calls.filter(([p]) => String(p).startsWith(root) && String(p).endsWith('.ts')).length;
    expect(result.changed).toEqual(['source7.ts']);
    expect((await cg.sync()).filesModified).toBe(1);
    await diff();
    if (process.env.SPANNERCG_VERBOSE) console.log(JSON.stringify({ files: 256, sourceReads, inventoryReads: inventory.mock.calls.length }));
    expect(sourceReads).toBe(2); // one hash and one pre-parse
    expect(inventory).toHaveBeenCalledTimes(1);
    await diff();
    expect(inventory).toHaveBeenCalledTimes(2);
  }, 30_000);

  it('rehashes dirty content and rejects a superseded publication', async () => {
    const { root, hydrate, diff, advance } = await fixture();
    fs.writeFileSync(path.join(root, 'source0.ts'), 'export const n0 = 2;\n');
    expect((await hydrate()).changed).toEqual(['source0.ts']);
    advance();
    await expect(diff()).rejects.toThrow('changed during stateless sync');
    await expect(diff()).rejects.toThrow('changed during stateless sync');
  });

  it('never borrows the clean status of a different checkout selected by Git environment variables', async () => {
    const { root, git, hydrate } = await fixture();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'scg-second-root-'));
    cleanup.push(() => fs.rmSync(other, { recursive: true, force: true }));
    git('clone', '-q', '.', other);
    fs.writeFileSync(path.join(root, 'source0.ts'), 'export const n0 = 2;\n');
    vi.stubEnv('GIT_DIR', path.join(other, '.git'));
    vi.stubEnv('GIT_WORK_TREE', other);
    expect((await hydrate()).changed).toEqual(['source0.ts']);
  });

  it('repairs every interrupted stateful bundle even when its fingerprint survived', async () => {
    const { diff, advance, cg, orphans } = await fixture();
    await cg.sync();
    expect((await diff()).allChanged).toHaveLength(0);
    expect(orphans).not.toHaveBeenCalled();
    advance('writing:unfinished:123');
    orphans.mockResolvedValue(['deleted-before-retry.ts']);
    const repaired = await diff();
    expect(repaired.allChanged.sort()).toEqual(['source0.ts', 'source1.ts']);
    expect(repaired.removed).toEqual(['deleted-before-retry.ts']);
  });

  it('finds stage-one residue even if only a retry row landed', async () => {
    const { db } = createDatabase(':memory:');
    cleanup.push(() => db.close());
    db.exec(`CREATE TABLE files(path TEXT PRIMARY KEY);
      CREATE TABLE nodes(file_path TEXT);
      CREATE TABLE unresolved_refs(file_path TEXT);
      INSERT INTO files VALUES ('complete');
      INSERT INTO nodes VALUES ('complete'), ('partial'), ('partial');
      INSERT INTO unresolved_refs VALUES ('complete'), ('partial'), ('ref-only');`);
    const store = Object.assign(Object.create(SpannerStore.prototype), {
      q: async (sql: string) => db.prepare(sql).all(),
    }) as SpannerStore;
    expect((await store.getUnreceiptedPaths()).sort()).toEqual(['partial', 'ref-only']);
  });

  it('starts empty for a takeover or extractor upgrade that needs complete bundles', async () => {
    const { files, hydrate, advance, inventory } = await fixture();
    advance('writing:unfinished:123');
    expect((await hydrate()).rebuildReason).toContain('incomplete');
    expect(inventory).not.toHaveBeenCalled();
    advance();
    files[0]!.extractorVersion = 'old';
    expect((await hydrate()).rebuildReason).toContain('extractor version');
  });

  it('requires a clean base and rejects transformed or hidden files and invalid ancestry', async () => {
    const { cleanCheckout, changedSinceCleanBase } = await import('../src/db/git-snapshot');
    const { root, base, files, git } = await fixture();
    expect(cleanCheckout(root, files)).toBe(base);
    expect(changedSinceCleanBase(root, 'f'.repeat(40))).toBeNull();
    git('update-index', '--assume-unchanged', 'source0.ts');
    expect(cleanCheckout(root, files)).toBeNull();
    git('update-index', '--no-assume-unchanged', 'source0.ts');
    fs.writeFileSync(path.join(root, '.gitattributes'), '*.ts text eol=lf\n');
    expect(cleanCheckout(root, files)).toBeNull();
  });
});
