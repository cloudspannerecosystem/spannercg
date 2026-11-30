# C++ via Bazel → compile_commands.json → scip-clang

C++ has no compiler-plugin path like Java/Kotlin. The pipeline is:

```
bazel (analysis + generated headers) → compile_commands.json → scip-clang → index.scip
```

`scip-clang` recompiles each translation unit itself from the compilation
database — it needs the **compile commands and every generated header to
exist**, but it does NOT need the repo's libraries to compile or link. That
distinction is load-bearing: a repo that cannot fully build on your machine
(platform-specific breakage in a vendored dependency, say) can still be
indexed, because the compdb extraction only builds each TU's generated
inputs. TUs that fail to compile are skipped with a partial index, not a
failed run.

Proven end-to-end on
[cloud-spanner-emulator](https://github.com/GoogleCloudPlatform/cloud-spanner-emulator)
(Bazel 7.6, bzlmod, ~640 own .cc files + 1,700 vendored PostgreSQL TUs, ZetaSQL
dependency) — a repo whose full build does NOT succeed on a macOS/arm64 dev
machine, which is exactly the point. The CMake flavor of the same pipeline
(compile_commands.json straight from `-DCMAKE_EXPORT_COMPILE_COMMANDS=ON`)
is proven on google-cloud-cpp.

## 1. Extract the compilation database (hedron extractor)

Add to `MODULE.bazel` (dev dependency — it never ships in the build):

```starlark
bazel_dep(name = "hedron_compile_commands", dev_dependency = True)
git_override(
    module_name = "hedron_compile_commands",
    remote = "https://github.com/hedronvision/bazel-compile-commands-extractor.git",
    commit = "<current upstream HEAD>",
)
```

Add a scoped refresh target (a `compdb/BUILD.bazel` package keeps it out of
upstream's way). Scope `targets` to the packages you want indexed and pass
the SAME flags the repo builds with:

```starlark
load("@hedron_compile_commands//:refresh_compile_commands.bzl", "refresh_compile_commands")

_FLAGS = "--features=-parse_headers <your repo's build flags>"

refresh_compile_commands(
    name = "refresh",
    targets = {
        "//backend/...": _FLAGS,
        "//frontend/...": _FLAGS,
    },
)
```

Then:

```
bazel run //compdb:refresh
```

Gotchas (each one cost a build round on the emulator):

- **`--features=-parse_headers --host_features=-parse_headers` is required.**
  Toolchains with header validation enabled emit `-xc++-header -fsyntax-only`
  actions over bare `.h` files; hedron's source-file scan asserts on them
  ("No source files found in compile args").
- **A JDK can be required even for a pure-C++ index.** Anything in the deps
  closure that generates code with a Java tool (ZetaSQL's parser here) makes
  Bazel demand a working `JAVA_HOME` — rules_java's `local_jdk` fails
  cryptically (`missing bin/jar`) without one.
- **Filter the compdb before indexing.** Hedron emits compile actions for the
  whole transitive closure — the emulator produced 24,726 entries of which
  only 2,264 are in-repo files. Drop entries whose `file` starts with
  `external/` or `bazel-out/`, and dedup by file (the same TU appears in
  target and exec configurations). scip-clang time scales linearly with TU
  count — the filtered emulator compdb indexed in 90 seconds (1,254 TUs,
  0 errored), so the unfiltered one would have burned ~20x that on
  dependency code the index doesn't want.

## 2. macOS/arm64 without full Xcode (CommandLineTools only)

Linux CI needs none of this section. On a Mac with only CommandLineTools,
Bazel's xcode autodetection finds no Xcode and silently falls back to
**SDK/min-OS 10.11**, which surfaces as two unrelated-looking errors:

- `error: 'visit<...>' is unavailable: introduced in macOS 10.13` (or any
  other availability error) — the target is being built for macOS 10.11;
- `xcrun: error: SDK "macosx10.11" cannot be located` — the apple crosstool
  asks for the fallback SDK by name.

Fix by pinning all three, in the repo's flags (find the installed SDK version
with `ls /Library/Developer/CommandLineTools/SDKs/`):

```
--macos_minimum_os=12.0 --host_macos_minimum_os=12.0 --macos_sdk_version=14.2
```

(`--host_*` matters: codegen tools build in the exec configuration and fail
the same way, labeled `[for tool]`.) Do NOT reach for
`BAZEL_USE_CPP_ONLY_TOOLCHAIN=1` when `apple_support` is in the module graph —
its platform mapping then resolves to `macos_x86_64` with no matching
toolchain at all.

Two more macOS-vs-Linux porting flags, needed only when the deps closure
includes Linux-configured C code (the emulator's vendored PostgreSQL):

```
--per_file_copt=third_party/spanner_pg/.*@-D_FORTIFY_SOURCE=0,-include,xlocale.h
--host_per_file_copt=third_party/spanner_pg/.*@-D_FORTIFY_SOURCE=0,-include,xlocale.h
```

- Darwin turns fortify macros ON by default (`strlcat` etc. become macros and
  collide with PostgreSQL's own declarations); `-D_FORTIFY_SOURCE=0` turns
  them off. Scope it with `--per_file_copt` — a global `--copt` version
  collides with cgo's own `-D_FORTIFY_SOURCE=1` under `-Werror` the moment
  anything Go is in the closure.
- `locale_t` lives in `xlocale.h` on macOS; Linux-configured PostgreSQL
  expects it from `locale.h`, so force-include it for that tree only.

## 3. Index

```
scip-clang --compdb-path compile_commands_repo.json --index-output-path index.scip -j 8
spannercg index --scip index.scip
```

scip-clang emits ONE `index.scip` for the whole compdb (unlike scip-javac's
per-file targetroot shards). Incremental refresh therefore works by
regenerating the index from a compdb filtered to the affected TUs and
letting `spannercg sync --scip` re-apply the corpus — the overlay is
stateless and converges regardless of how the artifact was produced.
