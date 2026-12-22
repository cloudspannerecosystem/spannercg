/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import type { Node as SyntaxNode } from 'web-tree-sitter';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';

const processes = ['initial_construct', 'always_construct', 'final_construct'];
const subroutines = ['function_declaration', 'task_declaration'];
const moduleHeaders = ['module_ansi_header', 'module_nonansi_header'];
const designHeaders = [...moduleHeaders, 'interface_ansi_header', 'interface_nonansi_header'];

// A bare generate/endgenerate region does not affect elaboration.
const generateSyntax = ['if_generate_construct', 'case_generate_construct', 'loop_generate_construct'];
const processWrappers = [
  'statement_or_null', 'statement', 'statement_item', 'function_statement', 'procedural_timing_control_statement',
];

// IEEE 1800 §5.6.1. The grammar excludes the terminating whitespace.
// Drop only the leading escape and retain case and embedded punctuation.
function designName(name: SyntaxNode): string {
  return name.text.replace(/^\\/, '');
}

// Preserve escapes on complex names. Literal punctuation must not turn a
// bare identifier into a package path or an object method call.
function scopedName(text: string): string {
  return /^\\[a-zA-Z_][\w$]*$/.test(text) ? text.slice(1) : text;
}

// Follow only the outer statement (possibly after an event control). A label
// inside a conditional or loop names that inner block, not the process.
function processName(node: SyntaxNode, ctx: ExtractorContext): string {
  let part = node;
  for (;;) {
    const child = part.namedChildren.find(c => c && (c.type === 'seq_block' || processWrappers.includes(c.type)));
    if (!child) break;
    if (child.type === 'seq_block') {
      const label = child.namedChild(0);
      if (label?.type === 'simple_identifier' || label?.type === 'escaped_identifier') return designName(label);
      break;
    }
    part = child;
  }
  // A line can contain several processes. Number unnamed ones within their
  // owner and keyword so comments and whitespace don't change display names.
  const keyword = node.child(0)!.text;
  const key = ctx.nodeStack.at(-1) + '::' + keyword;
  let counts = processCounts.get(ctx.nodes);
  if (!counts) processCounts.set(ctx.nodes, counts = new Map());
  const count = (counts.get(key) ?? 0) + 1;
  counts.set(key, count);
  return `${keyword}#${count}`;
}

// The nodes array belongs to one extraction. Remember its ports without
// retaining files or scanning every preceding declaration for every field.
const ports = new WeakMap<ExtractorContext['nodes'], Set<string>>();
const processCounts = new WeakMap<ExtractorContext['nodes'], Map<string, number>>();

function subroutineBody(node: SyntaxNode): SyntaxNode | null {
  return node.namedChildren.find(c =>
    c?.type === 'function_body_declaration' || c?.type === 'task_body_declaration') ?? null;
}

function classScope(node: SyntaxNode) {
  return subroutineBody(node)?.namedChildren.find(c => c?.type === 'class_scope');
}

export const verilogExtractor: LanguageExtractor = {
  functionTypes: subroutines,
  classTypes: ['module_declaration', 'class_declaration'],
  moduleTypes: ['package_declaration'],
  scopedNodeIds: true,
  methodTypes: [...subroutines, 'class_constructor_declaration'],
  interfaceTypes: ['interface_declaration', 'interface_class_declaration'],
  structTypes: [],
  enumTypes: [],
  typeAliasTypes: [],
  importTypes: ['package_import_item', 'include_compiler_directive'],
  callTypes: [],
  variableTypes: [],
  nameField: 'name',
  bodyField: '',
  paramsField: '',

  // Both module and class declarations use the graph's class kind.
  // Retain the design-unit keyword for exact instance resolution.
  extractModifiers(node) {
    if (node.type === 'module_declaration') return ['module'];
    if (node.type === 'interface_declaration') return ['interface'];
    if (node.parent?.type === 'package_item' && node.parent.parent?.type === 'package_declaration' &&
        (node.type === 'class_declaration' || node.type === 'interface_class_declaration' ||
         (subroutines.includes(node.type) && !classScope(node)))) {
      return ['package-member'];
    }
    if (subroutines.includes(node.type) && node.parent?.type === 'interface_declaration') {
      return ['interface-member'];
    }
    if (node.type === 'class_constructor_declaration' ||
        (subroutines.includes(node.type) && (node.parent?.type === 'class_method' || classScope(node)))) {
      return ['class-member'];
    }
    return undefined;
  },

  extractImport(node) {
    if (node.type === 'include_compiler_directive') {
      const path = node.namedChildren.find(c => c?.type === 'quoted_string' || c?.type === 'system_lib_string');
      return path ? { moduleName: path.text.slice(1, -1), signature: node.text } : null;
    }
    // Exports share package_import_item syntax with imports. One statement
    // can also list multiple members of the same package.
    const declaration = node.parent;
    if (declaration?.type !== 'package_import_declaration') return null;
    const packageName = node.namedChild(0);
    if (!packageName) return null;
    const name = scopedName(packageName.text);
    for (let prev = node.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
      if (prev.type === 'package_import_item' && scopedName(prev.namedChild(0)?.text ?? '') === name) return null;
    }
    // Only the grammar knows which commas and names are inside comments.
    // Reconstruct the list from the package and final identifier (or '*').
    const items: string[] = [];
    for (const item of declaration.namedChildren) {
      if (item?.type !== 'package_import_item') continue;
      const pkg = item.child(0);
      const member = item.child(item.childCount - 1);
      if (pkg && member) items.push(scopedName(pkg.text) + '::' + scopedName(member.text));
    }
    return { moduleName: name, signature: `import ${items.join(', ')};` };
  },

  extractBareCall(node, source) {
    if (node.type !== 'tf_call' && node.type !== 'method_call') return undefined;
    const body = node.type === 'tf_call'
      ? node
      : node.namedChildren.find(c => c?.type === 'method_call_body');
    // The grammar can parse a field read as a method_call. Omitted parentheses
    // are unambiguous for a standalone task statement such as `mytask;`.
    if (!body || (!body.children.some(c => c?.type === '(') &&
        node.parent?.parent?.type !== 'subroutine_call_statement')) return undefined;
    // The grammar accepts pkg::run() as either a tf_call with a
    // package_scope or a method_call with a direct :: token. Comments
    // on either side of :: must not become part of either identifier.
    const first = node.namedChild(0);
    const pkg = first?.type === 'package_scope';
    const name = pkg
      ? node.namedChildren.find(c => c?.type === 'simple_identifier' || c?.type === 'escaped_identifier')
      : node.type === 'tf_call' ? first : body.childForFieldName('name');
    if (!name) return undefined;
    if (first && (pkg || node.children.some(c => c?.type === '::'))) {
      const owner = pkg ? first.namedChild(0) : first;
      if (!owner) return undefined;
      const scope = scopedName(owner.text.replace(/\s+/g, ''));
      // A complex escaped identifier ends at whitespace. Preserve that
      // boundary to distinguish \p.q ::f() from the single name \p.q::f ().
      return scope + (scope.startsWith('\\') ? ' ::' : '::') + scopedName(name.text);
    }
    return source.slice(node.startIndex, name.startIndex).replace(/\s+/g, '') + scopedName(name.text);
  },

  resolveBody(node) {
    if (subroutines.includes(node.type)) {
      return subroutineBody(node);
    }
    if (node.type === 'class_constructor_declaration') return node;
    return null;
  },

  resolveName(node) {
    if (subroutines.includes(node.type)) {
      const name = subroutineBody(node)?.childForFieldName('name');
      return name ? scopedName(name.text) : undefined;
    }
    if (node.type === 'package_declaration' || node.type === 'class_declaration' ||
        node.type === 'interface_class_declaration') {
      const name = node.childForFieldName('name');
      return name ? scopedName(name.text) : undefined;
    }
    if (node.type === 'class_constructor_declaration') return 'new';
    const header = node.namedChildren.find(child => child && designHeaders.includes(child.type));
    const name = header?.childForFieldName('name');
    return name ? designName(name) : undefined;
  },

  visitNode(node, ctx) {
    // A bind adds an instance to its target scope. The enclosing file or
    // wrapper is not its parent, and finding the target requires elaboration.
    if (node.type === 'bind_directive') return true;

    // A macro containing an assertion can leave the complete module header
    // and body as siblings in a top-level ERROR. Recover only one intact
    // header, without guessing ownership across other design units.
    if (node.isError && (!node.parent || node.parent.type === 'source_file')) {
      const headers = node.descendantsOfType([...designHeaders, 'package_declaration']);
      const header = headers[0];
      if (headers.length !== 1 || !header || header.hasError ||
          header.parent?.id !== node.id || !moduleHeaders.includes(header.type)) return false;
      const name = header.childForFieldName('name');
      if (!name) return false;
      const children = node.namedChildren;
      const start = children.findIndex(child => child?.id === header.id);
      for (const child of children.slice(0, start)) if (child) ctx.visitNode(child);
      const unit = ctx.createNode('class', designName(name), header, {
        decorators: ['module'], endLine: node.endPosition.row + 1, endColumn: node.endPosition.column,
      });
      if (!unit) return false;
      ctx.pushScope(unit.id);
      for (const child of children.slice(start)) if (child) ctx.visitNode(child);
      ctx.popScope();
      return true;
    }
    if (processes.includes(node.type)) {
      const method = ctx.createNode('method', processName(node, ctx), node, { decorators: ['process'] });
      if (method) {
        ctx.pushScope(method.id);
        ctx.visitFunctionBody(node, method.id);
        ctx.popScope();
      }
      return true;
    }
    if (subroutines.includes(node.type)) {
      const scope = classScope(node)?.namedChild(0);
      if (scope) {
        const type = scopedName(scope.text);
        // An out-of-block body follows its class in the enclosing module/package.
        const parent = ctx.nodes.find(n => n.id === ctx.nodeStack.at(-1));
        if (!parent || (parent.kind === 'class' && !parent.decorators?.includes('module'))) return false;
        // Package and design-unit names can coincide. Match the actual parent.
        const owner = ctx.nodes.find(n =>
          n.kind === 'class' && !n.decorators?.includes('module') && n.name === type && ctx.contains(parent.id, n.id)
        );
        if (owner) {
          ctx.pushScope(owner.id);
          ctx.visitNode(node);
          ctx.popScope();
        }
        // An owner in a separate include may be unavailable. Never expose
        // its method as a bare routine in the surrounding module or package.
        return true;
      }
    }
    if ((node.type === 'function_prototype' || node.type === 'task_prototype') &&
        node.parent?.children.some(c => c?.type === 'pure')) {
      const name = node.childForFieldName('name');
      if (name) ctx.createNode('method', scopedName(name.text), node, { isAbstract: true });
      return true;
    }
    if (node.type === 'ansi_port_declaration' || node.type === 'port' ||
        node.type === 'net_decl_assignment' || node.type === 'variable_decl_assignment') {
      if (ctx.nodeStack.length < 2) return false;
      // Inline aggregate members belong to the type, not the enclosing design.
      if (node.type === 'variable_decl_assignment' && node.parent?.parent?.type === 'struct_union_member') return false;
      const name = node.childForFieldName('port_name') ?? node.childForFieldName('name') ??
        node.namedChildren.find(c => c?.type === 'simple_identifier' || c?.type === 'escaped_identifier');
      if (!name) return false;
      // Non-ANSI ports can be declared again as nets or variables in the body.
      const field = designName(name);
      const key = ctx.nodeStack.at(-1) + '::' + field;
      let seen = ports.get(ctx.nodes);
      if (seen?.has(key)) return false;
      if (node.type === 'port' || node.type === 'ansi_port_declaration') {
        if (!seen) {
          seen = new Set();
          ports.set(ctx.nodes, seen);
        }
        seen.add(key);
      }
      ctx.createNode('field', field, node);
      return false;
    }
    const fromNodeId = ctx.nodeStack[ctx.nodeStack.length - 1];
    if (fromNodeId && (node.type === 'class_type' || node.type === 'interface_class_type') &&
        (node.parent?.type === 'class_declaration' || node.parent?.type === 'interface_class_declaration')) {
      // A qualified or parameterized base needs more information than a leaf name.
      const name = node.namedChild(0);
      if (node.namedChildCount === 1 && (name?.type === 'simple_identifier' || name?.type === 'escaped_identifier')) {
        ctx.addUnresolvedReference({
          fromNodeId,
          referenceName: scopedName(name.text),
          referenceKind: node.type === 'interface_class_type' && node.parent.type === 'class_declaration'
            ? 'implements' : 'extends',
          line: name.startPosition.row + 1,
          column: name.startPosition.column,
        });
      }
      return false;
    }
    // Constant expressions and continuous assignments live outside procedures.
    if (fromNodeId && (node.type === 'tf_call' || node.type === 'method_call')) {
      ctx.visitFunctionBody(node, fromNodeId);
      return true;
    }
    if (node.type !== 'module_instantiation' && node.type !== 'interface_instantiation') return false;
    // For nested interfaces only the inner grammar node owns the instance type.
    const target = node.childForFieldName('instance_type');
    if (!fromNodeId || !target) return false;

    // A generate site may be inactive or repeated. Keep its source location
    // once, without choosing branches or expanding loops.
    let generated = false;
    for (let p = node.parent; p; p = p.parent) {
      if (generateSyntax.includes(p.type)) {
        generated = true;
        break;
      }
    }

    // Keep one structural edge for each source site, including multiple
    // instances of the same module in a single declaration.
    for (const instance of node.namedChildren) {
      if (instance?.type !== 'hierarchical_instance') continue;
      ctx.addUnresolvedReference({
        fromNodeId,
        referenceName: designName(target),
        referenceKind: generated ? 'verilog_generated_instance' : 'instantiates',
        line: instance.startPosition.row + 1,
        column: instance.startPosition.column,
      });
    }
    return false;
  },
};
