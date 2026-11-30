/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * SQLite implementation of the async `GraphStore` driver interface.
 *
 * A thin adapter: every call delegates synchronously to the existing
 * `QueryBuilder` and resolves immediately. There is deliberately no caching,
 * batching, or other cleverness here — `QueryBuilder` already does its own
 * (node LRU, prepared statements), and SQLite calls are microsecond-cheap.
 *
 * `async` methods (rather than `Promise.resolve` wrappers) so a throwing
 * QueryBuilder call becomes a rejected promise, matching how a network
 * backend fails.
 */

import { QueryBuilder } from './queries';
import type { GraphStore } from './driver';

export class SqliteStore implements GraphStore {
  constructor(private readonly q: QueryBuilder) {}

  // --- node lookups ---
  async getNodeById(...a: Parameters<QueryBuilder['getNodeById']>) {
    return this.q.getNodeById(...a);
  }
  async getNodesByIds(...a: Parameters<QueryBuilder['getNodesByIds']>) {
    return this.q.getNodesByIds(...a);
  }
  async getNodesByFile(...a: Parameters<QueryBuilder['getNodesByFile']>) {
    return this.q.getNodesByFile(...a);
  }
  async getNodesByKind(...a: Parameters<QueryBuilder['getNodesByKind']>) {
    return this.q.getNodesByKind(...a);
  }
  async getNodesByName(...a: Parameters<QueryBuilder['getNodesByName']>) {
    return this.q.getNodesByName(...a);
  }
  async getNodesByNamePrefix(...a: Parameters<QueryBuilder['getNodesByNamePrefix']>) {
    return this.q.getNodesByNamePrefix(...a);
  }
  async getNodesByLowerName(...a: Parameters<QueryBuilder['getNodesByLowerName']>) {
    return this.q.getNodesByLowerName(...a);
  }
  async getNodesByQualifiedNameExact(
    ...a: Parameters<QueryBuilder['getNodesByQualifiedNameExact']>
  ) {
    return this.q.getNodesByQualifiedNameExact(...a);
  }

  // --- edge lookups ---
  async getOutgoingEdges(...a: Parameters<QueryBuilder['getOutgoingEdges']>) {
    return this.q.getOutgoingEdges(...a);
  }
  async getIncomingEdges(...a: Parameters<QueryBuilder['getIncomingEdges']>) {
    return this.q.getIncomingEdges(...a);
  }
  async getEdgesForNodes(...a: Parameters<QueryBuilder['getEdgesForNodes']>) {
    return this.q.getEdgesForNodes(...a);
  }
  async findEdgesBetweenNodes(...a: Parameters<QueryBuilder['findEdgesBetweenNodes']>) {
    return this.q.findEdgesBetweenNodes(...a);
  }

  // --- search ---
  async searchNodes(...a: Parameters<QueryBuilder['searchNodes']>) {
    return this.q.searchNodes(...a);
  }
  async findNodesByExactName(...a: Parameters<QueryBuilder['findNodesByExactName']>) {
    return this.q.findNodesByExactName(...a);
  }
  async findNodesByNameSubstring(...a: Parameters<QueryBuilder['findNodesByNameSubstring']>) {
    return this.q.findNodesByNameSubstring(...a);
  }

  // --- files ---
  async getFileByPath(...a: Parameters<QueryBuilder['getFileByPath']>) {
    return this.q.getFileByPath(...a);
  }
  async getAllFiles(...a: Parameters<QueryBuilder['getAllFiles']>) {
    return this.q.getAllFiles(...a);
  }
  async getAllFilePaths(...a: Parameters<QueryBuilder['getAllFilePaths']>) {
    return this.q.getAllFilePaths(...a);
  }
  async getDependentFilePaths(...a: Parameters<QueryBuilder['getDependentFilePaths']>) {
    return this.q.getDependentFilePaths(...a);
  }
  async getDependencyFilePaths(...a: Parameters<QueryBuilder['getDependencyFilePaths']>) {
    return this.q.getDependencyFilePaths(...a);
  }
  async getNodeNamesByFiles(...a: Parameters<QueryBuilder['getNodeNamesByFiles']>) {
    return this.q.getNodeNamesByFiles(...a);
  }

  // --- stats / status / analytics ---
  async getStats(...a: Parameters<QueryBuilder['getStats']>) {
    return this.q.getStats(...a);
  }
  async getNodeAndEdgeCount(...a: Parameters<QueryBuilder['getNodeAndEdgeCount']>) {
    return this.q.getNodeAndEdgeCount(...a);
  }
  async getUnresolvedReferencesCount(
    ...a: Parameters<QueryBuilder['getUnresolvedReferencesCount']>
  ) {
    return this.q.getUnresolvedReferencesCount(...a);
  }
  async getLastIndexedAt(...a: Parameters<QueryBuilder['getLastIndexedAt']>) {
    return this.q.getLastIndexedAt(...a);
  }
  async getDominantFile(...a: Parameters<QueryBuilder['getDominantFile']>) {
    return this.q.getDominantFile(...a);
  }
  async getTopRouteFile(...a: Parameters<QueryBuilder['getTopRouteFile']>) {
    return this.q.getTopRouteFile(...a);
  }
  async getRoutingManifest(...a: Parameters<QueryBuilder['getRoutingManifest']>) {
    return this.q.getRoutingManifest(...a);
  }

  // --- metadata / segment vocab ---
  async getMetadata(...a: Parameters<QueryBuilder['getMetadata']>) {
    return this.q.getMetadata(...a);
  }
  async setMetadata(...a: Parameters<QueryBuilder['setMetadata']>) {
    return this.q.setMetadata(...a);
  }
  async getSegmentNameCounts(...a: Parameters<QueryBuilder['getSegmentNameCounts']>) {
    return this.q.getSegmentNameCounts(...a);
  }
  async getSegmentCoOccurrence(...a: Parameters<QueryBuilder['getSegmentCoOccurrence']>) {
    return this.q.getSegmentCoOccurrence(...a);
  }
  async getNamesForSegment(...a: Parameters<QueryBuilder['getNamesForSegment']>) {
    return this.q.getNamesForSegment(...a);
  }
  async getDistinctNodeNames(...a: Parameters<QueryBuilder['getDistinctNodeNames']>) {
    return this.q.getDistinctNodeNames(...a);
  }
}
