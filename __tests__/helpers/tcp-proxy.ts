/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import * as net from 'net';
import { parseOmniEndpoint } from '../../src/db/connection-profile';

export interface LoopbackProxy {
  readonly port: number;
  readonly endpoint: string;
  /** Sever all active connections and stop listening so clients hit ECONNREFUSED. */
  pause(): Promise<void>;
  /** Re-bind on the same loopback port and resume forwarding to targetEndpoint. */
  resume(): Promise<void>;
  /** Permanently close the proxy. */
  close(): Promise<void>;
}

/**
 * Start an in-process loopback TCP proxy forwarding `127.0.0.1:<port>` to
 * `targetEndpoint` (`localhost:15000`). Used to simulate Spanner Omni container
 * stop (`pause()`) and restart (`resume()`) deterministically in tests without
 * killing the shared Docker container.
 */
export async function startLoopbackProxy(targetEndpoint: string): Promise<LoopbackProxy> {
  const target = parseOmniEndpoint(targetEndpoint);
  const targetHost = target.host === 'localhost' ? '127.0.0.1' : target.host;
  const targetPort = target.port;

  let server: net.Server | null = null;
  let boundPort = 0;
  const sockets = new Set<net.Socket>();

  const attachServer = (listenPort: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const srv = net.createServer((clientSocket) => {
        clientSocket.setNoDelay(true);
        sockets.add(clientSocket);
        const upstream = net.connect({ host: targetHost, port: targetPort });
        upstream.setNoDelay(true);
        sockets.add(upstream);

        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);

        const cleanup = () => {
          sockets.delete(clientSocket);
          sockets.delete(upstream);
          clientSocket.destroy();
          upstream.destroy();
        };
        clientSocket.on('error', cleanup);
        upstream.on('error', cleanup);
        clientSocket.on('close', cleanup);
        upstream.on('close', cleanup);
      });
      srv.once('error', reject);
      srv.listen(listenPort, '127.0.0.1', () => {
        const addr = srv.address() as net.AddressInfo;
        server = srv;
        resolve(addr.port);
      });
    });

  boundPort = await attachServer(0);

  const pause = async (): Promise<void> => {
    for (const s of sockets) {
      try {
        s.destroy();
      } catch {
        /* ignore */
      }
    }
    sockets.clear();
    if (server) {
      const srv = server;
      server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  };

  const resume = async (): Promise<void> => {
    if (server) return;
    await attachServer(boundPort);
  };

  return {
    get port() {
      return boundPort;
    },
    get endpoint() {
      return `127.0.0.1:${boundPort}`;
    },
    pause,
    resume,
    close: pause,
  };
}
