# Reusing TypeScript calls across Git revisions

## Goal and scope

A change inside one callback used to send every call in that file through the
compiler and the pending-reference table. The writer can avoid both operations
for some edits. It still builds a TypeScript program, parses changed source,
constructs current references and writes resolved edges. The experiment uses
the existing graph schema and can run independently of storage changes.

## Enable on a disposable local writer

All new switches default to off. Use the same inputs and flags on both revisions.
Start with `SPANNERCG_FUNCTIONS=1`. Add `SPANNERCG_STABLE_IDS=1` **before
initial indexing** for the extraction shortcut. Changing the ID scheme requires
a rebuild. The existing `SPANNERCG_TS_REUSE=1` binding optimization is independent.

```ts
const graph = await CodeGraph.init(root, { index: false })
const options = (revision: string) => ({ git: { revision }, typeScript: {} })
try {
  const result = await graph.indexAll(options(parent))
  if (!result.success) throw Error('Parent indexing failed')
  await graph.sync(options(tip))
} finally {
  graph.close()
}
```

Add `SPANNERCG_DIRECT_CALLS=1` to bypass temporary writes on validated
call-only edits. Add `SPANNERCG_PERSIST_FUNCTIONS=1` before the parent build
to reuse facts after closing and reopening the writer with `CodeGraph.open(root)`.

## Which answers survive an edit?

Suppose a standalone `run(() => { hit() })` gains two lines inside its callback.
A later function calls `hit()`, `missing()` and `hit()` on line 7 of the new file.
The resolver rechecks the entire registration statement. To look up each later
call it checks the old line 5, column, caller ID and spelling within that file.
Both hits retain their distinct current sites. A recorded miss can be reused.
An absent entry restores the full call walk for the file.

1. `FunctionReuse` inspects the complete Git delta, including hidden inputs.
   Warm reuse requires matching compiler options and ordered program paths.
   Each changed TypeScript module must have a single eligible edit in a
   syntactically valid `.ts` file, with identical text outside the block.
2. Accept a module-local function with an explicit void return or a final
   block arrow in a standalone call to an identifier. Reject wider effects
   such as assignments, dynamic imports, returns or throws in the changed
   body. Check both registration signatures for predicates and never returns.
3. After extraction, compare every consulted declaration map, including
   imported files with no matching graph target. Check IDs, kinds, names
   and start positions after reversing line shifts. A mismatch invalidates
   inherited answers. The call record limit is 100,000 per program.

## Avoiding temporary writes

`patchCalls` uses serialized parent facts only when the statement contributes
calls alone. It re-extracts both statements in the parent scope and requires
the old references to match exactly. Declarations in the edit, framework
extraction, possible value dependencies or missing facts trigger ordinary
extraction. A successful splice shifts later locations and discards the
parent content hash. The in-memory parent cache holds eight entries up to
2 MiB each.

With direct calls enabled, the writer also checks the existing declaration IDs
and excludes SCIP overlays and candidate lists. It preserves incoming edges,
updates declaration lines and passes calls to the resolver after extraction.
`reconcileCalls` compares ordered failed-call tuples outside the edit against
the stored rows, reversing the line shift. Equality permits updating later
line numbers and replacing only the edited range. Otherwise it rewrites all
failed calls for the file. This still scans the prior failures. The revision
stays pending until completion. An interrupted sync requires a rebuild.

## Restart and rollback

The optional local SQLite table `function_facts` holds up to nine compressed
entries shared by extraction facts and compiler checkpoints. Each entry is
limited to 8 MiB before and after compression. Checksums cover key and payload.
The writer trusts its own SQLite database. No checkpoint is published.

The compiler checkpoint key covers the parent SHA, package and compiler
versions, symbol scheme, project inputs including pinned declarations,
compiler options and ordered program contents reconstructed with parent Git
blobs. The writer checks saved signature eligibility and current graph targets.
Missing, incompatible or corrupt checkpoints cost a normal resolution pass.
An untouched revision may have no checkpoint. Disable the three new switches
to resume ordinary processing while keeping the existing ID scheme.

## Verification

Run from the repository root with dependencies installed.

```bash
npm test -- __tests__/function-{reuse,cuts,targets,restart}.test.ts
```

Compare with clean builds after insertion, deletion, target remapping and
reopen. Preserve duplicate sites, current lines, misses and the new blob hash.
The tests also exercise partial records, hidden inputs, corrupt checkpoints
and mismatched failed rows. These cases bound the evidence for reuse.

## What to look for in review

- Does every rejected case restore ordinary resolution, including a changed imported
  target that previously had no graph node?
- After a line shift, do unresolved references retain their multiplicity and current
  coordinates through close, reopen and retry?
- Can a failed cache read change the published answer?

In the fork experiment based on `2892608`, TypeScript symbol lookups on the selected
edit fell from 11,647 to 144. In two diagnostic pairs direct reconciliation reduced
pending rows loaded from 17,810 to 3,417. The total local median moved from 2,306
to 2,253 ms. The count reduction is clearer than the timing effect. Most calls in
this input were unresolved. Recheck other workloads before enabling either path by
default. The broader combined replay also changed storage and cannot isolate the
compiler contribution.
