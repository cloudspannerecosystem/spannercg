/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
const {validate, resume, schedule, publication} = require('../scripts/ingest-fleet.cjs');

const env = { SPANNERCG_SPANNER_DATABASE: 'shared:pool-a', SPANNERCG_REGISTRY_DATABASE: 'catalog' };
const revisions = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];

it('requires pinned placement, commit IDs and distinct physical roots and scopes before dispatch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-'));
  try {
    const root = join(dir, 'alias');
    symlinkSync(dir, root, 'junction');
    const a = {repoId: 'a', root: dir, revisions};
    expect(validate([a], env)).toMatchObject([a]);
    expect(() => validate([a], {})).toThrow(/Pin/);
    expect(() => validate([a, {...a, root, repoId: 'b'}], env)).toThrow(/Duplicate/);
    expect(() => validate([a, {...a, root: tmpdir()}], env)).toThrow(/Duplicate/);
    expect(() => validate([{...a, revisions:['HEAD']}], env)).toThrow(/Invalid/);
    expect(() => validate([{...a, revisions:[...revisions, ...revisions]}], env)).toThrow(/Invalid/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

it('never skips a failed publication or clears unsealed or divergent local state', () => {
  const [a,b,c] = revisions;
  expect(resume(revisions, undefined, null)).toBe(0);
  expect(resume(revisions, a, null)).toBe(0);
  expect(resume(revisions, b, a)).toBe(1);
  expect(resume(revisions, b, b)).toBe(2);
  expect(resume(revisions, c, c)).toBe(2); // Recheck terminal publication through the ledger.
  for (const local of [undefined, null, 'pending', 'cleared', a]) {
    expect(() => resume(revisions, local, b)).toThrow();
  }
});

it('bounds concurrency, stops scheduling on failure and drains other in-flight workers', async () => {
  const events: string[] = [];
  const jobs = ['a', 'b', 'c', 'd'].map(repoId => ({repoId}));
  const run = async ({repoId}: {repoId:string}) => {
    events.push(repoId);
    if (repoId === 'b') throw Error('interrupted push');
    await new Promise(resolve => setImmediate(resolve));
    events.push(repoId + ' committed');
  };
  await expect(schedule(jobs, 0, run)).rejects.toThrow(/concurrency/);
  await expect(schedule(jobs, 2, run)).rejects.toThrow(/b failed/);
  expect(events).toEqual(['a','b','a committed']);
});

it('queues emulator publications in order and releases on receipt or exit', () => {
  const granted: string[] = [];
  const [a,b,c,d] = ['a','b','c','d'].map(id => ({postMessage: () => granted.push(id)}));
  for (const t of [a,b,c,d]) publication(t, true);
  publication(b, false); // Waiting worker exits.
  expect(granted).toEqual(['a']);
  publication(a, false); // Receipt.
  publication(a, false); // Exit after receipt cannot grant twice.
  expect(granted).toEqual(['a','c']);
  publication(c, false); // Current writer exits without a receipt.
  expect(granted).toEqual(['a','c','d']);
  publication(d, false);
});
