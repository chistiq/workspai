# Independent graph qualification status

This work is on `feature/graph-independent-worktree`. It is not an initial
stable-release admission, and it does not claim that all graph processing has
left TypeScript. The main worktree is not the development target.

## Branch qualification, 2026-12-30

The `workspai.graph-engine.semantic.v5` profile assigns each registered project
its own file inventory. A parent stops at a registered child root before
reading files or spending its scan budget. Git fingerprints and live checks
apply the same physical boundaries. Rebuild older snapshots with
`workspai workspace model --write --json` to update project ownership.

Run `corepack npm ci` in a fresh worktree to install the locked dependencies
and local Husky hooks. Run `corepack npm run prepush:check` for the local gate.
The CLI and WASM share a 10,000 KiB budget. The three required host executables
share a separate 5 MiB budget. Both checks use file bytes.

Each push to `feature/graph-independent-worktree` runs the full CI matrix on
the branch commit. A mergeable pull request also tests the prospective merge.
The G7 and G8 checks match the run, event, source commit and tested commit.
Branch evidence is provisional. The final gate requires all Graph checks.

Only a qualifying push to the official `main` branch can sign the package and
its SBOM. At G8, the workflow retains the verified evidence. The first G7
admission decision applies only at G5. No workflow here publishes the package
or advances the registry to G9.

## CLI 0.86.3 integration, 2026-12-29

This branch integrates the CLI surface from `1be5775`. The graph engine stays
private. Consumers use the packaged CLI. A standalone release still needs
remote qualification and release evidence.

- The project-scoped task route can match several terms across definitions
  in one file. It requires fresh evidence from the selected project. Ordinary
  graph searches keep their existing matching rules.
- With a file-level proof the route can recover a unique declaration line
  from up to 256 KiB of live source. It checks project boundaries and the
  source digest before using the bundled extractor. An ambiguous declaration,
  changed file or unavailable extractor leaves the line unspecified.
- The semantic engine profile is `workspai.graph-engine.semantic.v4`. Rebuild
  older snapshots before relying on the new matching behavior. An authorized
  task refresh compares the prior file digest under the publication lock.
- When a peer project changes, the route can still return validated local
  source evidence. This does not establish workspace-wide freshness.

The three CI hosts run `check:graph:package-primary` against their packed
CLI. Each emits a `workspai.packed-graph.v1` report with commit, run, engine
source, tarball, WASM and executable digests. The matrix job checks host
coverage, distinct native binaries, a common renderer and the symbol count
on the same fixture. The G8 real-workspace job also verifies its independent
evidence. Only the results from a completed run can establish platform coverage.

For the optional OpenBot cold and warm diagnostic, set
`WORKSPAI_GRAPH_OPENBOT_ROOT` to an isolated checkout. The consumer harness
checks the tracked server entry before building. It supports both
`server/src/http-server.ts` and `agent-langgraph-ts/src/server.ts` and verifies
the selected source digest against the graph after building.

### Snapshot verification on Linux x64

On December 29, 2026, the Node 24.22.3 consumer harness ran with
`--max-old-space-size=8192`. It read each compact snapshot in a separate
process, verified the graph digest and record counts, and compared the
complete query responses with the frozen reference implementation.

| Reference revision | Indexed files | Snapshot bytes | Query comparisons |
| --- | ---: | ---: | ---: |
| autoresearch `050e30dc` | 208 | 7,459,905 | 69/69 |
| OpenBot `a4448e53` | 10,963 | 1,124,614,890 | 69/69 |

Both source and reference revisions stayed fixed. The inventory included all
eligible files on these checkouts. Semantic coverage was bounded. OpenBot
exceeded the default 1 GiB reader limit. The writer now enforces the same
limit before publication, with a 2 GiB ceiling when the V8 heap limit is at
least 8 GiB. See [large workspace snapshots](../../packages/graph/README.md#large-workspace-snapshots).

## CLI 0.83.0 integration, 2026-11-24

This worktree merges CLI `v0.83.0` (`a1957b1`) at `6f94934`.
Graph is a private workspace package. The CLI tarball bundles the Graph
runtime and the host engine with its build evidence. The installed CLI has
no runtime npm dependency on the private Graph package.

The Linux build, CLI type check, package boundaries, shared contract parity,
and 15 snapshot adapter tests passed. The record-by-record native reader passed
the three-repository matrix on OpenBot, temporal, and xberg. Each reference passed
69 semantic comparisons and round-trip integrity and cardinality checks. The
temporal and xberg artifacts were 539,514,269 and 784,075,016 bytes respectively.
Readback ran in a separate Node process so verification did not require two
graphs on the same JavaScript heap.

## Internal CLI qualification, 2026-11-25

The independent engine resolves local TypeScript and JavaScript compiler paths
from the project's admitted files. The CLI uses the defining file's proof when
two task anchors point to a shared symbol. Test discovery indexes bounded,
content-verified lexical references with comments and literals masked. Recognized
npm lifecycle scripts carry manifest evidence, while Goal grounding evaluates
fresh proofs for its selected objective and scope.

The complete Linux CLI suite passed 3,534 tests, with 12 skipped. The installed
CLI probe passed on Node 20 and Node 24. It exercised compiler aliases and test
discovery with Graph bundled in the CLI tarball. The probe runs in the CI build
matrix and uses an offline npm pack. The Graph package suite passed 1,694 tests,
with eight skipped. The native suite passed 438 tests, with eight ignored.

The Linux qualification passed on all six references. Each successful run
verified 69 complete query responses against an independent oracle and checked
the persisted snapshot digest and record counts. Source and reference revisions
remained fixed throughout each accepted run. The pnpm repeat used fresh native
build evidence after a Rust test fixture escape change. The WASM binary retained
the same SHA-256 across that change.

| Reference | Snapshot bytes | Query comparisons |
| --- | ---: | ---: |
| OpenBot | 359,833,883 | 69 |
| goose | 342,701,323 | 69 |
| pnpm | 1,044,469,847 | 69 |
| semantic-kernel | 478,992,328 | 69 |
| temporal | 546,032,582 | 69 |
| xberg | 797,060,213 | 69 |

The pnpm snapshot was about 29 MB below the 1 GiB reader limit. The harness
sampled about 10 GB peak RSS across the producer and oracle process tree. The
run verified semantics and integrity at that size. Performance comparison with
the released engine remains open.

The G8 local audit reports `local-primary`. The independent engine serves the
CLI in this worktree and the CLI bundle carries the native artifacts. The Graph
package remains private. Platform admission for macOS and Windows remains open.

## Implemented in this continuation

- Rust retains bounded query indexes and executes project scope predicates,
  target resolution, shortest paths, incident relation selection, evidence
  allocation and agent result budgets. The host sends opaque record ordinals
  and presentation collation ranks, then materializes selected records/slices.
- Repeated path requests no longer serialize the entire adjacency. Index
  eviction triggers an explicit reopen of the same Rust implementation.
- Streamed workspace merge accepts the existing two-million-record session
  envelope while preserving the 512 MiB transfer bound. The 200,000-record
  one-shot limit is separate. Identical duplicate bodies avoid generic JSON
  materialization; different encodings still receive semantic comparison.
- Evidence cardinality is independent of vertex cardinality. Resident query
  indexes have a conservative, aggregate 128 MiB cache budget.
- Source analysis distinguishes processed bytes from retained memory. Raw
  source is not kept in `OwnedAnalysis`: the 32 MiB individual-input bound and
  256 MiB aggregate work bound are separate from retained analysis/index/binding
  budgets. A regression processes more than 32 MiB of comment-heavy sources.
- Failed partition streams retain their original cause in native-attempt
  diagnostics and still refuse incomplete publication.

## Historical evidence and its limits

The complete Rust run after these engine changes passed 428 tests, with eight
ignored tests. An earlier complete graph-package run passed 1,693 tests with
eight skipped tests; later stream-diagnostic changes require their own regression
verification. The complete CLI run passed 3,269 tests with one failing project
lens fixture. That fixture had an obsolete topology and an incorrect entity
count and lacked a live input fingerprint. Its corrected regression passed all
22 tests. This also exposed and fixed a product diagnostic bug: a present but
rejected snapshot was incorrectly described as a missing graph. The complete
CLI suite has not been repeated after that last correction. The later graph
stream/pipeline regressions passed 74 tests.

An OpenBot qualification built 33,529 entities, 60,416 relations and 120,831
proofs, covering all 2,068 inventory-eligible files. Two named source proofs were
checked against current file hashes. Semantic completeness was still `bounded`.
That run took 27.8 seconds to build and sampled a 3.23 GB process-tree RSS peak;
it subsequently failed at the query boundary. These are failed-run observations,
not accepted performance results or evidence that all relationships are correct.

The pnpm failure was reproduced at PUT after 33,552,833 submitted source bytes
and 3,844 submissions, identifying the old cumulative 32 MiB ceiling. The updated
engine requires a new real-reference qualification; passing its unit regression
does not establish repository-wide acceptance. A later native lifecycle run
passed that boundary and transferred approximately 85 MB before receiving
`native-rejection:27`. The November Linux qualification above passed both
boundaries.

The source-bound October 28 consumer matrix completed with one of four references
passing. Reference trees and implementation sources remained unchanged during
each run:

| Reference | Result | Build seconds | Sampled process-tree peak GB | Open blocker |
| --- | --- | ---: | ---: | --- |
| OpenBot | Passed 69 semantic comparisons | 63.1 | 4.17 | Semantic completeness remains bounded |
| goose | Failed during search | 26.3 | 3.25 | Search document request exceeds transport input limit |
| pnpm | Failed during composition | — | 0.88 | Native composition rejection after source preparation |
| xberg | Failed during streamed merge | — | 5.24 | Proof append rejected at row 174,089 |

OpenBot resident measurements used 24 samples: path p50 0.079 ms / p95 0.333 ms;
agent search p50 66.8 ms / p95 69.8 ms. No resident index reopen occurred.
These are single-machine observations, not cross-platform guarantees or a
controlled comparison with the old producer. The build-time variation from the
earlier run also prevents a performance-superiority claim.

Detailed local receipts are under
`.workspai/graph-evidence/native-consumers-2026-10-28/`.

Reproduce the sequential consumer matrix, including external process-tree RSS:

```sh
node engineering/graph/run-native-consumer-references.mjs \
  .workspai/graph-evidence/native-consumers-current \
  ../Reference/OpenBot ../Reference/goose ../Reference/pnpm ../Reference/xberg
```

Each reference report binds the native source digest and query implementation,
checks source/repository drift, validates reference integrity and named file
proofs, compares queries with a frozen test oracle, and reports first-query and
resident-query execution separately. RSS is sampled, not an exact allocator
high-water mark. OS file cache is uncontrolled. The oracle is not a performance
baseline for the former mixed TypeScript/Rust product.

## Remaining admission work

1. Run the packaged CLI and Graph conformance on macOS and Windows and retain
   source-bound platform evidence before advancing the G8 admission decision.
2. Profile the compatibility materialization and the harness processes
   separately. Establish repeatable cold-build and resident-query measurements
   and test fixtures close to the admitted resource limits.
3. Continue moving compatibility rendering, namespacing and quality reduction
   into Rust with explicit host I/O and transport boundaries.
