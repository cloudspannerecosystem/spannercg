/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import type { Edge, Node } from '../types';

export function symbolKind(node: Node): string {
  if (node.language === 'verilog') {
    if (node.kind === 'class' && node.decorators?.includes('module')) return 'RTL module';
    if (node.kind === 'interface' && node.decorators?.includes('interface')) return 'RTL interface';
    if (node.kind === 'method' && node.decorators?.includes('process')) return 'RTL process';
    if (node.kind === 'module') return 'SystemVerilog package';
  }
  return node.kind;
}

/** A structural RTL edge is navigable alongside calls, but has no execution order. */
export function rtlInstanceLabel(edge: Edge): string | undefined {
  if (edge.metadata?.verilogMixedSites === true) return 'RTL instance (structural and unevaluated generate)';
  if (edge.metadata?.verilogGenerate === true) return 'RTL instance (unevaluated generate)';
  if (edge.metadata?.verilogInstance === true) return 'RTL instance (structural)';
  return undefined;
}

export function rtlImpactNote(hasGenerate: boolean): string {
  const note = 'Includes RTL instance hierarchy. Port connectivity and execution order are unknown.';
  return hasGenerate ? note + ' Sites in unevaluated generate blocks may be inactive.' : note;
}
