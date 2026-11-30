# SCIP build recipes — reference examples for build owners

**The contract:** spannercg's input begins at the SCIP artifact. You (the repo/platform
team that owns the build) produce a `.scip` index — a single file or a targetroot
directory of per-file documents — using whatever build system the repo already uses.
spannercg consumes it:

```
spannercg index --scip <path/to/index.scip | path/to/scip-targetroot>
```

spannercg never runs, wraps, or configures your build. The recipes in this directory are
**examples, not product code** — copy one into your CI, adapt it, and own it there.

- `gradle-java.init.gradle` — Java via the scip-javac compiler plugin. Hardened against
  the two real-world traps: Error Prone owning the processor path (plugin jars ride the
  `annotationProcessor` configurations) and build conventions overwriting compiler args
  (the flag is injected in `doFirst`, at execution time). Proven on spring-framework.
- `gradle-java-isolated.init.gradle` — the same Java wiring for repos with Gradle
  **Isolated Projects** enabled (they reject `allprojects` configuration AND
  `--no-configuration-cache`); uses `gradle.lifecycle.beforeProject`. Proven on JUnit 5.
  Two more gotchas met in the wild: a repo whose toolchain pins a JDK you don't have
  (RxJava wants Java 26) builds fine with
  `-Porg.gradle.java.installations.paths=/path/to/that/jdk`, and low-activity repos
  make fine sync-test subjects if you pick snapshots by commit position instead of date.
- `gradle-kotlin.init.gradle` — Kotlin via the scip-kotlinc compiler plugin (`-Xplugin=`
  with an explicit plugin classpath). Note: kotlinc plugins pin the exact Kotlin compiler
  minor version. Proven on okhttp (Kotlin 2.2).

Operational notes that will save you an afternoon — toolchain vendor pinning, multi-JDK
repos, composite-build injector breakage, the build cache swallowing plugin output
(first run must be `clean --no-build-cache`), incremental emission afterwards — are in
`docs/design/semantic-indexer-research.md` §6 ("Compilation gotchas").

- `bazel-cpp.md` — C++ via Bazel: hedron compile-commands extraction + scip-clang,
  including the macOS-without-Xcode flag set and the compdb filtering that keeps
  indexing to the repo's own translation units. Proven on cloud-spanner-emulator
  (a repo whose full build does not even succeed on the dev machine — the compdb
  path doesn't need it to).
- `multi-language-python-js.md` — composing multiple SCIP artifacts for one repo
  (scip-python + scip-typescript in a shared `--scip` directory; the per-file
  coverage partition keeps them from conflicting). Includes the minimal-tsconfig
  workaround for plain-JS repos where `--infer-tsconfig` bails. Proven on django.

For Java, Maven and Bazel follow the same shape as the Gradle recipes (javac plugin on
the compiler args + processor path; Bazel via `java_plugin`) and scip-java upstream
documents both.
