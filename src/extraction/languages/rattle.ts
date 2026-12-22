/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import type { Node as SyntaxNode, Parser } from 'web-tree-sitter';
import type { Edge, UnresolvedReference } from '../../types';
import type { LanguageExtractor } from '../tree-sitter-types';
import { rustExtractor } from './rust';

// Ignore spacing between tokens without removing spaces within a literal.
function typeKey(node: SyntaxNode | null): string {
  if (!node) return '';
  if (!node.childCount) return node.text;
  return node.children.filter(child => !child?.isExtra).map(typeKey).join(' ');
}

type BindingKind = 'function' | 'constant' | 'closure' | 'value';

// Only tuple and unit structs also bind a value constructor.
function hasConstructor(node: SyntaxNode): boolean {
  return node.type === 'struct_item' && node.childForFieldName('body')?.type !== 'field_declaration_list';
}

// A use can follow its call. Resolve after visiting all declarations. Match
// lexical scopes by syntax node, since blocks need not have a graph node.
export class RattleBindings {
  private paths = new Map<string, Map<number, string | null>>();
  private moduleNames = new Map<number, { values: Set<string>; types: Set<string> }>();
  private localTypes = new Map<string, Map<number, 'type' | 'constructor'>>();
  private locals = new Map<string, Map<number, { start: number; kind: BindingKind; identifier: number }[]>>();
  private callables = new Map<number, string>();
  private pending = new Map<UnresolvedReference, SyntaxNode>();
  private proofTail = Infinity;

  // On incomplete input tree-sitter can insert a missing '}' immediately
  // after '{' and parse the remaining proof as sibling runtime expressions.
  // On syntax errors only, let the grammar balance nested AnTT braces in
  // one extra parse. Bound the suffix so malformed files cannot force a
  // parse per level. Only use the probe for the boundary, never for nodes.
  checkProofTail(parser: Parser, source: string): void {
    const probe = parser.parse(source + '\n' + '}'.repeat(8));
    try {
      const tail = probe?.rootNode.descendantsOfType('antt_block').at(-1);
      if (tail && !tail.hasError && tail.endIndex > source.length) this.proofTail = tail.startIndex;
    } finally {
      probe?.delete();
    }
  }

  isProof(node: SyntaxNode, type: string): boolean {
    return type === 'antt_block' || type === 'contract_clause' || type === 'ghost_item' ||
      node.startIndex >= this.proofTail;
  }

  // Multiple impls of the same self type may share a line. Key trait
  // implementations by their header, without changing search display names.
  implKey(node: SyntaxNode, name: string): string {
    const impl = node.type === 'impl_item' ? node : node.parent?.parent;
    if (impl?.type !== 'impl_item') return name;
    const trait = impl.childForFieldName('trait');
    const target = typeKey(impl.childForFieldName('type'));
    if (trait) {
      const sign = impl.children.some(c => c?.type === '!') ? '!' : '';
      return `${name} as ${sign}${typeKey(trait)} for ${target}`;
    }
    // Search names omit type arguments. Cell<u8> and Cell<u16> can both
    // define get() on the same line, so key their methods by target too.
    const key = `${name} for ${target}`;
    // Inherent impls can have identical headers. Anchor the block to its
    // first named non-ghost member so removing a sibling cannot transfer its ID.
    // Qualify methods independently so reordering siblings does not rekey them.
    if (node === impl) {
      const member = impl.childForFieldName('body')?.namedChildren.find(
        n => n && n.type !== 'ghost_item' && n.childForFieldName('name')
      );
      const anchor = member?.childForFieldName('name');
      if (anchor) return `${key}::${anchor.text}`;
    }
    return key;
  }

  // Skip type names, constructors, named field keys and match guards. Only
  // identifiers in binding positions hide an imported callable.
  private pattern(node: SyntaxNode | null, scope: SyntaxNode | null, start = 0, kind: BindingKind = 'value'): void {
    if (!node || !scope) return;
    if (node.type === 'identifier' || node.type === 'shorthand_field_identifier') {
      let scopes = this.locals.get(node.text);
      if (!scopes) this.locals.set(node.text, scopes = new Map());
      const bindings = scopes.get(scope.id) ?? [];
      bindings.push({ start, kind, identifier: node.id });
      scopes.set(scope.id, bindings);
    } else if (node.type.endsWith('_pattern') || node.type === 'parameter') {
      node.namedChildren.forEach((child, i) => {
        const field = node.fieldNameForNamedChild(i);
        if (field !== 'type' && field !== 'condition') this.pattern(child, scope, start);
      });
    }
  }

  parameters(fn: SyntaxNode | null): void {
    for (const param of fn?.childForFieldName('parameters')?.namedChildren ?? []) {
      this.pattern(param, fn);
    }
  }

  // Items are in scope throughout their block. A let binding only becomes
  // visible after its initializer, which may itself call an imported function.
  local(node: SyntaxNode): string | undefined {
    switch (node.type) {
      case 'struct_item':
      case 'trait_item':
      case 'enum_item':
      case 'type_item':
      case 'mod_item': {
        const name = node.childForFieldName('name')?.text;
        if (!name || !node.parent) break;
        let types = this.localTypes.get(name);
        if (!types) this.localTypes.set(name, types = new Map());
        types.set(node.parent.id, hasConstructor(node) ? 'constructor' : 'type');
        break;
      }
      case 'function_item':
      case 'const_item':
      case 'static_item':
        this.pattern(node.childForFieldName('name'), node.parent, 0, node.type === 'function_item' ? 'function' : 'constant');
        break;
      case 'let_declaration': {
        const name = node.childForFieldName('pattern');
        const closure = name?.type === 'identifier' && node.childForFieldName('value')?.type === 'closure_expression';
        this.pattern(name, node.parent, node.endIndex, closure ? 'closure' : 'value');
        if (closure) return name.text;
        break;
      }
      case 'closure_expression':
        this.parameters(node);
        break;
      case 'for_expression':
        this.pattern(node.childForFieldName('pattern'), node.childForFieldName('body'));
        break;
      case 'match_arm':
        this.pattern(node.childForFieldName('pattern'), node);
        break;
      case 'let_condition': {
        const pattern = node.childForFieldName('pattern');
        const chain = node.parent?.type === 'let_chain' ? node.parent : null;
        // A binding covers later conditions and the positive branch only.
        if (chain) this.pattern(pattern, chain, node.endIndex);
        const parent = (chain ?? node).parent;
        if (parent) this.pattern(pattern, parent.childForFieldName('consequence') ?? parent.childForFieldName('body'));
        break;
      }
    }
    return undefined;
  }

  // A file-relative lookup would start at the wrong level in an inline module.
  static inlineRelative(node: SyntaxNode, path: string): boolean {
    if (!path.startsWith('self::') && !path.startsWith('super::')) return false;
    for (let p = node.parent; p; p = p.parent) if (p.type === 'mod_item') return true;
    return false;
  }

  bind(declaration: SyntaxNode, local: string, path: string): boolean {
    const scope = declaration.parent;
    if (!scope) return false;
    let bindings = this.paths.get(local);
    if (!bindings) this.paths.set(local, bindings = new Map());
    const previous = bindings.get(scope.id);
    const supported = !RattleBindings.inlineRelative(declaration, path);
    bindings.set(scope.id, supported && (previous === undefined || previous === path) ? path : null);
    return supported;
  }

  // Cell::<T>::read() puts the generic arguments on the path, while
  // Cell::read::<T>() puts them on the function. Both name Cell::read.
  static pathName(node: SyntaxNode): string {
    const path = node.childForFieldName('path');
    const owner = path?.type === 'generic_type' ? path.childForFieldName('type') : path;
    const name = node.childForFieldName('name');
    // Read the path fields so comments and spaces around :: stay out of lookups.
    return owner && name ? RattleBindings.pathName(owner) + '::' + name.text : node.text;
  }

  // Both impl headers and supertraits can name a qualified generic trait.
  traitPath(bound: SyntaxNode): SyntaxNode | undefined {
    const type = bound.type === 'higher_ranked_trait_bound' ? bound.childForFieldName('type') : bound;
    const path = type?.type === 'generic_type' ? type.childForFieldName('type') : type;
    return path?.type === 'type_identifier' || path?.type === 'scoped_type_identifier' ? path : undefined;
  }

  record(ref: UnresolvedReference, node: SyntaxNode): void {
    this.pending.set(ref, node);
  }

  // Keep the exact binding even when multiple closures share a line and name.
  callable(node: SyntaxNode, id: string): void {
    const name = node.type === 'closure_expression'
      ? node.parent?.childForFieldName('pattern')
      : node.childForFieldName('name');
    if (name && this.locals.has(name.text)) this.callables.set(name.id, id);
  }

  // An import and a module item can share a name in distinct namespaces.
  // Inspect each affected module once, including items declared after a use.
  private moduleDefines(scope: SyntaxNode, name: string, value: boolean): boolean {
    if (scope.type !== 'source_file' && scope.parent?.type !== 'mod_item') return false;
    let names = this.moduleNames.get(scope.id);
    if (!names) {
      names = { values: new Set(), types: new Set() };
      for (const item of scope.namedChildren) {
        const id = item?.childForFieldName('name');
        if (!item || !id) continue;
        if (item.type === 'function_item' || hasConstructor(item)) names.values.add(id.text);
        if (['struct_item', 'enum_item', 'trait_item', 'type_item', 'mod_item'].includes(item.type)) {
          names.types.add(id.text);
        }
      }
      this.moduleNames.set(scope.id, names);
    }
    return (value ? names.values : names.types).has(name);
  }

  apply(references: UnresolvedReference[], edges: Edge[]): UnresolvedReference[] {
    const handled = new Set<UnresolvedReference>();
    for (const [ref, node] of this.pending) {
      if (RattleBindings.inlineRelative(node, ref.referenceName)) {
        handled.add(ref);
        continue;
      }
      // A value binding can hide a function. Traits and module qualifiers
      // live in the type namespace, so only bare calls check local values.
      const separator = ref.referenceName.indexOf('::');
      const prefix = separator < 0 ? ref.referenceName : ref.referenceName.slice(0, separator);
      const bindings = this.paths.get(prefix);
      const bareCall = separator < 0 && ref.referenceKind === 'calls';
      const locals = bareCall ? this.locals.get(prefix) : undefined;
      const types = this.localTypes.get(prefix);
      if (!bindings && !locals && !types) continue;
      let crossedFunction = false;
      for (let scope = node.parent; scope && scope.type !== 'mod_item'; scope = scope.parent) {
        let local;
        for (const value of locals?.get(scope.id) ?? []) {
          if (value.start <= node.startIndex && value.start >= (local?.start ?? 0)) local = value;
        }
        if (local) {
          // An outer variable still hides a same-named item. Rattle reports
          // OuterVariable if a nested fn tries to use it. A closure can capture it.
          const direct = local.kind === 'function' || (local.kind === 'closure' && !crossedFunction);
          const target = direct && this.callables.get(local.identifier);
          if (target) edges.push({
            source: ref.fromNodeId, target, kind: 'calls', line: ref.line, column: ref.column,
          });
          handled.add(ref);
          break;
        }
        if (scope.type === 'function_item') crossedFunction = true;
        // A local type hides outer paths. A struct can also supply a
        // constructor in the value namespace. Avoid a false cross-file edge.
        const type = types?.get(scope.id);
        if (type && (separator >= 0 || ref.referenceKind !== 'calls' || type === 'constructor')) {
          handled.add(ref);
          break;
        }
        const target = bindings?.get(scope.id);
        if (target === undefined) continue;
        // Keep the original name so the resolver can link the local item.
        if (this.moduleDefines(scope, prefix, bareCall)) break;
        if (target) ref.referenceName = target + ref.referenceName.slice(prefix.length);
        else handled.add(ref);
        break; // Even an ambiguous local binding shadows outer imports.
      }
    }
    this.pending.clear();
    // Neither bound locals nor indirect calls should reach global name matching.
    return handled.size ? references.filter(ref => !handled.has(ref)) : references;
  }
}

// tree-sitter-rattle extends tree-sitter-rust. AnTT contract bodies are opaque.
export const rattleExtractor: LanguageExtractor = {
  ...rustExtractor,
  interfaceKind: 'interface',
  classTypes: ['impl_item'],
  moduleTypes: ['mod_item'],
  scopedNodeIds: true,
  // The impl itself owns its methods. The Rust receiver hook would qualify them twice.
  getReceiverType: undefined,
  extractModifiers(node) {
    if (node.type === 'mod_item' && node.childForFieldName('body')) return ['inline'];
    // The resolver needs this distinction even when an import crosses files.
    return node.type === 'struct_item' && !hasConstructor(node) ? ['braced'] : undefined;
  },
  extractImport(node, source) {
    const argument = node.childForFieldName('argument');
    // Show the bound name in search. The Rust use walker emits the full
    // path for resolution, so don't also create a bare import reference.
    if (argument?.type === 'use_as_clause' || argument?.type === 'scoped_identifier') {
      const name = argument.childForFieldName(argument.type === 'use_as_clause' ? 'alias' : 'name');
      if (name) return { moduleName: name.text, signature: node.text, handledRefs: true };
    }
    if (argument?.type === 'use_wildcard') {
      const path = argument.namedChild(0);
      if (!path) return null;
      const moduleName = RattleBindings.pathName(path);
      return { moduleName, signature: node.text, handledRefs: RattleBindings.inlineRelative(node, moduleName + '::*') };
    }
    return rustExtractor.extractImport?.(node, source) ?? null;
  },
  visitNode(node, ctx) {
    // A bodyless struct in Rattle is a complete unit type.
    if (node.type === 'struct_item' && !node.childForFieldName('body')) {
      const name = node.childForFieldName('name');
      if (name) ctx.createNode('struct', name.text, node, { visibility: rustExtractor.getVisibility?.(node) });
      return true;
    }
    return false;
  },
  resolveName(node) {
    if (node.type !== 'impl_item') return undefined;
    const alias = node.childForFieldName('impl_name');
    if (alias) return alias.text;
    let target = node.childForFieldName('type');
    while (target && ['generic_type', 'reference_type', 'pointer_type'].includes(target.type)) {
      target = target.childForFieldName('type');
    }
    if (target?.type === 'scoped_type_identifier') return target.childForFieldName('name')?.text;
    return target?.text;
  },
};
