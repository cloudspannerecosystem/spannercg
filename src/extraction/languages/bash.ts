/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import type { LanguageExtractor } from '../tree-sitter-types';

// Resolve literal commands against this script only. Sending every command
// through global name matching would connect external programs to unrelated
// functions in other scripts or languages.
export const bashExtractor: LanguageExtractor = {
  functionTypes: ['function_definition'],
  classTypes: [],
  methodTypes: [],
  interfaceTypes: [],
  structTypes: [],
  enumTypes: [],
  typeAliasTypes: [],
  importTypes: [],
  callTypes: [],
  variableTypes: [],
  nameField: 'name',
  bodyField: 'body',
  paramsField: '',

  visitNode(root, ctx) {
    if (root.type !== 'program') return false;
    const file = ctx.nodeStack[ctx.nodeStack.length - 1];
    const functions = new Map<string, { id: string; start: number } | null>();
    const owners = new Map<number, string>();
    // Function bodies can call helpers defined later. Conditional, nested or
    // repeated definitions depend on execution order, so don't guess a target.
    for (const def of root.descendantsOfType('function_definition')) {
      const name = def?.childForFieldName('name')?.text;
      if (!def || !name) continue;
      // Conditional definitions still own the calls inside their bodies.
      const fn = ctx.createNode('function', name, def);
      if (!fn) continue;
      owners.set(def.id, fn.id);
      const unique = def.parent?.type === 'program' && !functions.has(name);
      functions.set(name, unique ? { id: fn.id, start: def.startIndex } : null);
    }

    for (const command of root.descendantsOfType('command')) {
      const callee = command?.childForFieldName('name')?.namedChild(0);
      if (!command || !callee) continue;
      let name = callee.text;
      if (callee.type === 'raw_string' || callee.type === 'string') {
        // Only strip literal quotes. Do not evaluate expansions or escapes.
        if (callee.type === 'string' && /[$`\\]/.test(name)) continue;
        name = name.slice(1, -1);
      } else if (callee.type !== 'word') continue;
      const target = functions.get(name);
      if (!target) continue;
      let parent = command.parent;
      while (parent && parent.type !== 'function_definition') parent = parent.parent;
      const source = parent ? owners.get(parent.id) : file;
      if (!source || (!parent && callee.startIndex < target.start)) continue;
      const { row, column } = callee.startPosition;
      ctx.addEdge({ kind: 'calls', source, target: target.id, line: row + 1, column });
    }
    return true;
  },
};
