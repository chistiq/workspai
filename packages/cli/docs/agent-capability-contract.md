# Agent capability contract

## Purpose

The capability contract gives agent hosts one versioned description of
actionable tools and their boundaries. It separates what Workspai declares it
can route from what a particular host has loaded, authorized, invoked or
verified. This keeps the contract usable by different models, editors, local
runtimes and future products without making model-specific claims.

The current contract family is:

| Contract                               | Purpose                                                  |
| -------------------------------------- | -------------------------------------------------------- |
| `workspai.agent-capability-catalog.v1` | Discoverable capability descriptors and adapter bindings |
| `workspai.agent-capability-packet.v1`  | A task route joined to only the descriptors it uses      |
| `workspai.agent-action-receipt.v1`     | Evidence about one observed tool invocation              |

The route remains `workspai.agent-task-route.v1`. The capability packet wraps
it instead of changing its wire shape, so existing consumers remain compatible.

## Descriptor model

Each capability has a stable ID and a positive integer `revision`. Keep the ID
stable for the same logical operation and increment the revision when its
input, output, effect, scope, approval or invocation behavior changes. A
consumer can then reject stale or unknown revisions explicitly.

The descriptor distinguishes:

- `owner`: Workspai CLI, project runtime, agent host or external service.
- `scopes`: CLI, workspace, project, resource or external data boundary.
- `effects`: read, metadata write, source write, project check, command,
  external read/write or evidence verification.
- `support`: statically supported, host-dependent or runtime-detected.
- `approval`: host policy, policy-dependent or Workspai-governed approval.
- `bindings`: one or more protocol-specific routes to perform the action.
- `verification`: whether returned evidence is sufficient or an independent
  check is required.

`support` is a declaration, not a live availability state. A task packet keeps
CLI support, project availability, host availability, permission, invocation
and verification as separate observations. Unknown observations must remain
`not-observed`. The CLI-generated packet marks host state as `not-observed`.
An adapter that enriches a packet may report an observed state only with an
observer ID, timestamp and non-empty evidence references. These fields record
who made the claim and where its evidence lives; the packet hash does not
authenticate the adapter or evidence.

Model capability negotiation remains host-owned. The CLI cannot observe which
model is selected in an editor session, whether that provider currently allows
tool calls or structured output, image input, the effective context budget,
account quota, or whether the host switched models. `host.modelCompliance` is
only an evidence-backed observation of model behavior for the current route;
it is not a model feature profile or a provider availability guarantee. The
host must inspect the selected provider/model before work that depends on a
capability, report `not-observed` when it cannot verify the fact, and record
the model actually used after any fallback. `model-usage-event.v1` can record
the actual provider and model for a measured call, but it does not provide a
live capability or quota preflight.

Bindings are protocol-neutral at the contract level and currently admit:

- `mcp`: server identity and tool name.
- `agent-task-route`: action identity and schema reference.
- `cli`: executable, structured argv and a canonical cwd anchor.
- `host-tool`: host identity, native tool name and optional provider.

The CLI currently publishes its MCP tools and route actions. The binding
variants for host tools and external services let an extension or another
product contribute a descriptor using the same schema; they do not imply that
the CLI has connected or authenticated that provider. A connector such as
Figma must be described only by the host that actually installs and exposes
its integration. `searchAgentCapabilities` reports the CLI registry; it does
not claim to enumerate tools installed in an editor.

A host that presents one live tool catalog should merge current CLI
descriptors with its own native and MCP tools, then validate each binding
against tools actually available in that session. The shared schema provides
the common descriptor and evidence format; the CLI does not own editor tool
registration, connector authentication, live permissions, or dispatch for
tools that run outside the CLI.

## Discovery and task routing

Use the full CLI registry through the read-only MCP tool
`searchAgentCapabilities`. It supports text, owner, scope and effect filters,
stable lexical ordering, bounded pagination and opt-in schemas. The
`includeSchemas` option returns both input and output schemas. The MCP output
schema describes the stable `{data}` / `{error}` envelope; `data` remains
unconstrained where the underlying artifact has its own contract. The default
result is intentionally small. Consumers should follow `nextOffset` when they
need the complete filtered catalog rather than raising the page limit.

For `prepareProjectTaskContext`, pass the exact `projectId` from the server's
workspace model. An adopted member such as `external/api` has a logical
identity. The server resolves it through the local workspace registration.
Missing or conflicting external registrations require a membership check.
Do not create a directory named after the identity or substitute a sibling
project. The optional `path` is relative to the selected source root.

For a task, `workspai agent context --view capabilities` performs canonical
project/workspace resolution and the existing task route first. It then joins
route action IDs to their published descriptors, verifies each action's scope
and effect against that descriptor, and emits a bounded packet. If a route
action has no descriptor or conflicts with the published scope/effect, packet
creation fails closed instead of silently omitting the mismatch.
The packet's `budget.usedBytes` is the exact UTF-8 byte length of its serialized
JSON plus the final newline. The CLI stabilizes this self-referential count
before sealing the integrity hash. The default packet limit is 24 KiB.
The embedded route has an independent 8 KiB ceiling. The CLI measures the
complete packet with its actual bindings. When it cannot fit, the CLI returns
a bounded `insufficient-budget` packet with no actions or bindings. Read
`route.recovery` to choose the retry view and pass `route.budget.requiredBytes`
as its byte limit. A selection refusal retains its reason even at 1024 bytes.

`agent handoff` responses also include the same route-specific
descriptors and a hash over that descriptor array, without changing the route
hash used by existing enforcement receipts.

```bash
cat request.txt | workspai agent context \
  --project "<verified project root>" \
  --task-stdin --view capabilities --strict
```

The original task remains in the normal task-context contract. The capability
packet does not copy the raw prompt or persist it. The request language and
project stack do not change the descriptor schema; task retrieval and project
evidence stay scoped to the selected canonical project.

## Invocation receipts

An MCP tool invocation returns a receipt in result `_meta` and text content.
The legacy `structuredContent` shape remains `{data}` on success or `{error}`
on failure. Receipt records are generated by the CLI server at the point it
handles a `tools/call`; they include:

- capability ID and revision plus the adapter binding used;
- scope kind, an opaque SHA-256 scope reference and declared effect;
- observed start/end timestamps and server outcome;
- exit-code status (`not-applicable` for an in-process MCP operation);
- authorization state, reported as `not-observed` when the host owns it;
- SHA-256 digest of the returned data or structured error;
- task-level verification state and `taskCompletion: not-claimed` (`not-requested`
  means no separate post-task check is claimed).

Result and receipt digests use RFC 8785 canonical JSON encoded as UTF-8. The
integrity hash is not a digital signature: it detects payload changes only
when a verifier has a trusted copy of the expected hash. The current CLI does
not store receipts or prompt text. A host should attach its authenticated tool
trace and actual subprocess exit codes when it can observe them. It must not
infer them from the model's final answer.

Success text retains the existing `{data}` shape and adds `receipt`. Error text
preserves the original message in the first content block and adds a receipt
JSON block. Hosts that retain MCP `_meta` can read the receipt without parsing
text; older consumers continue to receive their existing structured payload.

The receipt says nothing about whether the model saw the tool, chose to call
it, followed its result or completed the user task. Those facts require host
events and independent task verification.

## Adapter integration rules

An adapter that contributes tools should:

1. Use a stable, namespaced capability ID and revision.
2. Declare the narrowest applicable scope and all meaningful effects.
3. Give every binding an explicit protocol identity, such as a server/tool,
   route action/schema, executable/cwd anchor or host/tool pair.
4. Publish bounded JSON input/output schemas and concrete approval behavior.
5. Report runtime availability and authorization only from host observations.
6. Emit receipts from the process that observes invocation, result and exit
   status; do not let the model author its own evidence.
7. Leave host loading, approval, invocation or verification as
   `not-observed` when that host does not expose those facts.
8. Never put prompts, secrets, source text or unrestricted argument values in
   persistent evidence. Hashes and explicit allowlisted identifiers are enough
   for correlation.

The shared contract is an interoperability and evidence format. It cannot force
an arbitrary model or uncontrolled editor to call a tool. Hard enforcement
belongs in the host or controlled runtime, which must gate native tools before
the model can use them. See [agent entry enforcement](./agent-entry-enforcement.md)
for the CLI's actual host-specific limits.

## Published schemas

- [Capability catalog](../contracts/workspace-intelligence/agent-capability-catalog.v1.json)
- [Task capability packet](../contracts/workspace-intelligence/agent-capability-packet.v1.json)
- [Action receipt](../contracts/workspace-intelligence/agent-action-receipt.v1.json)
- [Task route](../contracts/workspace-intelligence/agent-task-route.v1.json)

The CLI's `published-contract-catalog.v1.json` lists each schema version and
path. Shared-contract synchronization mirrors these schemas to the repository
root, npm contract package and the VS Code extension's contract source.
