/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

const readJSON = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const relative = (root: string, file: string) => path.relative(root, file).split(path.sep).join('/');

function manifest(dir: string): { name: string; version: string } {
  const { name, version } = readJSON(path.join(dir, 'package.json'));
  // The name becomes part of a filesystem path. Allow only a bare or scoped package.
  if (typeof name !== 'string' || !/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(name) ||
      typeof version !== 'string' || !version) throw new Error('Invalid package name or version');
  return { name, version };
}

function diagnostic(root: string, d: ts.Diagnostic) {
  const position = d.file && d.start !== undefined && d.file.getLineAndCharacterOfPosition(d.start);
  return {
    code: d.code, message: ts.flattenDiagnosticMessageText(d.messageText, '\n').replaceAll(root + path.sep, ''),
    file: d.file && relative(root, d.file.fileName),
    line: position ? position.line + 1 : undefined,
    column: position ? position.character + 1 : undefined,
  };
}

export interface ConsumerCheck {
  project: string;
  installed?: string;
  status: 'regression' | 'unknown' | 'clean';
  reason?: string;
  imports: string[];
  diagnostics: ReturnType<typeof diagnostic>[];
}

// Preserve compiler order even when the same message recurs at non-adjacent sites.
export function groupDiagnostics(diagnostics: ConsumerCheck['diagnostics']) {
  type Site = [index: number, file?: string, line?: number, column?: number];
  const groups = new Map<string, { code: number; message: string; sites: Site[] }>();
  diagnostics.forEach(({ code, message, file, line, column }, index) => {
    const key = JSON.stringify([code, message]);
    let group = groups.get(key);
    if (!group) {
      group = { code, message, sites: [] };
      groups.set(key, group);
    }
    group.sites.push([index, file, line, column]);
  });
  return [...groups.values()];
}

// Keep compiler-visible paths in the consumer. Replace the entire package tree
// (including exports and deleted files) without changing either checkout.
function check(root: string, config: ts.ParsedCommandLine, name: string, installed: string, candidate?: string) {
  const { options } = config;
  const host = ts.createCompilerHost(options);
  host.getCurrentDirectory = () => root;
  // Keep nested dependencies from the consumer's install, even when the
  // producer's own checkout has a different node_modules.
  const nested = path.join(installed, 'node_modules');
  const inside = (p: string) => (p === installed || p.startsWith(installed + path.sep)) &&
    p !== nested && !p.startsWith(nested + path.sep);
  if (candidate) {
    const redirect = (file: string) => {
      const p = path.resolve(file);
      return inside(p) ? path.join(candidate, path.relative(installed, p)) : file;
    };
    host.fileExists = p => ts.sys.fileExists(redirect(p));
    host.directoryExists = p => ts.sys.directoryExists(redirect(p));
    host.readFile = p => ts.sys.readFile(redirect(p));
    host.getDirectories = p => ts.sys.getDirectories(redirect(p));
    const realpath = host.realpath!;
    host.realpath = p => inside(path.resolve(p)) ? p : realpath(p);
  }

  const imports = new Set<string>();
  const bindings = new Set<string>();
  let incomplete = false;
  const cache = ts.createModuleResolutionCache(root, host.getCanonicalFileName, options);
  host.resolveModuleNameLiterals = (names, from, ref, opts, source) => names.map(literal => {
    const result = ts.resolveModuleName(literal.text, from, opts, host, cache, ref,
      ts.getModeForUsageLocation(source, literal, opts));
    const target = result.resolvedModule?.resolvedFileName;
    // skipLibCheck can silently turn a missing re-export into 'any'.
    if (inside(path.resolve(from)) && !target) incomplete = true;
    if (literal.text === name || literal.text.startsWith(name + '/')) {
      const file = relative(root, from);
      if (!file.startsWith('../') && !file.split('/').includes('node_modules')) {
        const unchecked = (source.isDeclarationFile && opts.skipLibCheck) ||
          (/\.[cm]?jsx?$/i.test(file) && !opts.checkJs) ||
          /@ts-nocheck\b/.test(source.text.slice(0, source.statements[0]?.getStart(source)));
        if (!target || !inside(path.resolve(target)) || !/\.[cm]?tsx?$/i.test(target) || unchecked) {
          incomplete = true;
        } else {
          imports.add(file);
          bindings.add(JSON.stringify([file, literal.pos, literal.text]));
        }
      }
    }
    return result;
  });
  const program = ts.createProgram(config.fileNames, options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program).map(d => diagnostic(root, d));
  return { imports: [...imports].sort(), bindings, incomplete, diagnostics };
}

export function verifyChange(candidateDir: string, projects: string[]) {
  return verifyChanges([candidateDir], projects)[0]!;
}

/** Compare proposals on fixed checkouts. Reuse only the installed check within
 * this batch. Each candidate gets a fresh program and module resolution cache. */
export function verifyChanges(candidateDirs: string[], projects: string[]) {
  const baselines = new Map<string, ReturnType<typeof check>>();
  return candidateDirs.map(dir => verifyCandidate(dir, projects, baselines));
}

function verifyCandidate(candidateDir: string, projects: string[], baselines: Map<string, ReturnType<typeof check>>) {
  const candidate = fs.realpathSync(candidateDir);
  const pkg = manifest(candidate);
  const consumers = projects.map((project): ConsumerCheck => {
    const result: ConsumerCheck = { project, status: 'unknown', imports: [], diagnostics: [] };
    try {
      const root = fs.realpathSync(project);
      const key = 'node_modules/' + pkg.name;
      const installed = path.join(root, key);
      const baseline = manifest(installed);
      if (baseline.name !== pkg.name || fs.realpathSync(installed) !== installed) {
        throw new Error('Expected a direct, non-linked installation of ' + pkg.name);
      }
      result.installed = baseline.version;
      const lock = path.join(root, 'package-lock.json');
      if (fs.existsSync(lock)) {
        const data = readJSON(lock);
        const entry = data.packages ? data.packages[key] : data.dependencies?.[pkg.name];
        if (entry?.version !== baseline.version) throw new Error('Installation differs from package-lock.json');
      }
      const config = ts.getParsedCommandLineOfConfigFile(path.join(root, 'tsconfig.json'),
        { noEmit: true, traceResolution: false }, {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic(d) { throw new Error(diagnostic(root, d).message); },
        });
      if (!config || config.errors.length) {
        result.diagnostics = config?.errors.map(d => diagnostic(root, d)) ?? [];
        throw new Error('Invalid tsconfig.json');
      }
      if (config.projectReferences?.length || config.options.noCheck || config.options.noResolve) {
        throw new Error('Specify a single project with type checking enabled');
      }

      // The absolute install path identifies both the real consumer root and package.
      const before = baselines.get(installed) ?? check(root, config, pkg.name, installed);
      baselines.set(installed, before);
      result.imports = [...before.imports];
      if (before.diagnostics.length) {
        result.diagnostics = before.diagnostics.map(d => ({ ...d }));
        throw new Error('Baseline failed');
      }
      if (!before.imports.length) throw new Error('No direct consumer import resolved to the installed package');

      const after = check(root, config, pkg.name, installed, candidate);
      result.diagnostics = after.diagnostics;
      if (after.diagnostics.length) result.status = 'regression';
      else if (before.incomplete || after.incomplete || [...before.bindings].some(b => !after.bindings.has(b))) {
        result.reason = 'Incomplete type or import evidence';
      } else result.status = 'clean';
    } catch (error) {
      result.reason = error instanceof Error ? error.message : String(error);
    }
    return result;
  });
  return { candidate: pkg, typescript: ts.version, consumers };
}
