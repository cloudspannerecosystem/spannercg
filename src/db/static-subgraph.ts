/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * A tiny in-memory GraphStore over a FIXED node/edge set — the local-replay
 * substrate for the GQL serving path (spanner-backend.md §10.1).
 *
 * Pattern: one or two GQL/relational round trips fetch a CLOSED subgraph
 * (every node and edge an original client algorithm could touch), then the
 * ORIGINAL algorithm — traverseBFS with its node budget and kind-priority,
 * getTypeHierarchy's recursion, the budget-capped test-coverage walk — runs
 * unmodified against this store at memory speed. Exact semantics by
 * construction (same code, complete data), zero per-step network cost.
 *
 * Only the traversal-facing subset of GraphStore is implemented; callers
 * construct a GraphTraverser over it (the traverser touches nothing else).
 * Adjacency lists are pre-sorted kind-first to preserve the "first edge per
 * node wins" contract.
 */

import { Node, Edge, EdgeKind } from '../types';
import type { GraphStore } from './driver';
import { compareEdgesCanonical } from './driver';

export class StaticSubgraphStore {
  private byId = new Map<string, Node>();
  private out = new Map<string, Edge[]>();
  private inc = new Map<string, Edge[]>();

  constructor(nodes: Iterable<Node>, edges: Iterable<Edge>) {
    for (const n of nodes) this.byId.set(n.id, n);
    for (const e of edges) {
      let o = this.out.get(e.source);
      if (!o) this.out.set(e.source, (o = []));
      o.push(e);
      let i = this.inc.get(e.target);
      if (!i) this.inc.set(e.target, (i = []));
      i.push(e);
    }
    for (const list of this.out.values()) list.sort((a, b) => compareEdgesCanonical(a, b, 'target'));
    for (const list of this.inc.values()) list.sort((a, b) => compareEdgesCanonical(a, b, 'source'));
  }

  /** The traverser accepts a GraphStore; this store implements the subset it uses. */
  asGraphStore(): GraphStore {
    return this as unknown as GraphStore;
  }

  async getNodeById(id: string): Promise<Node | null> {
    return this.byId.get(id) ?? null;
  }

  async getNodesByIds(ids: readonly string[]): Promise<Map<string, Node>> {
    const m = new Map<string, Node>();
    for (const id of ids) {
      const n = this.byId.get(id);
      if (n) m.set(id, n);
    }
    return m;
  }

  async getOutgoingEdges(sourceId: string, kinds?: EdgeKind[]): Promise<Edge[]> {
    let list = this.out.get(sourceId) ?? [];
    if (kinds && kinds.length > 0) {
      const k = new Set(kinds);
      list = list.filter((e) => k.has(e.kind));
    }
    return [...list];
  }

  async getIncomingEdges(targetId: string, kinds?: EdgeKind[]): Promise<Edge[]> {
    let list = this.inc.get(targetId) ?? [];
    if (kinds && kinds.length > 0) {
      const k = new Set(kinds);
      list = list.filter((e) => k.has(e.kind));
    }
    return [...list];
  }

  async getEdgesForNodes(
    nodeIds: readonly string[],
    direction: 'outgoing' | 'incoming' | 'both',
    kinds?: EdgeKind[]
  ): Promise<Edge[]> {
    const out: Edge[] = [];
    const k = kinds && kinds.length > 0 ? new Set(kinds) : null;
    const ids = [...new Set(nodeIds)].sort();
    if (direction === 'outgoing' || direction === 'both') {
      for (const id of ids) for (const e of this.out.get(id) ?? []) if (!k || k.has(e.kind)) out.push(e);
    }
    if (direction === 'incoming' || direction === 'both') {
      for (const id of ids) for (const e of this.inc.get(id) ?? []) if (!k || k.has(e.kind)) out.push(e);
    }
    return out;
  }
}
