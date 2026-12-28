/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */
import type CodeGraph from '../index';
import type { Edge, Node } from '../types';

type Reads = Pick<CodeGraph, 'getEdgesForNodesBatched' | 'getNodesByIdsBatched'>;
type Step = { node: Node; edge: Edge | null };
type Trace = { path: Step[]; note?: undefined } | { path: null; note: string };
const MAX_HOPS = 7;
const MAX_IDS = 1500;

/**
 * Directed search for two resolved definitions. Expand the smaller frontier,
 * maintaining a predecessor tree from the source and a successor tree from
 * the destination. Only the witness needs node records. Try SCIP-only calls
 * first so a guessed shortcut cannot displace a compiler-supported chain.
 */
export async function traceEndpointPath(graph: Reads, from: Node, to: Node): Promise<Trace> {
  const start = await graph.getEdgesForNodesBatched([from.id], 'outgoing');
  const hasScip = start.get(from.id)?.some(e => e.kind === 'calls' && e.provenance === 'scip');
  for (const scipOnly of hasScip ? [true, false] : [false]) {
    const forward = { frontier: [from.id], seen: new Map<string, Edge | null>([[from.id, null]]) };
    const backward = { frontier: [to.id], seen: new Map<string, Edge | null>([[to.id, null]]) };
    for (let hop = 0; hop < MAX_HOPS && forward.frontier.length && backward.frontier.length; hop++) {
      const reverse = backward.frontier.length < forward.frontier.length ||
        (backward.frontier.length === forward.frontier.length && hop % 2 === 1);
      const [side, other] = reverse ? [backward, forward] : [forward, backward];
      const adjacency = hop === 0 ? start :
        await graph.getEdgesForNodesBatched(side.frontier, reverse ? 'incoming' : 'outgoing');
      const next: string[] = [];
      for (const id of side.frontier) {
        for (const edge of adjacency.get(id) ?? []) {
          if (edge.kind !== 'calls' || (scipOnly && edge.provenance !== 'scip')) continue;
          const neighbor = reverse ? edge.source : edge.target;
          if (side.seen.has(neighbor)) continue;
          if (!other.seen.has(neighbor)) {
            if (side.seen.size + other.seen.size >= MAX_IDS) {
              return { path: null, note: `Call path search incomplete (reached ${MAX_IDS} symbols).` };
            }
            side.seen.set(neighbor, edge);
            next.push(neighbor);
            continue;
          }

          // At the first intersection, all shorter distances have been
          // exhausted. Reverse the predecessor chain, never the edge direction.
          side.seen.set(neighbor, edge);
          const links: Edge[] = [];
          for (let e = forward.seen.get(neighbor); e; e = forward.seen.get(e.source)) links.unshift(e);
          for (let e = backward.seen.get(neighbor); e; e = backward.seen.get(e.target)) links.push(e);
          const mids = links.slice(0, -1).map(e => e.target);
          const records = mids.length ? await graph.getNodesByIdsBatched(mids) : new Map<string, Node>();
          const path: Step[] = [{ node: from, edge: null }];
          for (const link of links) {
            const node = link.target === to.id ? to : records.get(link.target);
            if (!node) return { path: null, note: 'Call path search incomplete (missing definition).' };
            path.push({ node, edge: link });
          }
          return { path };
        }
      }
      side.frontier = next;
    }
  }
  return { path: null, note: `No directed call path found from ${from.name} to ${to.name} within ${MAX_HOPS} hops.` };
}
