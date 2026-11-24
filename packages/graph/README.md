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
