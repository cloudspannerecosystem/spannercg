# tree-sitter-bsl.wasm / tree-sitter-sdbl.wasm — provenance

`src/extraction/wasm/tree-sitter-bsl.wasm` and
`src/extraction/wasm/tree-sitter-sdbl.wasm` are built from
[alkoleft/tree-sitter-bsl](https://github.com/alkoleft/tree-sitter-bsl) v0.1.7
(MIT) with `tree-sitter-cli` 0.25.10 `build --wasm` against the checked-in
`grammars/bsl` and `grammars/sdbl` parsers.

Rebuild:

```bash
npx tree-sitter-cli@0.25.10 build --wasm grammars/bsl -o tree-sitter-bsl.wasm
npx tree-sitter-cli@0.25.10 build --wasm grammars/sdbl -o tree-sitter-sdbl.wasm
```

Copy the artifacts into `src/extraction/wasm/`.
