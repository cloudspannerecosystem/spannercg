/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Graph Traversal Algorithms
 *
 * BFS and DFS traversal for the code knowledge graph.
 *
 * All traversals run against the async `GraphStore` driver and fetch edges
 * LEVEL-BATCHED: one `getEdgesForNodes` call per BFS frontier (per
 * direction), never one call per node. On SQLite this is a mild win (fewer
 * statement invocations); on a network backend it is the difference between
 * a traversal costing O(depth) round trips and O(nodes) round trips.
 *
 * Ordering note: `getCallers`/`getCallees`/`getImpactRadius` used to build
 * results by recursive pre-order (DFS). They now expand level by level
 * (BFS), which returns the same node/edge SETS with the same dedup rules —
 * and identical order at the default `maxDepth: 1` (a single level) — but
 * interleaves results by depth rather than by subtree beyond that.
 */

import { Node, Edge, Subgraph, TraversalOptions, EdgeKind } from '../types';
import { GraphStore } from '../db/driver';

/**
 * Default traversal options
 */
const DEFAULT_OPTIONS: Required<TraversalOptions> = {
  maxDepth: Infinity,
  edgeKinds: [],
  nodeKinds: [],
  direction: 'outgoing',
  limit: 1000,
  includeStart: true,
};

/**
 * Result of a single traversal step
 */
interface TraversalStep {
  node: Node;
  edge: Edge | null;
  depth: number;
}

/**
 * Graph traverser for BFS and DFS traversal
 */
export class GraphTraverser {
  private store: GraphStore;

  constructor(store: GraphStore) {
    this.store = store;
  }

  /**
   * Fetch adjacency lists for a whole frontier in one batched call per
   * direction, grouped per node.
   *
   * Grouping reproduces exactly what per-node `getOutgoingEdges` /
   * `getIncomingEdges` calls used to return: the batched result contains one
   * occurrence per (node, direction) match — an edge between two frontier
   * nodes appears once from the outgoing scan (attach to its source) and
   * once from the incoming scan (attach to its target); a self-loop under
   * `both` appears twice and lands twice in that node's list, matching the
   * old outgoing+incoming concatenation. Attaching each occurrence to its
   * source-if-tracked, else its target, preserves that occurrence↔node
   * mapping without needing to know which scan produced it.
   */
  private async fetchAdjacency(
    nodeIds: readonly string[],
    direction: 'outgoing' | 'incoming' | 'both',
    edgeKinds?: EdgeKind[]
  ): Promise<Map<string, Edge[]>> {
    if (nodeIds.length === 0) return new Map<string, Edge[]>();
    const kinds = edgeKinds && edgeKinds.length > 0 ? edgeKinds : undefined;
    const edges = await this.store.getEdgesForNodes(nodeIds, direction, kinds);
    return this.groupAdjacency(nodeIds, direction, edges);
  }

  /**
   * Group edges onto their frontier node, exactly as {@link fetchAdjacency}
   * does. Split out so the fused (one-round-trip) path and the two-call path
   * share one grouping rule instead of two copies that could drift.
   */
  private groupAdjacency(
    nodeIds: readonly string[],
    direction: 'outgoing' | 'incoming' | 'both',
    edges: readonly Edge[]
  ): Map<string, Edge[]> {
    const map = new Map<string, Edge[]>();
    for (const id of nodeIds) map.set(id, []);
    for (const edge of edges) {
      if (direction === 'outgoing') {
        map.get(edge.source)?.push(edge);
      } else if (direction === 'incoming') {
        map.get(edge.target)?.push(edge);
      } else {
        const sourceList = map.get(edge.source);
        if (sourceList) sourceList.push(edge);
        else map.get(edge.target)?.push(edge);
      }
    }
    return map;
  }

  /**
   * Adjacency + neighbour node records in one round trip, when the store
   * supports the fused read. Returns null otherwise, so callers keep the
   * two-call path rather than duplicating it.
   */
  private async fetchAdjacencyFused(
    nodeIds: readonly string[],
    direction: 'outgoing' | 'incoming' | 'both',
    edgeKinds?: EdgeKind[]
  ): Promise<{ adjacency: Map<string, Edge[]>; nodes: Map<string, Node> } | null> {
    // OFF by default — measured a NET LOSS on the 100-PU instance (summed
    // query CPU 4.1s -> 9-10.5s for the same explore). Two reasons, both
    // fundamental: the flat result repeats all 22 node columns once per edge
    // row, and — worse — it must return a record for EVERY endpoint, while
    // the two-call path asks only for the neighbours not already visited or
    // enqueued, which at depth is a small fraction of them. Kept behind a flag
    // because the trade flips when round-trip latency dominates server CPU
    // (a distant region, or a much larger instance).
    if (process.env.SPANNERCG_FUSED_ADJACENCY !== '1') return null;
    if (nodeIds.length === 0) return null;
    const store = this.store as unknown as {
      fetchAdjacencyWithNodes?: (
        i: readonly string[],
        d: 'outgoing' | 'incoming' | 'both',
        k?: EdgeKind[]
      ) => Promise<{ edges: Edge[]; nodes: Map<string, Node> } | null>;
    };
    if (typeof store.fetchAdjacencyWithNodes !== 'function') return null;
    const kinds = edgeKinds && edgeKinds.length > 0 ? edgeKinds : undefined;
    let res: { edges: Edge[]; nodes: Map<string, Node> } | null;
    try {
      res = await store.fetchAdjacencyWithNodes.call(this.store, nodeIds, direction, kinds);
    } catch {
      return null; // fall back to the two-call path; never fail a traversal on it
    }
    if (!res) return null;
    return { adjacency: this.groupAdjacency(nodeIds, direction, res.edges), nodes: res.nodes };
  }

  /**
   * Traverse the graph using breadth-first search
   *
   * @param startId - Starting node ID
   * @param options - Traversal options
   * @returns Subgraph containing traversed nodes and edges
   */
  async traverseBFS(startId: string, options: TraversalOptions = {}): Promise<Subgraph> {
    const opts = { ...DEFAULT_OPTIONS, ...options };
    const startNode = await this.store.getNodeById(startId);

    if (!startNode) {
      return { nodes: new Map(), edges: [], roots: [] };
    }

    const nodes = new Map<string, Node>();
    const edges: Edge[] = [];
    const visited = new Set<string>();
    // Enqueue-once guard, tracked separately from `visited` (which is only set
    // on dequeue). Guarding the enqueue on `visited` alone let a target
    // reachable via two edges get queued twice; the second dequeue then hit
    // `visited.has → continue` and its edge was never recorded, so parallel
    // edges (A calls AND references B, or two `calls` on different lines — edges
    // are unique on source+target+kind+line+col) went missing from the result
    // (#1090). `enqueued` makes each node queued exactly once.
    const enqueued = new Set<string>([startNode.id]);
    // Edge-identity dedup so a `direction:'both'` scan — which encounters A→B
    // from both endpoints — records each edge once.
    const seenEdges = new Set<string>();
    const edgeKey = (e: Edge) =>
      `${e.source}|${e.target}|${e.kind}|${e.line ?? -1}|${e.column ?? -1}`;
    let queue: TraversalStep[] = [{ node: startNode, edge: null, depth: 0 }];

    if (opts.includeStart) {
      nodes.set(startNode.id, startNode);
    }

    // Process the queue one depth-wave at a time: every step in a wave shares
    // a depth (BFS invariant), so the wave's adjacency — and the neighbor
    // nodes it might enqueue — load in two batched calls. The per-node logic
    // inside the wave is unchanged from the per-node implementation, so
    // visit order, caps, and edge dedup behave identically.
    while (queue.length > 0 && nodes.size < opts.limit) {
      const depth = queue[0]!.depth;
      const wave: TraversalStep[] = [];
      while (queue.length > 0 && queue[0]!.depth === depth) wave.push(queue.shift()!);

      const expandIds = wave
        .filter((s) => !visited.has(s.node.id) && depth < opts.maxDepth)
        .map((s) => s.node.id);

      // Remote serving: the adjacency and the neighbor records it reveals are
      // two SEQUENTIAL round trips per BFS level — the second only exists
      // because the client learns the ids from the first. When the store can
      // join them, one call returns both and halves the level's latency. The
      // fused result is a superset of `wantIds` (every endpoint, not just the
      // newly-enqueued ones), which is harmless for the same reason the
      // batched fetch below over-fetches.
      const fused = await this.fetchAdjacencyFused(expandIds, opts.direction, opts.edgeKinds);
      let adjacency: Map<string, Edge[]>;
      let neighborNodes: Map<string, Node>;
      // Structural-priority edge order (contains > calls > rest), computed
      // once per expandable step. Array.prototype.sort is stable, so this is
      // byte-identical to the loop's old inline sort.
      const sortEdges = (list: readonly Edge[]) => {
        const copy = [...list];
        copy.sort((a, b) => {
          const priority = (e: Edge) => (e.kind === 'contains' ? 0 : e.kind === 'calls' ? 1 : 2);
          return priority(a) - priority(b);
        });
        return copy;
      };
      // Lazy hydration state (remote only, see below). `lazyFlat` is every
      // candidate neighbour id in EXACT processing order — the mutation loop
      // consumes it as a prefix, so records can be fetched in budget-sized
      // chunks on demand instead of hydrating the whole frontier up front.
      let lazyFlat: string[] | null = null;
      let lazyCursor = 0;
      const sortedAdj = new Map<string, Edge[]>();
      if (fused) {
        adjacency = fused.adjacency;
        neighborNodes = fused.nodes;
      } else {
        adjacency = await this.fetchAdjacency(expandIds, opts.direction, opts.edgeKinds);
        const remoteStore =
          typeof (this.store as { prefetchClosure?: unknown }).prefetchClosure === 'function' &&
          process.env.SPANNERCG_NO_LAZY_HYDRATION !== '1'; // A/A parity escape hatch
        if (remoteStore) {
          // Remote serving: hydrating every frontier neighbour is the single
          // biggest transfer in explore (measured: 2,786 ids fetched, ~200
          // kept — the node budget discards 93%). The kept set is decided by
          // processing order alone, so fetch records lazily in chunks sized to
          // the REMAINING budget; once the budget fills, the tail of the
          // frontier is never fetched at all. Outcomes are provably identical:
          // a candidate that would not have been kept either resolves the same
          // way from `nodes` or is skipped exactly as the bulk path would have
          // skipped it (see the !nextNode handling below).
          lazyFlat = [];
          for (const step of wave) {
            if (visited.has(step.node.id) || depth >= opts.maxDepth) continue;
            const sorted = sortEdges(adjacency.get(step.node.id) ?? []);
            sortedAdj.set(step.node.id, sorted);
            for (const e of sorted) {
              lazyFlat.push(e.source === step.node.id ? e.target : e.source);
            }
          }
          neighborNodes = new Map<string, Node>();
        } else {
          // Local: batch-fetch every neighbor the wave might newly enqueue
          // (was N+1 per BFS step, then one query per step). Over-fetching a
          // neighbor that a sibling step enqueues first is harmless — lookups
          // below fall back to the already-collected `nodes` map.
          const wantIds = new Set<string>();
          for (const step of wave) {
            for (const e of adjacency.get(step.node.id) ?? []) {
              const nextId = e.source === step.node.id ? e.target : e.source;
              if (!visited.has(nextId) && !enqueued.has(nextId)) wantIds.add(nextId);
            }
          }
          neighborNodes =
            wantIds.size > 0 ? await this.store.getNodesByIds([...wantIds]) : new Map<string, Node>();
        }
      }
      /** Fetch chunks of `lazyFlat` until position `k` is covered. Chunks
       *  skip ids that are visited/enqueued (same filter the bulk `wantIds`
       *  applies), already fetched, or already kept. */
      const ensureHydrated = async (k: number): Promise<void> => {
        while (lazyFlat && lazyCursor <= k) {
          const chunkSize = Math.min(1024, Math.max(48, (opts.limit - nodes.size) * 2 + 16));
          const slice = lazyFlat.slice(lazyCursor, lazyCursor + chunkSize);
          lazyCursor += slice.length;
          const need = [...new Set(slice)].filter(
            (id) => !visited.has(id) && !enqueued.has(id) && !neighborNodes.has(id) && !nodes.has(id)
          );
          if (need.length > 0) {
            const m = await this.store.getNodesByIds(need);
            for (const [id, n] of m) neighborNodes.set(id, n);
          }
        }
      };

      const nextWave: TraversalStep[] = [];
      let flatIdx = -1;
      for (const step of wave) {
        const { node } = step;
        if (nodes.size >= opts.limit) break;
        if (visited.has(node.id)) continue;
        visited.add(node.id);
        if (depth >= opts.maxDepth) continue;

        // Prioritize structural edges (contains, calls) over reference edges
        // so BFS discovers internal structure before fanning out to external
        // references (e.g., component usages in templates).
        const adjacentEdges = sortedAdj.get(node.id) ?? sortEdges(adjacency.get(node.id) ?? []);

        for (const adjEdge of adjacentEdges) {
          if (lazyFlat) flatIdx++;
          const nextNodeId = adjEdge.source === node.id ? adjEdge.target : adjEdge.source;
          let nextNode = neighborNodes.get(nextNodeId) ?? nodes.get(nextNodeId);
          if (!nextNode && lazyFlat && nodes.size < opts.limit) {
            // Budget still open — this candidate's record can matter. (When
            // the budget is FULL, skipping the fetch is exact: an unfetched
            // record could only have led to the enqueue block's own
            // budget-`continue`, i.e. the same skip.)
            await ensureHydrated(flatIdx);
            nextNode = neighborNodes.get(nextNodeId) ?? nodes.get(nextNodeId);
          }
          if (!nextNode) continue;

          if (opts.nodeKinds && opts.nodeKinds.length > 0 && !opts.nodeKinds.includes(nextNode.kind)) {
            continue;
          }

          // Enqueue each neighbor exactly once, and only while under the node
          // budget — the cap is checked per-add here, not just on the outer
          // `while`, so one high-degree node can't overshoot `opts.limit` (#1087).
          if (!visited.has(nextNodeId) && !enqueued.has(nextNodeId)) {
            if (nodes.size >= opts.limit) continue;
            enqueued.add(nextNodeId);
            nodes.set(nextNode.id, nextNode);
            nextWave.push({ node: nextNode, edge: adjEdge, depth: depth + 1 });
          }

          // Record every distinct edge among kept nodes. Collecting on the
          // adjacency scan (rather than once per dequeue) is what preserves
          // parallel edges to the same target (#1090); `nextNode` is guaranteed
          // to be in `nodes` at this point (just added, or already in-set).
          const ek = edgeKey(adjEdge);
          if (!seenEdges.has(ek)) {
            seenEdges.add(ek);
            edges.push(adjEdge);
          }
        }
      }
      queue = [...nextWave, ...queue];
    }

    return {
      nodes,
      edges,
      roots: [startId],
    };
  }

  /**
   * Traverse the graph using depth-first search
   *
   * DFS is inherently sequential (a node's subtree completes before its next
   * sibling), so it keeps per-node edge fetches — use BFS where round-trip
   * count matters.
   *
   * @param startId - Starting node ID
   * @param options - Traversal options
   * @returns Subgraph containing traversed nodes and edges
   */
  async traverseDFS(startId: string, options: TraversalOptions = {}): Promise<Subgraph> {
    const opts = { ...DEFAULT_OPTIONS, ...options };
    const startNode = await this.store.getNodeById(startId);

    if (!startNode) {
      return { nodes: new Map(), edges: [], roots: [] };
    }

    const nodes = new Map<string, Node>();
    const edges: Edge[] = [];
    const visited = new Set<string>();

    if (opts.includeStart) {
      nodes.set(startNode.id, startNode);
    }

    await this.dfsRecursive(startNode, 0, opts, nodes, edges, visited);

    return {
      nodes,
      edges,
      roots: [startId],
    };
  }

  /**
   * Recursive DFS helper
   */
  private async dfsRecursive(
    node: Node,
    depth: number,
    opts: Required<TraversalOptions>,
    nodes: Map<string, Node>,
    edges: Edge[],
    visited: Set<string>
  ): Promise<void> {
    if (visited.has(node.id) || nodes.size >= opts.limit || depth >= opts.maxDepth) {
      return;
    }

    visited.add(node.id);

    // Get adjacent edges
    const adjacency = await this.fetchAdjacency([node.id], opts.direction, opts.edgeKinds);
    const adjacentEdges = adjacency.get(node.id) ?? [];

    // Batch-fetch unvisited neighbors (was N+1 per DFS step).
    const wantIds = adjacentEdges
      .map((e) => (e.source === node.id ? e.target : e.source))
      .filter((id) => !visited.has(id));
    const neighborNodes =
      wantIds.length > 0 ? await this.store.getNodesByIds(wantIds) : new Map<string, Node>();

    for (const edge of adjacentEdges) {
      // Cap per-add, not just at the top of each frame: the top-of-function
      // guard only stops the next recursion, so without this every sibling of
      // the first over-budget child still got inserted, overshooting
      // `opts.limit` by a node's full fan-out (#1088).
      if (nodes.size >= opts.limit) break;

      const nextNodeId = edge.source === node.id ? edge.target : edge.source;
      if (visited.has(nextNodeId)) continue;

      const nextNode = neighborNodes.get(nextNodeId);
      if (!nextNode) continue;

      // Apply node kind filter
      if (opts.nodeKinds && opts.nodeKinds.length > 0 && !opts.nodeKinds.includes(nextNode.kind)) {
        continue;
      }

      // Add node and edge to result
      nodes.set(nextNode.id, nextNode);
      edges.push(edge);

      // Recurse
      await this.dfsRecursive(nextNode, depth + 1, opts, nodes, edges, visited);
    }
  }

  /**
   * Find all callers of a function/method
   *
   * @param nodeId - ID of the function/method node
   * @param maxDepth - Maximum depth to traverse (default: 1)
   * @returns Array of nodes that call this function
   */
  async getCallers(nodeId: string, maxDepth: number = 1): Promise<Array<{ node: Node; edge: Edge }>> {
    return this.expandCallChain(nodeId, maxDepth, 'incoming');
  }

  /**
   * Find all functions/methods called by a function
   *
   * @param nodeId - ID of the function/method node
   * @param maxDepth - Maximum depth to traverse (default: 1)
   * @returns Array of nodes called by this function
   */
  async getCallees(nodeId: string, maxDepth: number = 1): Promise<Array<{ node: Node; edge: Edge }>> {
    return this.expandCallChain(nodeId, maxDepth, 'outgoing');
  }

  /**
   * Shared level-batched expansion for getCallers/getCallees — the two are
   * exact mirrors (incoming edges keyed by source vs outgoing keyed by
   * target), kept in one implementation so they stay inverses of each other.
   *
   * Edge kinds: `instantiates` counts as a call in both directions —
   * constructing a class (`Foo(...)` / `new Foo()`) is calling its
   * constructor, so instantiation sites are callers of the class and a
   * constructing function has the class as a callee. Without it, `callers
   * <Class>` surfaced only the importing file and missed every construction
   * site — the opposite of "what breaks if I change this class?" (#774).
   *
   * Dedup: a node reached from the same parent via two edges (two call
   * sites, or calls + references) must appear once. The old recursion marked
   * nodes visited before its depth check for this (#1086); here the same
   * rule is "record a node the first time any edge reaches it in scan
   * order, then never again". For mixed RTL sites, show the generated site's
   * real location and warning without changing either underlying edge.
   */
  private async expandCallChain(
    nodeId: string,
    maxDepth: number,
    direction: 'incoming' | 'outgoing'
  ): Promise<Array<{ node: Node; edge: Edge }>> {
    const result: Array<{ node: Node; edge: Edge }> = [];
    const seen = new Map<string, number>([[nodeId, -1]]);
    let frontier: string[] = [nodeId];

    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
      const adjacency = await this.fetchAdjacency(frontier, direction, [
        'calls',
        'references',
        'imports',
        'instantiates',
      ]);

      const allEdges: Edge[] = [];
      for (const id of frontier) {
        for (const e of adjacency.get(id) ?? []) allEdges.push(e);
      }
      if (allEdges.length === 0) break;

      const neighborIds = allEdges.map((e) => (direction === 'incoming' ? e.source : e.target));
      const neighborNodes = await this.store.getNodesByIds(neighborIds);

      const nextFrontier: string[] = [];
      for (const edge of allEdges) {
        const neighborId = direction === 'incoming' ? edge.source : edge.target;
        const neighborNode = neighborNodes.get(neighborId);
        if (!neighborNode) continue;
        const index = seen.get(neighborId);
        if (index === undefined) {
          seen.set(neighborId, result.length);
          result.push({ node: neighborNode, edge });
          nextFrontier.push(neighborId);
        } else if (index >= 0 && edge.metadata?.verilogInstance) {
          const row = result[index]!;
          const first = row.edge;
          if (first.source === edge.source && first.target === edge.target &&
              first.metadata?.verilogInstance && !first.metadata.verilogMixedSites &&
              !!first.metadata.verilogGenerate !== !!edge.metadata.verilogGenerate) {
            const site = edge.metadata.verilogGenerate ? edge : first;
            row.edge = { ...site, metadata: { ...site.metadata, verilogMixedSites: true } };
          }
        }
      }
      frontier = nextFrontier;
    }

    return result;
  }

  /**
   * Get the call graph for a function (both callers and callees)
   *
   * @param nodeId - ID of the function/method node
   * @param depth - Maximum depth in each direction (default: 2)
   * @returns Subgraph containing the call graph
   */
  async getCallGraph(nodeId: string, depth: number = 2): Promise<Subgraph> {
    const focalNode = await this.store.getNodeById(nodeId);
    if (!focalNode) {
      return { nodes: new Map(), edges: [], roots: [] };
    }

    const nodes = new Map<string, Node>();
    const edges: Edge[] = [];

    // Add focal node
    nodes.set(focalNode.id, focalNode);

    // Callers and callees expand independently — issue both in parallel.
    const [callers, callees] = await Promise.all([
      this.getCallers(nodeId, depth),
      this.getCallees(nodeId, depth),
    ]);
    for (const { node, edge } of callers) {
      nodes.set(node.id, node);
      edges.push(edge);
    }
    for (const { node, edge } of callees) {
      nodes.set(node.id, node);
      edges.push(edge);
    }

    return {
      nodes,
      edges,
      roots: [nodeId],
    };
  }

  /**
   * Get the type hierarchy for a class/interface
   *
   * @param nodeId - ID of the class/interface node
   * @returns Subgraph containing the type hierarchy
   */
  async getTypeHierarchy(nodeId: string): Promise<Subgraph> {
    const focalNode = await this.store.getNodeById(nodeId);
    if (!focalNode) {
      return { nodes: new Map(), edges: [], roots: [] };
    }

    const nodes = new Map<string, Node>();
    const edges: Edge[] = [];
    const visited = new Set<string>();

    // Add focal node
    nodes.set(focalNode.id, focalNode);

    // Get ancestors (what this extends/implements)
    await this.getTypeAncestors(nodeId, nodes, edges, visited);

    // Get descendants (what extends/implements this)
    await this.getTypeDescendants(nodeId, nodes, edges, visited);

    return {
      nodes,
      edges,
      roots: [nodeId],
    };
  }

  private async getTypeAncestors(
    nodeId: string,
    nodes: Map<string, Node>,
    edges: Edge[],
    visited: Set<string>
  ): Promise<void> {
    if (visited.has(nodeId)) {
      return;
    }
    visited.add(nodeId);

    const outgoingEdges = await this.store.getOutgoingEdges(nodeId, ['extends', 'implements']);
    if (outgoingEdges.length === 0) return;
    const parents = await this.store.getNodesByIds(outgoingEdges.map((e) => e.target));

    for (const edge of outgoingEdges) {
      const parentNode = parents.get(edge.target);
      if (parentNode && !nodes.has(parentNode.id)) {
        nodes.set(parentNode.id, parentNode);
        edges.push(edge);
        await this.getTypeAncestors(parentNode.id, nodes, edges, visited);
      }
    }
  }

  private async getTypeDescendants(
    nodeId: string,
    nodes: Map<string, Node>,
    edges: Edge[],
    visited: Set<string>
  ): Promise<void> {
    if (visited.has(nodeId)) {
      return;
    }
    visited.add(nodeId);

    const incomingEdges = await this.store.getIncomingEdges(nodeId, ['extends', 'implements']);
    if (incomingEdges.length === 0) return;
    const children = await this.store.getNodesByIds(incomingEdges.map((e) => e.source));

    for (const edge of incomingEdges) {
      const childNode = children.get(edge.source);
      if (childNode && !nodes.has(childNode.id)) {
        nodes.set(childNode.id, childNode);
        edges.push(edge);
        await this.getTypeDescendants(childNode.id, nodes, edges, visited);
      }
    }
  }

  /**
   * Find all usages of a symbol
   *
   * @param nodeId - ID of the symbol node
   * @returns Array of nodes and edges that reference this symbol
   */
  async findUsages(nodeId: string): Promise<Array<{ node: Node; edge: Edge }>> {
    const result: Array<{ node: Node; edge: Edge }> = [];

    // Get all incoming edges (references, calls, type_of, etc.)
    const incomingEdges = await this.store.getIncomingEdges(nodeId);
    if (incomingEdges.length === 0) return result;

    // Batch-fetch source nodes (was N+1).
    const sources = await this.store.getNodesByIds(incomingEdges.map((e) => e.source));
    for (const edge of incomingEdges) {
      const sourceNode = sources.get(edge.source);
      if (sourceNode) result.push({ node: sourceNode, edge });
    }

    return result;
  }

  /**
   * Calculate the impact radius of a node
   *
   * Returns all nodes that could be affected by changes to this node.
   *
   * @param nodeId - ID of the node
   * @param maxDepth - Maximum depth to traverse (default: 3)
   * @returns Subgraph containing potentially impacted nodes
   */
  async getImpactRadius(nodeId: string, maxDepth: number = 3): Promise<Subgraph> {
    const focalNode = await this.store.getNodeById(nodeId);
    if (!focalNode) {
      return { nodes: new Map(), edges: [], roots: [] };
    }

    const nodes = new Map<string, Node>();
    const edges: Edge[] = [];
    const visited = new Set<string>();

    // Add focal node
    nodes.set(focalNode.id, focalNode);

    // Expand dependents level by level. Each wave does three batched fetches:
    // the wave's node records (to detect containers), their `contains`
    // children, and their incoming dependency edges + sources.
    let wave: Array<{ id: string; depth: number }> = [{ id: nodeId, depth: 0 }];

    while (wave.length > 0) {
      // Mark visited before the depth check so a node collected at the depth
      // boundary still lands in `visited`. Otherwise it could sit in `nodes`
      // but not `visited`, and later expansion gates would disagree about it
      // (#1089).
      const expand: Array<{ id: string; depth: number }> = [];
      for (const item of wave) {
        if (visited.has(item.id)) continue;
        visited.add(item.id);
        if (item.depth >= maxDepth) continue;
        expand.push(item);
      }
      if (expand.length === 0) break;
      const expandIds = expand.map((i) => i.id);
      const depthOf = new Map(expand.map((i) => [i.id, i.depth]));

      // For container nodes (classes, interfaces, structs, etc.), also
      // traverse into their children so that callers of contained methods
      // appear in impact. Children join the wave at the SAME depth — they're
      // part of the same symbol.
      const containerKinds = new Set([
        'class',
        'interface',
        'struct',
        'trait',
        'protocol',
        'module',
        'enum',
      ]);
      const waveNodes = await this.store.getNodesByIds(expandIds);
      const containerIds = expandIds.filter((id) => {
        const n = waveNodes.get(id);
        return n !== undefined && containerKinds.has(n.kind);
      });

      const nextWave: Array<{ id: string; depth: number }> = [];

      if (containerIds.length > 0) {
        const containsAdj = await this.fetchAdjacency(containerIds, 'outgoing', ['contains']);
        const childIds = new Set<string>();
        for (const id of containerIds) {
          for (const e of containsAdj.get(id) ?? []) {
            if (!visited.has(e.target)) childIds.add(e.target);
          }
        }
        const children = await this.store.getNodesByIds([...childIds]);
        for (const id of containerIds) {
          for (const edge of containsAdj.get(id) ?? []) {
            const childNode = children.get(edge.target);
            if (childNode && !visited.has(childNode.id)) {
              nodes.set(childNode.id, childNode);
              edges.push(edge);
              // Same-depth expansion; the wave-top visited guard dedups
              // children reachable from two containers in this wave.
              nextWave.push({ id: childNode.id, depth: depthOf.get(id)! });
            }
          }
        }
      }

      // Get all incoming edges (things that depend on this node). Exclude
      // `contains`: a container "contains" its members but does not *depend*
      // on them, so following it upward would climb to the parent class and
      // then re-expand every sibling member — exploding impact for a leaf
      // symbol. (#536)
      const incomingAdj = await this.fetchAdjacency(expandIds, 'incoming');
      const sourceIds = new Set<string>();
      for (const id of expandIds) {
        for (const e of incomingAdj.get(id) ?? []) {
          if (e.kind !== 'contains') sourceIds.add(e.source);
        }
      }
      const sources = await this.store.getNodesByIds([...sourceIds]);

      for (const id of expandIds) {
        for (const edge of incomingAdj.get(id) ?? []) {
          if (edge.kind === 'contains') continue;
          const sourceNode = sources.get(edge.source);
          if (!sourceNode) continue;
          // Record the dependency edge unconditionally. Gating edge
          // collection on node-membership silently dropped a second incoming
          // edge into an already-collected node even though it's a real
          // dependency (#1089). Each node's incoming edges are fetched once
          // (nodes are expanded once), so no edge repeats.
          edges.push(edge);
          if (!visited.has(sourceNode.id) && !nodes.has(sourceNode.id)) {
            nodes.set(sourceNode.id, sourceNode);
            nextWave.push({ id: sourceNode.id, depth: depthOf.get(id)! + 1 });
          }
        }
      }

      wave = nextWave;
    }

    return {
      nodes,
      edges,
      roots: [nodeId],
    };
  }

  /**
   * Find the shortest path between two nodes
   *
   * @param fromId - Starting node ID
   * @param toId - Target node ID
   * @param edgeKinds - Edge types to consider (all if empty)
   * @returns Array of nodes and edges forming the path, or null if no path exists
   */
  async findPath(
    fromId: string,
    toId: string,
    edgeKinds: EdgeKind[] = []
  ): Promise<Array<{ node: Node; edge: Edge | null }> | null> {
    const [fromNode, toNode] = await Promise.all([
      this.store.getNodeById(fromId),
      this.store.getNodeById(toId),
    ]);

    if (!fromNode || !toNode) {
      return null;
    }

    // Level-order BFS: expanding a whole level per batched fetch preserves
    // shortest-path semantics (a hit at level N is found before any level
    // N+1 entry is examined, and within a level the first hit in scan order
    // wins — same as the old FIFO queue).
    const visited = new Set<string>();
    type PathEntry = { nodeId: string; path: Array<{ node: Node; edge: Edge | null }> };
    let level: PathEntry[] = [{ nodeId: fromId, path: [{ node: fromNode, edge: null }] }];

    while (level.length > 0) {
      const expand: PathEntry[] = [];
      for (const entry of level) {
        if (entry.nodeId === toId) {
          return entry.path;
        }
        if (visited.has(entry.nodeId)) continue;
        visited.add(entry.nodeId);
        expand.push(entry);
      }
      if (expand.length === 0) break;

      const adjacency = await this.fetchAdjacency(
        expand.map((e) => e.nodeId),
        'outgoing',
        edgeKinds.length > 0 ? edgeKinds : undefined
      );

      const wantIds = new Set<string>();
      for (const entry of expand) {
        for (const e of adjacency.get(entry.nodeId) ?? []) {
          if (!visited.has(e.target)) wantIds.add(e.target);
        }
      }
      const nextNodes =
        wantIds.size > 0 ? await this.store.getNodesByIds([...wantIds]) : new Map<string, Node>();

      const nextLevel: PathEntry[] = [];
      for (const entry of expand) {
        for (const edge of adjacency.get(entry.nodeId) ?? []) {
          if (visited.has(edge.target)) continue;
          const nextNode = nextNodes.get(edge.target);
          if (!nextNode) continue;
          nextLevel.push({
            nodeId: edge.target,
            path: [...entry.path, { node: nextNode, edge }],
          });
        }
      }
      level = nextLevel;
    }

    return null; // No path found
  }

  /**
   * Get the containment hierarchy for a node (ancestors)
   *
   * Inherently sequential (each parent is discovered from the previous), so
   * this stays one fetch per ancestor — chains are short.
   *
   * @param nodeId - ID of the node
   * @returns Array of ancestor nodes from immediate parent to root
   */
  async getAncestors(nodeId: string): Promise<Node[]> {
    const ancestors: Node[] = [];
    const visited = new Set<string>();
    let currentId = nodeId;

    while (true) {
      if (visited.has(currentId)) {
        break;
      }
      visited.add(currentId);

      // Look for 'contains' edges pointing to this node
      const containingEdges = await this.store.getIncomingEdges(currentId, ['contains']);

      const firstEdge = containingEdges[0];
      if (!firstEdge) {
        break;
      }

      // Typically there should be at most one containing parent
      const parentNode = await this.store.getNodeById(firstEdge.source);
      if (parentNode) {
        ancestors.push(parentNode);
        currentId = parentNode.id;
      } else {
        break;
      }
    }

    return ancestors;
  }

  /**
   * Get immediate children of a node
   *
   * @param nodeId - ID of the node
   * @returns Array of child nodes
   */
  async getChildren(nodeId: string): Promise<Node[]> {
    const containsEdges = await this.store.getOutgoingEdges(nodeId, ['contains']);
    if (containsEdges.length === 0) return [];

    // Batch-fetch (was N+1).
    const childNodes = await this.store.getNodesByIds(containsEdges.map((e) => e.target));
    const children: Node[] = [];
    for (const edge of containsEdges) {
      const childNode = childNodes.get(edge.target);
      if (childNode) children.push(childNode);
    }
    return children;
  }
}
