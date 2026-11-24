# Independent graph qualification status

This work is on `feature/graph-independent-worktree`. It is not an initial
stable-release admission, and it does not claim that all graph processing has
left TypeScript. The main worktree is not the development target.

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

## Evidence and its limits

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
`native-rejection:27`; pnpm remains unqualified.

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

1. Pass the reference matrix end to end, including queries and retained-state
   lifecycle. Resolve any remaining input/analysis/search resource boundary
   failures without silent fallback or hidden omission.
2. Profile and reduce the large compatibility-materialization memory peak;
   demonstrate repeatable resident/cold query and build measurements.
3. Finish moving compatibility rendering, namespacing, quality reduction and
   remaining graph computation into Rust; keep host control/transport explicit.
4. Refresh source-bound consumer execution evidence, close missing consumer
   surfaces, and qualify packaged/cross-platform behavior.

Planning estimate: approximately 40% of initial-stable engineering effort remains
(uncertainty range 30–50%). This is a low-confidence judgment about open admission
work, not a measured percentage of code, features, test coverage or correctness.
