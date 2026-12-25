/**
 * Local mounted-repo registry used by the Docker multi-repo MCP surface.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  formatLocalRepoList,
  listLocalRepos,
  localReposConfigured,
  parseLocalRepoPaths,
  resolveLocalRepo,
} from '../src/local-repos';
import { ToolHandler } from '../src/mcp/tools';

const ENV = 'SPANNERCG_LOCAL_REPOS';
const TOOLS = 'SPANNERCG_MCP_TOOLS';

describe('local repo registry', () => {
  const originalRepos = process.env[ENV];
  const originalTools = process.env[TOOLS];
  const dirs: string[] = [];

  afterEach(() => {
    if (originalRepos === undefined) delete process.env[ENV];
    else process.env[ENV] = originalRepos;
    delete process.env.SPANNERCG_LOCAL_REPOS_FILE;
    if (originalTools === undefined) delete process.env[TOOLS];
    else process.env[TOOLS] = originalTools;
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  function tempRepo(name: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spannercg-repos-'));
    dirs.push(root);
    const repo = path.join(root, name);
    fs.mkdirSync(repo);
    return repo;
  }

  it('parses a comma-separated path list and drops duplicates', () => {
    const a = tempRepo('alpha');
    const b = tempRepo('beta');
    expect(parseLocalRepoPaths(` ${a} , ${b}, ${a} `)).toEqual([path.resolve(a), path.resolve(b)]);
  });

  it('reads the repo list from the container file when the env var is unset', () => {
    const a = tempRepo('alpha');
    const file = path.join(path.dirname(a), 'repos.txt');
    delete process.env[ENV];
    process.env.SPANNERCG_LOCAL_REPOS_FILE = file;
    fs.writeFileSync(file, `${a}\n`);
    try {
      expect(localReposConfigured()).toBe(true);
      expect(listLocalRepos().map((repo) => repo.name)).toEqual(['alpha']);
    } finally {
      delete process.env.SPANNERCG_LOCAL_REPOS_FILE;
    }
  });

  it('names each repo by its folder and resolves that name', () => {
    const a = tempRepo('alpha');
    const b = tempRepo('beta');
    process.env[ENV] = `${a},${b}`;
    expect(localReposConfigured()).toBe(true);
    expect(listLocalRepos().map((repo) => repo.name)).toEqual(['alpha', 'beta']);
    expect(resolveLocalRepo('beta')?.path).toBe(path.resolve(b));
    expect(formatLocalRepoList(listLocalRepos())).toContain('alpha');
  });

  it('rejects two mounts that share a folder name', () => {
    const left = tempRepo('same');
    const rightRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'spannercg-repos-'));
    dirs.push(rightRoot);
    const right = path.join(rightRoot, 'same');
    fs.mkdirSync(right);
    process.env[ENV] = `${left},${right}`;
    expect(() => listLocalRepos()).toThrow(/share the name "same"/);
  });

  it('lists list_repos and requires repo on query tools', async () => {
    const a = tempRepo('alpha');
    process.env[ENV] = a;
    process.env[TOOLS] = 'explore,node,callers,impact';
    const listed = await new ToolHandler(null).getTools();
    expect(listed.map((tool) => tool.name).sort()).toEqual([
      'spannercg_explore',
      'spannercg_impact',
      'spannercg_callers',
      'spannercg_list_repos',
      'spannercg_node',
    ].sort());
    const explore = listed.find((tool) => tool.name === 'spannercg_explore')!;
    expect(explore.inputSchema.required).toContain('repo');
    expect(explore.inputSchema.required).toContain('query');
    const list = listed.find((tool) => tool.name === 'spannercg_list_repos')!;
    expect(list.inputSchema.required ?? []).not.toContain('repo');
  });

  it('asks for repo when a query omits it', async () => {
    const a = tempRepo('alpha');
    process.env[ENV] = a;
    process.env[TOOLS] = 'explore,list_repos';
    const missing = await new ToolHandler(null).execute('spannercg_explore', { query: 'Main' });
    expect(missing.content[0]!.text).toMatch(/Pass `repo`/);
    const listed = await new ToolHandler(null).execute('spannercg_list_repos', {});
    expect(listed.content[0]!.text).toContain('alpha');
  });
});
