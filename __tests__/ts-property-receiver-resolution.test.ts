/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { CodeGraph } from '../src';

describe('TypeScript this.<prop>.method() receiver type resolution (#52)', () => {
  let tmpDir: string;
  let cg: CodeGraph | null = null;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spannercg-ts-prop-'));
  });

  afterEach(() => {
    try { cg?.close(); } catch { /* ignore */ }
    cg = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeFiles(files: Record<string, string>): void {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf-8');
    }
  }

  async function indexAndLoadCalls(): Promise<
    Array<{ srcQn: string; tgtQn: string; tgtFile: string }>
  > {
    cg = await CodeGraph.init(tmpDir, { silent: true });
    await cg.indexAll();
    const db = (cg as unknown as { db: { db: { prepare(sql: string): { all(): unknown[] } } } }).db.db;
    const rows = db
      .prepare(
        `SELECT s.qualified_name AS srcQn, t.qualified_name AS tgtQn, t.file_path AS tgtFile
         FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'calls'`,
      )
      .all() as Array<{ srcQn: string; tgtQn: string; tgtFile: string }>;
    return rows;
  }

  function calleesFor(
    calls: Array<{ srcQn: string; tgtQn: string; tgtFile: string }>,
    srcSuffix: string,
  ): string[] {
    return calls
      .filter((c) => c.srcQn.endsWith(srcSuffix))
      .map((c) => c.tgtQn)
      .sort();
  }

  it('resolves constructor-injected NestJS services by declared type when method names match (#52)', async () => {
    writeFiles({
      'src/user.repository.ts': `
export class UserRepository {
  save(name: string) { return name; }
}
`,
      'src/user.service.ts': `
import { UserRepository } from "./user.repository";
export class UserService {
  constructor(private _userRepository: UserRepository) {}
  save(name: string) { return this._userRepository.save(name); }
}
`,
      'src/user.controller.ts': `
import { UserService } from "./user.service";
export class UserController {
  constructor(private _userService: UserService) {}
  create() { return this._userService.save("a"); }
}
`,
    });

    const calls = await indexAndLoadCalls();

    const serviceCallees = calleesFor(calls, 'UserService::save');
    expect(serviceCallees).toContain('UserRepository::save');
    expect(serviceCallees).not.toContain('UserService::save');

    const controllerCallees = calleesFor(calls, 'UserController::create');
    expect(controllerCallees).toContain('UserService::save');
    expect(controllerCallees).not.toContain('UserRepository::save');
  });

  it('resolves decorated constructor params, typed fields, #private fields, non-null/optional calls, and classic assignments', async () => {
    writeFiles({
      'src/alpha.ts': `
export class AlphaStore {
  write(x: string) { return x; }
}
`,
      'src/beta.ts': `
export class BetaStore {
  write(x: string) { return x; }
}
`,
      'src/gamma.ts': `
export class GammaStore {
  write(x: string) { return x; }
}
`,
      'src/delta.ts': `
export class DeltaStore {
  write(x: string) { return x; }
}
`,
      'src/orchestrator.ts': `
import { AlphaStore } from "./alpha";
import { BetaStore } from "./beta";
import { GammaStore } from "./gamma";
import { DeltaStore } from "./delta";

export class Orchestrator {
  private readonly beta?: BetaStore | null;
  #gamma: GammaStore;
  private delta;

  constructor(
    @Inject("ALPHA") private readonly alpha: AlphaStore,
    beta: BetaStore,
    gamma: GammaStore,
    d: DeltaStore,
  ) {
    this.beta = beta;
    this.#gamma = gamma;
    this.delta = d;
  }

  writeAlpha() { return this.alpha.write("a"); }
  writeBeta() { return this.beta!.write("b"); }
  writeBetaOpt() { return this.beta?.write("b2"); }
  writeGamma() { return this.#gamma.write("c"); }
  writeDelta() { return this.delta.write("d"); }
}
`,
    });

    const calls = await indexAndLoadCalls();

    expect(calleesFor(calls, 'Orchestrator::writeAlpha')).toEqual(['AlphaStore::write']);
    expect(calleesFor(calls, 'Orchestrator::writeBeta')).toEqual(['BetaStore::write']);
    expect(calleesFor(calls, 'Orchestrator::writeBetaOpt')).toEqual(['BetaStore::write']);
    expect(calleesFor(calls, 'Orchestrator::writeGamma')).toEqual(['GammaStore::write']);
    expect(calleesFor(calls, 'Orchestrator::writeDelta')).toEqual(['DeltaStore::write']);
  });

  it('scopes field inference to the enclosing class and handles import aliases + path disambiguation', async () => {
    writeFiles({
      'src/auth/repo.ts': `
export class Repo {
  save() { return "auth"; }
}
`,
      'src/billing/repo.ts': `
export class Repo {
  save() { return "billing"; }
}
`,
      'src/multi.ts': `
import { Repo as AuthRepo } from "./auth/repo";
import { Repo as BillingRepo } from "./billing/repo";

export class AuthService {
  constructor(private _repo: AuthRepo) {}
  save() { return this._repo.save(); }
}

export class BillingService {
  constructor(private _repo: BillingRepo) {}
  save() { return this._repo.save(); }
}
`,
    });

    const calls = await indexAndLoadCalls();

    const authFiles = calls
      .filter((c) => c.srcQn.endsWith('AuthService::save'))
      .map((c) => c.tgtFile.replace(/\\/g, '/'));
    const billingFiles = calls
      .filter((c) => c.srcQn.endsWith('BillingService::save'))
      .map((c) => c.tgtFile.replace(/\\/g, '/'));

    expect(authFiles).toEqual(['src/auth/repo.ts']);
    expect(billingFiles).toEqual(['src/billing/repo.ts']);
  });

  it('does not invent false edges for external types or ambiguous multi-class unions', async () => {
    writeFiles({
      'src/service.ts': `
import { ExternalClient } from "external-pkg";

export class ServiceA {
  save() { return "a"; }
}
export class ServiceB {
  save() { return "b"; }
}

export class Consumer {
  private unionSvc: ServiceA | ServiceB;
  constructor(
    private ext: ExternalClient,
    unionSvc: ServiceA | ServiceB,
  ) {
    this.unionSvc = unionSvc;
  }
  save() {
    this.ext.save();
    this.unionSvc.save();
  }
}
`,
    });

    const calls = await indexAndLoadCalls();

    expect(calleesFor(calls, 'Consumer::save')).toEqual([]);
  });

  it('resolves inherited methods on supertypes via conformance pass', async () => {
    writeFiles({
      'src/base.repository.ts': `
export class BaseRepository {
  findById(id: string) { return id; }
}
`,
      'src/user.repository.ts': `
import { BaseRepository } from "./base.repository";
export class UserRepository extends BaseRepository {
  save(name: string) { return name; }
}
`,
      'src/user.service.ts': `
import { UserRepository } from "./user.repository";
export class UserService {
  constructor(private _repo: UserRepository) {}
  getUser(id: string) { return this._repo.findById(id); }
}
`,
    });

    const calls = await indexAndLoadCalls();

    expect(calleesFor(calls, 'UserService::getUser')).toEqual(['BaseRepository::findById']);
  });
});
