/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as grpc from '@grpc/grpc-js';
import * as http from 'http';
import * as net from 'net';
import {
  SPANNERCG_USER_AGENT,
  createSpannerClient,
  loadSpannerClient,
  checkOmniHealth,
  ensureOmniHealthy,
  ensureProfileHealthy,
  invalidateOmniHealthCache,
  recordOmniRpcError,
  recordProfileRpcError,
  withOmniHealthWatch,
  __setSpannerModuleForTests,
} from '../src/db/spanner-client';
import {
  DEFAULT_OMNI_PORT,
  SpannerConfigError,
  parseOmniEndpoint,
} from '../src/db/connection-profile';
import { SpannerStore } from '../src/db/spanner-store';
import { RegistryStore } from '../src/registry/registry-store';
import { SpannerBackendError } from '../src/errors';
import CodeGraph from '../src/index';
import { makeSourceProvider } from '../src/mcp/source-provider';

describe('parseOmniEndpoint (table-driven validation)', () => {
  it.each([
    ['localhost:15000', { host: 'localhost', port: 15000, normalized: 'localhost:15000', warning: undefined }],
    ['127.0.0.1:15000', { host: '127.0.0.1', port: 15000, normalized: '127.0.0.1:15000', warning: undefined }],
    ['127.0.0.2:15000', { host: '127.0.0.2', port: 15000, normalized: '127.0.0.2:15000', warning: undefined }],
    ['[::1]:15000', { host: '::1', port: 15000, normalized: '[::1]:15000', warning: undefined }],
    ['::1', { host: '::1', port: DEFAULT_OMNI_PORT, normalized: '[::1]:15000', warning: undefined }],
    ['http://localhost:15000/', { host: 'localhost', port: 15000, normalized: 'localhost:15000', warning: undefined }],
    ['grpc://127.0.0.1:15000', { host: '127.0.0.1', port: 15000, normalized: '127.0.0.1:15000', warning: undefined }],
    ['localhost', { host: 'localhost', port: DEFAULT_OMNI_PORT, normalized: 'localhost:15000', warning: undefined }],
  ])('accepts valid loopback endpoint %s', (input, expected) => {
    expect(parseOmniEndpoint(input)).toEqual(expected);
  });

  it('includes actionable warnings for PGAdapter (:5432) and Omni web console (:15026)', () => {
    const pg = parseOmniEndpoint('localhost:5432');
    expect(pg.port).toBe(5432);
    expect(pg.portWarning).toMatch(/5432 is PGAdapter.*15000/);

    const ui = parseOmniEndpoint('localhost:15026');
    expect(ui.port).toBe(15026);
    expect(ui.portWarning).toMatch(/15026 is the Omni web console.*15000/);
  });

  it.each([
    ['', /endpoint cannot be empty/],
    ['0.0.0.0:15000', /is a listen address/],
    ['[::]:15000', /is a listen address/],
    ['::', /is a listen address/],
    ['10.0.0.1:15000', /local single-machine use only/],
    ['host.docker.internal:15000', /local single-machine use only/],
    ['omni.internal.corp:15000', /local single-machine use only/],
    ['https://localhost:15000', /plaintext loopback/],
    ['http://user@localhost:15000', /URL userinfo/],
    ['localhost:15000/v1', /paths \(\/\)/],
    ['localhost:15000?foo=1', /queries \(\?\)/],
    ['localhost:15000#frag', /fragments \(#\)/],
    ['localhost:0', /Invalid port "0"/],
    ['localhost:70000', /Invalid port "70000"/],
    ['localhost:abc', /Invalid port "abc"/],
  ])('rejects invalid endpoint %s with SpannerConfigError', (input, pattern) => {
    expect(() => parseOmniEndpoint(input)).toThrow(SpannerConfigError);
    expect(() => parseOmniEndpoint(input)).toThrow(pattern);
  });
});

describe('createSpannerClient (SDK options wiring & guards)', () => {
  const savedMux = process.env.GOOGLE_CLOUD_SPANNER_MULTIPLEXED_SESSIONS;

  afterEach(() => {
    __setSpannerModuleForTests(null);
    if (savedMux === undefined) delete process.env.GOOGLE_CLOUD_SPANNER_MULTIPLEXED_SESSIONS;
    else process.env.GOOGLE_CLOUD_SPANNER_MULTIPLEXED_SESSIONS = savedMux;
  });

  it('wires Omni options (apiEndpoint, port, projectId="default", sslCreds, disableBuiltInMetrics=true, userAgent, write-deadline clientConfig, and bracketed IPv6 apiEndpoint)', () => {
    const capturedOpts: Array<Record<string, unknown>> = [];
    const capturedInstances: string[] = [];

    class FakeSpanner {
      constructor(opts?: Record<string, unknown>) {
        capturedOpts.push(opts ?? {});
      }
      instance(name: string) {
        capturedInstances.push(name);
        return {
          database: (dbName: string) => ({ name: dbName, close: async () => {} }),
        };
      }
      close() {}
    }

    __setSpannerModuleForTests({ Spanner: FakeSpanner as never, MutationGroup: class {} as never });

    const handle = createSpannerClient({ backend: 'omni', endpoint: 'http://127.0.0.1:15000/' });
    expect(handle.profile).toEqual({
      backend: 'omni',
      endpoint: '127.0.0.1:15000',
      project: 'default',
      instance: 'default',
    });
    handle.instance('default');
    expect(capturedInstances).toEqual(['default']);
    expect(capturedOpts).toHaveLength(1);

    const opts = capturedOpts[0]!;
    expect(opts.apiEndpoint).toBe('127.0.0.1');
    expect(opts.port).toBe(15000);
    expect(opts.projectId).toBe('default');
    expect(opts.disableBuiltInMetrics).toBe(true);
    expect(opts.userAgent).toBe(SPANNERCG_USER_AGENT);
    expect(opts.sslCreds).toBeDefined();
    expect(opts['grpc.enable_http_proxy']).toBe(0);

    const spannerCfg = (
      opts.clientConfig as {
        interfaces: Record<
          string,
          { methods: Record<string, { timeout_millis?: number }> }
        >;
      }
    ).interfaces['google.spanner.v1.Spanner']!;
    expect(spannerCfg.methods.Commit?.timeout_millis).toBe(120_000);
    expect(spannerCfg.methods.BatchWrite?.timeout_millis).toBe(120_000);

    // IPv6 loopback must pass apiEndpoint: '[::1]' so google-gax concatenates
    // '[::1]:15000' (valid host:port for @grpc/grpc-js splitHostPort):
    createSpannerClient({ backend: 'omni', endpoint: '[::1]:15000' });
    const v6Opts = capturedOpts[1]!;
    expect(v6Opts.apiEndpoint).toBe('[::1]');
    expect(v6Opts.port).toBe(15000);
  });

  it('wires Cloud options (projectId, userAgent) with sslCreds, apiEndpoint, and disableBuiltInMetrics undefined', () => {
    const capturedOpts: Array<Record<string, unknown>> = [];
    const capturedInstances: string[] = [];

    class FakeSpanner {
      constructor(opts?: Record<string, unknown>) {
        capturedOpts.push(opts ?? {});
      }
      instance(name: string) {
        capturedInstances.push(name);
        return {
          database: (dbName: string) => ({ name: dbName, close: async () => {} }),
        };
      }
      close() {}
    }

    __setSpannerModuleForTests({ Spanner: FakeSpanner as never, MutationGroup: class {} as never });

    const handle = createSpannerClient({ backend: 'cloud', project: 'my-gcp-proj', instance: 'my-spanner-inst' });
    expect(handle.profile).toEqual({ backend: 'cloud', project: 'my-gcp-proj', instance: 'my-spanner-inst' });
    handle.instance('my-spanner-inst');
    expect(capturedInstances).toEqual(['my-spanner-inst']);
    expect(capturedOpts).toHaveLength(1);

    const opts = capturedOpts[0]!;
    expect(opts.projectId).toBe('my-gcp-proj');
    expect(opts.userAgent).toBe(SPANNERCG_USER_AGENT);
    expect(opts.sslCreds).toBeUndefined();
    expect(opts.apiEndpoint).toBeUndefined();
    expect(opts.port).toBeUndefined();
    expect(opts.disableBuiltInMetrics).toBeUndefined();
    expect(opts.clientConfig).toBeDefined();
  });

  it('real @google-cloud/spanner SDK instantiation check: constructing an Omni client keeps MetricsTracerFactory.enabled === false', async () => {
    __setSpannerModuleForTests(null);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { MetricsTracerFactory } = require('@google-cloud/spanner/build/src/metrics/metrics-tracer-factory') as {
      MetricsTracerFactory: { enabled: boolean };
    };
    const handle = createSpannerClient({ backend: 'omni', endpoint: '127.0.0.1:15000' });
    try {
      expect(MetricsTracerFactory.enabled).toBe(false);
    } finally {
      handle.close();
    }
  });

  it('multiplexed-session guard: GOOGLE_CLOUD_SPANNER_MULTIPLEXED_SESSIONS=false throws on omni and is a no-op on cloud', () => {
    class FakeSpanner {
      instance() {
        return { database: () => ({}) };
      }
      close() {}
    }
    __setSpannerModuleForTests({ Spanner: FakeSpanner as never, MutationGroup: class {} as never });

    process.env.GOOGLE_CLOUD_SPANNER_MULTIPLEXED_SESSIONS = 'false';
    expect(() =>
      createSpannerClient({ backend: 'omni', endpoint: 'localhost:15000' })
    ).toThrow(/multiplexed sessions only/);

    expect(() =>
      createSpannerClient({ backend: 'cloud', project: 'p', instance: 'i' })
    ).not.toThrow();
  });
});

describe('checkOmniHealth & ensureOmniHealthy (/grpc.health.v1.Health/Check)', () => {
  beforeEach(() => {
    invalidateOmniHealthCache();
  });

  function encodeHealthCheckResponse(status: number): Buffer {
    return status === 0 ? Buffer.alloc(0) : Buffer.from([0x08, status & 0x7f]);
  }

  async function startFakeHealthServer(
    handler: (
      call: grpc.ServerUnaryCall<Buffer, Buffer>,
      callback: grpc.sendUnaryData<Buffer>
    ) => void
  ): Promise<{ endpoint: string; close: () => Promise<void> }> {
    const server = new grpc.Server();
    server.addService(
      {
        check: {
          path: '/grpc.health.v1.Health/Check',
          requestStream: false,
          responseStream: false,
          requestSerialize: (b: Buffer) => b,
          requestDeserialize: (b: Buffer) => b,
          responseSerialize: (b: Buffer) => b,
          responseDeserialize: (b: Buffer) => b,
        },
      },
      { check: handler }
    );
    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
        if (err) reject(err);
        else resolve(boundPort);
      });
    });
    return {
      endpoint: `127.0.0.1:${port}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.tryShutdown(() => resolve());
        }),
    };
  }

  it('caches successful health checks and re-probes after connection errors', async () => {
    let calls = 0;
    const srv = await startFakeHealthServer((_call, cb) => {
      calls++;
      cb(null, encodeHealthCheckResponse(1)); // SERVING = 1
    });
    try {
      await ensureOmniHealthy(srv.endpoint);
      expect(calls).toBe(1);

      // Second call hits the process-level health cache:
      await ensureOmniHealthy(srv.endpoint);
      expect(calls).toBe(1);

      recordOmniRpcError(srv.endpoint, new Error('invalid query'));
      await ensureOmniHealthy(srv.endpoint);
      expect(calls).toBe(1);

      recordOmniRpcError(srv.endpoint, 'socket hang up');
      await ensureOmniHealthy(srv.endpoint);
      expect(calls).toBe(2);

      recordOmniRpcError(srv.endpoint, { code: grpc.status.UNAVAILABLE, message: '14 UNAVAILABLE' });
      await ensureOmniHealthy(srv.endpoint);
      expect(calls).toBe(3);
    } finally {
      await srv.close();
    }
  });

  it('NOT_SERVING (2) returns ok: false with status NOT_SERVING', async () => {
    const srv = await startFakeHealthServer((_call, cb) => {
      cb(null, encodeHealthCheckResponse(2)); // NOT_SERVING = 2
    });
    try {
      const res = await checkOmniHealth(srv.endpoint);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe('NOT_SERVING');
        expect(res.message).toContain('NOT_SERVING');
      }
      await expect(ensureOmniHealthy(srv.endpoint)).rejects.toThrow(/NOT_SERVING/);
    } finally {
      await srv.close();
    }
  });

  it('UNIMPLEMENTED (12) returns ok: false with code UNIMPLEMENTED', async () => {
    const srv = await startFakeHealthServer((_call, cb) => {
      cb({ code: grpc.status.UNIMPLEMENTED, details: 'Method not found' });
    });
    try {
      const res = await checkOmniHealth(srv.endpoint);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe('ERROR');
        expect(res.code).toBe('UNIMPLEMENTED');
        expect(res.message).toContain('does not implement grpc.health.v1.Health');
      }
    } finally {
      await srv.close();
    }
  });

  it('closed port (ECONNREFUSED) fails in < 1s with wait-and-retry + docker guidance', async () => {
    // Bind and immediately close an ephemeral TCP server to get an unused port:
    const tmp = net.createServer();
    const unusedPort = await new Promise<number>((resolve) => {
      tmp.listen(0, '127.0.0.1', () => {
        const p = (tmp.address() as net.AddressInfo).port;
        tmp.close(() => resolve(p));
      });
    });

    const t0 = Date.now();
    const res = await checkOmniHealth(`127.0.0.1:${unusedPort}`, 1500);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1000);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe('ERROR');
      expect(res.code).toBe('ECONNREFUSED');
      expect(res.message).toContain('wait a few seconds');
      expect(res.message).toContain('docker ps');
    }
  });

  it('black-hole TCP server (accepts connection, sends nothing) times out cleanly at timeoutMs', async () => {
    const sockets = new Set<net.Socket>();
    const blackHole = net.createServer((s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });
    const port = await new Promise<number>((resolve) => {
      blackHole.listen(0, '127.0.0.1', () => {
        resolve((blackHole.address() as net.AddressInfo).port);
      });
    });
    try {
      const res = await checkOmniHealth(`127.0.0.1:${port}`, 250);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe('ERROR');
        expect(res.code).toBe('DEADLINE_EXCEEDED');
        expect(res.message).toMatch(/Timed out/i);
      }
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => blackHole.close(() => resolve()));
    }
  });

  it('plain HTTP/1.1 server (non-gRPC) returns NON_GRPC or UNAVAILABLE with actionable guidance', async () => {
    const httpSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('hello world');
    });
    const port = await new Promise<number>((resolve) => {
      httpSrv.listen(0, '127.0.0.1', () => {
        resolve((httpSrv.address() as net.AddressInfo).port);
      });
    });
    try {
      const res = await checkOmniHealth(`127.0.0.1:${port}`, 1000);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(['NON_GRPC', 'UNAVAILABLE']).toContain(res.code);
        expect(res.message).toContain(`127.0.0.1:${port}`);
      }
    } finally {
      httpSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => httpSrv.close(() => resolve()));
    }
  });

  it('IPv6 loopback ([::1]) health check succeeds against an in-process gRPC server bound on [::1]', async (ctx) => {
    const server = new grpc.Server();
    server.addService(
      {
        check: {
          path: '/grpc.health.v1.Health/Check',
          requestStream: false,
          responseStream: false,
          requestSerialize: (b: Buffer) => b,
          requestDeserialize: (b: Buffer) => b,
          responseSerialize: (b: Buffer) => b,
          responseDeserialize: (b: Buffer) => b,
        },
      },
      {
        check: (_call: grpc.ServerUnaryCall<Buffer, Buffer>, cb: grpc.sendUnaryData<Buffer>) => {
          cb(null, encodeHealthCheckResponse(1));
        },
      }
    );
    const port = await new Promise<number>((resolve) => {
      server.bindAsync('[::1]:0', grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
        if (err) resolve(0); // IPv6 loopback disabled on host kernel
        else resolve(boundPort);
      });
    });
    if (port === 0) {
      ctx.skip();
      return;
    }
    try {
      const res = await checkOmniHealth(`[::1]:${port}`, 1500);
      expect(res).toMatchObject({ ok: true, status: 'SERVING', endpoint: `[::1]:${port}` });
    } finally {
      await new Promise<void>((resolve) => server.tryShutdown(() => resolve()));
    }
  });

  it('SpannerStore.open and RegistryStore.open fail fast (< 1s) with ECONNREFUSED remediation when local Omni is stopped', async () => {
    __setSpannerModuleForTests(null);
    const tmp = net.createServer();
    const unusedPort = await new Promise<number>((resolve) => {
      tmp.listen(0, '127.0.0.1', () => {
        const p = (tmp.address() as net.AddressInfo).port;
        tmp.close(() => resolve(p));
      });
    });
    const deadEndpoint = `127.0.0.1:${unusedPort}`;

    const graphStore = SpannerStore.open({
      backend: 'omni',
      instance: 'default',
      database: 'cg-dead-port-test',
      endpoint: deadEndpoint,
    });
    try {
      const t0 = Date.now();
      await expect(graphStore.getNodeAndEdgeCount()).rejects.toThrow(/ECONNREFUSED/);
      expect(Date.now() - t0).toBeLessThan(1000);
    } finally {
      await graphStore.close().catch(() => {});
    }

    invalidateOmniHealthCache();
    const regStore = RegistryStore.open({
      backend: 'omni',
      instance: 'default',
      database: 'reg-dead-port-test',
      endpoint: deadEndpoint,
    });
    try {
      const t0 = Date.now();
      await expect(regStore.listRepos()).rejects.toThrow(/ECONNREFUSED/);
      expect(Date.now() - t0).toBeLessThan(1000);
    } finally {
      await regStore.close().catch(() => {});
    }
  });

  it('concurrent ensureOmniHealthy(..., { force: true }) calls share a single in-flight probe (R2-4)', async () => {
    let calls = 0;
    const srv = await startFakeHealthServer((_call, cb) => {
      calls++;
      setTimeout(() => cb(null, encodeHealthCheckResponse(1)), 40);
    });
    try {
      // Warm cache first:
      await ensureOmniHealthy(srv.endpoint);
      expect(calls).toBe(1);

      // Fire 8 concurrent forced health checks — all 8 bypass cache but join 1 in-flight probe:
      const results = await Promise.all(
        Array.from({ length: 8 }, () => ensureOmniHealthy(srv.endpoint, { force: true }))
      );
      expect(results).toHaveLength(8);
      for (const r of results) {
        expect(r.ok).toBe(true);
      }
      expect(calls).toBe(2);
    } finally {
      await srv.close();
    }
  });

  it('a 5s ensureOmniHealthy caller does not inherit a shorter 1.5s in-flight probe (R3-1b/d)', async () => {
    let calls = 0;
    const srv = await startFakeHealthServer((_call, cb) => {
      calls++;
      // Takes 350ms to reply SERVING — longer than the short 120ms probe, well within the 2000ms probe:
      setTimeout(() => cb(null, encodeHealthCheckResponse(1)), 350);
    });
    try {
      const shortProbe = ensureOmniHealthy(srv.endpoint, { force: true, timeoutMs: 120 });
      await new Promise((r) => setTimeout(r, 20));
      const longProbe = ensureOmniHealthy(srv.endpoint, { force: true, timeoutMs: 2_000 });

      await expect(shortProbe).rejects.toMatchObject({
        code: 4,
        omniHealthCode: 'DEADLINE_EXCEEDED',
      });
      const longRes = await longProbe;
      expect(longRes).toMatchObject({ ok: true, status: 'SERVING' });
      expect(calls).toBe(2);
    } finally {
      await srv.close();
    }
  });

  it('withOmniHealthWatch and ensureProfileHealthy treat DEADLINE_EXCEEDED/NOT_SERVING as busy and fail fast only on connection-level failures (R2-2a, R3-1)', async () => {
    __setSpannerModuleForTests(null);
    let probeCalls = 0;
    let mode: 'SERVING' | 'NOT_SERVING' | 'UNIMPLEMENTED' = 'SERVING';
    const srv = await startFakeHealthServer((_call, cb) => {
      probeCalls++;
      if (mode === 'SERVING') {
        cb(null, encodeHealthCheckResponse(1));
      } else if (mode === 'NOT_SERVING') {
        cb(null, encodeHealthCheckResponse(2)); // NOT_SERVING (busy)
      } else {
        cb({ code: grpc.status.UNIMPLEMENTED, details: 'Method not found' });
      }
    });

    // Black-hole TCP server (accepts TCP connection, sends nothing -> DEADLINE_EXCEEDED):
    const bhSockets = new Set<net.Socket>();
    const blackHole = net.createServer((s) => {
      bhSockets.add(s);
      s.on('close', () => bhSockets.delete(s));
    });
    const bhPort = await new Promise<number>((resolve) => {
      blackHole.listen(0, '127.0.0.1', () => {
        resolve((blackHole.address() as net.AddressInfo).port);
      });
    });
    const bhEndpoint = `127.0.0.1:${bhPort}`;

    // Closed TCP port (ECONNREFUSED):
    const tmp = net.createServer();
    const closedPort = await new Promise<number>((resolve) => {
      tmp.listen(0, '127.0.0.1', () => {
        const p = (tmp.address() as net.AddressInfo).port;
        tmp.close(() => resolve(p));
      });
    });
    const closedEndpoint = `127.0.0.1:${closedPort}`;

    try {
      // 1. Cloud profile passes straight through without starting a timer or probing health:
      const cloudRes = await withOmniHealthWatch(
        { backend: 'cloud', project: 'p', instance: 'i' },
        async () => 'cloud-ok'
      );
      expect(cloudRes).toBe('cloud-ok');
      expect(probeCalls).toBe(0);

      // 2. Fast Omni read (< 1.2s) triggers no health probe:
      const fastRes = await withOmniHealthWatch(
        { backend: 'omni', endpoint: srv.endpoint, project: 'default', instance: 'default' },
        () => new Promise<string>((resolve) => setTimeout(() => resolve('fast-ok'), 50))
      );
      expect(fastRes).toBe('fast-ok');
      expect(probeCalls).toBe(0);

      // 2b. Fast Omni rejection (< 1.2s) clears timer and propagates op() error directly:
      await expect(
        withOmniHealthWatch(
          { backend: 'omni', endpoint: srv.endpoint, project: 'default', instance: 'default' },
          () => Promise.reject(new Error('fast-op-error'))
        )
      ).rejects.toThrow('fast-op-error');
      expect(probeCalls).toBe(0);

      // 2c. ensureProfileHealthy & recordProfileRpcError delegate for Omni and no-op for Cloud:
      await ensureProfileHealthy({ backend: 'cloud', project: 'p', instance: 'i' });
      expect(probeCalls).toBe(0);
      await ensureProfileHealthy({
        backend: 'omni',
        endpoint: srv.endpoint,
        project: 'default',
        instance: 'default',
      });
      expect(probeCalls).toBe(1);
      recordProfileRpcError(
        { backend: 'omni', endpoint: srv.endpoint, project: 'default', instance: 'default' },
        Object.assign(new Error('14 UNAVAILABLE'), { code: 14 })
      );
      recordProfileRpcError(
        { backend: 'cloud', project: 'p', instance: 'i' },
        Object.assign(new Error('14 UNAVAILABLE'), { code: 14 })
      );

      // 2d. Gate (ensureProfileHealthy) + DEADLINE_EXCEEDED (black-hole) proceeds without throwing and does not cache healthy:
      await expect(
        ensureProfileHealthy(
          { backend: 'omni', endpoint: bhEndpoint, project: 'default', instance: 'default' },
          { timeoutMs: 150 }
        )
      ).resolves.toBeUndefined();
      // And gate + ECONNREFUSED fails fast:
      await expect(
        ensureProfileHealthy({
          backend: 'omni',
          endpoint: closedEndpoint,
          project: 'default',
          instance: 'default',
        })
      ).rejects.toMatchObject({ code: 14, omniHealthCode: 'ECONNREFUSED' });

      // 3. Slow Omni read (> 1.2s) + SERVING probe resolves with the read's result:
      mode = 'SERVING';
      const slowRes = await withOmniHealthWatch(
        { backend: 'omni', endpoint: srv.endpoint, project: 'default', instance: 'default' },
        () => new Promise<string>((resolve) => setTimeout(() => resolve('slow-ok'), 1_450))
      );
      expect(slowRes).toBe('slow-ok');
      expect(probeCalls).toBe(2);

      // 3b. Slow Omni read (> 1.2s) + NOT_SERVING ("busy") resolves with op()'s result:
      mode = 'NOT_SERVING';
      const busyNotServingRes = await withOmniHealthWatch(
        { backend: 'omni', endpoint: srv.endpoint, project: 'default', instance: 'default' },
        () => new Promise<string>((resolve) => setTimeout(() => resolve('busy-not-serving-ok'), 1_450))
      );
      expect(busyNotServingRes).toBe('busy-not-serving-ok');
      expect(probeCalls).toBe(3);

      // 3c. Slow Omni read (> 1.2s) + DEADLINE_EXCEEDED probe (black-hole TCP server, "busy") resolves with op()'s result:
      const busyDeadlineRes = await withOmniHealthWatch(
        { backend: 'omni', endpoint: bhEndpoint, project: 'default', instance: 'default' },
        () => new Promise<string>((resolve) => setTimeout(() => resolve('busy-deadline-ok'), 3_000))
      );
      expect(busyDeadlineRes).toBe('busy-deadline-ok');

      // 4 & 5. Slow Omni read (> 1.2s) + ECONNREFUSED rejects fast with connection error, and late op() rejection does not leak:
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        let rejectSlowOp!: (err: Error) => void;
        const slowFailingPromise = withOmniHealthWatch(
          { backend: 'omni', endpoint: closedEndpoint, project: 'default', instance: 'default' },
          () =>
            new Promise<string>((_resolve, reject) => {
              rejectSlowOp = reject;
            })
        );
        const err = (await slowFailingPromise.catch((e) => e)) as Error & {
          code?: number;
          omniHealthCode?: string;
        };
        expect(err).toBeInstanceOf(Error);
        expect(err.code).toBe(14);
        expect(err.omniHealthCode).toBe('ECONNREFUSED');

        // Now trigger the late rejection from op() after withOmniHealthWatch already settled:
        rejectSlowOp(new Error('late gax retry failure after 120s'));
        await new Promise((r) => setTimeout(r, 30));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    } finally {
      for (const s of bhSockets) s.destroy();
      await new Promise<void>((resolve) => blackHole.close(() => resolve()));
      await srv.close();
    }
  }, 20_000);

  it('getStoredFileContents and HybridSource rethrow Omni health outages but degrade gracefully on Cloud SpannerBackendError (R2-1)', async () => {
    const cloudTransient = new SpannerBackendError('4 DEADLINE_EXCEEDED: Cloud read timed out', 4);
    const omniOutage = Object.assign(
      new SpannerBackendError(
        'Cannot reach local Spanner Omni at 127.0.0.1:15000 (ECONNREFUSED). Start the container',
        14
      ),
      { omniHealthCode: 'ECONNREFUSED', endpoint: '127.0.0.1:15000' }
    );

    // 1. CodeGraph.getStoredFileContents:
    const fakeCgCloud = Object.create(CodeGraph.prototype) as CodeGraph & { store: unknown };
    fakeCgCloud.store = {
      getFileContents: async () => {
        throw cloudTransient;
      },
    };
    expect(await fakeCgCloud.getStoredFileContents(['src/a.ts'])).toEqual(new Map());

    const fakeCgOmni = Object.create(CodeGraph.prototype) as CodeGraph & { store: unknown };
    fakeCgOmni.store = {
      getFileContents: async () => {
        throw omniOutage;
      },
    };
    await expect(fakeCgOmni.getStoredFileContents(['src/a.ts'])).rejects.toThrow(/Spanner Omni/);

    // 2. HybridSource (storedBody via makeSourceProvider):
    const cloudSource = makeSourceProvider({
      projectRoot: null,
      getFile: async () => null,
      getStoredContents: async () => {
        throw cloudTransient;
      },
    });
    expect(await cloudSource.resolve('src/a.ts')).toEqual({
      text: null,
      freshness: 'as-built',
      fromDisk: false,
      rangesTrustworthy: true,
    });

    const omniSource = makeSourceProvider({
      projectRoot: null,
      getFile: async () => null,
      getStoredContents: async () => {
        throw omniOutage;
      },
    });
    await expect(omniSource.resolve('src/a.ts')).rejects.toThrow(/Spanner Omni/);

    // Also verify loadSpannerClient convenience wrapper for both Cloud and Omni:
    const fakeMod = {
      Spanner: class {
        instance() {
          return {} as never;
        }
        close() {}
      },
      MutationGroup: class {} as never,
    };
    expect(loadSpannerClient(fakeMod, 'my-proj').profile).toEqual({
      backend: 'cloud',
      project: 'my-proj',
      instance: 'default',
    });
    expect(loadSpannerClient(fakeMod, undefined, 'localhost:15000').profile).toEqual({
      backend: 'omni',
      endpoint: 'localhost:15000',
      project: 'default',
      instance: 'default',
    });
  });
});
