/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * C++ preParse defusal passes (tasks #22/#23):
 *
 *  - defuseDeclArgMacroCalls — `ASSIGN_OR_RETURN(Type var, expr)`-family macro
 *    statements are unparseable (a declaration is not an expression) and, past
 *    a token-length threshold, tree-sitter's cost-based error recovery eats
 *    brace structure: method spans truncate and whole classes vanish into the
 *    next member's return type (measured: 9 classes + ~1,000 orphaned call
 *    sites on cloud-spanner-emulator). Blanking the type portion of the first
 *    argument makes the statement an ordinary call expression.
 *
 *  - openPureVirtualBodies — `virtual T f(…) = 0;` is the one declaration with
 *    no definition anywhere, so the definitions-only C++ extractor never
 *    minted its node; rewriting `= 0` to `{ }` lets the existing
 *    function_definition machinery create the interface method's node.
 *
 * Fixtures mirror the real damage shapes found on cloud-spanner-emulator at
 * commit 2abe04c1 (pg_change_streams_read_write.cc, foreign_key.cc,
 * schema_node.h).
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import type { Node } from '../src/types';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

const nodesOf = (code: string, file = 'test.cc'): Node[] => extractFromSource(file, code).nodes;
const byName = (nodes: Node[], name: string): Node[] => nodes.filter((n) => n.name === name);

describe('openPureVirtualBodies (pure-virtual declarations get method nodes)', () => {
  const HEADER = `class Base {
 public:
  virtual int pure_virtual(int x) = 0;
  virtual ~Base() = 0;
  int no_virtual_keyword(int x) = 0;
  virtual int virtual_inline(int x) { return x; }
  virtual ~Defaulted() = default;
  void (*callback)(int) = 0;
  int plain_member = 0;
  void with_default_arg(int x = 0);
};
class Derived : public Base {
 public:
  int pure_virtual(int x) override = 0;
};
`;

  it('mints method nodes for pure virtuals (incl. destructor and override-form)', () => {
    const nodes = nodesOf(HEADER, 'shapes.h');
    expect(byName(nodes, 'pure_virtual').map((n) => n.kind)).toEqual(['method', 'method']);
    expect(byName(nodes, '~Base').map((n) => n.kind)).toEqual(['method']);
  });

  it('does NOT mint nodes for the guarded look-alikes', () => {
    const nodes = nodesOf(HEADER, 'shapes.h');
    // `= 0` without virtual/override anywhere: not a legal pure virtual — skip.
    expect(byName(nodes, 'no_virtual_keyword')).toHaveLength(0);
    // function-pointer member initialized to 0: not a method.
    expect(byName(nodes, 'callback').filter((n) => n.kind === 'method')).toHaveLength(0);
    // plain member init and default arguments never rewrite.
    expect(byName(nodes, 'with_default_arg')).toHaveLength(0); // bodiless decl, unchanged behavior
  });

  it('keeps the existing shapes working (inline body, = default)', () => {
    const nodes = nodesOf(HEADER, 'shapes.h');
    expect(byName(nodes, 'virtual_inline')).toHaveLength(1);
    expect(byName(nodes, '~Defaulted')).toHaveLength(1);
  });

  it('handles multi-line pure-virtual declarations (schema_node.h shape)', () => {
    const code = `class SchemaNode {
 public:
  virtual absl::Status DeepClone(SchemaGraphEditor* editor,
                                 const SchemaNode* orig)
      = 0;
};
`;
    const nodes = nodesOf(code, 'schema_node.h');
    const dc = byName(nodes, 'DeepClone');
    expect(dc).toHaveLength(1);
    expect(dc[0]!.kind).toBe('method');
    expect(dc[0]!.startLine).toBe(3);
  });

  it('is deterministic (two runs, identical output)', () => {
    const strip = (nodes: Node[]) => JSON.stringify(nodes.map(({ updatedAt: _t, ...rest }) => rest));
    expect(strip(nodesOf(HEADER, 'shapes.h'))).toBe(strip(nodesOf(HEADER, 'shapes.h')));
  });
});

describe('defuseDeclArgMacroCalls (declaration-argument macro statements)', () => {
  // The exact length-cascade shape from pg_change_streams_read_write.cc: long
  // macro name + long declared type + long call args. Without the defusal the
  // class body terminates at M's closing brace and Foo vanishes.
  const CASCADE = `class Foo : public Base {
 protected:
  int M(absl::Time time) {
    std::vector<std::string> v;
    GOOGLESQL_ASSIGN_OR_RETURN(test::ChangeStreamRecords change_records,
                     ExecuteChangeStreamQuery(BuildChangeStreamQuery(time)));
    for (const auto& a :
         change_records.child_partition_records) {
      for (const auto& b :
           a.child_partitions.values()) {
        v.push_back(b.struct_value());
      }
    }
    return v;
  }
  int M2() { return 2; }
};
int After() { return 1; }
`;

  it('keeps the class, all members, and the trailing function (tier-3 repro)', () => {
    const nodes = nodesOf(CASCADE);
    const cls = byName(nodes, 'Foo');
    expect(cls).toHaveLength(1);
    expect(cls[0]!.kind).toBe('class');
    expect(cls[0]!.endLine).toBe(17); // the real `};` — not a stolen brace
    expect(byName(nodes, 'M')).toHaveLength(1);
    expect(byName(nodes, 'M2')).toHaveLength(1);
    expect(byName(nodes, 'After')).toHaveLength(1);
  });

  it('extracts the call wrapped by the macro (tier-1: statement facts restored)', () => {
    const result = extractFromSource('test.cc', CASCADE);
    const refNames = result.unresolvedReferences.map((r) => r.referenceName);
    expect(refNames).toContain('ExecuteChangeStreamQuery');
    expect(refNames).toContain('BuildChangeStreamQuery');
  });

  it('keeps full method spans at namespace scope (tier-2 foreign_key.cc shape)', () => {
    const code = `namespace ns {
absl::Status ForeignKey::DeepClone(SchemaGraphEditor* editor,
                                   const SchemaNode* orig) {
  for (const Table** table : {&referencing_table_, &referenced_table_}) {
    GOOGLESQL_ASSIGN_OR_RETURN(const auto* schema_node, editor->Clone(*table));
    *table = schema_node->As<const Table>();
  }
  for (const Column*& column : *columns_) {
    GOOGLESQL_ASSIGN_OR_RETURN(const auto* schema_node, editor->Clone(column));
    column = schema_node->As<const Column>();
  }
  return absl::OkStatus();
}
std::string ForeignKey::DebugString() const { return ""; }
}  // namespace ns
`;
    const nodes = nodesOf(code);
    const dc = byName(nodes, 'DeepClone');
    expect(dc).toHaveLength(1);
    // Without the defusal this span truncated at the first for-block's brace.
    expect(dc[0]!.endLine).toBe(13);
    expect(byName(nodes, 'DebugString')).toHaveLength(1);
    // The calls inside BOTH macro statements now extract (member calls are
    // recorded receiver-qualified: `editor.Clone`).
    const refs = extractFromSource('test.cc', code).unresolvedReferences.map((r) => r.referenceName);
    expect(refs.filter((n) => n === 'editor.Clone').length).toBeGreaterThanOrEqual(2);
  });

  it('leaves non-declaration macro arguments untouched', () => {
    const code = `ABSL_FLAG(bool, enable_foo, false, "help");
TEST_P(Fixture, Name) { EXPECT_EQ(1, 1); }
MOCK_METHOD(int, Foo, (int), (override));
void f() {
  CHECK_GT(x * y, 0);
  INSTANTIATE_TEST_SUITE_P(Prefix, Fixture, testing::Values(1));
}
`;
    // Nothing to assert structurally beyond: parses, f exists, no phantom nodes
    // named after macro fragments, and no crash.
    const nodes = nodesOf(code);
    expect(byName(nodes, 'f')).toHaveLength(1);
    expect(byName(nodes, 'enable_foo').filter((n) => n.kind === 'method')).toHaveLength(0);
  });

  it('blanks MOCK_METHOD soup so the mock class and its extends survive', () => {
    // gtest mock headers: MOCK_METHOD's `(), (override)` args are unparseable
    // and swallowed the whole class into a phantom method named after the
    // BASE — which then won name-matching ties for real `extends` refs.
    const code = `namespace mocks {
GOOGLE_CLOUD_CPP_INLINE_NAMESPACE_BEGIN

/**
 * A class to mock ServiceConnection.
 */
class MockServiceConnection : public golden::ServiceConnection {
 public:
  MOCK_METHOD(Options, options, (), (override));
  MOCK_METHOD(Status,
  Noop,
  (google::test::Request const& request), (override));
};
}
`;
    const r = extractFromSource('mock_connection.h', code);
    const cls = r.nodes.filter((n) => n.kind === 'class');
    expect(cls.map((n) => n.name)).toEqual(['MockServiceConnection']);
    // no phantom method named after the base
    expect(byName(r.nodes, 'ServiceConnection')).toHaveLength(0);
    expect(
      r.unresolvedReferences.filter((x) => x.referenceKind === 'extends').map((x) => x.referenceName)
    ).toEqual(['golden::ServiceConnection']);
  });

  it('respects template-argument commas when finding the first argument', () => {
    const code = `void g() {
  ASSERT_OK_AND_ASSIGN(std::pair<int, int> p, MakePair(1, 2));
  Use(p);
}
`;
    const refs = extractFromSource('test.cc', code).unresolvedReferences.map((r) => r.referenceName);
    expect(refs).toContain('MakePair');
    expect(nodesOf(code).filter((n) => n.name === 'g')).toHaveLength(1);
  });
});
