/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Graph Query Functions
 *
 * Higher-level query functions built on top of traversal algorithms.
 */

import { Node, Edge, Context, Subgraph, EdgeKind } from '../types';
import { GraphStore } from '../db/driver';
import { GraphTraverser } from './traversal';

/**
 * Graph query manager for complex queries
 */
export class GraphQueryManager {
  private store: GraphStore;
  private traverser: GraphTraverser;

  constructor(store: GraphStore) {
    this.store = store;
    this.traverser = new GraphTraverser(store);
  }

  /**
   * Get full context for a node
   *
   * Returns the focal node along with its ancestors, children,
   * and both incoming and outgoing references.
   *
   * @param nodeId - ID of the focal node
   * @returns Context object with all related information
   */
  async getContext(nodeId: string): Promise<Context> {
    const focal = await this.store.getNodeById(nodeId);

    if (!focal) {
      throw new Error(`Node not found: ${nodeId}`);
    }

    // Ancestors (containment hierarchy), children, and both edge directions
    // are independent lookups — fetch them concurrently.
    const [ancestors, children, incomingEdges, outgoingEdges] = await Promise.all([
      this.traverser.getAncestors(nodeId),
      this.traverser.getChildren(nodeId),
      this.store.getIncomingEdges(nodeId),
      this.store.getOutgoingEdges(nodeId),
    ]);

    // Batch-resolve the nodes on the far end of every non-containment edge
    // (was one getNodeById per edge).
    const refNodeIds = [
      ...incomingEdges.filter((e) => e.kind !== 'contains').map((e) => e.source),
      ...outgoingEdges.filter((e) => e.kind !== 'contains').map((e) => e.target),
    ];
    const refNodes = await this.store.getNodesByIds(refNodeIds);

    // Incoming references (things that reference this node); containment
    // edges are skipped — they're already in ancestors.
    const incomingRefs: Array<{ node: Node; edge: Edge }> = [];
    for (const edge of incomingEdges) {
      if (edge.kind === 'contains') continue;
      const node = refNodes.get(edge.source);
      if (node) {
        incomingRefs.push({ node, edge });
      }
    }

    // Outgoing references (things this node references); containment edges
    // are skipped — they're already in children.
    const outgoingRefs: Array<{ node: Node; edge: Edge }> = [];
    for (const edge of outgoingEdges) {
      if (edge.kind === 'contains') continue;
      const node = refNodes.get(edge.target);
      if (node) {
        outgoingRefs.push({ node, edge });
      }
    }

    // Type information (type_of, returns edges) — reuse the outgoing edges
    // already fetched; per-kind order (all type_of, then all returns) matches
    // the old per-kind queries.
    const types: Node[] = [];
    const typeEdgeKinds: EdgeKind[] = ['type_of', 'returns'];
    for (const kind of typeEdgeKinds) {
      for (const edge of outgoingEdges) {
        if (edge.kind !== kind) continue;
        const typeNode = refNodes.get(edge.target);
        if (typeNode && !types.some((t) => t.id === typeNode.id)) {
          types.push(typeNode);
        }
      }
    }

    // Get relevant imports
    const imports: Node[] = [];
    const fileNode = ancestors.find((a) => a.kind === 'file');
    if (fileNode) {
      const importEdges = await this.store.getOutgoingEdges(fileNode.id, ['imports']);
      const importNodes = await this.store.getNodesByIds(importEdges.map((e) => e.target));
      for (const edge of importEdges) {
        const importNode = importNodes.get(edge.target);
        if (importNode) {
          imports.push(importNode);
        }
      }
    }

    return {
      focal,
      ancestors,
      children,
      incomingRefs,
      outgoingRefs,
      types,
      imports,
    };
  }

  /**
   * Get dependencies of a file
   *
   * Returns all files that this file imports from.
   *
   * @param filePath - Path to the file
   * @returns Array of file paths this file depends on
   */
  async getFileDependencies(filePath: string): Promise<string[]> {
    // Follow the symbol-level cross-file edge graph, not just `imports`:
    // an `imports` edge here points from a file to its own local import
    // declarations (same-file), so the actual cross-file dependencies live in
    // the resolved calls/references/instantiates/extends/... edges.
    return this.store.getDependencyFilePaths(filePath);
  }

  /**
   * Get dependents of a file
   *
   * Returns all files that import from this file.
   *
   * @param filePath - Path to the file
   * @returns Array of file paths that depend on this file
   */
  async getFileDependents(filePath: string): Promise<string[]> {
    // Previously this only followed `imports` edges into the file node or its
    // exported symbols and returned 0 dependents for *every* file — because an
    // `imports` edge here connects a file to its own local import declarations
    // (always same-file), never to the providing file. The real cross-file
    // dependency signal is the resolved symbol graph (calls/references/
    // instantiates/extends/implements/...), which is what blast-radius /
    // `affected` need. Delegate to the indexed projection of that graph.
    return this.store.getDependentFilePaths(filePath);
  }

  /**
   * Get all symbols exported by a file
   *
   * @param filePath - Path to the file
   * @returns Array of exported nodes
   */
  async getExportedSymbols(filePath: string): Promise<Node[]> {
    const nodes = await this.store.getNodesByFile(filePath);
    return nodes.filter((n) => n.isExported);
  }

  /**
   * Find symbols by qualified name pattern
   *
   * @param pattern - Pattern to match (supports * wildcard)
   * @returns Array of matching nodes
   */
  async findByQualifiedName(pattern: string): Promise<Node[]> {
    // Convert glob pattern to regex
    const regexPattern = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.');

    const regex = new RegExp(`^${regexPattern}$`);

    // This is inefficient for large graphs - would need FTS index on qualified_name
    // For now, use kind-based filtering if possible
    const allNodes: Node[] = [];
    const kinds: Node['kind'][] = [
      'class',
      'function',
      'method',
      'interface',
      'type_alias',
      'variable',
      'constant',
    ];

    for (const kind of kinds) {
      const nodes = await this.store.getNodesByKind(kind);
      for (const node of nodes) {
        if (regex.test(node.qualifiedName)) {
          allNodes.push(node);
        }
      }
    }

    return allNodes;
  }

  /**
   * Get the module/package structure
   *
   * Returns a tree structure of files organized by directory.
   *
   * @returns Map of directory paths to contained files
   */
  async getModuleStructure(): Promise<Map<string, string[]>> {
    const files = await this.store.getAllFiles();
    const structure = new Map<string, string[]>();

    for (const file of files) {
      const parts = file.path.split('/');
      const dir = parts.slice(0, -1).join('/') || '.';

      if (!structure.has(dir)) {
        structure.set(dir, []);
      }
      structure.get(dir)!.push(file.path);
    }

    return structure;
  }

  /**
   * Find circular dependencies in the graph
   *
   * @returns Array of cycles, each cycle is an array of node IDs
   */
  async findCircularDependencies(): Promise<string[][]> {
    const files = await this.store.getAllFiles();
    const cycles: string[][] = [];
    const visited = new Set<string>();
    const recursionStack = new Set<string>();

    const dfs = async (filePath: string, path: string[]): Promise<void> => {
      if (recursionStack.has(filePath)) {
        // Found a cycle
        const cycleStart = path.indexOf(filePath);
        if (cycleStart !== -1) {
          cycles.push(path.slice(cycleStart));
        }
        return;
      }

      if (visited.has(filePath)) {
        return;
      }

      visited.add(filePath);
      recursionStack.add(filePath);

      const dependencies = await this.getFileDependencies(filePath);
      for (const dep of dependencies) {
        await dfs(dep, [...path, filePath]);
      }

      recursionStack.delete(filePath);
    };

    for (const file of files) {
      if (!visited.has(file.path)) {
        await dfs(file.path, []);
      }
    }

    return cycles;
  }

  /**
   * Get complexity metrics for a node
   *
   * @param nodeId - ID of the node
   * @returns Object containing various complexity metrics
   */
  async getNodeMetrics(nodeId: string): Promise<{
    incomingEdgeCount: number;
    outgoingEdgeCount: number;
    callCount: number;
    callerCount: number;
    childCount: number;
    depth: number;
  }> {
    const [incomingEdges, outgoingEdges, ancestors] = await Promise.all([
      this.store.getIncomingEdges(nodeId),
      this.store.getOutgoingEdges(nodeId),
      this.traverser.getAncestors(nodeId),
    ]);

    const callEdges = outgoingEdges.filter((e) => e.kind === 'calls');
    const callerEdges = incomingEdges.filter((e) => e.kind === 'calls');
    const containsEdges = outgoingEdges.filter((e) => e.kind === 'contains');

    return {
      incomingEdgeCount: incomingEdges.length,
      outgoingEdgeCount: outgoingEdges.length,
      callCount: callEdges.length,
      callerCount: callerEdges.length,
      childCount: containsEdges.length,
      depth: ancestors.length,
    };
  }

  /**
   * Find dead code (nodes with no incoming references)
   *
   * @param kinds - Node kinds to check (default: functions, methods, classes)
   * @returns Array of unreferenced nodes
   */
  async findDeadCode(kinds?: Node['kind'][]): Promise<Node[]> {
    const targetKinds = kinds || ['function', 'method', 'class'];
    const deadCode: Node[] = [];

    for (const kind of targetKinds) {
      const nodes = await this.store.getNodesByKind(kind);
      // Skip exported symbols (they may be used externally); batch the
      // incoming-edge lookups for the rest (was one query per node).
      const candidates = nodes.filter((n) => {
        if (n.isExported) return false;
        // RTL entry points need no caller. Calls through objects and
        // interface ports cannot be resolved from their spelling alone.
        if (n.language === 'verilog' && (
          n.kind === 'class' || n.kind === 'interface' ||
          (n.kind === 'method' && (n.isAbstract || n.decorators?.includes('process') ||
            n.decorators?.includes('class-member') || n.decorators?.includes('interface-member')))
        )) return false;
        return true;
      });
      if (candidates.length === 0) continue;

      const incoming = await this.store.getEdgesForNodes(
        candidates.map((n) => n.id),
        'incoming'
      );
      const referenced = new Set<string>();
      for (const edge of incoming) {
        if (edge.kind !== 'contains') referenced.add(edge.target);
      }

      for (const node of candidates) {
        if (!referenced.has(node.id)) {
          deadCode.push(node);
        }
      }
    }

    return deadCode;
  }

  /**
   * Get subgraph containing nodes matching a filter
   *
   * @param filter - Filter function to select nodes
   * @param includeEdges - Whether to include edges between matching nodes
   * @returns Subgraph containing matching nodes
   */
  async getFilteredSubgraph(
    filter: (node: Node) => boolean,
    includeEdges: boolean = true
  ): Promise<Subgraph> {
    const nodes = new Map<string, Node>();
    const edges: Edge[] = [];

    // Get all nodes of common kinds
    const kinds: Node['kind'][] = [
      'file',
      'module',
      'class',
      'struct',
      'interface',
      'trait',
      'function',
      'method',
      'variable',
      'constant',
      'enum',
      'type_alias',
    ];

    for (const kind of kinds) {
      const kindNodes = await this.store.getNodesByKind(kind);
      for (const node of kindNodes) {
        if (filter(node)) {
          nodes.set(node.id, node);
        }
      }
    }

    // Include edges between matching nodes — one batched fetch, grouped by
    // source and emitted in node-insertion order to match the old per-node
    // outgoing-edge loop.
    if (includeEdges && nodes.size > 0) {
      const outgoing = await this.store.getEdgesForNodes([...nodes.keys()], 'outgoing');
      const bySource = new Map<string, Edge[]>();
      for (const edge of outgoing) {
        if (!nodes.has(edge.target)) continue;
        let list = bySource.get(edge.source);
        if (!list) bySource.set(edge.source, (list = []));
        list.push(edge);
      }
      for (const nodeId of nodes.keys()) {
        const list = bySource.get(nodeId);
        if (list) edges.push(...list);
      }
    }

    return {
      nodes,
      edges,
      roots: [],
    };
  }

  /**
   * Access the underlying traverser for direct traversal operations
   */
  getTraverser(): GraphTraverser {
    return this.traverser;
  }
}
