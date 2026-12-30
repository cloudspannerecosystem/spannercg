/**
 * Copyright 2026 Google LLC
 * Use of this source code is governed by the MIT license in LICENSE.
 */
import { execFileSync } from 'node:child_process';
import { matchesGlob, posix } from 'node:path';
import { parseConfig } from './project-config';

export interface GitInput {
  /** Local revision, resolved once. Requires a separate index from working-tree mode. */
  revision: string;
  /** Optional project-relative files, directory prefixes (trailing slash) or globs. */
  paths?: readonly string[];
}

const regular = (mode: string) => mode === '100644' || mode === '100755';
const limit = 64 << 20;

/** Read immutable blobs by ID. No filters, working tree, branch movement or implicit object fetches. */
export class GitSource {
  readonly sha: string;
  readonly changed: string[] = [];
  readonly layoutChanged: boolean = false;
  readonly config: ReturnType<typeof parseConfig>;
  readonly stats = { treeEntries: 0, changedEntries: 0, blobs: 0, bytes: 0, batches: 0 };
  private readonly old = new Map<string, string>();
  private readonly blobs: Map<string, string>;
  private readonly visible: Set<string>;
  private readonly cache: Map<string, string>;
  private cached = 0;
  private dirs?: Set<string>;
  private entries?: Map<string, Map<string, boolean>>;

  private git(args: string[], input?: string) {
    return execFileSync('git', ['--no-replace-objects', '--no-lazy-fetch', ...args], {
      cwd: this.root, input, maxBuffer: 128 << 20, stdio: ['pipe','pipe','pipe'],
    });
  }

  constructor(readonly root: string, input: GitInput, prior?: string, warm?: GitSource) {
    this.sha = this.git(['rev-parse','--verify','--end-of-options',input.revision + '^{commit}']).toString().trim();
    const exact = new Set(input.paths);
    const prefixes = input.paths?.filter(p => p.endsWith('/')) ?? [];
    const globs = input.paths?.filter(p => /[*?\[{}]/.test(p)) ?? [];
    const selected = (p: string) => !input.paths || exact.has(p) || prefixes.some(d => p.startsWith(d)) ||
      globs.some(g => matchesGlob(p, g)) || p === '.gitignore' || p === 'spannercg.json';
    // Ownership transfers under the index lock. Once a sync starts the old
    // snapshot is invalid and a failed sync requires a clean rebuild.
    const reuse = warm && warm.sha === prior;
    this.blobs = reuse ? warm.blobs : new Map();
    this.visible = reuse ? warm.visible : new Set();
    this.cache = reuse ? warm.cache : new Map();
    this.cached = reuse ? warm.cached : 0;
    const records = (args: string[]) => new TextDecoder('utf-8', {fatal:true}).decode(this.git(args)).split('\0');
    const put = (p: string, mode: string, id: string) => {
      if (regular(mode)) {
        this.blobs.set(p, id);
        if (selected(p)) this.visible.add(p);
      } else { this.blobs.delete(p); this.visible.delete(p); }
    };
    if (!reuse) {
      for (const row of records(['ls-tree','-rz',this.sha])) {
        if (!row) continue;
        const tab = row.indexOf('\t');
        const [mode,,id] = row.slice(0, tab).split(' ');
        put(row.slice(tab+1), mode!, id!);
        this.stats.treeEntries++;
      }
    }
    if (reuse) this.dirs = warm.dirs;
    if (prior && prior !== this.sha) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(prior)) throw Error('Invalid Git checkpoint');
      const rows = records(['diff-tree','--no-renames','--no-abbrev','--raw','-r','-z',prior,this.sha]);
      for (let i=0; i<rows.length-1; i+=2) {
        const [before, after, from, to] = rows[i]!.slice(1).split(' ');
        const p = rows[i+1]!;
        if (regular(before!)) this.old.set(p, from!);
        if (regular(before!) !== regular(after!)) this.dirs = undefined;
        if (selected(p) && (regular(before!) !== regular(after!) ||
            /(?:^|\/)(?:package\.json|go\.mod|Cargo\.toml|pyproject\.toml|[^/]+\.config\.[^/]+)$/.test(p))) {
          this.layoutChanged = true;
        }
        put(p, after!, to!);
        this.changed.push(p);
      }
      this.stats.changedEntries = this.changed.length;
    }
    if (reuse && !this.layoutChanged) this.entries = warm.entries;
    this.config = parseConfig('spannercg.json', this.readFile('spannercg.json') ?? '{}');
  }

  private load(ids: string[]) {
    if (!ids.length) return;
    const data = this.git(['cat-file','--batch'], ids.join('\n')+'\n');
    this.stats.batches++;
    let off = 0;
    for (const id of ids) {
      const end = data.indexOf(10,off);
      const [oid, type, size] = data.toString('ascii',off,end).split(' ');
      off = end+1;
      const next = off + Number(size);
      if (end < 0 || oid !== id || type !== 'blob' || data[next] !== 10) throw Error('Missing or truncated Git blob '+id);
      const text = data.toString('utf8',off,next);
      this.stats.blobs++;
      this.stats.bytes += next-off;
      this.cache.set(id,text);
      this.cached += text.length * 2 + 64;
      off = next+1;
    }
    while (this.cached > limit && this.cache.size > 1) {
      const id = this.cache.keys().next().value!;
      this.cached -= this.cache.get(id)!.length * 2 + 64;
      this.cache.delete(id);
    }
  }

  preload(paths: readonly string[]) {
    const ids = new Set<string>();
    for (const p of paths) {
      const id = this.blobs.get(p);
      if (id && !this.cache.has(id)) ids.add(id);
    }
    const batch = [...ids];
    for (let i=0; i<batch.length; i+=32) this.load(batch.slice(i,i+32));
  }
  private text(id?: string) {
    if (!id) return undefined;
    if (!this.cache.has(id)) this.load([id]);
    return this.cache.get(id);
  }
  paths() { return [...this.visible].sort(); }
  previousFile(p: string) { return this.text(this.old.get(p)); }
  fileExists(p: string) { return this.visible.has(p); }
  readFile(p: string) { return this.visible.has(p) ? this.text(this.blobs.get(p)) : undefined; }
  file(p: string) {
    const content = this.readFile(p);
    if (content === undefined) throw Error('Missing tracked blob: '+p);
    return {filePath:p, content, stats:{size:Buffer.byteLength(content), mtimeMs:0}, error:null};
  }
  list(dir: string) {
    if (!this.entries) {
      this.entries = new Map();
      for (let p of this.visible) {
        let directory = false;
        while (p !== '.') {
          const d = posix.dirname(p), name = posix.basename(p);
          let children = this.entries.get(d);
          if (!children) this.entries.set(d, children = new Map());
          if (children.has(name)) break;
          children.set(name, directory);
          p = d; directory = true;
        }
      }
    }
    return [...(this.entries.get(dir || '.') ?? [])].map(([name,d]) => ({name,isDirectory:()=>d}));
  }
  directoryExists(dir: string) { return this.list(dir).length > 0; }

  /** The compiler may read declarations beyond the published path subset. */
  compilerSource() {
    if (!this.dirs) {
      this.dirs = new Set(['.','']);
      for (const p of this.blobs.keys()) {
        for (let d=posix.dirname(p); !this.dirs.has(d); d=posix.dirname(d)) this.dirs.add(d);
      }
    }
    return {
      preload:(paths:readonly string[])=>this.preload(paths),
      readFile:(p:string)=>this.text(this.blobs.get(p)),
      fileExists:(p:string)=>this.blobs.has(p),
      directoryExists:(p:string)=>this.dirs!.has(p),
    };
  }
}
