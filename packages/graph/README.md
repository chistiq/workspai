# @workspai/graph

Build and query an evidence-backed graph of a software repository. The Rust
engine extracts relationships, composes the graph and executes graph queries;
TypeScript provides the host API and filesystem integration.

## Use it through Workspai

In a Workspai workspace, refresh the graph and inspect its symbols:

```sh
wspai workspace graph entities --kind symbol --refresh-graph --json
```

The CLI uses this package as its graph producer in this worktree. Existing
workspace commands keep their public output format.

From a registered project, pass the task through standard input to preserve
its original text, including quotes and shell metacharacters.

```sh
printf '%s\n' 'Find the subtotal and discount calculations' | workspai agent context --project . --task-stdin --for-agent generic --view route
```

Check the returned project, graph status and actions. A `source.inspect`
action can point to a declaration in the verified project. If the file
has changed or several declarations share a name, inspect the current
source before editing. The route can fall back to `source.search`.
Use `--refresh-if-stale` only when a metadata update is authorized.
See the [qualification status](../../engineering/graph/NATIVE-GRAPH-STATUS.md)
for the scope of local and cross-platform checks.

### Large workspace snapshots

The CLI writes compact JSON and checks the UTF-8 byte count before replacing
the current graph. The default file limit is 1 GiB. If the V8 heap limit is
at least 8 GiB, the reader and writer both allow up to 2 GiB. The native
record, row and integrity checks still apply.

On a host with enough free memory, use the same heap setting when building
and reading a graph larger than 1 GiB. For example, in a POSIX shell:

```sh
NODE_OPTIONS=--max-old-space-size=8192 workspai workspace graph entities --kind symbol --refresh-graph --json
NODE_OPTIONS=--max-old-space-size=8192 workspai workspace graph entities --kind symbol --json
```

If the graph still exceeds the limit, reduce the indexed scope. A failed
write leaves the previous snapshot in place. Check freshness before relying
on its results.

## Inspect a repository directly

From a checkout with the package built:

```sh
node packages/graph/dist/cli.js inspect /path/to/repository --json
node packages/graph/dist/cli.js quality /path/to/repository --json
node packages/graph/dist/cli.js providers list --json
node packages/graph/dist/cli.js --help
```

Use `@workspai/graph` for `buildRepoGraph`, `composeGraph` and `queryGraph`.
Node hosts obtain filesystem and engine adapters from
`@workspai/graph/adapters/node`. Type declarations describe request policies,
limits and results.

Use `inspect --view source`, `--view structural` or `--view evidence` to focus
on part of the graph. These profile-driven projections preserve evidence
links. `GRAPH_QUERY_PRESETS` lists the supported query presets; `--help`
prints their names and arguments.

## Understand the result

Relationships carry evidence and input digests. Missing, unsupported or
budget-limited inputs remain explicit in diagnostics and quality results.
A bounded result is not a claim that every relationship was discovered.

The package is private and is not published to npm. Packaged CLI distributions
include the engine for their supported platform; using that distribution does
not require a Rust compiler. Local integration does not imply qualification on
all platforms or a performance improvement over another graph implementation.
