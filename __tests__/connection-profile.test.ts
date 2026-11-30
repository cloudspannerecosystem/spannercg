/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_OMNI_ENDPOINT,
  DEFAULT_OMNI_PORT,
  SpannerConfigError,
  resolveConnectionProfile,
  toConnectionProfile,
  fromConnectionProfile,
  isOmniConfig,
  formatSpannerBackendLabel,
  serializePushWorkerProfile,
  parsePushWorkerProfile,
} from '../src/db/connection-profile';
import { writeGlobalConfig, writeConnectionProfile } from '../src/setup/global-config';

describe('resolveConnectionProfile (2-layer backend resolution)', () => {
  let configHome: string;

  beforeEach(() => {
    configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-conn-prof-'));
  });

  afterEach(() => {
    fs.rmSync(configHome, { recursive: true, force: true });
  });

  const makeEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
    XDG_CONFIG_HOME: configHome,
    APPDATA: configHome,
    ...extra,
  });

  it('returns null when neither env nor config.json is present', () => {
    expect(resolveConnectionProfile(makeEnv())).toBeNull();
  });

  it('resolves file-only cloud (implicit and explicit backend) and file-only omni', () => {
    const env = makeEnv();
    writeGlobalConfig({ project: 'p1', instance: 'i1', registryDatabase: 'reg-1' }, env);
    expect(resolveConnectionProfile(env)).toEqual({
      source: 'file',
      registryDatabase: 'reg-1',
      profile: { backend: 'cloud', project: 'p1', instance: 'i1' },
    });

    writeConnectionProfile({ backend: 'omni', endpoint: '127.0.0.1:15000', project: 'default', instance: 'default' }, { registryDatabase: 'reg-omni' }, env);
    expect(resolveConnectionProfile(env)).toEqual({
      source: 'file',
      registryDatabase: 'reg-omni',
      profile: { backend: 'omni', endpoint: '127.0.0.1:15000', project: 'default', instance: 'default' },
    });
  });

  it('resolves env-only cloud and env-only omni (with default localhost:15000 when endpoint omitted)', () => {
    expect(
      resolveConnectionProfile(
        makeEnv({
          SPANNERCG_SPANNER_PROJECT: 'env-p',
          SPANNERCG_SPANNER_INSTANCE: 'env-i',
        })
      )
    ).toEqual({
      source: 'env',
      profile: { backend: 'cloud', project: 'env-p', instance: 'env-i' },
    });

    expect(
      resolveConnectionProfile(
        makeEnv({
          SPANNERCG_SPANNER_BACKEND: 'omni',
        })
      )
    ).toEqual({
      source: 'env',
      profile: { backend: 'omni', endpoint: DEFAULT_OMNI_ENDPOINT, project: 'default', instance: 'default' },
    });

    expect(
      resolveConnectionProfile(
        makeEnv({
          SPANNERCG_SPANNER_BACKEND: 'omni',
          SPANNERCG_SPANNER_ENDPOINT: 'http://[::1]:15000/',
          SPANNERCG_SPANNER_PROJECT: 'default',
          SPANNERCG_SPANNER_INSTANCE: 'default',
        })
      )
    ).toEqual({
      source: 'env',
      profile: { backend: 'omni', endpoint: '[::1]:15000', project: 'default', instance: 'default' },
    });
  });

  it('Layer 1 is All-from-Env OR All-from-File — never merges config.json with Layer 1 env vars', () => {
    const envBase = makeEnv();
    // Machine config has omni configured:
    writeConnectionProfile({ backend: 'omni', endpoint: 'localhost:15000', project: 'default', instance: 'default' }, { registryDatabase: 'file-reg' }, envBase);

    // Setting SPANNERCG_SPANNER_INSTANCE in env switches Layer 1 completely to env (cloud) —
    // config.json's backend: 'omni' and endpoint are NOT inherited!
    const res = resolveConnectionProfile(
      makeEnv({
        SPANNERCG_SPANNER_INSTANCE: 'cloud-inst',
        SPANNERCG_SPANNER_PROJECT: 'cloud-proj',
      })
    );
    expect(res).toEqual({
      source: 'env',
      profile: { backend: 'cloud', project: 'cloud-proj', instance: 'cloud-inst' },
    });

    // Conversely, if machine config has cloud configured and env sets SPANNERCG_SPANNER_BACKEND=omni,
    // config.json's project/instance do NOT cause an omni validation failure:
    writeConnectionProfile({ backend: 'cloud', project: 'file-proj', instance: 'file-inst' }, {}, envBase);
    const omniRes = resolveConnectionProfile(
      makeEnv({
        SPANNERCG_SPANNER_BACKEND: 'omni',
      })
    );
    expect(omniRes).toEqual({
      source: 'env',
      profile: { backend: 'omni', endpoint: 'localhost:15000', project: 'default', instance: 'default' },
    });
  });

  it('Layer 2 selectors (SPANNERCG_SPANNER_DATABASE, SPANNERCG_REGISTRY_DATABASE, SPANNERCG_REGISTRY_REPO_ID) work atop file Layer 1 without switching to env', () => {
    const envBase = makeEnv();
    writeConnectionProfile({ backend: 'omni', endpoint: 'localhost:15000', project: 'default', instance: 'default' }, { registryDatabase: 'file-reg' }, envBase);

    const res = resolveConnectionProfile(
      makeEnv({
        SPANNERCG_SPANNER_DATABASE: 'cg-my-repo',
        SPANNERCG_REGISTRY_REPO_ID: 'acme/my-repo',
        SPANNERCG_REGISTRY_DATABASE: 'override-reg',
      })
    );
    expect(res).toEqual({
      source: 'file',
      registryDatabase: 'override-reg',
      profile: { backend: 'omni', endpoint: 'localhost:15000', project: 'default', instance: 'default' },
    });
  });

  describe('fail-closed invalid environment combinations', () => {
    it('rejects SPANNERCG_SPANNER_ENDPOINT without SPANNERCG_SPANNER_BACKEND=omni', () => {
      expect(() =>
        resolveConnectionProfile(
          makeEnv({
            SPANNERCG_SPANNER_ENDPOINT: 'localhost:15000',
          })
        )
      ).toThrow(SpannerConfigError);

      expect(() =>
        resolveConnectionProfile(
          makeEnv({
            SPANNERCG_SPANNER_BACKEND: 'cloud',
            SPANNERCG_SPANNER_INSTANCE: 'inst-1',
            SPANNERCG_SPANNER_ENDPOINT: 'localhost:15000',
          })
        )
      ).toThrow(/requires SPANNERCG_SPANNER_BACKEND=omni/);
    });

    it('rejects SPANNERCG_SPANNER_BACKEND=cloud (orSPANNERCG_SPANNER_PROJECT alone) without SPANNERCG_SPANNER_INSTANCE', () => {
      expect(() =>
        resolveConnectionProfile(
          makeEnv({
            SPANNERCG_SPANNER_BACKEND: 'cloud',
          })
        )
      ).toThrow(/SPANNERCG_SPANNER_INSTANCE is required/);

      expect(() =>
        resolveConnectionProfile(
          makeEnv({
            SPANNERCG_SPANNER_PROJECT: 'proj-only',
          })
        )
      ).toThrow(/SPANNERCG_SPANNER_INSTANCE is required/);
    });

    it('rejects SPANNERCG_SPANNER_BACKEND=omni with non-default project or instance', () => {
      expect(() =>
        resolveConnectionProfile(
          makeEnv({
            SPANNERCG_SPANNER_BACKEND: 'omni',
            SPANNERCG_SPANNER_PROJECT: 'custom-proj',
          })
        )
      ).toThrow(/fixed project "default"/);

      expect(() =>
        resolveConnectionProfile(
          makeEnv({
            SPANNERCG_SPANNER_BACKEND: 'omni',
            SPANNERCG_SPANNER_INSTANCE: 'custom-inst',
          })
        )
      ).toThrow(/fixed instance "default"/);
    });

    it('rejects unknown SPANNERCG_SPANNER_BACKEND values', () => {
      expect(() =>
        resolveConnectionProfile(
          makeEnv({
            SPANNERCG_SPANNER_BACKEND: 'emulator',
          })
        )
      ).toThrow(/Invalid SPANNERCG_SPANNER_BACKEND="emulator"/);
    });

    it('rejects removed SPANNERCG_REGISTRY_{PROJECT,INSTANCE,ENDPOINT} variables', () => {
      for (const removedKey of [
        'SPANNERCG_REGISTRY_PROJECT',
        'SPANNERCG_REGISTRY_INSTANCE',
        'SPANNERCG_REGISTRY_ENDPOINT',
      ]) {
        expect(() =>
          resolveConnectionProfile(
            makeEnv({
              [removedKey]: 'some-value',
            })
          )
        ).toThrow(new RegExp(`${removedKey} has been removed`));
      }
    });
  });

  describe('fail-closed malformed config.json combinations', () => {
    const writeRaw = (obj: object) => {
      const d = path.join(configHome, 'spannercg');
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify(obj));
    };

    it('rejects endpoint in config.json without backend: "omni"', () => {
      writeRaw({ instance: 'i1', endpoint: 'localhost:15000' });
      expect(() => resolveConnectionProfile(makeEnv())).toThrow(/"endpoint" is set without "backend": "omni"/);
    });

    it('rejects unknown backend in config.json', () => {
      writeRaw({ backend: 'postgres', instance: 'i1' });
      expect(() => resolveConnectionProfile(makeEnv())).toThrow(/Invalid backend "postgres"/);
    });

    it('rejects backend: "omni" with non-default project or instance in config.json', () => {
      writeRaw({ backend: 'omni', endpoint: 'localhost:15000', project: 'my-proj' });
      expect(() => resolveConnectionProfile(makeEnv())).toThrow(/must be omitted or "default"/);

      writeRaw({ backend: 'omni', endpoint: 'localhost:15000', instance: 'my-inst' });
      expect(() => resolveConnectionProfile(makeEnv())).toThrow(/must be omitted or "default"/);
    });

    it('rejects backend: "cloud" without instance in config.json', () => {
      writeRaw({ backend: 'cloud', project: 'my-proj' });
      expect(() => resolveConnectionProfile(makeEnv())).toThrow(/"instance" is required/);
    });

    it('emits a warning on stderr and returns null when config.json contains corrupt JSON', () => {
      const d = path.join(configHome, 'spannercg');
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'config.json'), '{not-valid-json');
      const chunks: string[] = [];
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        chunks.push(String(chunk));
        return true;
      }) as typeof process.stderr.write;
      try {
        expect(resolveConnectionProfile(makeEnv())).toBeNull();
        expect(chunks.join('')).toMatch(/Warning:.*corrupt JSON.*config\.json/);
      } finally {
        process.stderr.write = origWrite;
      }
    });
  });
});

describe('toConnectionProfile / fromConnectionProfile / push worker serialization', () => {
  it('converts cloud and omni configs to and from SpannerConnectionProfile', () => {
    const cloudCfg = { backend: 'cloud' as const, gcpProjectId: 'p1', instance: 'i1', database: 'db1' };
    const cloudProf = toConnectionProfile(cloudCfg);
    expect(cloudProf).toEqual({ backend: 'cloud', project: 'p1', instance: 'i1' });
    expect(fromConnectionProfile(cloudProf, 'db1')).toEqual({
      backend: 'cloud',
      gcpProjectId: 'p1',
      instance: 'i1',
      database: 'db1',
    });
    expect(isOmniConfig(cloudCfg)).toBe(false);
    expect(formatSpannerBackendLabel(cloudCfg)).toBe('instance i1');

    const omniCfg = {
      backend: 'omni' as const,
      instance: 'default',
      database: 'db1',
      endpoint: 'localhost:15000',
    };
    const omniProf = toConnectionProfile(omniCfg);
    expect(omniProf).toEqual({
      backend: 'omni',
      endpoint: 'localhost:15000',
      project: 'default',
      instance: 'default',
    });
    expect(fromConnectionProfile(omniProf, 'db1')).toEqual({
      backend: 'omni',
      gcpProjectId: 'default',
      instance: 'default',
      database: 'db1',
      endpoint: 'localhost:15000',
    });
    expect(isOmniConfig(omniCfg)).toBe(true);
    expect(formatSpannerBackendLabel(omniCfg)).toBe(`omni @ localhost:${DEFAULT_OMNI_PORT}`);
  });

  it('rejects endpoint without backend: "omni", or with non-default instance/gcpProjectId in toConnectionProfile', () => {
    expect(() =>
      toConnectionProfile({ instance: 'default', endpoint: 'localhost:15000' })
    ).toThrow(/requires backend: "omni"/);
    expect(isOmniConfig({ instance: 'default', endpoint: 'localhost:15000' })).toBe(false);
    expect(() =>
      toConnectionProfile({ backend: 'omni', instance: 'custom-inst', endpoint: 'localhost:15000' })
    ).toThrow(SpannerConfigError);
    expect(() =>
      toConnectionProfile({
        backend: 'omni',
        instance: 'default',
        gcpProjectId: 'custom-proj',
        endpoint: 'localhost:15000',
      })
    ).toThrow(SpannerConfigError);
  });

  it('round-trips serializePushWorkerProfile / parsePushWorkerProfile and rejects invalid payloads', () => {
    const cloudJson = serializePushWorkerProfile({ backend: 'cloud', project: 'p', instance: 'i' });
    expect(parsePushWorkerProfile(cloudJson)).toEqual({ backend: 'cloud', project: 'p', instance: 'i' });

    const omniJson = serializePushWorkerProfile({
      backend: 'omni',
      endpoint: '127.0.0.1:15000',
      project: 'default',
      instance: 'default',
    });
    expect(parsePushWorkerProfile(omniJson)).toEqual({
      backend: 'omni',
      endpoint: '127.0.0.1:15000',
      project: 'default',
      instance: 'default',
    });

    expect(() => parsePushWorkerProfile(undefined)).toThrow(/Missing SPANNERCG_PUSHW_PROFILE/);
    expect(() => parsePushWorkerProfile('{bad json')).toThrow(/Malformed SPANNERCG_PUSHW_PROFILE/);
    expect(() =>
      parsePushWorkerProfile(JSON.stringify({ backend: 'omni', endpoint: '10.0.0.1:15000' }))
    ).toThrow(SpannerConfigError);
    expect(() =>
      parsePushWorkerProfile(JSON.stringify({ backend: 'cloud' }))
    ).toThrow(SpannerConfigError);
  });
});
