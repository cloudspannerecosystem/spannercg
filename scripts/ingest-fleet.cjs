/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 *
 * node scripts/ingest-fleet.cjs manifest.json [concurrency]
 * Trusted JSON array of {repoId, root, revisions, paths?, typeScript?}.
 * Each worker owns a single Git index, process.env and publication sequence.
 */
'use strict';
const { readFileSync, realpathSync, statSync } = require('node:fs');
const { isAbsolute } = require('node:path');
const { once } = require('node:events');
const { Worker, workerData, isMainThread, parentPort } = require('node:worker_threads');

function validate(jobs, env) {
  if (!env.SPANNERCG_SPANNER_DATABASE?.startsWith('shared:pool-') || !env.SPANNERCG_REGISTRY_DATABASE?.trim()) {
    throw Error('Pin shared:pool-… and registry databases in the environment');
  }
  if (!Array.isArray(jobs) || !jobs.length) throw Error('Expected a nonempty manifest');
  const ids = new Set(), roots = new Set();
  const strings = xs => Array.isArray(xs) && xs.every(x => typeof x === 'string' && x.length);
  return jobs.map(({ repoId, root, revisions, paths, typeScript }) => {
    if (typeof repoId !== 'string' || !repoId || repoId.trim() !== repoId || repoId.length > 128 ||
        !isAbsolute(root) || !strings(revisions) || !revisions.length ||
        !revisions.every(r => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(r)) ||
        new Set(revisions).size !== revisions.length || (paths !== undefined && (!strings(paths) || !paths.length)) ||
        (typeScript !== undefined && (typeof typeScript?.config !== 'string' ||
          (typeScript.conditions !== undefined && !strings(typeScript.conditions))))) throw Error('Invalid manifest entry');
    root = realpathSync(root);
    if (!statSync(root).isDirectory() || ids.has(repoId) || roots.has(root)) throw Error('Duplicate or invalid root or repoId');
    ids.add(repoId);
    roots.add(root);
    return { repoId, root, revisions, paths, typeScript: typeScript && {config: typeScript.config, conditions: typeScript.conditions} };
  });
}

function resume(revisions, local, published) {
  if (local === undefined && !published) return 0;
  const i = revisions.indexOf(local);
  if (i < 0) throw Error('Resume requires the sealed local revision in the manifest');
  // A matching head alone cannot prove a clean graph after an interrupted
  // writer. The last requested SHA must still pass through the job ledger.
  if (local === published) return Math.min(i + 1, revisions.length - 1);
  if (published === (revisions[i - 1] ?? null)) return i; // Interrupted publication. Retry, never clear.
  throw Error('Divergent registry and local history');
}

async function ingest({repoId, root, revisions, paths, typeScript}) {
  const {CodeGraph} = require('../dist');
  const {resolveWriterTargetSync, resolveRegistryTarget} = require('../dist/db/attach-resolver');
  const {RegistryStore} = require('../dist/registry/registry-store');
  const target = resolveWriterTargetSync(root), cfg = resolveRegistryTarget(root);
  if (target?.source !== 'env' || target.cfg.repoId !== repoId || cfg?.repoId !== repoId ||
      cfg.database !== process.env.SPANNERCG_REGISTRY_DATABASE) throw Error('Missing or mismatched placement');
  const registry = RegistryStore.open(cfg);
  const remote = await registry.getRepo(repoId).finally(() => registry.close());
  if (remote && remote.graph_database !== target.cfg.database) throw Error('Wrong repository placement');
  const existing = CodeGraph.isInitialized(root);
  if (!existing && remote?.head_sha) throw Error('Refusing a cold start over published history');
  const graph = existing ? await CodeGraph.open(root) : CodeGraph.initSync(root);
  try {
    const start = resume(revisions, existing ? graph.queries.getMetadata('git_revision') : undefined, remote?.head_sha ?? null);
    for (const [i, revision] of revisions.entries()) {
      if (i < start) continue;
      const t = performance.now(), cold = !existing && !i;
      const options = {git: {revision, paths}, typeScript};
      if (cold) {
        const r = await graph.indexAll(options);
        if (!r.success || r.filesErrored) throw Error('Incomplete cold index');
      } else await graph.sync(options);
      const config = JSON.parse(graph.snapshot.readFile('spannercg.json') ?? '{}');
      if (graph.snapshot.sha !== revision || [config.repoId, config.registry?.repoId].some(id => id && id !== repoId))
        throw Error('Git snapshot does not match manifest');
      const indexed = performance.now();
      if (process.env.SPANNER_EMULATOR_HOST) {
        parentPort.postMessage('publish');
        await once(parentPort, 'message');
      }
      const pushed = await graph.pushToSpanner({storeSource: true});
      const end = performance.now();
      parentPort.postMessage({repoId, revision, mode: cold ? 'cold' : 'sync', ms: end - t,
        index: indexed - t, push: end - indexed, changed: pushed.filesPushed, deleted: pushed.filesDeleted});
    }
  } finally { graph.close(); }
}

// One emulator database serializes writers. Queue only the push, keeping Git
// and compiler work parallel. A receipt or worker exit hands off the permit.
const writers = new Set();
function publication(thread, ready) {
  const first = writers.values().next().value;
  if (ready) {
    writers.add(thread);
    if (!first) thread.postMessage('granted');
  } else if (writers.delete(thread) && first === thread) {
    writers.values().next().value?.postMessage('granted');
  }
}

function worker(job) {
  return new Promise((resolve, reject) => {
    const thread = new Worker(__filename, {workerData: job, env: {...process.env, SPANNERCG_REGISTRY_REPO_ID: job.repoId}});
    let published;
    thread.on('message', row => {
      if (row === 'publish') return publication(thread, true);
      publication(thread, false);
      published = row.revision;
      console.log(JSON.stringify(row));
    });
    thread.once('error', reject);
    thread.once('exit', () => publication(thread, false));
    thread.once('exit', code => code || published !== job.revisions.at(-1)
      ? reject(Error('Worker exited before completing history, code ' + code)) : resolve());
  });
}

async function schedule(jobs, limit, run = worker) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 32) throw Error('Expected concurrency 1–32');
  let next = 0, failure;
  await Promise.all(Array.from({length: Math.min(limit, jobs.length)}, async () => {
    while (!failure && next < jobs.length) {
      const job = jobs[next++];
      try { await run(job); }
      catch (e) { failure ??= Error(job.repoId + ' failed', {cause: e}); }
    }
  }));
  if (failure) throw failure;
}

module.exports = {validate, resume, schedule, publication};
if (require.main === module) {
  if (!isMainThread) ingest(workerData).catch(e => { throw e; });
  else {
    const t = performance.now();
    const jobs = validate(JSON.parse(readFileSync(process.argv[2], 'utf8')), process.env);
    schedule(jobs, Number(process.argv[3] ?? 2))
      .then(() => console.log(JSON.stringify({repositories: jobs.length, elapsedMs: performance.now() - t})))
      .catch(e => { console.error(e); process.exitCode = 1; });
  }
}
