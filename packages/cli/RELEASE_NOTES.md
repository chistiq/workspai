# Release Notes

> **Historical archive:** `workspai` is the current package and command, with
> `wspai` as an optional alias. Older entries intentionally preserve historical
> `rapidkit` commands and `.rapidkit` paths. Use the [CLI README](./README.md) and
> [Command Reference](./docs/commands-reference.md) for current usage.

## v0.86.3 (December 29, 2026)

Released December 29, 2026. **Publication status: Published December 29, 2026.**

Workspai CLI 0.86.3 keeps agent requests tied to their selected project
from task discovery through the next tool call. MCP resolves linked members
through the local workspace contract. The task route and pre-tool gate
recheck physical project boundaries.

- Small capability packets use the actual serialized size. A bounded refusal
  explains how to retry and preserves the original stdin transport.
- Python bytecode cache writes no longer invalidate Graph evidence.
- Doctor recognizes adopted Python namespace packages and reports when a
  dependency-free Node or Python project needs no package installation.

Install with `npm install -g workspai@0.86.3`. Read the
[complete v0.86.3 release notes](https://github.com/chistiq/workspai/blob/v0.86.3/packages/cli/releases/RELEASE_NOTES_v0.86.3.md).

## v0.86.2 (December 24, 2026)

Released December 24, 2026. **Publication status: Published December 24, 2026.**

Workspai CLI 0.86.2 fixes byte accounting for task-scoped agent capability
packets. The CLI stabilizes `budget.usedBytes` against the serialized UTF-8
JSON and final newline before sealing the integrity hash. The v1 wire shape
is unchanged. Live model features, provider quotas and editor tools remain
host observations.

[Complete v0.86.2 release notes](https://github.com/chistiq/workspai/blob/v0.86.2/packages/cli/releases/RELEASE_NOTES_v0.86.2.md)

## v0.86.1 (December 23, 2026)

Released December 23, 2026. **Publication status: Published December 23, 2026.**

Workspai CLI 0.86.1 aligns agent task-context documentation with the JSON
contract and preserves the normal help output for project command discovery.
It also publishes a complete option surface for task context, including
capability packets, bounded output, host selection, and scoped refresh.

- `agent context` is documented as emitting one JSON packet, including
  structured input errors, with packet shape selected by `--view`.
- The runtime contract and command reference list the supported task, hints,
  project, workspace, host, refresh, limit, byte-budget, and strict options.
- `project commands --help` and `-h` continue to show command usage.
- Regression coverage is added for the JSON output contract and help routing.

Install this version with `npm install -g workspai@0.86.1`. Read the
[complete v0.86.1 release notes](https://github.com/chistiq/workspai/blob/v0.86.1/packages/cli/releases/RELEASE_NOTES_v0.86.1.md).

## v0.86.0 (December 18, 2026)

Released December 18, 2026. **Publication status: Published December 18, 2026.**

Workspai CLI 0.86.0 adds a shared, versioned capability contract for coding
agents and host adapters. It lets a host discover the CLI's declared tools,
receive only the capability descriptors relevant to a task, and retain
receipts for MCP calls that the Workspai server actually observes. The contract
separates declared support from host availability, permission, model behavior,
and verified task completion.

### Capability catalog and task packets

- Publish `agent-capability-catalog.v1`, `agent-capability-packet.v1`, and
  `agent-action-receipt.v1` alongside the existing task-route and handoff
  contracts.
- Use `workspai agent context --view capabilities` to resolve the canonical
  project/workspace and task route first, then attach only the descriptors for
  route actions. The existing `agent-task-route.v1` wire shape and route hash
  remain unchanged.
- Keep capability IDs stable and use descriptor revisions to identify changes
  to invocation, scope, effect, approval, or verification behavior. Packet
  construction fails closed if a route action is missing from, or conflicts
  with, the published catalog.
- Include relevant descriptors in prepared `agent handoff` responses and
  publish a separate capability hash so consumers can detect descriptor
  payload changes without changing route-receipt correlation.
- Keep task text in its original language and project retrieval scoped to the
  selected canonical project; the contract does not impose a language- or
  framework-specific task schema.

### MCP capability discovery and receipts

- Add the read-only MCP tool `searchAgentCapabilities` for filtered discovery
  of the CLI catalog. Consumers can filter by query, owner, scope, or effect,
  use bounded pagination, and request input/output schemas only when needed.
- Derive MCP tool descriptions and input validation from the same registry so
  discovery and dispatch share the published descriptor contract.
- Return an `agent-action-receipt.v1` for MCP calls observed by the CLI server.
  Receipts identify the capability revision and binding, scoped invocation,
  server outcome, result digest, and verification state while preserving the
  existing `{data}` / `{error}` structured-content payloads.
- Mirror the versioned schemas through the shared-contract generation and
  synchronization path for the CLI and extension contract sources.

### Trust boundaries and known limitations

- A capability declaration does not prove that an editor, connector, model, or
  local runtime is installed, authenticated, enabled, or available. In
  particular, the CLI catalog does not enumerate editor-installed tools such
  as Figma integrations; the host that exposes such a tool must contribute its
  own observed descriptor.
- CLI-generated host availability, permission, invocation outside the MCP
  server, model compliance, and task completion remain `not-observed` unless a
  host adapter reports attributable evidence. A SHA-256 digest is not a
  signature, and a tool receipt does not prove that the model used the tool or
  completed the request.
- The shared contract improves interoperability and evidence; it cannot force
  an arbitrary model or uncontrolled editor to call a tool. Enforcement of
  native tools belongs to a controlled host or runtime.
- A polyglot reference workspace may still report its primary runtime or
  framework as `unknown` while retaining candidate-runtime evidence. The task
  route remains available with explicit uncertainty; runtime-root selection
  can be refined separately.
- Capability schemas are mirrored into the extension contract source; this
  release does not claim that the VS Code extension runtime has integrated the
  new catalog or discovery flow.

### Fixes

- Make host-level and per-capability provenance conditions compile under AJV
  strict mode so agent handoff can validate capability packets.
- Reject empty required artifact paths through MCP schema validation while
  preserving workspace path-boundary errors for traversal and absolute paths.

### Verification status

After isolated adoption, task-specific capability routing was exercised on
the Graphify, Codex, and Agent Framework reference repositories. In the
Graphify workspace, MCP catalog discovery, schema inclusion, successful and
invalid invocation receipts, and legacy structured-content compatibility were
inspected. Task packets were bounded and integrity-hashed. The Agent Framework
polyglot root retained an explicit `unknown` primary runtime and candidate
runtimes. Follow-up verification passed the CLI build and typecheck, plus all
25 focused tests in `agent-handoff` and `workspace-mcp-serve`.

The full CLI test suite, lint, package-size checks, and CI release gates were
not run as part of this release-document preparation. No pass is claimed for
those gates; run the repository's required quality and release checks against
the final release commit before publishing.

### Install

Install this version with:

```bash
npm install -g workspai@0.86.0
workspai --version
```

The optional short command is `wspai@0.86.0`. See the
[capability contract guide](./docs/agent-capability-contract.md),
[agent-entry guide](./docs/agent-entry.md), and
[command reference](./docs/commands-reference.md) for schemas, host boundaries,
and usage. The complete versioned notes will be available at
[RELEASE_NOTES_v0.86.0.md](https://github.com/chistiq/workspai/blob/v0.86.0/packages/cli/releases/RELEASE_NOTES_v0.86.0.md).

## v0.85.0 (December 18, 2026)

**Publication status: Published December 18, 2026.**

Workspai CLI 0.85.0 strengthens project-scoped agent entry and adds verifiable
task acceptance to workspace goals. Supported native hooks can prepare a task
route before tools run; criteria bind requested outcomes to checks declared by
the selected project. Host activation and model compliance remain explicitly
unverified unless the host can report them.

### Agent entry and task transport

- Install, inspect, or remove project-level prompt-routing and pre-tool hooks
  for Codex, Claude Code, and Gemini CLI. The gate denies covered tool calls
  without a current session route; its receipt still reports host loading and
  trust as `not-observed`.
- Pass multilingual task text through bounded UTF-8 stdin, avoiding shell
  interpolation and rejecting invalid encodings or requests over 4 KiB.
- Copilot route injection remains available for a compatible transformed-prompt
  event; the CLI does not claim an installed Copilot pre-tool gate.

- Plan a task goal from a bounded UTF-8 criteria file with 1–16 uniquely
  identified requirements, written in the task's original language.
- Bind each requirement to a named check already declared by its registered
  project. Criteria files cannot inject commands or arguments.
- Run all criteria or one selected criterion; reuse a check when multiple
  criteria reference it, and re-evaluate saved receipts for freshness.
- Record project/check ownership, working directory, timing, exit status, and
  source fingerprints. A check that changes eligible source during its run is
  blocked; prose-only observations remain unverified.
- Resolve Python check interpreters from project, package, active-project, or
  registered workspace environments while preserving the project's working
  directory.
- Detect Python frameworks from parsed dependency declarations rather than raw
  manifest text, so comments and explanatory prose cannot misclassify a
  polyglot project.

Install `workspai@0.85.0` or the optional alias `wspai@0.85.0`. See the
[task acceptance guide](./docs/workspace-intelligence-runner.md#verify-task-acceptance-one-criterion-at-a-time)
and [full v0.85.0 release notes](https://github.com/chistiq/workspai/blob/v0.85.0/packages/cli/releases/RELEASE_NOTES_v0.85.0.md)
for the contract, security boundaries, and verification behavior.

## v0.84.0 (December 7, 2026)

**Publication status: Published December 7, 2026.**

Workspai CLI 0.84.0 delivers package-scoped task context, improves workspace
artifact recovery, and updates the OpenRouter gateway starter SDKs.

### Agent handoff and project checks

- `agent handoff` prepares a bounded route for Codex, Claude Code, Gemini CLI,
  Copilot, and programmatic hosts. Generated instructions distinguish
  workspace-wide discovery from commands run in a selected project.
- Task routes identify the package that owns a file, its runtime and
  framework evidence, and the declared directory for checks and previews.
  Named npm scripts, Make targets, and `workspai.checks.json` declarations
  can be selected explicitly. Handoff keeps requested names available when
  the owner still needs a source path.
- Project-scoped Graph retrieval identifies relevant source and evidence.
  Bounded indexing preserves declaration evidence across sampled files.
  An explicit refresh can update a snapshot that is stale only in the
  selected project.

### SDKs, security, and recovery

- The source-ready OpenRouter kits use `@openrouter/sdk` `1.5.172` and
  `openrouter` `1.3.239`. [Agent Framework matrix run 96](https://github.com/chistiq/workspai/actions/runs/47209693143)
  admitted five package updates across four adapters and qualified all six
  adapters on Linux, macOS, and Windows.
- The lockfile uses `cross-spawn` `7.1.2` for CVE-2026-137199. Artifact
  rollback restores prior revisions and retains recovery copies when a
  restore fails.

Install `workspai@0.84.0` or the optional alias `wspai@0.84.0`. See the
[full v0.84.0 release notes](https://github.com/chistiq/workspai/blob/v0.84.0/packages/cli/releases/RELEASE_NOTES_v0.84.0.md)
for the admitted versions and release gates.

## v0.83.0 (November 24, 2026)

**Publication status: Published November 24, 2026.**

Workspai CLI 0.83.0 aligns its Python bridge, backend kit templates, and module
catalog with RapidKit Core 0.6.3.

### Core-backed projects and modules

- The default engine install selects Core 0.6.3 and requires Python
  `>=3.11,<4.0`. NestJS applications run on Node.js and use the Core bridge
  for scaffolding and Core module operations.
- FastAPI Standard, FastAPI DDD, and NestJS Standard templates are synced
  with Core. The bundled catalog covers all 52 validated free modules from
  the installed Core 0.6.3 catalog.
- Versioned module listings produce valid JSON on stdout. Offline FastAPI
  scaffolding renders the supported Python version. The module recommender
  regenerates missing or stale embeddings on demand when a provider is configured.

### Local validation

On Linux with Node 24.20.0, 3,320 CLI tests passed and 12 were skipped. The
installed CLI created all three kits and installed selected modules. The
generated FastAPI projects passed their tests. The NestJS project passed its
Jest suites and build. The published Core's `modules summary` command still
returns an empty list. Use `modules list --json-schema 1` for the catalog.

### Gateways and Agent Frameworks

- OpenRouter source-ready starters use `@openrouter/sdk` `1.5.131` and
  `openrouter` `1.3.206`. Generated-project and lifecycle checks passed on Linux.
- Agent Framework discovery preserves its report on upstream failures and
  emits separate version proposals. All six refreshed SDK baselines are
  admitted for Create and Attach after qualifying on Linux, macOS, and Windows.
  Microsoft Agent Framework Python now requires Python 3.11 or newer.

### Install or upgrade

```bash
npm install -g workspai@0.83.0
workspai --version
```

The optional alias is `wspai@0.83.0`. See the
[full v0.83.0 release notes](https://github.com/chistiq/workspai/blob/v0.83.0/packages/cli/releases/RELEASE_NOTES_v0.83.0.md)
for upgrade guidance, the verification matrix, and known issues.

## v0.82.0 (November 20, 2026)

**Publication status: Published November 20, 2026.**

Workspai CLI 0.82.0 rolls up all changes since v0.81.0, including the new
task route, safer workspace recovery, and project-scoped verification.

### Focused task guidance

- `agent context --view route` returns up to three project-scoped actions
  for source discovery, Graph access, and manifest-backed verification.
  The full task packet remains the default. Both the output budget and
  project-selection refusals remain machine-readable.
- Generated entries, including Copilot instructions, bind the selected project
  before requesting context. Reuse the project root and action working
  directory even when the shell opens in a parent folder.
- Pass a known test path with `--path` on the first context call. The route can
  select an authored Node or Bun test script or a root-owned check in a
  supported uv workspace. Strict lifecycle lookup refuses missing or
  out-of-scope paths. Test suggestions carry ownership and prerequisites.
- Host instruction refresh preserves authored bytes and validates managed
  content against the entry manifest. Model compliance and tool permission
  remain host observations.

### Better Graph and workspace recovery

- Fresh, correlated import and call evidence can surface shared source behind
  multiple callers, including local TypeScript and JavaScript path aliases.
  Long task queries preserve Unicode identifiers and distinguish completed
  no-match results from unavailable evidence.
- Source extraction and portable grounding continue for readable projects
  when another registration in the workspace points to a missing checkout.
- Scoped Graph access distinguishes host read denial from canonical workspace
  selection. The approved retry reuses or verifies the binding without
  mutating workspace links. Portable packets omit machine-local paths.
- Explicit re-adoption can restore missing registration or recreate a deleted
  managed default workspace from an intact link. Dry-run is read-only.
  Failed sealing rolls back changes. Deleted history and unrelated memberships
  require separate recovery.
- Structural freshness is separate from expired Doctor and readiness evidence.
  Project runs use correctly bound project Doctor results and retain strict
  warning behavior. Canonical path checks keep project discovery stable across
  equivalent filesystem paths.

### Scoped change verification

- Proof-Carrying Change checks current artifact state and post-effect runtime
  evidence before sealing. Selected projects and their affected dependents
  stay in the verification plan. Workspace-wide and strict requests keep
  the full workspace gate.
- Capsule validation derives current effect and verification references from
  the ledger. Goal Pack identity distinguishes changes to the verification
  contract. Local and adopted projects use canonical containment checks.

### Local validation

On Linux with Node 24.20.0, 3,314 CLI tests passed and 12 were skipped.
The enterprise package and alias smoke checks passed, and npm reported zero
dependency vulnerabilities.

### Install or upgrade

```bash
npm install -g workspai@0.82.0
workspai --version
```

The alias package uses `wspai@0.82.0`. See the
[agent entry guide](./docs/agent-entry.md),
[command reference](./docs/commands-reference.md), and
[full v0.82.0 release notes](https://github.com/chistiq/workspai/blob/v0.82.0/packages/cli/releases/RELEASE_NOTES_v0.82.0.md).

## v0.81.0 (November 13, 2026)

Released November 13, 2026. Package metadata is aligned to `0.81.0`.
**Publication status: Published November 13, 2026.** Cross-platform
qualification has not been claimed.

### Task-scoped context and bounded Graph views for agents

Workspai 0.81.0 gives coding agents smaller, task-focused project context while
preserving scope, provenance, diagnostics, and access to full evidence when it
is needed. The new views are opt-in; existing full Graph and bootstrap outputs
remain the defaults.

**What's New:**

- Build one project-scoped context packet from the user's task, canonical
  project grounding, relevant Graph evidence, and lifecycle commands derived
  from the nearest package manifest. Missing Workspai evidence is explicit and
  does not block native project work.
- Request compact Graph search results with an exact UTF-8 byte budget, ranked
  matches, explanations, selected proofs, and relevant/unscoped diagnostics. Expand
  details later with revision-bound evidence arguments; stale evidence requires
  a fresh search.
- Reuse workspace-local delivery receipts only while source revision and scope
  still match. Missing or stale receipts return complete search results.
- Request a compact bootstrap view with a byte budget while retaining
  readiness, warnings, failures, provenance, and explicit omissions. If
  required evidence cannot fit, Workspai returns a typed refusal rather than a
  partial packet.
- Discover test-source references without treating fixtures as production
  architecture or claiming that tests ran; derive lifecycle commands from
  detected runtime units and their nearest manifests.
- Keep retrieval and mutation guidance proportional to the task, and report
  token-reduction percentages only when model configuration and usage data are
  complete and comparable.

**Additional fixes:** Graph evidence now respects project scope; retrieval
reuses immutable project indexes, preserves camel-case terms, and prioritizes
selected file proofs within the evidence budget. Rust frameworks are detected
from production dependency declarations, and Workspai preserves authored
`AGENTS.md` whitespace and line endings.

Generated entry surfaces use one task-context route, apply proportional policy
consistently, and avoid repeating completed bootstrap and Graph reads. Task
context shares its aggregate byte budget and reports valid retry sizes; nested
working directories select lifecycle checks from the canonical project.
Legacy v1 mutation policies remain readable with their integrity and
restrictions preserved.

Generated entry now runs before source discovery or implementation/test reads,
and explains how to parse saved JSON as data without executing `.txt` output or
duplicating packets in error stacks. Compact project views omit only findings
whose references prove foreign ownership; global, unknown and cross-project
findings remain. Omission counts are explicit, aggregate coverage/freshness is
labelled workspace-wide, and full Graph diagnostics remain available.

Task packets share a single validated snapshot across grounding and retrieval.
Freshness failures identify logical scopes and reasons with bounded findings
and explicit omissions. Local runtime/test/delivery/API/dependency Skills no longer require
unrelated workspace reports or workspace-wide command fallbacks. Verification
guidance distinguishes setup from test execution and recommends reusing running
commands with less frequent polling.

Targeted Node workspace members inherit the proven owner's package manager and
identify its manifest. Member views omit independent installs; excluded and
independent packages keep their own lifecycle commands.

**Compatibility:** Compact Graph and bootstrap projections are opt-in. Full
views remain the default, existing command and contract compatibility is
preserved, and framework qualification statuses are unchanged. The separate
Graph package is not part of this release. Cross-platform qualification has
not been claimed.

**Publication status:** Published November 13, 2026.

**Install or upgrade:**

```bash
npm install -g workspai@0.81.0
workspai --version
```

The optional `wspai` alias uses the matching `0.81.0` version.

[Full v0.81.0 release notes](https://github.com/chistiq/workspai/blob/v0.81.0/packages/cli/releases/RELEASE_NOTES_v0.81.0.md).

## v0.80.0 (October 28, 2026)

### Six updated Agent Framework baselines admitted

Workspai 0.80.0 updates all six Microsoft, OpenAI, and Google agent framework
baselines and admits them after the complete Linux, macOS, and Windows matrix.

**What's New:**

- Enable the exact updated six-kit baselines for governed Create and Attach.
- Require Python 3.11 for the Google ADK Python starter.
- Refresh the source-ready OpenRouter Client SDK pins to TypeScript 1.5.13 and
  Python 1.3.86 without changing Gateway qualification status.

**Compatibility:** Existing commands and contract schemas remain supported.
OpenAI remains `stable`; Microsoft and Google ADK remain `preview`. OpenRouter
gateways remain source-ready, not release-qualified, and Attach remains
unsupported.

**Publication status:** Published October 28, 2026.

**Install or upgrade:**

```bash
npm install -g workspai@0.80.0
workspai --version
```

The optional `wspai` alias will use the matching `0.80.0` version.

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.80.0/packages/cli/releases/RELEASE_NOTES_v0.80.0.md)

---

## v0.79.1 (October 4, 2026)

### Easier project setup, back navigation, and safer dependencies

Workspai 0.79.1 makes getting started easier, whether you are creating a
workspace, scaffolding a project, or connecting existing software.

**What's New:**

- Go back through interactive Create setup without restarting the command:
  menus offer `Back`, and text fields accept `/back`.
- Revisit workspace profile and optional Python environment choices before
  creation begins. External generators keep their own prompt behavior.
- Find simpler README quickstarts and starter examples for backend, frontend,
  AI Agent, and AI Gateway projects.
- Remove vulnerable `braces` dependency chains by dropping unused root
  `chokidar` 3 and upgrading `lint-staged` to `16.4.0` or later in the 16.x line.

**Compatibility:** Existing commands and contract schemas remain supported.
Node.js 20.19+ and npm remain required. Framework admission and gateway support
statuses are unchanged. This patch does not release the independent graph engine.

**Publication status:** Published October 4, 2026.

**Install:**

```bash
npm install -g workspai@0.79.1
workspai --version
```

The optional `wspai` alias uses the matching `0.79.1` version.

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.79.1/packages/cli/releases/RELEASE_NOTES_v0.79.1.md)

---

## v0.79.0 (September 30, 2026)

### Current agent SDK baselines, fully release-admitted

Workspai 0.79.0 updates the Microsoft, OpenAI Python, Google ADK Python, and
OpenRouter SDK baselines. Agent Framework Adapter Matrix run 88 passed all
Linux, macOS, and Windows lanes, so the exact six-adapter candidate is now in
the reviewed release inventory.

**What's New:**

- Admit Microsoft Agent Framework Python `1.19.0` and .NET `1.22.0`, OpenAI
  Agents Python `0.22.3`, Google ADK Python `2.10.0`, and the unchanged OpenAI
  and Google TypeScript baselines.
- Align Microsoft and Google generated Python code with their current async
  lifecycle contracts.
- Update source-ready OpenRouter Client SDK baselines to TypeScript `1.3.33`
  and Python `1.2.32`.
- Resolve the September 30 npm audit advisories with `brace-expansion`
  `5.0.12` and `fast-uri` `3.1.8`.

**Compatibility:** Existing commands and schema versions remain supported.
OpenAI adapters remain stable; Microsoft and Google ADK adapters remain
preview; all six exact Agent Framework baselines are release-admitted.
OpenRouter gateways remain source-ready.

**Publication status:** Released September 30, 2026.

**Install:**

```bash
npm install -g workspai@0.79.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.79.0/packages/cli/releases/RELEASE_NOTES_v0.79.0.md)

---

## v0.78.0 (September 23, 2026)

### Release-admitted Google ADK agents for Python and TypeScript

Workspai 0.78.0 adds preview Google ADK starters whose exact Python and
TypeScript baselines passed the complete Linux, macOS, and Windows
qualification matrix and entered the reviewed v2 release inventory.

**What's New:**

- Enable `agent.google-adk.python` with `google-adk` `2.9.2` and
  `agent.google-adk.typescript` with `@google/adk` `2.1.0` for governed Create
  and Attach.
- Keep Gemini Developer API and Vertex AI as explicit provider profiles while
  Google ADK remains the framework identity.
- Stream official ADK partial events without losing repeated fragments or
  appending the canonical final response twice.
- Keep telemetry off by default and verify recording only in a separately
  opted-in process.
- Bind packaged CLI availability to the same exact six-adapter reviewed
  inventory used by source execution.

**Compatibility:** Existing commands and schema versions remain supported.
Google ADK remains `preview`; OpenAI Agents SDK remains `stable`; Microsoft
Agent Framework remains `preview`; OpenRouter gateways remain source-ready.

**Publication status:** Released September 23, 2026.

**Install:**

```bash
npm install -g workspai@0.78.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.78.0/packages/cli/releases/RELEASE_NOTES_v0.78.0.md)

---

## v0.77.0 (September 21, 2026)

### Source-ready OpenRouter AI Gateway kits

Workspai 0.77.0 adds AI Gateway Create kits for the OpenRouter TypeScript and
Python Client SDKs. The kits are source-ready. This release does not label
them qualified or stable.

**What's New:**

- Add `gateway.openrouter.typescript` (`@openrouter/sdk` 1.3.11) and
  `gateway.openrouter.python` (`openrouter` 1.2.11).
- Keep Create server-owned, pinned, and free of live model calls. Attach stays
  unsupported, and the beta Go SDK stays off the Create surface.
- Keep Doctor and the workspace model on framework `openrouter`, kind
  `gateway`, and the authored Node.js or Python runtime.
- Qualify both adapters on Linux, macOS, and Windows when the qualification
  paths change. Manual fast mode stays on Linux.
- Show sdk-core version candidates as a diff. Discovery does not write the
  baseline or admit a release.

**Compatibility:** Existing commands and schema versions remain supported.
OpenAI Agents SDK adapters stay stable. Microsoft adapters stay preview.
Workspace Run lifecycle commands run as argv, including `&&` chains, and are
not passed to a shell.

**Install:**

```bash
npm install -g workspai@0.77.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.77.0/packages/cli/releases/RELEASE_NOTES_v0.77.0.md)

## v0.76.0 (September 20, 2026)

### Stable OpenAI Agents SDK Adapters

Workspai 0.76.0 labels OpenAI Agents SDK starters stable for Python 0.22.2 and
TypeScript 0.18.0. Create and Attach are admitted by the reviewed v2 inventory
promoted from the Linux, macOS, and Windows release matrix.

**What's New:**

- Label `agent.openai.python` and `agent.openai.typescript` `stable`.
- Bind runtime authorization to the reviewed manifest, framework baseline,
  runtime, and platform matrix; retain semantic implementation digests as
  qualification provenance.
- Run affected-family Linux conformance on pull requests and reserve the full
  twelve-lane matrix for explicit release qualification.
- Require `--framework` when `--runtime python` is shared; the CLI does not
  guess.
- Keep handoffs, MCP, sessions, voice, sandbox, and approval loops
  unsupported.

**Compatibility:** Existing commands, schema versions, and fail-closed
framework admission remain supported. Microsoft adapters stay `preview`.
Independent Graph work is not this CLI release.

**Install:**

```bash
npm install -g workspai@0.76.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.76.0/packages/cli/releases/RELEASE_NOTES_v0.76.0.md)

---

## v0.75.2 (September 14, 2026)

### Reviewed Framework Pins Without Automatic Promotion

Workspai 0.75.2 moves Microsoft Agent Framework tested baselines to Python
1.18 and .NET 1.21, and keeps weekly discovery from rewriting Create
contracts on its own.

**What's New:**

- Pin Python `1.18.0` / Foundry `1.13.0` and .NET `1.21.0` / Foundry preview
  `1.21.0-preview.260911.1`.
- Keep version discovery report-only: no automatic commit, pull request, or
  contract regeneration.
- Allow an explicit `primary` or `full` official-generator matrix choice for
  release qualification.
- Re-observe Model and Graph after a governed agent Create so nested
  `agents/<instance>` lifecycle units are present when Create finishes.
- Keep agent kits off the synthetic HTTP port map and copy authored Foundry
  environment names onto the workspace contract.

**Compatibility:** Existing commands, schema versions, and fail-closed
framework admission remain supported. Independent Graph work is not this CLI
release.

**Publication status:** Released September 14, 2026.

**Install:**

```bash
npm install -g workspai@0.75.2
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.75.2/packages/cli/releases/RELEASE_NOTES_v0.75.2.md)

---

## v0.75.1 (September 8, 2026)

### Safer Adoption and Reliable Agent Evidence

Workspai 0.75.1 improves adoption recovery, source provenance, and governed
agent attachment for existing repositories without changing public contracts.

**What's New:**

- Choose a safe parent workspace during interactive adoption; automation
  retains its existing managed-default behavior.
- Bootstrap an explicitly selected empty workspace directory, with rollback
  if adoption fails and no conversion of unrelated non-empty directories.
- Follow adoption progress without polluting JSON or non-interactive output.
- Request lifecycle help without starting runtime commands or readiness writes.
- Keep generated files identifiable even without optional polyglot analysis,
  preserving authored-source search priority.
- Use portable evidence paths for Agent Framework plans and effect receipts
  in externally adopted projects.
- Keep cross-platform adoption verification stable across canonical macOS path
  aliases and transient Windows filesystem locks.

**Compatibility:** Existing commands, schema versions, managed-default
automation, and framework admission policy remain supported. No upstream
framework kit or application dependency is rewritten.

**Publication status:** Released September 8, 2026.

**Install:**

```bash
npm install -g workspai@0.75.1
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.75.1/packages/cli/releases/RELEASE_NOTES_v0.75.1.md)

---

## v0.75.0 (September 6, 2026)

### Governed Agent Framework Workspaces

Workspai 0.75.0 introduces a governed, framework-neutral foundation for AI
agent projects and admits Microsoft Agent Framework projects for Python and
.NET through the same Model, Graph, Goal, Proof-Carrying Change, lifecycle, and
verification boundaries used by the rest of the Workspace.

**What's New:**

- Create Microsoft Agent Framework Python and .NET projects from the dedicated
  AI Agent category without installing dependencies or calling a model.
- Plan, attach, and apply framework integrations through scoped Goals,
  authorization, managed-file ownership, typed effects, and PCC evidence.
- Resolve only release-admitted framework versions backed by an exact
  cross-platform conformance receipt; upstream discovery proposes updates but
  cannot silently promote them.
- Model nested agent runtimes as real Python and .NET lifecycle units, with
  deterministic build, test, and start capabilities based on authored
  evidence.
- Preserve byte-accurate PCC baselines so Graph provider churn is not reported
  as a user file mutation, while real additions, edits, and deletions remain
  fail-closed.
- Preserve actionable lifecycle diagnostics across nested package-manager
  processes and provide the exact native rerun command when a tool emits no
  capturable output.

**Compatibility:** Existing Model, Graph, Goal, Decisions, PCC, Live, MCP,
Repair, Doctor, Snapshot, and agent contracts remain supported. Agent Framework
support is additive. Existing projects and official framework kits are not
rewritten, and no public command or canonical artifact path is removed.

**Publication status:** Released September 6, 2026.

**Install:**

```bash
npm install -g workspai@0.75.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.75.0/packages/cli/releases/RELEASE_NOTES_v0.75.0.md)

---

## v0.74.0 (September 5, 2026)

### Proof-backed Polyglot Workspace Execution

Workspai 0.74.0 hardens the complete Model-to-Graph-to-Goal-to-PCC lifecycle
across adopted and generated polyglot workspaces. Native execution, canonical
project identity, recovery snapshots, health evidence, and consumer outputs now
share one verified boundary and preserve real host or dependency blockers.

**What's New:**

- Bounded native lifecycle execution reports actual exit codes, terminates
  timed-out process trees, and preserves actionable missing-toolchain evidence.
- Canonical workspace identity now remains consistent from an adopted external
  project through Doctor, Goals, repair, snapshots, recovery, and agent output.
- Analyze and Doctor share cross-language health-surface evidence across Go,
  Python, Rust, .NET, and supported JavaScript service patterns.
- Graph retrieval uses authored subject evidence, stable language affinity, and
  lifecycle-aware ranking while rejecting generic keyword distractors.
- Goal and proof-carrying change qualification covers authorization, effects,
  re-observation, verification, and publication-safety evidence.
- Consumer output keeps unmeasured efficiency unknown and no longer publishes
  stale fixed AI-provider price estimates.

**Compatibility:** Existing version-one Model, Graph, Goal, Decisions, PCC,
Live, MCP, Repair, Doctor, Snapshot, and agent contracts remain supported. No
public command, schema version, or canonical artifact path is removed. Stricter
identity validation may reject ambiguous registry aliases and workspace-escape
paths that older versions accepted implicitly.

**Publication status:** Released September 5, 2026.

**Install:**

```bash
npm install -g workspai@0.74.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.74.0/packages/cli/releases/RELEASE_NOTES_v0.74.0.md)

---

## v0.73.0 (September 4, 2026)

### Reliable Polyglot Intelligence and Bounded Agent Context

Workspai 0.73.0 strengthens the complete adoption-to-agent loop across large
and nested polyglot repositories. Framework detection, project topology, Graph
retrieval, Goal and Change addressing, and bounded consumer context remain
consistent when repositories overlap, callers run outside project directories,
or canonical Graph evidence contains more findings than an agent lens can hold.

**Publication status:** Released September 4, 2026.

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.73.0/packages/cli/releases/RELEASE_NOTES_v0.73.0.md)

---

## v0.72.1 (September 1, 2026)

### Script-Free Installation and Typed CLI Resolution

Workspai 0.72.1 removes consumer install lifecycle hooks so npm 11 global
installation remains clean under its secure script-authorization defaults. The
Windows PATH precedence check now runs as typed Doctor evidence instead of
during package installation.

**What's New:**

- `npm install -g workspai` no longer requests `allowScripts` authorization for
  Workspai-owned install or prepare hooks.
- Windows Doctor evidence distinguishes a canonical npm shim, a shadowed shim,
  an unresolved command, and an npm prefix that could not be verified.
- System, workspace, and project Doctor JSON expose the active PATH target,
  ordered command candidates, npm global prefix, and bounded recovery guidance.
- CLI resolution participates in Doctor scoring, receipts, drift comparison,
  and human output without changing non-Windows readiness.
- Workspace Doctor JSON now includes the Go system check consistently with its
  evidence artifact.
- Package publication gates reject future consumer lifecycle scripts and the
  removed installation-only helpers.

**Compatibility:** Existing version-one Model, Graph, Goal, Decisions, PCC,
Live, MCP, Repair, Doctor, and agent contracts remain supported. Doctor fields
are additive, and no public command, flag, or artifact path is removed.

**Publication status:** Released September 1, 2026.

**Install:**

```bash
npm install -g workspai@0.72.1
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.72.1/packages/cli/releases/RELEASE_NOTES_v0.72.1.md)

---

## v0.72.0 (September 1, 2026)

### Runtime-Truth Repair and Workspace-Aware Qualification

Workspai 0.72.0 makes repair eligibility a proven property of the current
environment, collapses polyglot lifecycle execution to real workspace ownership
boundaries, and improves architecture retrieval and Doctor applicability in
large framework monorepos.

**What's New:**

- Repair plans expose typed executable requirements, launchability, blocking
  reasons, retry boundaries, and one canonical next action for CLI, Studio, and
  agent consumers.
- Missing host runtimes block dependent remediation steps before execution and
  cannot trigger a same-generation retry loop.
- Node, pnpm, and Cargo workspace manifests own their matching members, avoiding
  duplicate install and fetch commands across a monorepo.
- Nested registered projects are not executed again through an aggregate parent,
  and embedded eval, benchmark, test-data, and fixture manifests are excluded
  from lifecycle discovery.
- Framework detection no longer promotes a private workspace root from
  tooling-only development dependencies, while Workspai-managed linked metadata
  is refreshed when canonical detection changes.
- Graph retrieval resolves evidence and paths inside the requested project scope
  and prefers authored source over compiled, generated, vendored, fixture, and
  test-data matches unless the query explicitly requests those surfaces.
- Doctor records frontend application-only probes as not applicable for
  libraries, SDKs, platforms, plugins, and monorepo roots instead of proposing
  irrelevant application repairs.
- Strict PCC verification exits with the documented evidence-blocked status
  when the change remains blocked.

**Compatibility:** Existing version-one Model, Graph, Goal, Decisions, PCC,
Live, MCP, Repair, and agent contracts remain supported. The new remediation
fields are additive. No public command, flag, or artifact path is removed.

**Publication status:** Released September 1, 2026.

**Install:**

```bash
npm install -g workspai@0.72.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.72.0/packages/cli/releases/RELEASE_NOTES_v0.72.0.md)

---

## v0.71.0 (August 31, 2026)

### Governed Startup and Enterprise Native Kit Baselines

Workspai 0.71.0 keeps governed Goal and Proof-Carrying Change startup stable
across runtime-owned observation, makes cold polyglot initialization observable
and runtime-aware, and promotes every npm-owned native generator onto one
reviewed enterprise baseline.

**What's New:**

- The `.workspai-workspace` operational marker no longer participates in Graph
  input identity.
- Generated GitHub agent definitions remain downstream consumers rather than
  circular Graph inputs.
- Git, non-Git, and Goal-to-PCC regressions prove that runtime observation does
  not create a false `live-input-mismatch` while real source changes remain
  freshness-sensitive.
- Goal lifecycle results preserve their canonical Repair and PCC transaction
  links instead of rejecting a valid activated Goal as an unknown schema shape.
- Workspace `init` reports the command that actually ran, streams progress, and
  applies bounded runtime-aware cold-start budgets rather than a universal
  two-minute timeout.
- Go Fiber, Go Gin, Spring Boot, .NET Web API, and Rust Axum kits now consume a
  centralized, tested runtime and dependency baseline instead of drifting
  independently.
- Generated native projects include pinned CI toolchains, non-root containers,
  Dependabot coverage, health tests, and ecosystem-appropriate security or
  supply-chain gates.

**Compatibility:** Existing version-one Model, Graph, Goal, Decisions, PCC,
Live, MCP, Repair, and agent contracts remain supported. No command, flag,
schema, or artifact path is removed.

**Publication status:** Released August 31, 2026.

**Install:**

```bash
npm install -g workspai@0.71.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.71.0/packages/cli/releases/RELEASE_NOTES_v0.71.0.md)

---

## v0.70.0 (August 31, 2026)

### Deletion-Aware Change Assurance and Contributor-Ready Qualification

Workspai 0.70.0 makes deleted artifacts first-class Proof-Carrying Change
evidence, reconciles overlapping Graph labels without duplicate effect
receipts, strengthens nested polyglot readiness decisions, and gives
contributors a bounded route from task selection to file-aware validation.

**What's New:**

- Deterministic deletion tombstones that remain valid only while the governed
  artifact is absent and invalidate a capsule if it reappears.
- Safe physical-identity reconciliation for aggregate and nested Graph labels
  that refer to one contained source artifact.
- Scope-aware Goal readiness and explicit multi-runtime aggregate analysis that
  prevent unrelated evidence from becoming a false blocker.
- A 23-command isolated real-repository qualification including Model, Graph,
  Doctor, agent grounding, verification, exports, and Live Board activity.
- A Contribution Hub and read-only `contributor:plan` repository tool for
  bounded applicant routing and file-aware validation.

**Compatibility:** Existing version-one Workspace Intelligence, Model, Graph,
Goal, MCP, Repair, Skill, project-entry, Live, Decisions, and PCC contracts
remain supported. Deletion references are additive and optional. No public
command is removed.

**Publication status:** Released August 31, 2026.

**Install:**

```bash
npm install -g workspai@0.70.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.70.0/packages/cli/releases/RELEASE_NOTES_v0.70.0.md)

---

## v0.69.0 (August 30, 2026)

### Proof-Carrying Changes and Tamper-Evident Agent Assurance

Workspai 0.69.0 gives source-changing agents a verifiable path from Goal-bound
intent to a sealed change capsule. The runtime pins the exact architecture
baseline, separates prediction from proof, authorizes bounded effects, records
what actually happened, re-observes the Graph, and requires independent
verification before it can claim closure.

**What's New:**

- A complete `workspai change` lifecycle for begin, discovery, prediction,
  authorization, receipts, verification, explanation, resume, abort, validation,
  and portable export.
- A digest-linked Decisions ledger with deterministic replay, checkpoints,
  optimistic concurrency, durable blocked states, and tamper detection.
- Exact predicted-versus-actual Graph overlays and surprise reports that never
  promote model prediction into verification evidence.
- Versioned capsule, operation, list, validation, and export contracts shared by
  CLI, CI, IDE, agent grounding, Live correlation, and read-only MCP consumers.
- Safer linked-project evidence, more precise Graph retrieval, canonical nested
  runtime identities, and authored project names in Fleet and Live reports.

**Compatibility:** Existing version-one Workspace Intelligence, Model, Graph,
Goal, MCP, Repair, Skill, project-entry, and Live contracts remain supported.
PCC and Decisions contracts are additive, Graph overlay changes retain their v1
shape, and no public command is removed.

**Publication status:** Released August 30, 2026.

**Install:**

```bash
npm install -g workspai@0.69.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.69.0/packages/cli/releases/RELEASE_NOTES_v0.69.0.md)

---

## v0.68.0 (August 29, 2026)

### Revision-Bound Live Evidence and Governed Agent Recovery

Workspai 0.68.0 connects observed execution with canonical workspace evidence
through bounded, typed references that preserve revision identity without
turning activity into verification authority. It also strengthens linked-project
repair planning for CLI, IDE, and agent consumers.

**What's New:**

- Typed Live evidence bindings for artifacts, projects, Graph entities,
  relations, and proofs across event, monitor, and Board projections.
- Exact `graphSourceHash` identity on bounded Graph search results for
  revision-safe IDE overlays and agent correlation.
- Conservative artifact-to-stage attribution that refuses to fabricate a link
  during concurrent or ambiguous execution.
- Deterministic validation, deduplication, ordering, and bounded propagation of
  evidence references through the Live projection pipeline.
- Workspace-scoped Repair actions remain available when their blocker evidence
  identifies an affected linked project.

**Compatibility:** Existing version-one Workspace Intelligence, Model, Graph,
Goal, MCP, Repair, Skill, project-entry, and Live contracts remain supported.
All new evidence-binding and Graph revision fields are additive and optional for
older producers. No public command is removed.

**Publication status:** Released August 29, 2026.

**Install:**

```bash
npm install -g workspai@0.68.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.68.0/packages/cli/releases/RELEASE_NOTES_v0.68.0.md)

---

## Latest Release: v0.67.0 (August 29, 2026)

### Live Workspace Operations and Measurable Agent Efficiency

Workspai 0.67.0 publishes stable Live activity projections and a deterministic,
provenance-aware benchmark for bounded agent retrieval. It also strengthens
natural-language Graph relevance, evidence-derived Skill explanations, provider
adapter reconciliation, and repeatable real-repository qualification.

**What's New:**

- Versioned monitor, fleet, and Board activity contracts for terminal, IDE,
  dashboard, automation, and social-capture consumers.
- A five-scenario `agent-core.v1` Graph benchmark with explicit estimated,
  measured, mixed, and unavailable token provenance.
- Qualifier-aware natural-language search that prevents generic architecture
  terms from outranking exact project subjects.
- Evidence-consistent polyglot Skills and duplicate-free reconciliation of
  repository-authored agent imports.
- A 58-command enterprise qualification gate validated on the 12-runtime
  OpenTelemetry Demo architecture, including Live SVG capture and all project
  consumer entry points.

**Compatibility:** Existing version-one Workspace Intelligence, Model, Graph,
Goal, MCP, repair, Skill, project-entry, and Live behaviors remain supported.
The activity projection and benchmark contracts are additive. No public command
is removed.

**Publication status:** Released August 29, 2026.

**Install:**

```bash
npm install -g workspai@0.67.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.67.0/packages/cli/releases/RELEASE_NOTES_v0.67.0.md)

---

## Latest Release: v0.66.0 (August 28, 2026)

### Evidence-Driven Agent Operations and Portable Project Graphs

Workspai 0.66.0 turns adopted repositories into more precise, portable, and
operational agent environments. Each project receives its own verified Graph
projection and only the Skills its evidence can justify, while the canonical
workspace retains the complete aggregate Model and Graph for cross-project
reasoning.

**What's New:**

- Project-owned Graph artifacts with exact freshness, integrity, rollback, and
  workspace-aggregate references across linked and nested projects.
- Evidence-driven operational Skills that explain why they exist, expose
  bounded commands and Graph queries, and suppress irrelevant workflows.
- Adaptive, stratified project lenses that preserve high-value architecture
  evidence without letting large API or symbol surfaces dominate context.
- Modern and legacy MCP interoperability with structured content, stable
  schemas, explicit protocol errors, and proof-backed Graph retrieval.
- Broader polyglot lifecycle and framework discovery plus hardened concurrent,
  cross-platform adoption, caching, qualification, and runtime diagnostics.

**Compatibility:** Existing version-one Workspace Intelligence, Model, Graph,
Goal, MCP, and agent-entry contracts remain supported. New project Graph
references, Skill decisions, MCP fields, and evidence summaries are additive.
No public command is removed.

**Publication status:** Released August 28, 2026.

**Install:**

```bash
npm install -g workspai@0.66.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.66.0/packages/cli/releases/RELEASE_NOTES_v0.66.0.md)

---

## v0.65.0 (August 24, 2026)

### Evidence-Bound Project Intelligence and Repair Qualification

Workspai 0.65.0 strengthens the complete path from repository adoption to an
agent-ready, verifiable workspace. Project identity, lifecycle, tests,
governance, runtime topology, and Goal context are now derived through shared
evidence rules that remain accurate across application, library, platform,
extension, native, and polyglot repositories.

**What's New:**

- Higher-fidelity project taxonomy and lifecycle discovery for Node.js, Go,
  JVM, native, generated, aggregate, and mixed-runtime repositories.
- Proof-backed runtime API registration, explicit implementation-versus-
  registration coverage, proof-bounded source call binding, incremental project-
  scope reuse, and entity-kind-filtered Graph retrieval.
- Canonical CI, release, and ownership governance shared by the workspace
  contract, Model, Graph, Analyze, project lens, and agent context.
- Portable test-surface evidence used consistently by Doctor, Analyze,
  Readiness, Goal Packs, and runtime capabilities.
- A contract-enforced repair qualification matrix covering every supported
  adapter, scope, failure family, and terminal recovery path.
- Stronger Goal retrieval diversity, cache invalidation, canonical symlink-safe
  adoption rollback, and real-repository qualification guarantees.

**Compatibility:** Existing CLI commands and version-one Workspace
Intelligence contracts remain supported. New governance, test-surface, Graph,
and repair-qualification fields are additive. No public command is removed.

**Publication status:** Released August 24, 2026.

**Install:**

```bash
npm install -g workspai@0.65.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.65.0/packages/cli/releases/RELEASE_NOTES_v0.65.0.md)

---

## v0.64.0 (August 22, 2026)

### Platform-Aware Creation and Polyglot Intelligence Fidelity

Workspai 0.64.0 makes first-run workspace creation more deterministic across
operating systems and strengthens the evidence produced from large polyglot
repositories. Create consumers can plan from one published capability contract,
while Graph and Doctor preserve runtime boundaries and avoid overstating
dependency or source evidence.

**What's New:**

- A versioned Create Planner contract for profiles, executable kits, runtimes,
  optional Python-engine requirements, and canonical post-create lifecycle.
- Platform-aware Python, venv, pip, pipx, and Poetry preflight with concise,
  method-specific recovery guidance and cleanup of partial environments.
- Language-aware source imports across major application and systems-language
  ecosystems, including proof-backed C/C++ project-root includes.
- Distinct identities for same-name packages at monorepo manifest boundaries.
- More precise Doctor dependency evidence for native, aggregate, Deno, Cargo,
  Go, Bundler, Mix, and Clojure projects.
- Hermetic, publication-safe real-world qualification that cannot consume or
  modify the user's canonical workspace registry.

**Compatibility:** Existing command forms, workspace contracts, Graph schemas,
agent entry artifacts, and Studio integrations remain supported. The Create
Planner contract is additive and designed for CLI, IDE, and agent consumers.

**Publication status:** Released August 22, 2026.

**Install:**

```bash
npm install -g workspai@0.64.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.64.0/packages/cli/releases/RELEASE_NOTES_v0.64.0.md)

---

## Latest Release: v0.63.0 (August 21, 2026)

### Causal Repair Queues and Real-World Doctor Hardening

Workspai 0.63.0 makes aggregate workspace incidents safer to repair and makes
Doctor more accurate on real polyglot repositories. Studio can present one
workspace card containing several findings, while the CLI keeps each mutation
transaction bounded to one causal finding family and one canonical project.

**What's New:**

- Sequential causal repair queues for aggregate workspace and project cards.
- Portable governed repair for registered linked projects through
  `external/<project>` references.
- Intent-aware Doctor checks for environment, test, entrypoint, migration, and
  health surfaces.
- Explicit composite-boundary diagnosis for repositories containing several
  nested runtimes without a root-owned lifecycle manifest.
- Runtime-native audit failures that distinguish unavailable tooling from clean
  security evidence.

**Compatibility:** Existing Studio handoff and repair contracts remain on their
version-one schema identifiers. New capability fields are additive; public
commands and existing persisted workspace artifacts remain supported.

**Publication status:** Released August 21, 2026.

**Install:**

```bash
npm install -g workspai@0.63.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.63.0/packages/cli/releases/RELEASE_NOTES_v0.63.0.md)

---

## Latest Release: v0.62.0 (August 20, 2026)

### Bounded Agent Entry and Portable Operational Skills

Workspai 0.62.0 makes the first agent read smaller, safer, and more useful. The
CLI validates the complete canonical Model and Graph internally, while routing
agents through compact Goal state, workspace context, relevant operational
Skills, bounded Graph retrieval, and targeted source inspection.

**What's New:**

- Runtime-, test-, and delivery-aware operational Skills generated from current
  Workspace Intelligence evidence.
- Portable `SKILL.md` projections for compatible agent hosts, with safe cleanup
  that never removes authored Skills.
- Bounded-first project entry and bootstrap receipts for generic, Codex, Claude,
  Gemini, Qwen, Kimi, Grok, Copilot, Cursor, Windsurf, and Amazon Q consumers.
- Portable `workspace:<name>` identity across agent reports, MCP designs,
  project lenses, and host instructions.

**Compatibility:** Existing version-one entry and context artifacts remain
valid. Complete Model and Graph artifacts remain canonical and are still
validated before an agent receives a ready receipt.

**Publication status:** Released August 20, 2026.

**Install:**

```bash
npm install -g workspai@0.62.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.62.0/packages/cli/releases/RELEASE_NOTES_v0.62.0.md)

---

## v0.61.0 (August 19, 2026)

### Enterprise Agent Grounding and Enriched Workspace Context

This release closes the gap between "the CLI knows everything about the
workspace" and "the agent knows everything the CLI knows."

**What's New:**

- `WorkspaceAgentContext` enriched with impact, doctor, analyze, readiness,
  verify, explain, and diff summaries—agents read one file instead of many.
- Enterprise grounding for Cursor (5 rules + skill), Claude, Windsurf, Grok,
  Amazon Q, Copilot, Codex, Gemini, and Qwen with evidence discipline and
  answer contract.
- Dynamic skills generated from real workspace state: actual projects, blockers,
  and safe commands.
- Repair engine `replan` decision option for fresh model proposals after failure.
- README documentation with accurate two-level output tree, before/after
  comparison, and audience-based guidance.

**Breaking changes:** None. All new context fields are optional and additive.

**Publication status:** Released August 19, 2026.

**Install:**

```bash
npm install -g workspai@0.61.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.61.0/packages/cli/releases/RELEASE_NOTES_v0.61.0.md)

---

## v0.60.1 (August 18, 2026)

### Stable Goal Verification Across Evidence Refreshes

This patch keeps governed Goal sessions usable when CLI-owned verification
refreshes the canonical Workspace Model and Knowledge Graph.

**What's Improved:**

- Every verification attempt records an auditable receipt bound to the exact
  verified-goal status, Model hash, and Graph input fingerprint.
- A later bounded attempt accepts only the evidence refresh produced by that
  recorded CLI verification; unrelated source drift and tampering still fail
  closed.
- Goal lifecycle and index schemas expose the additive receipt consistently to
  CLI, IDE, and agent consumers.
- Lifecycle output validation now covers receipt-bearing Goal entries, closing
  a contract drift found during qualification on a real multi-project
  workspace.

**Breaking changes:** None. The verification receipt is additive and optional
for previously persisted Goal indexes.

**Publication status:** Released August 18, 2026.

**Install:**

```bash
npm install -g workspai@0.60.1
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.60.1/packages/cli/releases/RELEASE_NOTES_v0.60.1.md)

---

## v0.60.0 (August 18, 2026)

### Governed Goals for Real Multi-Project Workspaces

This release turns plain-language Goals into a stable, canonical-first workflow
across adopted projects, project sets, and complete workspaces.

**What's New:**

- Goal scope follows invocation context: an adopted project binds
  automatically, while a multi-project workspace asks for one project,
  multiple projects, or the entire workspace.
- Non-interactive and JSON consumers receive deterministic
  `needs-confirmation` decisions instead of prompts or guessed scope.
- Coverage Goals reuse canonical Workspace Model runtimes. A polyglot project
  can bind an explicit `--runtime`, and a multi-project Goal exposes only
  runtimes shared by every selected project.
- Mixed-runtime coverage scopes with no common runtime fail closed and request
  runtime-compatible Goal scopes; no project is silently omitted from
  verification.
- The VS Code consumer receives synchronized Goal, lifecycle, handoff, and
  verified-goal contracts for native project/runtime selection.

**Reliability improvements:**

- Git-backed Graph freshness now excludes managed `.workspai` outputs from the
  source inventory, preventing Workspace Intelligence and Goal `--refresh`
  from invalidating their own freshly generated evidence.
- Goal renewal, verification, Repair Engine boundaries, and project entry
  recovery preserve project-set scope and canonical runtime bindings.

**Breaking changes:** None. New scope values and measurement runtime choices
are additive; existing Goal artifacts remain readable.

**Publication status:** Released August 18, 2026.

**Install:**

```bash
npm install -g workspai@0.60.0
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.60.0/packages/cli/releases/RELEASE_NOTES_v0.60.0.md)

---

## Latest Release: v0.59.1 (August 17, 2026)

### Consumer-Aware Contract Delivery

This patch release closes the contract-delivery gap between the Workspai CLI
and locally available consumers without coupling their release schedules.

**What's Improved:**

- Contract-affecting commits regenerate and synchronize canonical and local
  consumer mirrors before they leave a developer machine.
- Pre-push requires generated CLI contract outputs to be committed, preventing
  npm publication from silently omitting canonical contract changes.
- Consumer-specific version floors remain consumer-owned, so an extension can
  adopt a published CLI capability without forcing a redundant CLI release.
- Breaking schema changes remain protected by the existing compatibility and
  schema-version gates.

**Breaking changes:** None.

**Publication status:** Released August 17, 2026.

**Install:**

```bash
npm install -g workspai@0.59.1
workspai --version
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.59.1/packages/cli/releases/RELEASE_NOTES_v0.59.1.md)

---

## Latest Release: v0.59.0 (August 17, 2026)

### Canonical-First Agent Entry and Governed Workflow Hardening

This minor release gives every supported coding-agent host one deterministic,
portable entry into an adopted project while keeping source mutation,
verification, and rollback under Workspai's governed CLI contracts.

**What's New:**

- **Portable canonical-first bootstrap**
  - `workspai agent bootstrap --for-agent <agent> --json` validates project and
    workspace binding, evidence read order, Model/Graph freshness, live inputs,
    active Goal state, permitted claims, and receipt integrity.
  - Invalid, stale, mismatched, or non-portable state fails closed before an
    agent may claim complete architecture or begin source mutation.

- **One generic run, every supported host**
  - Generic Workspace Intelligence retains provider-neutral context and also
    publishes the supported Claude, Gemini, Qwen, Amazon Q, Codex-compatible,
    and generic entry surfaces.
  - Authored guidance, tracked deletions, and symbolic links remain preserved;
    the Workspai gate is promoted without replacing repository ownership.

- **Runtime-private workspace resolution**
  - Portable artifacts distinguish project-local `.workspai` evidence,
    logical `workspace:` URIs, and the absolute path resolved only at runtime.
  - Machine-local paths are prohibited from manifests, receipts, and durable
    agent output.

- **Stronger Goal and Repair invariants**
  - Arbitrary valid engineering objectives retain governed scope, evidence,
    approval, rollback, and attempt policy even outside built-in categories.
  - Goal attempts and successful source transitions are serialized, durable,
    and bound to post-repair Model, Graph, live-input, checkpoint, and closure
    hashes.

- **Faster command discovery**
  - Root help now guides new users through
    `Understand → Impact → Act → Verify`, including workspace creation,
    official project kits, adoption, Goals, Graph retrieval, lifecycle commands,
    and verification.

**Breaking changes:** None. The entry contracts and capability invariants are
additive.

**Publication status:** Released August 17, 2026.

**Install:**

```bash
npm install -g workspai@0.59.0
workspai --version
workspai adopt .
workspai agent bootstrap --for-agent generic --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.59.0/packages/cli/releases/RELEASE_NOTES_v0.59.0.md)

---

## Previous Release: v0.58.0 (August 16, 2026)

### Governed Goals and Agent-Ready Objective Handoffs

This minor release gives developers one plain-language front door for turning
an intended outcome into bounded, evidence-backed work without transferring
scope, verification, or rollback ownership away from the Workspai CLI.

**What's New:**

- **Plain language to governed work**
  - `workspai goal "<intent>"` binds an outcome to the canonical Model and
    revision-bound Graph, selected projects, proof anchors, measurable
    capabilities, and immutable policy.
  - A portable Goal Pack, consumer handoff, and active-goal index let agents,
    IDEs, and CI follow the same objective without broad repository discovery.

- **Explicit, machine-readable lifecycle control**
  - Status, list, activate, cancel, prepare-verification, and verify operations
    share the published `workspai.goal-lifecycle-result.v1` response contract.
  - Lifecycle failures carry stable operation-specific codes; malformed or
    duplicate index state fails closed rather than selecting an ambiguous goal.

- **Truthful readiness and bounded retrieval**
  - Missing measurement evidence becomes `needs-evidence`, and an empty bounded
    Graph retrieval becomes `blocked` instead of encouraging an agent to scan
    the entire repository.
  - Project-scoped goals reject empty scope, unsafe generated commands, local
    path disclosure, secret-like content, and repair proposals that widen scope.

- **Recovery-safe verification**
  - Successful preparation and verification retain exactly one selected goal;
    verified completion clears it, while stale goals remain listable and
    cancellable for operator recovery.
  - Workspace Intelligence reconciles Model and Graph bindings after managed
    grounding writes so its own successful run does not stale downstream Goal,
    Graph, IDE, or agent evidence.

- **Permanent real-repository qualification**
  - Snapshot-first qualification covers isolated and cumulative workspaces,
    including scoped Goal assertions, without retaining raw command output,
    machine roots, or local paths.

**Breaking changes:** None. Goal commands and contracts are additive.

**Publication status:** Released August 16, 2026.

**Install:**

```bash
npm install -g workspai@0.58.0
workspai --version
workspai goal "Raise test coverage to 85%" --for-agent generic
workspai goal status --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.58.0/packages/cli/releases/RELEASE_NOTES_v0.58.0.md)

---

## Previous Release: v0.57.0 (August 15, 2026)

### Truthful Repository Intelligence and Enterprise Qualification

This minor release makes Workspai more accurate on large, composite, and
non-service repositories, adds publication-safe real-world qualification, and
hardens every bounded output consumed by developers, CI, IDEs, and agents.

**What's New:**

- **Repository-aware Doctor output**
  - Libraries, SDKs, plugins, monorepos, and cross-language platforms no longer
    inherit service-only health, migration, environment, or entrypoint advice.
  - Human output leads with the authoritative verdict and separates blockers,
    advisories, unknowns, contradictions, and not-applicable evidence.

- **Stronger large-repository intelligence**
  - Source relations resolve against the complete bounded fingerprint inventory
    instead of being limited to the smaller extraction sample.
  - Multi-term Graph retrieval requires meaningful query coverage before broad
    service or API intent can boost a result.

- **Previewable and testable adoption**
  - The versioned `workspai.adopt-effects.v1` contract describes project,
    repository-control, and downstream intelligence effects before mutation.
  - Isolated and cumulative qualification harnesses exercise real polyglot
    repositories without publishing machine paths or raw local command output.

- **Composite-runtime and bounded export contracts**
  - Nested runtime composition is explicit across adoption, Doctor, metadata,
    and command capabilities.
  - Full Graph exports written with `--output` return bounded JSON receipts
    instead of flooding agent, IDE, or CI stdout buffers.

- **Cross-platform release integrity**
  - Managed grounding preserves intentional tracked deletion and authored
    symlinks while keeping portable `.workspai` context available.
  - Install and pre-push validation reject platform-pruned npm lockfiles before
    native build or test startup; the patched development dependency graph also
    remains valid for SBOM generation.

**Breaking changes:** None. New adoption and evidence fields are additive.

**Publication status:** Released August 15, 2026.

**Install:**

```bash
npm install -g workspai@0.57.0
workspai --version
workspai doctor workspace
workspai workspace intelligence run --for-agent generic --strict --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.57.0/packages/cli/releases/RELEASE_NOTES_v0.57.0.md)

---

## Previous Release: v0.56.0 (August 11, 2026)

### Universal Doctor Intelligence and Proof-Backed Polyglot Graphs

This release gives Doctor one causal, fail-closed diagnosis vocabulary and makes
persisted Graph retrieval live-source-aware across linked, native, and polyglot
projects.

**What's New:**

- **One Doctor truth model**
  - Findings carry stable identity, confidence, proof, causality, repair
    disposition, unknowns, contradictions, and completeness.
  - Applicability and freshness remain explicit, so absence is never counted as
    health.

- **Portable capability evidence**
  - 17 runtime adapters and 44 framework identities publish their support,
    limitations, platforms, and repair modes.
  - Summary and receipt artifacts give IDEs, CI, and agents bounded handoffs
    without discarding the complete evidence.

- **Exact repair routing**
  - Remediation retains causal finding identities across projects.
  - Missing init, test, build, or start evidence points to its exact producer
    command rather than a generic Analyze action.

- **Safe, fast Graph retrieval**
  - Read queries reuse the persisted graph only when its model binding, proofs,
    project scopes, and Git/Merkle live-input fingerprint still match.
  - Physical-path canonicalization preserves the Git fast path across macOS
    `/var` aliases and Windows workspace junctions.
  - `--refresh-graph` forces a live rebuild, while `--scope project:<name>` keeps
    retrieval and benchmarks project-focused without hiding connected shared
    APIs, schemas, owners, pipelines, or protocol entities.

- **Native and cross-language architecture evidence**
  - C/C++, CMake, Meson, Bazel, Protocol Buffers, language bridges, runtime
    units, and lifecycle stages now produce proof-backed graph facts.
  - Re-adoption refreshes stale runtime/framework metadata, and linked external
    projects resolve through their portable `external/<project>/...` identity.

- **Bounded consumer payloads**
  - Agent search publishes deterministic omission budgets instead of returning
    an accidentally unbounded one-hop neighborhood.
  - Graph benchmarks can read linked-project proof artifacts and report
    unreadable inputs explicitly.

- **Stable extension compatibility**
  - Backward-compatible CLI releases no longer raise the extension's minimum
    supported CLI version automatically.

- **Faster local quality gates**
  - Pre-commit now checks staged sources plus relevant documentation or contract
    drift without generating or staging files.
  - Pre-push keeps the complete local quality boundary while reusing one build,
    one full test run, and one pass over each conformance family.

**Breaking changes:** None. New evidence fields and contracts are additive.

**Verification:**

- The restricted-environment suite produced 2,413 passes and 8 explicit skips;
  seven loopback-listener cases were environment-blocked, and their three
  owning suites passed 60/60 with loopback access.
- 234 focused graph, adoption, lifecycle, consumer, and contract tests passed.
- The 170-case Doctor validation corpus passed across all 17 adapters.
- A linked gRPC repository produced 4,692 entities, 5,287 relations, and 7,332
  proofs with 100% proof coverage and no conflicts or unknowns. A bounded query
  reduced the estimated payload from 2,644,948 to 4,665 tokens (99.82%; results
  vary by workspace and query).
- Type checking, linting, formatting, contracts, parity, and docs passed.

**Install:**

```bash
npm install -g workspai@0.56.0
workspai --version
workspai doctor capabilities --validate --json
workspai workspace intelligence run --for-agent generic --strict --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.56.0/packages/cli/releases/RELEASE_NOTES_v0.56.0.md)

---

## Previous Release: v0.55.1 (August 8, 2026)

### Truthful Evidence Posture and Typed Repair Decisions

This patch release prevents advisory evidence from appearing as a release
blocker and gives IDEs and agents structured causes for every governed repair
decision.

**What's New:**

- **Explain publishes an explicit posture**
  - Reports carry the canonical release verdict, evidence freshness, and a
    boolean blocking signal.
  - `needs-attention` with no blocking reason remains advisory instead of
    becoming a false blocker.

- **Repair decisions are machine-actionable**
  - Decision-required transactions identify missing executables, unsupported
    adapters, failed preconditions, risk approval, policy exceptions, and
    source-repair requirements as typed causes.
  - Consumers no longer need to parse a prose reason to choose the next safe
    user or model action.

- **Multi-project scope stays truthful**
  - A Doctor repair spanning several projects is published as a workspace
    transaction.
  - Project scope is used only when one exact project identity is available.

**Breaking changes:** None. New report and transaction fields are additive.

**Verification:**

- Focused Explain and Repair Engine tests passed.
- Type checking, contract synchronization, package validation, and
  CLI/extension contract parity passed.

**Upgrade:**

```bash
npm install -g workspai@0.55.1
workspai --version
workspai workspace repair capabilities --json
workspai workspace repair list --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.55.1/packages/cli/releases/RELEASE_NOTES_v0.55.1.md)

---

## Previous Release: v0.55.0 (August 7, 2026)

### Exact-Target Repair and Complete Consumer Evidence

This minor release makes governed repairs safer at the approval boundary,
selects the correct runtime capabilities for the requested project, and ensures
agents receive the completed Workspace Intelligence artifact index.

**What's New:**

- **Approval stays bound to the exact repair**
  - Workspai fingerprints the complete causal action rather than trusting an
    action identifier alone.
  - The selected card producer is refreshed before checkpoint and mutation so
    stale approval fails closed.

- **Project capability inspection is target-aware**
  - `workspace repair capabilities --project` resolves the exact registered
    project, including projects linked outside the workspace root.
  - Runtime adapter selection no longer falls back to the workspace root or an
    unrelated first project.

- **Python failures are actionable**
  - Poetry, uv, and project-local `.venv` surfaces are selected from the project
    contract.
  - Missing launchers return `PYTHON_NOT_FOUND` instead of an undefined process
    exit failure.

- **The final consumer index is complete**
  - `INDEX.json` is republished after Explain and the canonical run receipt.
  - Agents opening the index immediately after a run see the final artifact
    state rather than the earlier Agent Sync projection.

**Breaking changes:** None.

**Verification:**

- 2,328 CLI tests passed across 215 test files with 8 explicit skips.
- Type checking, linting, formatting, contract synchronization, documentation
  validation, runtime/adversarial gates and package smoke passed.
- Coverage reached 81.86%, the CLI stayed within its bundle budget, and npm
  audit reported zero known vulnerabilities.
- Project-targeted capability checks and the canonical Workspace Intelligence
  chain were exercised against a nine-project polyglot workspace.

**Upgrade:**

```bash
npm install -g workspai@0.55.0
workspai --version
workspai workspace repair capabilities --json
workspai workspace repair list --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.55.0/packages/cli/releases/RELEASE_NOTES_v0.55.0.md)

---

## Previous Release: v0.54.0 (August 7, 2026)

### Target-Aware, Cross-Runtime Repair

This minor release makes the governed Repair Engine finish the blocker it was
asked to fix without confusing unrelated workspace findings with a failed
repair. Missing dependency trees are now first-class repair transactions, and
the CLI publishes one portable lifecycle across supported runtimes.

**What's New:**

- **Dependency materialization is a real repair**
  - Missing installed dependencies can run through reconcile, audit, declared
    tests, declared build, and canonical verification without requiring a fake
    manifest edit first.
  - Doctor publishes the executable capability and evidence needed by CLI,
    IDE, CI, and agent consumers.

- **The selected blocker stays the target**
  - Remediation plans prioritize blocking Doctor findings over advisory work.
  - A repaired target can close truthfully while unrelated workspace blockers
    remain visible for the next transaction.

- **Broader runtime and package-manager coverage**
  - Node, Python, Go, Rust, PHP, Ruby, Elixir, Deno, .NET, Maven, Gradle,
    Clojure, and Scala surfaces use explicit adapters and tool preconditions.
  - npm, pnpm, Yarn, Bun, Poetry, uv, pip, Composer, Bundler, Cargo, Mix,
    Maven, Gradle, Leiningen, and sbt are represented without shell guessing.

- **Durable, compatible transaction evidence**
  - New receipts record target status, workspace status, and remaining
    target-action identifiers separately.
  - Existing v1 transactions remain readable and resumable.

**Breaking changes:** None.

**Verification:**

- Full CLI tests, type checking, contract synchronization, package validation,
  and focused repair-engine suites passed.
- A real end-user repair installed a missing NestJS dependency tree, completed
  audit, tests, and build, and closed the selected target while preserving an
  unrelated workspace blocker.

**Upgrade:**

```bash
npm install -g workspai@0.54.0
workspai --version
workspai workspace repair capabilities --json
workspai workspace repair list --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.54.0/packages/cli/releases/RELEASE_NOTES_v0.54.0.md)

---

## Earlier Release: v0.53.0 (August 6, 2026)

### Governed Workspace Repair Engine

This minor release makes blocker repair a durable, CLI-owned transaction. IDEs
and models can propose work and present decisions, while Workspai owns safety,
approval, mutation, rollback, and the strict verification required to close the
blocker.

**What's New:**

- **One governed repair lifecycle**
  - `workspace repair` covers capabilities, plan, proposal, approval,
    execution, resume, status, decisions, rollback, cancellation, and history.
  - Durable state survives consumer restarts without losing passed stages.

- **Integrity-bound mutation**
  - Approval is tied to an immutable plan hash and current source/tool
    preconditions.
  - Bounded checkpoints, conflict-aware rollback, and an owner lock prevent
    untracked or concurrent repair writes.

- **Dynamic model proposals behind a hard boundary**
  - Models may propose bounded file changes and structured commands.
  - The CLI rejects stale, secret-bearing, out-of-workspace, symlink-escaping,
    evidence-mutating, or ungoverned input before execution.

- **Truthful multi-runtime adapters**
  - Node, Python, Go, Rust, PHP, Ruby, Elixir, Deno, .NET, Maven, and Gradle
    surfaces are represented in the published capability inventory.
  - Missing tools or conditional support becomes `decision-required`, never a
    silent model fallback.

- **Stronger Doctor and artifact locking**
  - RapidKit Core remains optional for workspaces that do not require the
    Python-backed engine.
  - Windows artifact locks tolerate transient filesystem contention without
    stealing a live writer's lock.

**Breaking changes:** None.

**Verification:**

- Full CLI tests, coverage, type checking, formatting, linting, build, contract
  generation, runtime acceptance, and CLI/extension integration passed.
- Package metrics reported 81% coverage, zero ESLint errors, and zero known
  dependency vulnerabilities.

**Upgrade:**

```bash
npm install -g workspai@0.53.0
workspai --version
workspai workspace repair capabilities --json
workspai workspace repair list --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.53.0/packages/cli/releases/RELEASE_NOTES_v0.53.0.md)

---

## Previous Release: v0.52.3 (August 3, 2026)

### Deterministic Governance Repair

This patch makes blocked governance evidence actionable instead of reducing it
to an aggregate retry. Pipeline now preserves the exact Doctor profile and
project blockers, remediation plans expose ordered root actions, and Workspace
Verify can request the missing project evidence without recursively invoking a
gate that is already blocked.

**What's Improved:**

- **Actionable governance evidence**
  - Pipeline snapshots exact Doctor blockers and its policy profile.
  - Aggregate actions retain their contract-owned upstream dependencies.

- **Project-aware verification repair**
  - Missing or stale `init`, `test`, `build`, and `start` evidence becomes an
    ordered, project-scoped remediation path.
  - Producer commands use `--no-gates` until the required evidence is ready.

- **Truthful polyglot readiness**
  - Readiness checks every runtime represented by registered projects.
  - Missing runtime pins produce explicit setup and bootstrap actions.

- **Bounded startup evidence**
  - Framework health contracts verify supported services.
  - Other long-lived start commands use a finite liveness smoke and are cleaned
    up instead of waiting for the generic stage timeout.

- **Patched release dependencies**
  - Security-sensitive transitive tooling dependencies are locked to patched
    releases.
  - The release dependency audit completes with zero known vulnerabilities.

**Breaking changes:** None.

**Verification:**

- TypeScript, production build, contract synchronization, CLI/extension parity,
  and focused governance/remediation suites passed.
- Full CLI coverage completed; the three loopback-dependent files that the
  restricted sandbox could not bind passed 60/60 with local socket access.
- A real multi-project workspace run persisted exact Doctor and Readiness root
  blockers in the Pipeline artifact.
- `npm audit --audit-level=high` passed with zero known vulnerabilities.

**Upgrade:**

```bash
npm install -g workspai@0.52.3
workspai --version
workspai pipeline --json --strict
workspai workspace remediation-plan --write --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.52.3/packages/cli/releases/RELEASE_NOTES_v0.52.3.md)

---

## Previous Release: v0.52.2 (August 2, 2026)

### Guarded Dependency Resolution

This patch prevents Doctor and Studio from treating a downgrade—or the version
already installed—as an actionable dependency fix. When no direct automatic
fix exists, Doctor now preserves structured, guarded resolution paths instead
of prematurely declaring that only a breaking choice remains.

**What's Improved:**

- **Forward-only npm candidates**
  - Exact candidate versions are compared with installed versions from the
    project lockfile.
  - Downgrade-only and already-installed candidates are rejected before they
    reach Studio.

- **One stable remediation choice**
  - Duplicate direct and transitive audit records converge on one
    package/version candidate.
  - Conflicting records preserve the most conservative breaking-change risk.

- **Structured source-resolution evidence**
  - Direct and transitive findings retain owning packages, advisory identity,
    vulnerable ranges, bounded safe constraints, and allowed strategies.
  - Python, Go, Rust, PHP, Ruby, .NET, JVM, Elixir, Deno, Bun, and native audit
    evidence follows the same guarded contract without npm assumptions.

- **Truthful repair behavior**
  - A missing direct fix delegates to a reconcile, audit, test, build, and
    canonical verification transaction before a breaking decision is requested.

**Breaking changes:** None.

**Verification:**

- Dependency-audit tests cover downgrade-only, already-installed, duplicated,
  transitive-owner, multi-ecosystem, compatible, mixed, unavailable, and clean
  outcomes.
- Version alignment, release-document validation, TypeScript, and formatting
  checks passed.

**Upgrade:**

```bash
npm install -g workspai@0.52.2
workspai --version
workspai workspace sync --json
workspai doctor workspace --plan --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.52.2/packages/cli/releases/RELEASE_NOTES_v0.52.2.md)

---

## Previous Release: v0.52.1 (August 2, 2026)

### Safer Dependency Repair Decisions

This patch makes Doctor and its consumers tell the difference between a safe
dependency repair and a path that requires a breaking change or human choice.
Workspai now keeps those decisions visible instead of presenting them as an
automatic fix or dropping them from the remediation plan.

**What's Improved:**

- **Truthful dependency classification**
  - npm audit results are normalized as compatible, mixed, breaking-only,
    unavailable, or unknown repair paths.
  - Boolean and object-shaped `fixAvailable` payloads are both handled.

- **Review stays part of the plan**
  - Breaking-only repairs become explicit project-scoped `manual-review`
    steps with risk and transaction context.
  - Cached Doctor evidence cannot retain a stale automatic repair decision.

- **Stronger consumer contracts**
  - Doctor project and workspace evidence expose the same normalized repair
    disposition and candidates to CLI, CI, IDE, and agent consumers.

**Breaking changes:** None.

**Verification:**

- Full CLI suite: 2,257 tests passed across 210 test files; 8 tests remain
  explicitly skipped.
- Doctor dependency, remediation, canary, schema, and contract-parity suites
  passed.

**Upgrade:**

```bash
npm install -g workspai@0.52.1
workspai --version
workspai workspace sync --json
workspai doctor workspace --plan --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.52.1/packages/cli/releases/RELEASE_NOTES_v0.52.1.md)

---

## Previous Release: v0.52.0 (July 31, 2026)

### Verified Engineering Goals and Transaction-Safe Repair

This minor release lets Workspai turn release-readiness, dependency-security,
and test-coverage requests into durable goals with measurable success criteria.
It also prevents dependency repairs from being declared complete until the
manifest, lockfile, audit, tests, build, and canonical workspace verification
all agree.

**What's New:**

- **Durable engineering goals**
  - Added `workspace goal plan|status|verify` for release readiness, dependency
    security, and coverage targets.
  - Goals preserve scope, safety constraints, baselines, progress, evidence,
    and the final governed verdict across CLI, CI, IDE, and agent sessions.

- **Transaction-safe dependency repair**
  - Doctor and remediation plans now describe project-level dependency work as
    an ordered reconcile, audit, test, build, and verification transaction.
  - A manifest edit alone is progress, not a completed repair.

- **One evidence contract**
  - Verified-goal paths and schemas are bound to the canonical Workspace
    Intelligence artifact registry and published consumer contracts.
  - Agent handoff carries the active goal and dependency transaction without
    creating a competing source of truth.

- **Release announcements from versioned notes**
  - Added validated release metadata and a shared GitHub/Discord release
    document pipeline.
  - Product, tag, upgrade command, limits, URLs, and safe mention behavior are
    checked before an announcement can be sent.

**Breaking changes:** None.

**Verification:**

- Full CLI suite: 2,248 tests passed across 209 test files; 8 tests remain
  explicitly skipped.
- Workspace Intelligence runtime conformance passed 11 stages and 16 governed
  artifacts; all 12 adversarial groups passed.
- TypeScript, ESLint, format, documentation, contracts, package size, alias,
  CLI/extension parity, and security checks passed.
- `npm audit --audit-level=moderate` reported zero vulnerabilities.

**Upgrade:**

```bash
npm install -g workspai@0.52.0
workspai --version
workspai workspace sync --json
workspai workspace intelligence run --for-agent generic --strict --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.52.0/packages/cli/releases/RELEASE_NOTES_v0.52.0.md)

---

## Previous Release: v0.51.0 (July 28, 2026)

### Trustworthy Graph Retrieval and Clearer Workspace Onboarding

This minor release makes graph quality more honest, bounded natural-language
retrieval more relevant, and workspace creation easier to understand. It also
turns official-generator smoke coverage into a contract-driven matrix and
corrects Doctor taxonomy for desktop and extension projects.

**What's New:**

- **Truthful graph quality**
  - Providers distinguish applicable evidence, partial extraction,
    non-applicable skips, and execution failures.
  - Applicable-but-empty sources, bounded scans, unresolved relationships, and
    binding gaps contribute explicit unknowns.
  - Nested runtime candidates improve polyglot monorepo understanding.

- **Better bounded search**
  - Deterministic stopword filtering and inverse-document-frequency weighting
    keep rare project terms above conversational filler.
  - Duplicated logical interfaces are reconciled without discarding their
    source-file proofs.

- **A workspace that explains itself**
  - Creation ends with one compact receipt for profile, runtime foundation,
    synchronized intelligence surfaces, and next actions.
  - A managed `README.md` section stays aligned with the workspace profile,
    project count, canonical contract-backed loop, and consumer entry points
    while preserving user content.

- **Stronger official generators and Doctor**
  - Official generator smoke is derived from the canonical capability contract
    and validates artifacts, metadata, registry, build, and Doctor stages.
  - Electron remains `desktop`; VS Code extensions remain `extension`.
  - Typed repairs now use `workspai:` while legacy durable repair tokens remain
    readable, and duplicate Quick Fix commands are removed.

**Breaking changes:** None.

**Verification:**

- Graph, creation, Doctor, official-generator, contract, and documentation
  suites cover the new boundaries.
- A real 10-project polyglot workspace exercised Model, bounded Graph
  search/evidence, Doctor, lifecycle sync, and the strict intelligence chain.
- TypeScript, lint, format, package, cross-platform, and complete CLI checks
  remain release gates.

**Upgrade:**

```bash
npm install -g workspai@0.51.0
workspai --version
workspai workspace sync --json
workspai workspace intelligence run --for-agent generic --strict --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.51.0/packages/cli/releases/RELEASE_NOTES_v0.51.0.md)

---

## Previous Release: v0.50.0 (July 27, 2026)

### Project-Native Workspace Intelligence

This minor release makes every registered project a reliable entry point into
its canonical workspace. Workspai now keeps machine-local resolution private,
publishes a portable bounded project lens for humans and agents, connects
Doctor findings to current graph evidence, and keeps downstream intelligence
artifacts synchronized after project lifecycle changes.

**What's New:**

- **Work from an adopted or created project**
  - Added a validated, gitignored machine-local workspace binding.
  - Added portable project grounding and
    `.workspai/reports/project-context-agent.json`.
  - Workspace-aware commands launched from a project resolve the governing
    workspace automatically.

- **Deeper Doctor and Graph integration**
  - Doctor reports evidence-backed project roots, structural paths, impact
    candidates, proofs, and verification targets.
  - Diagnosis distinguishes structural reachability from proven runtime
    causality and reports stale, missing, or mismatched graph evidence.
  - Model and Graph artifacts remain an atomic, hash-bound set with the Model
    as the canonical source of truth.

- **Clearer creation and ingestion**
  - Interactive Create can scaffold new software or ingest a local path, Git
    repository, project archive, or workspace archive through versioned plans.
  - The picker groups kits as Backend, Frontend, Desktop, and Extension.
  - Added Rust/Axum, Tauri, Electron Forge, VS Code Extension, and Laravel
    flows with latest-stable upstream policy and recorded resolution evidence.
  - Turning the current folder into a workspace is foundation-only and does not
    install Python or Poetry.

- **Governed project coverage and archives**
  - Added `project coverage --run --target <percent> --strict --json`.
  - Added explicit workspace archive capability, manifest, verification,
    diagnosis, import, and hydration contracts.
  - Successful create/adopt/import/connect/sync flows refresh the Model, Graph,
    project lenses, report index, grounding, and supported agent surfaces.

- **Focused Help and documentation**
  - Root Help now explains the shortest lifecycle and canonical
    Model-to-Graph architecture instead of repeating the complete catalog.
  - Command-specific Help stays scoped, while `workspai commands --json`
    provides exhaustive machine-readable discovery.
  - Main READMEs explain project-native usage and the new capabilities in plain
    language without moving detailed reference material into the quickstart.

**Breaking changes:** None.

**Verification:**

- Full CLI suite: 2,218 tests passed across 205 test files; 8 tests remain
  explicitly skipped.
- New suites cover project entry/resolution, portable grounding, graph-aware
  Doctor, ingestion, archives, categorized kits, latest-stable policy,
  project coverage, and Model/Graph artifact atomicity.
- Contract, artifact, documentation, TypeScript, lint, format, package, and
  cross-platform invariants remain part of release validation.
- Enterprise prepack creation and registry smoke runs in an isolated home and
  cannot alter the publisher's real Workspai registry.

**Upgrade:**

```bash
npm install -g workspai@0.50.0
workspai --version
workspai workspace intelligence run --for-agent generic --strict --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.50.0/packages/cli/releases/RELEASE_NOTES_v0.50.0.md)

---

## Previous Release: v0.49.0 (July 25, 2026)

### Live, Contract-Backed Workspace Graph Updates

This minor release gives IDEs and other long-running consumers a stable way to
follow Workspace Knowledge Graph changes as they happen. It also makes
existing-project onboarding shorter, completes the repository's move to
Chistiq, and prevents broken GitHub Release links from being published again.

**What's New:**

- **Revision-safe graph streaming**
  - Added the public `workspace-graph-stream.v1` event contract.
  - Added `workspace watch --graph-stream --json` for an initial graph snapshot
    followed by bounded entity, relation, proof, provider, quality, and
    diagnostic deltas.
  - Every delta carries base and current revisions plus model and graph hashes,
    allowing consumers to detect gaps and request a complete resynchronization.

- **One model, live derived views**
  - The canonical Workspace Model remains the source of truth.
  - The watch engine passes its authoritative in-memory model to the
    graph-stream publisher; the publisher derives the matching graph revision
    without creating a competing model or persistence boundary.
  - Runtime, published-contract, extension-compatibility, and artifact
    inventories expose the same stream capability.

- **Faster existing-project onboarding**
  - Running `workspai adopt .` from a project creates or reuses the minimal
    default workspace when needed.
  - The command prints the exact workspace shell step and the canonical
    intelligence command to run next.
  - Documentation now starts with this direct path and uses `generic` for
    vendor-neutral agent context.

- **Chistiq ownership and release integrity**
  - Repository, issue, discussion, contribution, package, and image references
    now point to Chistiq.
  - Added a repository-wide brand contract.
  - Added GitHub Release body generation from the exact versioned source file.
  - Release validation now rejects relative, noncanonical, tag-mismatched, or
    missing-current-version links before publishing.

**Breaking changes:** None.

**Verification:**

- Full CLI suite: 2,088 tests passed across 194 test files; 8 tests remain
  explicitly skipped.
- Contract tests validate all graph-stream event families and revision rules.
- Publisher tests validate snapshots, deterministic hash-linked deltas, and
  stable proof comparison.
- Release tests validate tag-bound GitHub bodies and fail-closed aggregate
  links.
- Mirrored command and contract inventories expose the same graph-stream
  capability to CLI, CI, IDE, and extension consumers.

**Upgrade:**

```bash
npm install -g workspai@0.49.0
workspai --version
workspai workspace watch --graph-stream --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.49.0/packages/cli/releases/RELEASE_NOTES_v0.49.0.md)

---

## Previous Release: v0.48.0 (July 22, 2026)

### Measurable Workspace Intelligence and Portable Graph Interchange

This minor release makes Workspace Intelligence outcomes easier to measure,
exchange, and consume without weakening Workspai's evidence boundaries. Teams
can record retrieval and model-usage observations, compare governed evaluation
runs, and export the model-bound Knowledge Graph to standard ecosystem formats.

**What's New:**

- **Governed evaluation workflow**
  - Added `workspace eval init`, `record`, `status`, `report`, and `compare`.
  - Added versioned contracts for evaluation state, comparisons, and
    model-usage observations.
  - Kept token and payload claims scoped to recorded evidence instead of
    presenting fixture results as universal model savings.

- **Portable and queryable graph**
  - Added JSON-LD, GraphML, and GEXF exports alongside bounded search, typed
    entities, evidence lookup, path traversal, benchmarks, and change overlays.
  - Bound every representation to the canonical Workspace Model revision.
  - Published Graph and Evaluation capabilities through runtime, architecture,
    artifact, MCP, IDE, CI, and agent-facing contracts.

- **Documentation and contract integrity**
  - Reworked the root and CLI documentation around user goals, the canonical
    lifecycle, generated evidence, and consumer workflows.
  - Added a documentation content contract and stronger automated drift checks.
  - Clarified that the Model is the system source of truth and Graph is its
    evidence-backed, deterministic derived representation.

- **Runtime correctness**
  - Fixed validation of the documented `graph search --limit` and
    `graph overlay --from` options.
  - Made `--skip-install` avoid Maven, Go, and .NET host-tool probes so offline
    scaffolds remain deterministic across Linux, macOS, and Windows.
  - Pinned registry paths for the lifetime of each locked transaction so
    concurrent Windows workers cannot redirect or lose a registration.
  - Replaced clock-derived demo-kit fixture paths with atomic temporary
    directories and isolated template assertions from Git setup, removing a
    Windows coverage race while keeping a bounded timeout for the 28-file case.
  - Completed the machine-readable Graph command and Evaluation artifact
    inventories.

**Breaking changes:** None.

**Verification:**

- 2,076 CLI tests passed across 191 test files; 8 tests remain explicitly
  skipped.
- TypeScript, ESLint, documentation validation, README command smoke, generated
  contract checks, shared-contract parity, and diff hygiene passed.
- A real isolated workspace exercised Model/Graph generation, bounded search,
  all three portable graph exports, Evaluation init/status/report, and the
  strict unified Workspace Intelligence runner.

**Upgrade:**

```bash
npm install -g workspai@0.48.0
workspai workspace intelligence run --for-agent generic --strict --json
workspai workspace graph jsonld --output .workspai/reports/workspace-graph.jsonld
workspai workspace eval status --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.48.0/packages/cli/releases/RELEASE_NOTES_v0.48.0.md)

---

## Previous Release: v0.47.0 (July 21, 2026)

### Evidence-Backed Workspace Knowledge Graph

This minor release makes the current Workspace Model directly useful for
proof-backed retrieval across projects, code, packages, APIs, infrastructure,
delivery, documentation, decisions, tests, and ownership. The graph is derived
deterministically from the canonical model and bound to its exact SHA-256
revision.

**What's New:**

- **Queryable workspace knowledge**
  - Added bounded graph search, typed entity/evidence/path queries, complete
    portable emission, change/PR overlays, and retrieval payload benchmarks.
  - Added stable identities, proof paths, derivation/trust metadata, quality
    diagnostics, secret filtering, and deterministic query indexes.

- **One graph revision for every consumer**
  - The Model stage now publishes `workspace-model.json` and
    `workspace-knowledge-graph.json` atomically.
  - CLI, unified runner, context, Agent Sync, MCP, IDE capability discovery, CI,
    and workspace contract graph output consume the same model-bound revision.
  - Agents now start with bounded search and proof traversal instead of loading
    the complete graph into every prompt.

- **Versioned public contracts**
  - Added Knowledge Graph, change overlay, bounded search, and token-efficiency
    schemas.
  - Expanded the published catalog, artifact registry, runtime command surface,
    architecture contract, and semantic conformance gates.

- **Clearer user documentation**
  - Added a two-minute graph guide, reproducible benchmark methodology,
    Agent/IDE/MCP workflow, and plain-language glossary.
  - Separated deterministic Workspace Intelligence from the optional embedding
    module recommender and removed unqualified AI score/cost claims.

- **Security and canonical paths**
  - Updated vulnerable `brace-expansion` and `fast-uri` dependencies to their
    patched releases; the final online npm audit reports zero vulnerabilities.
  - Canonicalized bridged project metadata into `.workspai` while retaining
    legacy read compatibility.

**Breaking changes:** None.

**Verification:**

- 2,062 CLI tests passed with 8 explicit skips.
- All 11 runtime-conformance stages and required artifacts passed.
- Documentation links, examples, drift guard, README smoke, and live command
  surface parity passed.
- The measured 16-project fixture produced 1,738 entities, 2,244 relations, and
  2,106 portable proofs; fixture statistics are not universal product claims.

**Upgrade:**

```bash
npm install -g workspai@0.47.0
workspai workspace intelligence run --for-agent generic --strict --json
workspai workspace graph search "authentication endpoint" --limit 12 --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.47.0/packages/cli/releases/RELEASE_NOTES_v0.47.0.md)

---

## Previous Release: v0.46.0 (July 18, 2026)

### Contract-Backed Unified Workspace Intelligence Runner

This minor release turns the complete Workspace Intelligence lifecycle into a
single governed execution surface. Runtime behavior, ordered stage evidence,
artifacts, contracts, CLI help, CI guidance, and agent grounding now share the
same canonical source of truth.

**What's New:**

- **Unified intelligence execution**
  - Added `workspace intelligence run` for the mandatory sync-through-
    remediation lifecycle.
  - Added deterministic per-stage status, command, timing, artifact, and failure
    evidence for humans, CI systems, IDEs, portals, and agents.

- **Semantic runner contract**
  - Added the versioned `workspai-workspace-intelligence-run-v1` report contract.
  - Linked the report through the runtime registry, artifact registry, published
    contract catalog, and producer-command inventory.
  - Added semantic enforcement for canonical stage ordering and blocking
    outcomes in addition to JSON Schema validation.

- **Transactional project lifecycle**
  - Added rollback protection for create, adopt, import, register, and mirror
    operations.
  - Hardened metadata path safety, registry consistency, archives, platform
    probes, runtime adapters, and polyglot project generators.
  - Added Windows-safe lifecycle journal durability handling and concurrent
    journal initialization recovery without weakening atomic writes.

- **Release-gate integrity**
  - Repaired the npm tree used by CycloneDX SBOM generation so Nunjucks, Tsup,
    ESLint, `chokidar`, and `minimatch` resolve without invalid nodes.
  - Preserved the 80% aggregate coverage target and made test, lint, and audit
    collection fail closed.
  - Expanded the suite to 2,042 passing tests, including targeted contract,
    Workspace Intelligence, Doctor, recovery, archive, runtime adapter, and
    platform-boundary coverage.
  - Verified 81.66% statement, 71.27% branch, 91.95% function, and 82.38% line
    coverage; the official metrics gate reports 82%.
  - Made `test:coverage` publish a machine-readable Vitest result for `metrics`,
    removing the duplicate suite execution and fragile console parsing that
    could report a passing run as invalid.
  - Hardened Linux, macOS, and Windows parity for project-local Python venvs,
    pip metadata, Doctor PowerShell remediation guards, Go adapter Makefile
    routing, npm runner paths and environment keys, and filesystem mode tests.

- **Documentation and runtime alignment**
  - Aligned CLI documentation, help, contracts, artifact catalogs, CI examples,
    and agent-grounding material around the mandatory lifecycle.
  - Removed accidental Python-version pins from config examples. Python 3.10
    remains the supported minimum, with automatic newer-version detection and
    optional explicit pins for reproducible CI.

**Breaking changes:** None.

**Verification:**

- Monorepo checks and CLI build/test gates.
- Generated/shared contract drift and documentation validation.
- Unified runner contract and CLI-chain suites.
- Lifecycle transaction, frontend execution, Python-engine state, registry,
  mirror, archive, runtime adapter, and package-publish suites.
- 2,042 tests passed, 8 tests were explicitly skipped, ESLint reported zero
  errors or warnings, and npm audit reported zero vulnerabilities.

**Upgrade:**

```bash
npm install -g workspai@0.46.0
workspai workspace intelligence run --for-agent generic --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.46.0/packages/cli/releases/RELEASE_NOTES_v0.46.0.md)

---

## Previous Release: v0.45.0 (July 15, 2026)

### Contract-Backed Live Command Inventory and Release-Gate Consistency

This minor release makes the installed CLI command tree a verifiable source of
truth. Command discovery, published contracts, artifact producers, help output,
documentation, and Workspace Intelligence runtime behavior are now checked
against the same live inventory.

**What's New:**

- **Live command inventory**
  - Added `workspai-cli-runtime-command-inventory-v1`, generated from the live
    Commander tree and exposed by `workspai commands --json`.
  - Added drift gates for all registered and declared top-level/scoped command
    paths, including manual workspace dispatch and Core-backed ownership.

- **Command, artifact, and contract linkage**
  - Runtime command-surface contracts now include command documentation,
    package ownership, artifact schemas, and producer command mappings.
  - Command documentation publishes canonical argv and structured stdin,
    output-media, and exit-semantics metadata where the command requires it.
  - Workspace feedback is registered as a producer of the governed
    Workspace Intelligence history artifact.
  - Shared-contract generation and enterprise prepack now verify and publish the
    runtime inventory snapshot.

- **Workspace Intelligence usability**
  - `workspace --help` now enumerates every action family instead of hiding the
    manual dispatcher surface.
  - Feedback documentation now includes the required stdin JSON payload and
    history artifact behavior.
  - DOT and Mermaid graph renderers are explicitly documented as raw-text
    outputs; structured consumers use graph emit/explain JSON.
  - Contract verification, graph, watch, feedback, and MCP are now classified
    consistently as Workspace Intelligence capabilities for portal and IDE use.

- **Gate correctness**
  - Warning-only pipelines exit successfully by default and become blocking
    when `--strict` is supplied.
  - Failed pipeline stages remain blocking in both modes.

**Breaking changes:** None.

**Verification:**

- 45/45 installed command paths passed help smoke tests.
- Three real workspaces completed the Workspace Intelligence and governance
  loops; 66 generated artifact/schema validations passed.
- Workspace archives passed export, inspect, verify, doctor, hydrate, and
  project archive/restore checksum round trips.
- 1,776 tests were covered across two shards; 11 runtime steps, 15 artifacts,
  and 12 adversarial groups passed.
- Windows registry invariants passed and npm audit reported zero vulnerabilities.

**Upgrade:**

```bash
npm install -g workspai@0.45.0
npx wspai commands --json
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.45.0/packages/cli/releases/RELEASE_NOTES_v0.45.0.md)

---

## Previous Release: v0.44.0 (July 14, 2026)

### Workspace Intelligence Contract Architecture and Stable CLI Gates

This minor release hardens Workspai's Workspace Intelligence foundation:
canonical contracts, command discovery, runtime conformance, archive safety,
agent grounding, and CLI gate behavior now align around the same source of
truth.

**What's New:**

- **Workspace Intelligence contracts**
  - Added first-class architecture and chain contracts for model, snapshot,
    diff, impact, contract verify, readiness, verify, context, agent sync, and
    explainability.
  - Published generated contracts for runtime command surfaces, command
    capabilities, operation result envelopes, version discovery, and contract
    catalogs.

- **Runtime and artifact conformance**
  - Added runtime conformance and adversarial validation checks for Workspace
    Intelligence command/artifact alignment.
  - Expanded generated schema coverage across autopilot, doctor, infra,
    product, workspace list/sync/watch/cache, archive, and Workspace
    Intelligence evidence.

- **Archive and recovery hardening**
  - Added ZIP64/streaming archive capability contracts and stable archive
    operation result schemas.
  - Hardened snapshot, archive inspect, verify, doctor, hydrate, and failure
    envelopes for large workspace workflows.

- **CLI gate stability**
  - `readiness` now supports `--workspace <path>`.
  - `pipeline --no-agent-sync` now correctly skips agent grounding writes.
  - `workspace impact` and `workspace verify` now accept
    `--include-paths`, `--include-evidence`, and `--scan-depth <count>`.
  - Windows artifact writes now tolerate runner-level `fsync` `EPERM` so
    workspace init, contract sync, and evidence writes do not fail after the
    payload has already been written.

- **Package alignment**
  - Bumped the monorepo root, `workspai`, and `wspai` to `0.44.0`.
  - Updated the `wspai` alias dependency to `workspai@0.44.0`.

**Breaking changes:** None.

**Verification:**

- `corepack npm run check`
- `corepack npm --workspace workspai run contracts:check`
- `corepack npm --workspace workspai run check:workspace-intelligence-runtime`
- `corepack npm --workspace workspai run check:workspace-intelligence-adversarial`
- `corepack npm --workspace workspai run docs:validate`
- `corepack npm test`
- Real workspace smoke tests across `my-new-wsp`, `my-works`, `my-workspace`,
  and `my-workspoly`

**Upgrade:**

```bash
npm install -g workspai@0.44.0
npx wspai --help
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.44.0/packages/cli/releases/RELEASE_NOTES_v0.44.0.md)

---

## Previous Release: v0.43.1 (July 9, 2026)

### Workspai Debug Alias, Doctor Repair, and Workspace Intelligence Chain Alignment

This patch release tightens the Workspai monorepo package surface after the
initial `workspai`/`wspai` publish, and hardens the Doctor and Workspace
Intelligence chain before the first stable Workspai CLI release.

**What's New:**

- **Workspai-native debug environment**
  - Added `WORKSPAI_DEBUG_ARGS=1` for CLI argument and bridge diagnostics.
  - Preserved the legacy `RAPIDKIT_NPM_DEBUG_ARGS=1` fallback for existing local
    debugging workflows.

- **Release consistency**
  - Keeps the private monorepo version, `workspai` package version, and `wspai`
    alias package version aligned on `0.43.1`.
  - Keeps the `wspai` package dependency pinned to the matching `workspai`
    version.

- **Doctor and repair artifact integrity**
  - `doctor project --fix` now writes project-scope fix evidence under the
    project `.workspai/reports` directory instead of overwriting workspace-level
    Doctor fix evidence.
  - Doctor fix/apply flows now return failing exit codes when a fix attempt
    remains blocked or unresolved, including local-profile runs.
  - Python dependency sync repair is guarded by default and emits deterministic
    guidance unless explicit dependency-install opt-in is provided.

- **Workspace Intelligence chain validation**
  - Verified the full workspace chain across minimal and polyglot test
    workspaces: sync, contract verify, model, context, agent sync, graph, diff,
    impact, verify, trace, explain, run, share, export, and feedback history.
  - Confirmed `wspai` delegates to the canonical `workspai` CLI command surface.
  - Updated workspace E2E workflows to locate managed workspaces under
    `~/.workspai/workspaces` while retaining legacy RapidKit fallbacks.
  - Improved Workspace Run diagnostics so Python wrapper failures such as
    `No module named pytest` are classified as setup failures instead of
    `unknown`.

**Breaking changes:** None.

**Verification:**

- `corepack npm --workspace workspai run typecheck`
- `corepack npm --workspace workspai run lint`
- `corepack npm --workspace workspai run format:check`
- `corepack npm --workspace workspai run build`
- `corepack npm --workspace workspai run smoke:enterprise-package`
- `corepack npm --workspace wspai run smoke`
- `corepack npm --workspace workspai run test -- src/__tests__/index.test.ts src/__tests__/package-publish-contract.test.ts`
- `corepack npm --workspace workspai run test`
- `corepack npm --workspace workspai run test -- src/__tests__/doctor.test.ts`
- `corepack npm --workspace workspai run test -- src/__tests__/doctor-canary-matrix.test.ts`
- `corepack npm --workspace workspai run test -- src/__tests__/workspace-run.test.ts`

**Upgrade:**

```bash
npm install -g workspai@0.43.1
npx wspai --help
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/v0.43.1/packages/cli/releases/RELEASE_NOTES_v0.43.1.md)

---

## Previous Release: v0.43.0 (July 7, 2026)

### Workspai Monorepo and Short Alias Package

This release publishes Workspai from the new monorepo package layout and adds
the short `wspai` npm alias package for `npx wspai ...` workflows.

**What's New:**

- **Canonical Workspai CLI package**
  - `workspai` remains the primary npm package and command surface.
  - The CLI package now lives under `packages/cli` in the Workspai monorepo.

- **Short npm alias**
  - `wspai` is a tiny npm package that delegates to the matching `workspai`
    version.
  - Users can run either `npx workspai ...` or `npx wspai ...`.

- **Release safety**
  - Release scripts and the manual GitHub workflow now verify that `workspai`
    and `wspai` versions stay aligned before publishing.
  - The unavailable `wai` alias path was removed to avoid command-name
    ambiguity.

**Breaking changes:** None.

**Verification:**

- `corepack npm --workspace workspai test -- src/__tests__/package-publish-contract.test.ts`
- `corepack npm run smoke:alias-package`
- `node scripts/enterprise-package-smoke.mjs`
- `corepack npm publish --dry-run --access public --workspace wspai`

**Upgrade:**

```bash
npm install -g workspai@0.43.0
npx wspai --help
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.43.0.md)

---

## Previous Release: v0.42.0 (July 6, 2026)

### Optional Python Engine and Profile Compatibility

This minor release for Workspai CLI separates Workspace Intelligence from the workspace-local
Python engine. Teams can now create governed workspaces first, model/adopt/import
projects, and install the local Python engine only when a RapidKit
module-enabled kit actually needs it.

**What's New:**

- **Optional Python engine for Python-aware profiles**
  - `create workspace --skip-python-engine` keeps `python-only`, `polyglot`, and
    `enterprise` workspaces available for Workspace Intelligence without
    installing `rapidkit-core` immediately.
  - Skipped workspaces record explicit `python_core.status = skipped` metadata
    in workspace manifests, markers, and toolchain evidence.
  - Local launchers now explain the skip state and point users to npm-owned
    workspace commands until the Python engine is intentionally installed.

- **Python-free workspace integrity**
  - `minimal`, `java-only`, `node-only`, `go-only`, and `dotnet-only` workspaces
    no longer create root-level `pyproject.toml`, `poetry.toml`,
    `.python-version`, or `.venv` artifacts.
  - Empty skipped workspaces and arbitrary adopted/imported Python projects keep
    the Python engine skipped unless a RapidKit module-enabled kit is present.

- **Module-enabled kit gate**
  - RapidKit module commands are guaranteed only for RapidKit-owned
    module-enabled kits: `fastapi.standard`, `fastapi.ddd`, and
    `nestjs.standard`.
  - Adopted/imported projects can still be modeled, governed, verified, and
    surfaced in Workspace Intelligence even when module mutation is disabled.

- **Profile/runtime compatibility**
  - `create project`, `import`, `adopt`, and `bootstrap` compliance now share a
    consistent profile compatibility policy.
  - Default mode warns and recommends profile realignment; strict mode blocks
    mismatched runtime additions before registration.
  - Broader language/runtime signals such as Rust, C, and C++ are counted in the
    workspace runtime mix even when RapidKit does not own a native scaffold.

**Breaking changes:** None.

**Verification:**

- `npm exec -- vitest run src/__tests__/e2e.test.ts src/__tests__/create-internal.test.ts src/__tests__/workspace-python-engine-install-gate.test.ts`
- `npm run typecheck -- --pretty false`
- `npm run lint`
- `npm run build`
- `npm exec -- vitest run`

**Upgrade:**

```bash
npm install -g workspai@0.42.0
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.42.0.md)

---

## Previous Release: v0.41.5 (July 4, 2026)

### Workspace Creation Location and Governance Gate Fixes

This patch release tightens workspace creation, Doctor workspace discovery, and
Workspace Verify exit-code behavior for Workspai, CI, and CLI users.

**What's New:**

- **Workspace creation location integrity**
  - `create workspace` now respects an explicitly selected target parent
    (`Current directory`, `--here`, or `--output <parent-dir>`) when checking
    duplicate workspace names.
  - A workspace with the same name in the managed home no longer blocks creating
    another workspace in a different explicit parent directory.
  - Creating into an already-existing target path is still blocked.

- **Doctor empty workspace handling**
  - `doctor workspace` no longer treats an empty workspace shell as a project
    just because the workspace root contains toolchain files such as
    `pyproject.toml` or `poetry.toml`.
  - Empty workspace shells now report zero discovered projects and a workspace
    discovery warning instead of misleading project health.

- **Workspace Verify exit codes**
  - Default-mode `needs-attention` verification now reports a passing gate with
    exit code `0`.
  - Strict mode still fails non-ready verification as expected.

**Breaking changes:** None.

**Verification:**

- `npm exec -- vitest run src/__tests__/workspace-create-location.test.ts`
- `npm run typecheck -- --pretty false`
- `npm run build`

**Upgrade:**

```bash
npm install -g rapidkit@0.41.5
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.41.5.md)

---

## Previous Release: v0.41.4 (July 2, 2026)

### Cross-Artifact Studio Remediation Plan

This patch release adds a workspace-level repair contract for Workspai Studio and
agent consumers. Instead of scraping individual governance cards, npm can now emit
one ordered remediation plan across Bootstrap, Doctor, Analyze, Readiness, Pipeline,
Workspace Run, and Workspace Verify evidence.

**What's New:**

- **`workspace remediation-plan`**
  - New command: `rapidkit workspace remediation-plan [--json] [--write] [--ci] [--include-paths]`
  - Scans `.rapidkit/reports/` and builds a Studio-ready action list with risk,
    approval state, verify commands, and deterministic file operations where safe.
  - `--ci` produces stricter verify-oriented command plans where supported.

- **`artifact-remediation-plan.v1`**
  - New schema at `contracts/artifact-remediation-plan.v1.json`
  - Persists to `.rapidkit/reports/artifact-remediation-plan-last-run.json`
  - Bridges Doctor-specific plans with cross-card governance repair for dashboard
    and Studio handoff consumers.

- **Published contract surface**
  - Added to `runtime-command-surface.v1`, `extension-cli-compatibility.v1`,
    `agent-customization-pack.v1`, workspace model evidence refs, and agent-sync
    catalog entries.
  - Operational skills now direct agents to read the artifact remediation plan
    before per-card improvisation.

**Breaking changes:** None.

**Verification:**

- `npm run typecheck`
- `npm run validate:contracts`
- `npm test`
- `npm run smoke:enterprise-package`
- `npm run prepack`

**Upgrade:**

```bash
npm install -g rapidkit@0.41.4
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.41.4.md)

---

## Previous Release: v0.41.3 (July 2, 2026)

### Enterprise Doctor Evidence and Studio Remediation Contracts

This patch release hardens RapidKit's npm source-of-truth layer for Workspai
Studio, enterprise workspace governance, and agent-facing evidence. Doctor now
emits deeper multi-language, multi-framework project signals; repair planning is
structured as an ordered remediation contract; and Workspace Intelligence
artifacts carry fact-level freshness metadata so humans and agents know which
facts are durable, derived, evidence-backed, live, or verification-gated.

**What's New:**

- **Enterprise Doctor evidence**
  - `doctor workspace`, `doctor workspace --fix`, `doctor project`, and
    `doctor project --fix` now inspect broader project surfaces: dependency
    contracts, env/config baselines, tests, quality tooling, security tooling,
    container/deployment files, migrations, health probes, and runtime
    entrypoints.
  - Doctor output is more reliable across frontend, backend, and polyglot
    workspaces, with canary coverage for multi-stack scenarios.

- **Studio-ready remediation**
  - New `doctor-remediation-plan.v1` contract describes ordered safe and guarded
    repair steps, file hints, verification commands, rollback metadata, and
    repair capability state.
  - Doctor repair capabilities now favor the smallest safe edit first while
    keeping higher-risk steps review-gated for Workspai Studio.

- **Fact freshness**
  - New `fact-freshness.v1` contract extends freshness from artifact-level
    metadata down to the facts that agents actually reason over.
  - Workspace context, model, history, verify, and agent-sync outputs now expose
    the newer freshness and remediation evidence in structured form.

- **Enterprise CLI gates**
  - CLI routing and release gates are hardened around npm-vs-Python RapidKit
    command ownership, package smoke, manual release workflows, and Studio-safe
    repair command execution.

**Breaking changes:** None.

**Verification:**

- `npm run typecheck`
- `npm run validate:contracts`
- `npm test`
- `npm run smoke:enterprise-package`
- `npm run prepack`

**Upgrade:**

```bash
npm install -g rapidkit@0.41.3
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.41.3.md)

---

## Previous Release: v0.41.2 (June 28, 2026)

### Workspace Intelligence Contract and Publish Smoke Hardening

This patch release tightens the npm source-of-truth layer for Workspai,
enterprise CI, and agent-facing workspace operations. It expands the published
Workspace Intelligence command surface, adds structured incident handoff
metadata for Studio consumers, hardens package smoke against noisy npm output
and read-only npm caches, and clarifies RapidKit's category positioning in the
README.

**What's New:**

- **Workspace Intelligence command surface**
  - `runtime-command-surface.v1` now advertises `workspace why` and
    `workspace trace` as Workspace Intelligence subcommands alongside
    `workspace explain`.
  - Contract tests now assert `explain`, `why`, and `trace` stay published for
    IDE/CI capability detection.

- **Studio incident handoff**
  - `studio-blocker-handoff.v1` now includes an additive `incidentSummary`
    object for phase, primary action, verification requirement, and audit state.

- **Enterprise package smoke**
  - `enterprise-package-smoke` now uses an isolated writable npm cache instead
    of inheriting a possibly read-only parent `npm_config_cache`.
  - The smoke parser now tolerates npm lifecycle noise before `npm pack --json`
    output.

- **Workspace Intelligence docs and positioning**
  - README positioning now leads with **Open-Source Workspace Intelligence for
    Software Systems** and clarifies that RapidKit is not another AI coding
    assistant, agent framework, or context engine.
  - The mental model now makes Workspace Intelligence framework-agnostic:
    RapidKit can govern created, imported, and adopted projects across frontend,
    backend, and polyglot stacks.
  - Contract docs now list the newer Workspace Intelligence schemas and fix the
    `.rapidkit/AGENT-GROUNDING.md` artifact path.

- **Graph impact quality**
  - Workspace impact centrality handling no longer relies on non-null
    assertions when building transitive impact and hotspot summaries.

**Breaking changes:** None.

**Verification:**

- `npm run lint`
- `npm run typecheck`
- `npm run format:check`
- `npm run validate:docs`
- `npm run check:generated-contracts`
- `npm run check:shared-contracts`
- `npm test` (1573 passed, 8 skipped)
- `npm run smoke:enterprise-package`
- `npm run prepack`

**Upgrade:**

```bash
npm install -g rapidkit@0.41.2
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.41.2.md)

---

## Previous Release: v0.41.1 (June 28, 2026)

### Enterprise Package Smoke and Runner Hardening

This patch release hardens the npm CLI for enterprise extension hosts, CI, and
publish gates: package runners no longer depend on a perfect PATH, piped CLI
output is safe before process exit, workspace-root init uses the same npm-aware
preflight as project lifecycle commands, and npm package smoke now blocks
publishing on broken artifacts.

**What's New:**

- **Publish gates**
  - `prepack` now builds dist, prepares packaged embeddings, verifies CLI command
    ownership, and runs enterprise package smoke before `npm pack` / publish.
  - CI and manual release workflows run `smoke:enterprise-package`.

- **Package runner hardening**
  - npm/npx/pnpm/yarn subprocesses resolve through a command-safe invocation
    contract (`npm_execpath`, well-known npm CLI paths, or `corepack npm`).
  - Nested `npx --package` environment pins are stripped before child package
    runners execute.
  - `COREPACK_HOME` is made writable for package-runner subprocesses.

- **Pipe-safe CLI output**
  - Piped stdout/stderr is written synchronously for CLI entrypoint execution so
    `--version --json`, workspace policy, cache, and lifecycle command output are
    not lost on fast exits.

- **Workspace Intelligence graph**
  - `workspace-dependency-graph.v1` now carries richer operational profile,
    coverage, topology, and diagnostics data for Workspai enterprise graph
    surfaces.

- **Scaffold/runtime stability**
  - Frontend create commands and Node runtime package-manager detection use the
    same package-runner contract.
  - Workspace fleet init preflight accepts npm runners resolved outside PATH,
    matching project-level lifecycle execution.

**Breaking changes:** None.

**Verification:**

- `./node_modules/.bin/tsc --noEmit`
- `./node_modules/.bin/vitest run` (1573 passed, 8 skipped)
- `node scripts/enterprise-package-smoke.mjs`
- `node scripts/prepack-enterprise.mjs`

**Upgrade:**

```bash
npm install -g rapidkit@0.41.1
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.41.1.md)

---

## Previous Release: v0.41.0 (June 23, 2026)

### Phase 4 Workspace Intelligence Closure

This minor release completes the operational intelligence loop: human-readable
blocker narratives, agent feedback, MCP read bridge, operational skills, structured
doctor-fix evidence, and extended verify + fleet-run gates — all versioned for
Workspai, CI, and AI agents.

**What's New:**

- **Explain / Why / Trace**
  - `workspace explain`, `workspace why`, and `workspace trace --from <diff>` with
    `workspace-explain.v1` artifact.

- **MCP serve**
  - Read-mostly stdio JSON-RPC: `workspace mcp serve`.

- **Agent feedback & skills**
  - `workspace feedback record` → history ring buffer.
  - Operational skills via `workspace agent-sync --write` (no separate generator).

- **Doctor fix result**
  - Structured `fixResult` on `doctor workspace --fix --json`
    (`rapidkit-doctor-fix-result-v1`).

- **Verify & fleet extensions**
  - Verify init/start fleet evidence + optional doctor-fix step.
  - Resolution hints on blocking steps.
  - `workspace run` custom stages, `--reuse-passed`, stage dependencies.

- **Contracts**
  - Nine new/updated Phase 4 schemas; extension CLI compatibility matrix expanded.

**Breaking changes:** None.

**Upgrade:**

```bash
npm install -g rapidkit@0.41.0
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.41.0.md)

---

## Previous Release: v0.40.1 (June 23, 2026)

### Workspace Intelligence-First CLI Help

Reframes root CLI help around Workspace Intelligence positioning while preserving
the full command reference.

[Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.40.1.md)

---

## Previous Release: v0.40.0 (June 23, 2026)

### Agent Customization Pack (Enterprise Agent Output)

This minor release promotes RapidKit agent grounding from scattered files into a
versioned **Agent Customization Pack** that VS Code, Copilot, Cursor, Claude,
Codex, CI, and future MCP consumers can read consistently.

**What's New:**

- **Versioned pack contract**
  - `contracts/agent-customization-pack.v1.json` defines presets, targets,
    required reports, drift rules, and the standard answer contract.

- **Enterprise `workspace agent-sync`**
  - Writes `.rapidkit/reports/agent-customization-pack.json` with output
    inventory, capability matrix, and drift state.
  - `--preset minimal|enterprise`, `--target vscode|copilot,cursor,...`,
    `--dry-run --json`, `--strict --json`.

- **VS Code-native surfaces**
  - Copilot instructions, scoped instruction files, reusable prompts, portable
    skill pack, and specialized agents (`workspai-advisor`, `workspai-repair`,
    `workspai-release`, `workspai-project-onboarder`).

- **Optional hooks (experimental)**
  - `--experimental-hooks` generates advisory
    `.vscode/rapidkit-agent-hooks.json` (disabled by default).

- **MCP-ready design**
  - `.rapidkit/reports/rapidkit-mcp-design.json` plus skill resource
    `resources/mcp-tools.md` (read-mostly, approval-gated writes).

- **CI drift guard**
  - `npm run check:agent-customization-drift` fails when generated
    customization files are out of sync with git.

**Standard answer contract:** Scope → Evidence → Diagnosis → Fix Plan → Run →
Verify → Assumptions.

**Breaking changes:** None. Existing `agent-sync --write` remains
backward-compatible; new flags are opt-in except the pack report, which is
additive.

**Verification:**

- `npx vitest run src/__tests__/workspace-agent-sync.test.ts`
- `npx vitest run src/__tests__/contracts/`
- `npm run check:shared-contracts`

**Upgrade:**

```bash
npm install -g rapidkit@0.40.0
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.40.0.md)

---

## Previous Release: v0.39.0 (June 22, 2026)

### Graph-Aware Workspace Intelligence Engine

This minor release makes the workspace dependency graph a first-class,
deterministic part of the workspace model, and routes impact, verification,
freshness, risk, and a new watch/daemon mode through that single graph.

The engine is language- and framework-agnostic: it works the same for projects
created with a RapidKit kit or imported/adopted from an existing repository, and
across Python, Node, Go, Java, .NET, and observed runtimes such as PHP, Ruby,
and Rust.

**What's New:**

- **First-class dependency graph**
  - Added `contracts/workspace-intelligence/workspace-dependency-graph.v1.json`,
    embedded deterministically in `workspace-model.v1`.
  - Multi-source, provenance-tracked edge inference: `package-dep`
    (`package.json`, `pyproject.toml` path deps, `go.mod` replace), contract
    `dependsOn` and event publish/subscribe, `code-import` (JS/TS), and `manual`
    overrides.

- **Graph-aware impact and verify**
  - `workspace impact` reports a transitive blast radius (`distance`/`path`/`via`)
    plus centrality-weighted critical-path hotspots.
  - `workspace verify` gates the whole affected subgraph and surfaces graph
    integrity issues (cycles, dangling edges, orphans).

- **Graph command surface**
  - `workspace graph` with `emit`, `explain <project>`, `dot`, and `mermaid`.

- **Performance**
  - Model + graph cache keyed by a structural `inputsHash`
    (`workspace-model-cache.v1`).
  - `workspace model --incremental` for graph-aware incremental rebuilds.

- **Governance and freshness**
  - Transitive `fresh | stale | unknown` freshness verdict in `workspace verify`.
  - A definitive verify `gate` in `--json`; `--strict` also fails on
    `needs-attention` and `stale` freshness.
  - Structured `policyMode` + `policyViolations[]` in the verify output.

- **Watch / daemon mode**
  - `workspace watch` keeps the model + graph in memory and streams
    `workspace-watch-event.v1` change events via fast incremental rebuilds.

- **History**
  - Bounded health/impact history at
    `.rapidkit/reports/workspace-intelligence-history.json`.

**Language and framework coverage:**

- The Workspace Intelligence consumer layer (model, graph traversal, impact,
  verify, freshness, centrality, integrity, watch, history, gate, and policy) is
  language- and framework-agnostic for created, imported, and adopted projects.
- Automatic `code-import` edge inference is JS/TS-only and degrades gracefully;
  other runtimes derive inter-project edges from manifests, the workspace
  contract, and manual overrides.

**Breaking changes:** None. Schema additions are additive and the new
subcommands/flags are opt-in.

**Verification:**

- `npx vitest run` (full suite: 1517 passed, 11 skipped, 0 failures)
- `npx tsc --noEmit`
- `npm run check:shared-contracts`
- `npm run test:drift`

**Upgrade:**

```bash
npm install -g rapidkit@0.39.0
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.39.0.md)

---

## Previous Release: v0.38.0 (June 21, 2026)

### Create Planner Capability Contract and Agent-Ready Scaffold Guardrails

This minor release introduces the Create Planner capability contract: a shared
source of truth for deciding which stacks RapidKit can scaffold natively, which
external ecosystems should flow through create-then-adopt, and which projects
should enter Workspace Intelligence through adopt-only governance.

The goal is to prevent AI and IDE surfaces from guessing the wrong native stack
while keeping RapidKit open to polyglot, external, and existing-project
workflows.

**What's New:**

- **Create Planner capability lanes**
  - Added `native-create`, `external-create-adopt`, and `adopt-only` lanes.
  - Native create covers RapidKit-owned backend and frontend scaffold contracts.
  - External create-adopt is now modeled for planned ecosystems such as
    WordPress, Laravel, Symfony, and Rails.
  - Adopt-only covers runtimes such as PHP, Ruby, Rust, Elixir, Clojure, Scala,
    and Kotlin when RapidKit should govern rather than scaffold.

- **Generated contract artifact**
  - Added `contracts/create-planner-capabilities.v1.json`.
  - Added the create planner summary to
    `contracts/runtime-command-surface.v1.json`.
  - Extended generated contract checks and parity checks so CI, docs, VS Code,
    and AI surfaces consume the same planner contract.

- **CLI guardrails**
  - `rapidkit create project` now blocks unsupported native-create attempts
    before delegation to the underlying scaffolder.
  - WordPress, Laravel, generic PHP, and similar unsupported native-create
    requests are routed to explicit external/adopt guidance instead of falling
    through to the wrong RapidKit kit.

- **Workspace Intelligence propagation**
  - Workspace model and workspace context project summaries now include
    `createCapability`.
  - Agents and IDEs can inspect whether a project belongs to native create,
    planned external create-adopt, or adopt-only governance.

- **Documentation and release contract**
  - Added create planner documentation under `docs/`.
  - Updated the contract catalog and contract README with the new artifact.
  - Mirrored the contract for downstream VS Code and monorepo consumers.

**Verification:**

- `./node_modules/.bin/vitest run src/__tests__/create-planner-capabilities.test.ts src/__tests__/handle-create-flags.test.ts src/__tests__/contracts/generated-contracts.test.ts src/__tests__/contracts/npm-contracts-parity.test.ts src/__tests__/workspace-model.test.ts src/__tests__/workspace-context.test.ts`
- `./node_modules/.bin/tsc --noEmit`
- `./node_modules/.bin/prettier --check src/utils/create-planner-capabilities.ts src/contracts/create-planner-capabilities-contract.ts src/contracts/runtime-command-surface-contract.ts src/workspace-model.ts src/workspace-context.ts src/__tests__/create-planner-capabilities.test.ts src/__tests__/handle-create-flags.test.ts src/__tests__/contracts/generated-contracts.test.ts src/__tests__/contracts/npm-contracts-parity.test.ts src/__tests__/workspace-model.test.ts src/__tests__/workspace-context.test.ts docs/create-planner-capabilities.md docs/contracts/README.md docs/contracts/ARTIFACT_CATALOG.md`

**Upgrade:**

```bash
npm install -g rapidkit@0.38.0
```

[Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.38.0.md)

---

## Earlier Release: v0.37.1 (June 19, 2026)

### Workspace Intelligence Verification and npm README Hardening

This patch release tightens the Workspace Intelligence evidence gate and improves
the npm package presentation surface. It keeps the current feature set stable
while making `workspace verify`, agent context packs, and npm README assets more
reliable for enterprise workflows.

**What's Fixed and Improved:**

- 🧠 **Workspace verify evidence correctness**
  - Project-scoped verification now requires `workspace-run-last.json` evidence
    to match the affected project by name, relative path, or project path.
  - Evidence from another project no longer satisfies a required project gate.

- ⏱️ **Freshness-aware release gates**
  - `workspace verify` now treats evidence generated before the current impact
    report as stale and blocking.
  - Prevents old passing test/build reports from being reused for newer impact
    decisions.

- 🤖 **Agent and IDE alignment**
  - Workspace agent context packs now include `workspace verify --json` as a
    safe command so agents can evaluate the official evidence gate before
    release or apply recommendations.

- 📦 **npm README and package surface**
  - Replaced the npm README Mermaid diagram with a raw GitHub image URL for npm
    rendering compatibility.
  - Preserved the Mermaid source in internal docs for GitHub readers.
  - Published the full `docs/` folder in the npm package so README-linked docs
    and assets are included.
  - Updated npm package metadata to align with the Workspace Intelligence
    positioning.

- ✅ **Regression coverage**
  - Added tests for project-specific evidence matching, stale evidence blocking,
    agent safe commands, README image asset publishing, and README-linked docs
    packaging.
  - Hardened CLI process integration tests to avoid leaking Vitest environment
    variables into child CLI executions.

**Verification:**

- `node node_modules/vitest/vitest.mjs run src/__tests__/workspace-context.test.ts src/__tests__/workspace-verify.test.ts src/__tests__/workspace-intelligence.test.ts src/__tests__/workspace-intelligence-cli-chain.test.ts src/__tests__/contracts src/__tests__/package-publish-contract.test.ts`
- `node node_modules/typescript/bin/tsc --noEmit`
- `node node_modules/eslint/bin/eslint.js src --ext .ts`
- `node scripts/check-markdown-links.mjs`
- `node scripts/docs-drift-guard.mjs`
- `node node_modules/tsup/dist/cli-default.js`
- `node scripts/verify-package-cli.mjs`
- `node scripts/smoke-readme-commands.mjs`

**Upgrade:**

```bash
npm install -g rapidkit@0.37.1
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.37.1.md)

---

## Previous Release: v0.37.0 (June 17, 2026)

### CLI Observability, Governance, and Workspace Management

This release introduces comprehensive CLI observability infrastructure, governance artifacts, workspace agent synchronization, and enhanced UI components. It provides the foundation for enterprise-grade workspace management with structured logging, contract-based governance, and improved user interaction patterns.

**Major Additions:**

- 📊 **CLI Observability**
  - New observability module (`src/observability/`) for structured logging and progress tracking.
  - Standardized log event capture with `cli-log-event-contract`.
  - Progress indicators and runtime context tracking.
  - CLI log event schema contract (`contracts/cli-log-event.v1.json`).

- 🎨 **CLI UI Components**
  - New UI module (`src/cli-ui/`) with brand, theme, and interactive components.
  - Enhanced kit picker with improved choices and formatting.
  - Centralized messages and prompts for consistent UX.
  - Brand and version information management.

- 🏛️ **Workspace Governance & Registry**
  - Workspace registry summarization and project enumeration.
  - Governance report metadata extraction and tracking.
  - Managed agent identification and lifecycle markers.
  - New governance contracts:
    - `contracts/workspace-registry.v1.json`
    - `contracts/release-readiness.v1.json`
    - `contracts/analyze-last-run.v1.json`
    - `contracts/doctor-project-evidence.v1.json`
    - `contracts/doctor-workspace-evidence.v1.json`
    - `contracts/workspace-run-last.v1.json`

- 🤖 **Workspace Agent Sync**
  - `workspace-agent-sync` command for managed agent synchronization.
  - Workspace creation location resolver for intelligent placement.
  - Workspace onboarding utilities and workflows.
  - Enhanced workspace run evidence collection.

- 📚 **Documentation & Examples**
  - `docs/contracts/ARTIFACT_CATALOG.md` with complete artifact schemas.
  - `docs/examples/ci-agent-grounding.yml` for CI/CD integration.
  - Enhanced workflow and command reference documentation.

- ✅ **Test Coverage**
  - 10+ new test files covering observability, governance, contracts, and workspace features.
  - Comprehensive integration tests for registry and agent sync workflows.
  - Contract schema validation tests.

**Improvements:**

- Enhanced type safety across AI commands and workspace utilities.
- Improved structured logging throughout the CLI.
- Better governance signal integration in workspace intelligence.
- More intelligent workspace creation location selection.
- Consistent UI/UX with brand and theme management.

**Code Quality:**

- Zero TypeScript compilation errors.
- Full test suite passes with enhanced coverage.
- All quality checks pass (typecheck, lint, format, test, size-check).

**Upgrade:**

```bash
npm install -g rapidkit@0.37.0
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.37.0.md)

---

## Previous Release: v0.36.0 (June 16, 2026)

### Adoption, Frontend Scaffold, and Workspace Intelligence

This release adds in-place project adoption, official `create frontend` generators, and workspace intelligence commands (`model`, `context`, `snapshot`, `verify`, `diff`, `impact`) so teams can govern polyglot workspaces from the CLI alone.

**What's New:**

- 🔗 **`rapidkit adopt`**
  - Link existing local projects into a workspace without moving source files.
  - Adoption metadata at `.rapidkit/adopt.json` and `.rapidkit/adopt-readiness.json`.

- 🎨 **`rapidkit create frontend`**
  - Official generators for Next.js, Remix, Vite variants, Nuxt, Angular, Astro, and SvelteKit.
  - Non-interactive flags for extension and CI scaffold flows.

- 🧠 **Workspace intelligence**
  - `workspace model`, `context`, `snapshot`, `verify`, `diff`, and `impact` with JSON contracts.
  - Registry/contract sync includes adopted and imported external projects.

- 🩺 **Doctor and detection**
  - Frontend framework probes and richer project-scoped evidence.
  - Improved Node framework detection before generic fallbacks.

- 🏗️ **Enterprise / polyglot**
  - Expanded infra stack catalog, lifecycle probes, and runtime executor coverage.

**Upgrade:**

```bash
npm install -g rapidkit@0.35.0
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.35.0.md)

---

## Previous Release: v0.34.0 (June 14, 2026)

### CLI Governance Pipeline and Enterprise Release Gates

This minor release completes the npm-wrapper governance loop so teams can run bootstrap → sync → doctor → analyze → readiness → autopilot entirely from the CLI, without depending on the VS Code extension for verify evidence.

**What's New:**

- 🔗 **`rapidkit pipeline`**
  - One command runs sync, doctor, analyze, readiness, and autopilot audit.
  - Writes `.rapidkit/reports/pipeline-last-run.json` with stage verdicts and exit codes.
  - Flags: `--json`, `--strict`, `--skip-verify`, `--skip-analyze`, `--skip-autopilot`.

- 🩺 **Doctor CI gates**
  - `--strict`: exit `1` on errors or warnings.
  - `--ci`: exit `1` on errors, exit `2` on warnings.

- 🚦 **Readiness improvements**
  - New **analyze** gate reads `analyze-last-run.json`.
  - Verify gate falls back to CLI `workspace contract verify` when extension artifacts are absent.
  - `--skip-verify` for pipelines that verify elsewhere.

- 🚀 **Bootstrap and sync**
  - Post-success bootstrap auto-syncs registry + contract.
  - `--compliance-only` with `--json` for compliance-only CI (skips init).
  - `workspace sync --json` for machine-readable registry sync output.

- 🤖 **Autopilot**
  - Adds analyze stage between doctor and readiness.
  - Uses doctor `--ci` / `--strict` based on mode.

**Upgrade:**

```bash
npm install -g rapidkit@0.34.0
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.34.0.md)

---

## Previous Release: v0.33.2 (June 12, 2026)

### Windows Workspace Launcher and Core Resolver Hardening

This patch makes global, `npx`, and workspace-local command flows behave consistently when RapidKit Core is installed inside a workspace, via pipx/user-local locations, or behind a generated workspace launcher.

**What's Fixed:**

- 🪟 **Windows launcher shadowing**
  - Generated `rapidkit.cmd` launchers now forward to a non-local npm wrapper when the workspace virtualenv is missing.
  - Forwarded calls set `RAPIDKIT_LOCAL_LAUNCHER_BYPASS=1` so the npm wrapper cannot recurse back into the same local launcher.

- 🧭 **Workspace-local Core discovery**
  - The npm bridge now detects workspace Core installs from both default `.venv` paths and `.rapidkit-workspace` `metadata.python.venvPath`.
  - Workspace Python version metadata is honored from the marker when available.

- 🐍 **User-local / pipx fallback**
  - The bridge now scans deterministic user-local Core launcher paths even when pipx/Python script directories are not on `PATH`.
  - Generated launchers fall back to user-local Core executables after checking the npm wrapper path.

- ✅ **Regression coverage**
  - Added Windows launcher, POSIX launcher, user-local Core, workspace marker, and multi-OS resolver coverage.
  - The Windows bridge E2E workflow now runs the focused resolver regression suite before native smoke tests.

**Upgrade:**

```bash
npm install -g rapidkit@0.33.2
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.33.2.md)

---

## Previous Release: v0.33.1 (June 10, 2026)

### Core Bridge Forwarding Fix for Module Lifecycle and `--dry-run`

This patch fixes npm-to-core command routing so module maintenance and dry-run previews reach Python core reliably, while workspace create/import flows stay on the npm wrapper.

**What's Fixed:**

- 🔁 **Module lifecycle forwarding**
  - `rollback`, `uninstall`, `upgrade`, `diff`, and `checkpoint` now forward to core even when `--dry-run` is present.
  - Prevents silent no-op behavior from the Workspai dashboard and terminal maintenance flows.

- 🧭 **Workspace vs core boundary**
  - Bare workspace names like `my-workspace --dry-run` no longer mis-route to Python core.
  - `create workspace`, `create project`, and npm-owned generator flows remain on the wrapper.

- 🐍 **Python context delegation**
  - In-project delegation now covers `pip`, `poetry`, `venv`, `pipx`, and `python` engines — not `pip` alone.

**Upgrade:**

```bash
npm install -g rapidkit@0.33.1
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.33.1.md)

---

## Previous Release: v0.33.0 (June 10, 2026)

### Workspace Infra Sidecar, Module Layout Contract, and Foundation Ensure

This minor release adds contract-driven local dev infrastructure for polyglot workspaces, canonical module layout verification, and a foundation ensure command for workspace governance files.

**What's New:**

- 🐳 **Infra sidecar (`rapidkit infra`)**
  - `plan` discovers Postgres, Redis, Mailpit, MinIO, and related services from modules, `.env.example`, workspace contract env, and overrides.
  - `up|down|status` manage a generated stack at `.rapidkit/infra/docker-compose.yml` without touching the workspace's main compose file.
  - Emits `.rapidkit/reports/infra-plan.json` and connection env previews aligned with project defaults.

- 📐 **Module layout contract**
  - Added `contracts/module-layout.v1.json` and doctor workspace module-path audits.
  - `workspace contract verify --strict --module-paths` checks canonical `src/modules/free/` placement.

- 🧱 **Workspace foundation ensure**
  - `npx rapidkit workspace foundation ensure` reconciles workspace.json, policies, toolchain lock, and foundation artifacts.

- 🪺 **NestJS kit alignment**
  - NestJS standard templates now use the canonical module root and TS path mapping expected by Core modules.

**Upgrade:**

```bash
npm install -g rapidkit@0.33.0
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.33.0.md)

---

## Previous Release: v0.32.2 (June 8, 2026)

### Multi-OS Workspace Init and Deterministic Package Release Hardening

This patch closes first-use reliability gaps across Linux, macOS, and Windows. It improves Python bridge selection when the default interpreter is incomplete, keeps mixed-runtime workspace initialization moving when an optional runtime is missing, and makes package/release scripts deterministic without Unix-only shell assumptions.

**What's New:**

- 🧩 **Mixed-runtime workspace init reliability**
  - `workspace run init` now continues across remaining projects when an extended-runtime project, such as `.NET`, cannot initialize because its SDK is missing.
  - FastAPI and NestJS projects in the same workspace are no longer skipped just because another runtime needs setup.
  - Added regression coverage for mixed workspace initialization.

- 🐍 **Python bridge fallback hardening**
  - The bridge now tries explicit Python overrides, local core virtual environments, versioned Python commands, and platform defaults before failing.
  - If one Python command exists but cannot create a virtual environment, RapidKit falls through to the next valid interpreter.
  - Release scripts now probe real `venv` support before selecting Python.

- 📦 **Cross-platform release scripts**
  - Replaced Unix-only npm scripts with Node wrappers for drift guard, scenario matrix execution, and distribution size reporting.
  - `npm pack --json` now remains parseable when Husky is disabled.
  - `prepack` validates the committed embeddings artifact offline instead of depending on `npx` downloads during release.

- 🔷 **ASP.NET scaffold stability**
  - Generated ASP.NET projects now suppress missing XML documentation warnings while keeping other warnings as errors.
  - The generated `dev` launcher now uses stable `dotnet run` behavior across Linux, macOS, and Windows.

**Upgrade:**

```bash
npm install -g rapidkit@0.32.2
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.32.2.md)

---

## Previous Release: v0.32.1 (June 8, 2026)

### Runtime Command Surface Parity and Windows Go Launcher Hardening

This patch closes a product-surface drift gap between the npm CLI and companion tooling by adding a shared runtime command contract. It also hardens generated Go workspace launchers on Windows so users can run project lifecycle commands without requiring GNU Make.

**What's New:**

- 🧭 **Runtime command surface contract**
  - Added a shared contract for lifecycle commands, module mutation commands, global commands, scaffold kits, runtime tiers, and module marketplace boundaries.
  - Added regression coverage so command-surface drift is caught before release.
  - Extended parity sync tooling to verify both import stack parity and runtime command surface parity.

- 🪟 **Windows Go launcher hardening**
  - Generated Go/Fiber and Go/Gin `rapidkit.cmd` launchers now use native Go commands for dev, build, test, format, and docs flows.
  - Windows users no longer need GNU Make just to run generated Go workspace commands.
  - Added generator coverage to lock this behavior.

**Upgrade:**

```bash
npm install -g rapidkit@0.32.1
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.32.1.md)

---

## Previous Release: v0.32.0 (June 7, 2026)

### 🧪 Runtime Acceptance Matrix, Release Evidence, and Audit Hardening

This release strengthens RapidKit npm as the workspace-level verification surface. It adds local runtime acceptance evidence for workspace/project commands, makes release reports survive temporary workspace cleanup, and tightens the security workflow around npm audit findings.

**What's New:**

- 🧪 **Runtime acceptance matrix**
  - Added local acceptance coverage for workspace and project command flows across FastAPI, FastAPI DDD, NestJS, Go/Fiber, Go/Gin, Spring Boot, ASP.NET Core, and observed runtimes.
  - Keeps the expensive matrix out of GitHub Actions by default while preserving it as explicit local release evidence.
  - Documents the release rule for using the matrix before publishing multi-runtime CLI changes.

- 🧾 **Stable release evidence paths**
  - Runtime matrix reports now default to a stable system temp report directory.
  - Reports are no longer removed when the temporary generated workspace is cleaned up.
  - `--report <file>` still supports explicit repository or artifact evidence paths.

- 🔒 **Security and dependency hardening**
  - The security workflow now fails on moderate-or-higher `npm audit` findings.
  - Refreshed vulnerable transitive dependency locks, including the Vitest toolchain.
  - Verified the release with a clean audit and full local validation.

**Upgrade:**

```bash
npm install -g rapidkit@0.32.0
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.32.0.md)

---

## Previous Release: v0.31.0 (June 2, 2026)

### 🧭 Workspace Contract Registry, Portable Archives, and CLI Ownership Hardening

This release turns the npm CLI into a stronger workspace handoff and governance surface. It adds portable archive flows, a canonical workspace contract registry, and safer command ownership so npm-owned commands stay in the wrapper across global, npx, and Windows resolution scenarios.

**What's New:**

- 🗂️ **Portable workspace archive flow**
  - Added deterministic workspace archive export, inspect, verify, doctor, and hydrate support.
  - Archive hydration is path-contained and hardened against unsafe destination writes.
  - Archive metadata is aligned with Workspai extension import/export and remote import workflows.

- 🧩 **Workspace Contract Registry**
  - Added a contract-backed model for workspace services, ports, dependencies, events, and ownership metadata.
  - Added graph and verification utilities for inspecting topology before sharing, packaging, or release.
  - Contract validation now helps catch port conflicts and malformed service metadata earlier.

- 🪟 **CLI ownership and Windows/global install hardening**
  - npm-owned commands now remain in the npm wrapper instead of falling through to the Python Core bridge.
  - Added package resolution checks for install/publish confidence, including Windows `rapidkit.exe` collision scenarios.
  - Strengthened package publish contract coverage for CLI entrypoints and wrapper-owned commands.

**Upgrade:**

```bash
npm install -g rapidkit@0.31.0
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.31.0.md)

---

## Latest Release: v0.30.0 (May 30, 2026)

### 🔍 Workspace Analysis, AI Embeddings Packaging, and CI Evidence Readiness

This release introduces a new wrapper-owned `rapidkit analyze` command, improved AI embeddings packaging for npm release artifacts, and better CLI/docs alignment for enterprise automation.

**What's New:**

- 🚀 **Workspace analysis command**
  - Added `npx rapidkit analyze [--workspace <path>] [--json] [--strict] [--output <file>]` for workspace health findings and automated report generation.
  - Supports strict CI gating and structured JSON evidence writing to `.rapidkit/reports/`.

- 📦 **Embeddings packaging improvements**
  - Added `prepack` hook to regenerate `data/modules-embeddings.json` before `npm pack` / `npm publish`.
  - Added `npm run generate-embeddings` for real OpenAI module embedding generation and `npm run test:prepare-embeddings` for deterministic mock embeddings during local testing.

- 🧠 **AI command and docs alignment**
  - Updated CLI help, README docs, and command ownership matrix for the new `analyze` and AI embeddings workflows.

**Upgrade:**

```bash
npm install -g rapidkit@0.30.0
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.30.0.md)

---

## Latest Release: v0.29.1 (May 26, 2026)

### 🛡️ Backend Import Rollback and CLI Test Stability Patch

This patch hardens backend project import rollback behavior and stabilizes CLI integration tests that execute the generated distribution entrypoint.

**What's New:**

- 🧱 **Safer backend project import**
  - Failed local project copies and git imports now clean up partially prepared destination directories.
  - Workspace-boundary checks now use path-relative semantics for safer behavior across operating systems.

- 🧪 **Stable CLI integration test builds**
  - Added a shared locked `dist/index.js` build helper for process-level CLI tests.
  - Reduced parallel test rebuild races by centralizing distribution build setup.

- 🔒 **CI and CLI execution hardening**
  - Added a dedicated CI guard for backend import rollback coverage.
  - Direct CLI execution now detects generated and source entrypoints more reliably.
  - CLI subprocess output now uses blocking stdout/stderr to avoid lost output in short-lived command runs.
  - Refreshed vulnerable transitive dependency locks and cleared npm audit findings before publish.

**Upgrade:**

```bash
npm install -g rapidkit@0.29.1
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.29.1.md)

---

## Previous Release: v0.29.0 (May 26, 2026)

### 🧪 Workspace Snapshot Support and Docs Cleanup

This release adds workspace snapshot support and updates repository metadata/documentation references to the new `rapidkitlabs` organization.

**What's New:**

- 🗂️ **Workspace snapshot support**
  - Added snapshot commands for capturing, inspecting, listing, and restoring workspace state.
  - Supports both metadata-only and full snapshot modes, plus optional project inclusion.

- 🧾 **Snapshot commands:**
  - `npx rapidkit snapshot create <name> [--include-projects] [--reason <text>] [--json]`
  - `npx rapidkit snapshot list [--json]`
  - `npx rapidkit snapshot inspect <name> [--json]`
  - `npx rapidkit snapshot restore <name> [--dry-run] [--force] [--json]`

- 🧾 **Docs and release metadata cleanup**
  - Updated GitHub repository links and references from `getrapidkit` to `rapidkitlabs` across README and docs.
  - Synced release note references and docs links in package metadata.

- ✅ **Maintenance and stability**
  - Added regression coverage for workspace snapshot behavior.

**Upgrade:**

```bash
npm install -g rapidkit@0.29.0
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.29.0.md)

---

## Previous Release: v0.28.0 (May 22, 2026)

### 🤖 Autopilot Release Commander — Enterprise Orchestration and Stable Gate Verdicts

This release adds `autopilot release` as a top-level wrapper command to run a full, deterministic release readiness flow using existing stable command contracts.

**What's New:**

- 🤖 **New release commander flow**
  - Added command:
    - `npx rapidkit autopilot release --mode <audit|enforce|safe-fix> --json --output <path>`
  - Stages orchestrate `doctor workspace`, `readiness`, remediation planning/apply, and `workspace run test/build`.

- 🧱 **Enterprise fail-closed behavior**
  - Enforce mode blocks on warnings and failures with deterministic blocker reasons.
  - Execution-level command crashes are classified separately and return exit code `3`.

- 🔁 **Safe-fix post-apply revalidation**
  - In `safe-fix`, successful remediation apply now triggers post-apply `doctor` and `readiness` re-checks.
  - Final verdict reflects post-apply gate status, not pre-fix assumptions.

- 🧾 **Stable JSON contract and artifacts**
  - Report schema pinned to `autopilot-release-v1`.
  - Deterministic report writing via `--output`.
  - Additional stage artifacts for workspace test/build runs are emitted under `.rapidkit/reports/`.

- ✅ **Regression coverage expansion**
  - Added contract-level tests for enforce warning blockers.
  - Added execution crash -> exit code `3` mapping test.
  - Added safe-fix revalidation call-path test coverage.

**Upgrade:**

```bash
npm install -g rapidkit@0.28.0
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.28.0.md)

---

## Previous Release: v0.27.6 (May 19, 2026)

### 🛡️ v0.27.6 — Stabilization Hardening, Unified Config Security, and Doctor Remediation Plan/Apply (Patch)

This patch focuses on enterprise-grade stabilization and operational predictability. It unifies config handling for AI settings, introduces centralized timeout policy helpers, removes duplicated workspace discovery logic, and ships structured doctor remediation planning with non-interactive execution mode.

**What's New:**

- 🛠️ **Doctor remediation planning and non-interactive apply**
  - Added plan-only mode for safe previews:
    - `npx rapidkit doctor workspace --plan`
    - `npx rapidkit doctor project --plan`
  - Added non-interactive remediation apply mode:
    - `npx rapidkit doctor workspace --apply`
    - `npx rapidkit doctor project --apply`
  - Added conflict guard for invalid flag combinations (`--plan` with `--fix`/`--apply`).

- 🔐 **Unified config security hardening**
  - Unified AI/user config model usage under `.rapidkitrc.json`.
  - Added legacy compatibility fallback from older AI config path to avoid user disruption.
  - Hardened config file permissions for secret-bearing config writes on Unix-like systems.

- 🧭 **Shared workspace project discovery**
  - Introduced a common discovery utility reused by `workspace run` and `workspace share`.
  - Reduces behavior drift risk and keeps workspace scanning rules consistent.

- ⏱️ **Centralized timeout policy**
  - Added shared timeout helpers for probe/network/bridge command paths.
  - Replaced scattered literals with policy-driven defaults to improve operational consistency.

- ✅ **Reliability and test hardening**
  - Fixed doctor fix-flow compile regression around Go toolchain availability checks.
  - Added dedicated doctor tests for `--plan` and `--apply`.
  - Full test suite validated green before release metadata finalization.

**Upgrade:**

```bash
npm install -g rapidkit@0.27.6
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.27.6.md)

---

## Previous Release: v0.27.5 (May 15, 2026)

### ⚙️ v0.27.5 — Version-Aware Global Core Reuse, Optional Workspace .venv Advisory, and Workspace Run Progress Visibility (Patch)

This patch focuses on stabilization and operator clarity. It hardens global RapidKit Core reuse decisions with compatibility checks, refines doctor messaging for global-only installations, and adds live progress output for `workspace run init`.

**What's New:**

- ✅ **Version-aware global Core reuse**
  - Global `rapidkit-core` reuse is now guarded by compatibility checks against required constraints.
  - Missing/unsupported constraint states now provide actionable fallback warnings.

- 🩺 **Optional workspace `.venv` advisory in doctor**
  - If Core is available globally but not in workspace `.venv`, doctor remains `ok` and now shows optional guidance to run:
    - `npx rapidkit workspace run init`

- ⏳ **Live progress for `workspace run init`**
  - Non-JSON runs now show start banner, per-project start lines, and completion lines with percentage and duration.
  - Removes long silent periods during dependency/bootstrap operations.

- 🧪 **Regression coverage expansion**
  - Added doctor test coverage for global-only Core + optional workspace `.venv` advisory behavior.
  - Existing workspace-run and doctor suites remain green.

**Upgrade:**

```bash
npm install -g rapidkit@0.27.5
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.27.5.md)

---

## Previous Release: v0.27.4 (May 11, 2026)

### 🧭 v0.27.4 — Import Command, Shared Parity Contract Gate, Evidence Schema Hardening, and Strict Doctor Scope Boundaries (Patch)

This patch introduces workspace import flows in the npm wrapper, hardens shared npm/extension import-stack parity gates, strengthens doctor/readiness schema compatibility behavior, and enforces strict doctor scope boundaries for deterministic behavior.

**What's New:**

- 🧭 **Strict project scope behavior**
  - `doctor project` no longer falls back to workspace-root backend markers when run from non-project paths inside a workspace.
  - Project mode now requires a real project directory boundary and returns explicit guidance when scope is invalid.

- 🏗️ **Stricter workspace architecture validation**
  - `doctor workspace` now validates workspace-root structure more strictly before execution.
  - Marker-only paths that do not satisfy RapidKit workspace architecture are rejected.

- 🧪 **New regression guarantees**
  - Added tests to prevent project-mode misclassification against workspace root.
  - Added tests to prevent workspace-mode execution on invalid marker-only roots.

- 📥 **New workspace import command**
  - Added: `npx rapidkit import <path|git-url> [--workspace <path>] [--name <project-name>] [--git] [--json]`
  - Supports local-folder copy and git clone imports.
  - Adds rollback-safe behavior when post-import workspace sync fails.
  - Adds deterministic JSON output including workspace resolution and suggested shell navigation.

- 🔒 **Shared parity contract gate hardening**
  - Added strict schema pinning for shared parity snapshot (`backend-import-stack-parity-v1`).
  - Added bidirectional key-set checks for framework/runtime parity mapping.
  - Added resilient snapshot path resolution with optional override:
    - `RAPIDKIT_BACKEND_IMPORT_PARITY_SNAPSHOT`
  - Added CI gate to run `npm run test:parity-contract` in npm pipeline.

- 🧾 **Doctor evidence compatibility hardening**
  - Introduced explicit doctor evidence schema compatibility checks.
  - Unknown/incompatible schema versions are now treated as invalid evidence (safe fallback).
  - Legacy evidence without schema tags remains supported.

- 🧠 **Canonical backend metadata alignment**
  - Doctor JSON outputs now include canonical backend identity fields:
    - `frameworkKey`
    - `importStack`
  - Runtime/framework normalization was consolidated through shared backend contract utilities.

**Upgrade:**

```bash
npm install -g rapidkit@0.27.4
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.27.4.md)

---

## Previous Release: v0.27.3 (May 9, 2026)

### 🎯 v0.27.3 — Doctor Project Scope, Workspace Run Orchestration, and OSS Docs Cleanup (Patch)

This patch adds project-scoped doctor diagnostics, introduces enterprise-grade workspace stage orchestration in the npm wrapper, hardens workspace-root command semantics, and cleans OSS-facing docs from internal enterprise-path references.

**What's New:**

- 🔍 **New canonical `doctor project` scope**
  - Added `npx rapidkit doctor project` as first-class scope.
  - Supports nested-directory resolution to nearest parent project.
  - Supports JSON output and scoped `--fix` flows.

- 🧾 **Doctor contract + explainability metadata expanded**
  - JSON/evidence outputs now expose deterministic metadata for automation:
    - `contract`
    - `scoreBreakdown`
    - `summary.scopeProvenance`
    - `driftDelta`

- 🚀 **Workspace run orchestration implemented and covered**
  - Added workspace stage runner and registry contracts for polyglot fleets:
    - `workspace run <init|test|build|start>`
    - affected-only selection (`--affected`)
    - blast-radius expansion (`--blast-radius`)
    - parallel execution (`--parallel`, `--max-workers`)
    - machine output (`--json`)
    - gate control (`--strict`, `--no-gates`)

- 🧭 **Root init aliases unified**
  - At workspace root, these now follow one mirrored full-init flow:
    - `npx rapidkit init`
    - `npx rapidkit workspace init`
    - `npx rapidkit workspace run init`

- 📚 **OSS docs cleanup**
  - Removed internal enterprise-path links from OSS README/docs index.
  - Removed duplicate enterprise governance runbook file from `docs/` in npm package repo.

**Upgrade:**

```bash
npm install -g rapidkit@0.27.3
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.27.3.md)

---

## Previous Release: v0.27.2 (May 4, 2026)

### 🩺 v0.27.2 — Smart Doctor Classification, Advisory Alignment, and Readiness Docs (Patch)

This patch upgrades doctor intelligence for realistic multi-runtime analysis, improves advisory signal consistency, and aligns release-facing docs with current CLI command ownership.

**What's New:**

- 🧠 **Signal-based framework detection in `doctor workspace`**
  - Replaced static Node assumptions with manifest/signal classification.
  - Prevents frontend stacks (for example Next.js) from being misreported as backend stacks (for example NestJS).

- 📊 **AI-friendly doctor metadata in JSON output**
  - Added project profile fields in `doctor workspace --json`:
    - `runtimeFamily`
    - `projectKind`
    - `supportTier`
    - `frameworkConfidence`

- ⚖️ **Advisory-warning summary behavior aligned**
  - Environment/security advisory context is now surfaced consistently in doctor summaries without forcing unrelated auto-fix execution.

- 🧾 **Release docs synchronized with CLI ownership reality**
  - README now explicitly documents `rapidkit readiness` as a CLI-level command.
  - `doctor workspace --fix` behavior is clarified for advisory-only scenarios.

- 🧪 **Regression coverage extended for doctor classification**
  - Added/updated tests to lock in Next.js detection and prevent NestJS mislabel regressions.

**Upgrade:**

```bash
npm install -g rapidkit@0.27.2
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.27.2.md)

---

## Previous Release: v0.27.1 (May 3, 2026)

### 🤖 v0.27.1 — AI Install Flow, Contract Sync, and Coverage Policy Hardening (Patch)

This patch closed AI recommendation UX gaps, aligned module identity parsing to formal contracts, and broadened coverage accounting for critical CLI paths.

- ✅ AI recommend install execution flow (no placeholder dead-end)
- 🔒 `slug`-first module identity parsing for contract safety
- 🎯 Case-insensitive keyword normalization for recommendation quality
- 🧪 Coverage policy expansion for core CLI surfaces

**Upgrade:**

```bash
npm install -g rapidkit@0.27.1
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.27.1.md)

---

## Previous Release: v0.27.0 (April 27, 2026)

### 🧩 v0.27.0 — Workspace Share CLI Option Parsing Fix (Patch)

This patch fixes `workspace share` option parsing so exported bundles can reliably use explicit output and evidence flags.

**What's New:**

- ✅ **`workspace share --output` now parses correctly**
  - Fixed Commander action-handler binding to ensure command options are read from the proper command context.
  - Prevents `unknown option '--output'` style failures in real-world `npx` usage.

- 🧰 **Workspace share flags are now consistently honored**
  - `--output <file>` writes bundle to the requested path.
  - `--include-paths` includes absolute workspace/project paths when explicitly requested.
  - `--no-doctor` reliably excludes doctor evidence from the exported bundle.

- 🧪 **CLI help/contract alignment maintained**
  - Updated command/help coverage so the workspace share surface stays stable across wrapper entry paths.

**Upgrade:**

```bash
npm install -g rapidkit@0.27.0
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.27.0.md)

---

## Previous Release: v0.26.0 (April 24, 2026)

### ☕ v0.26.0 — Spring Boot Generator, Java Runtime Adapter, and Release Hardening (Minor)

This release adds first-class Java/Spring support to RapidKit, including a new Spring Boot generator, a dedicated Java runtime adapter, stronger Windows/workspace preflight behavior, and broader automated coverage across the CLI.

**What's New:**

- ☕ **New `springboot.standard` generator**
  - Generates Spring Boot projects with launcher scripts, Docker assets, CI workflow scaffolding, and production-oriented defaults.
  - Adds generated health/management configuration and Spring-oriented bootstrap assets.

- 🧰 **New Java runtime adapter**
  - Supports `init`, `dev`, `test`, `build`, `start`, prereq checks, and cache preparation.
  - Detects Maven vs Gradle projects and prefers checked-in wrappers when available.

- 🛡️ **Java/Spring hardening**
  - Validates installed Java against project `pom.xml` requirements, including nested Java projects inside workspace roots.
  - Repairs missing wrapper execute bits on Unix and falls back to `sh` when needed.
  - Hardens generated Spring CI so Windows wrapper bootstrap no longer relies on fragile ambient behavior.

- 🧪 **Coverage and validation expansion**
  - Full suite: `986 passed | 11 skipped`.
  - `src/runtime-adapters/java.ts` raised to `85.66%` statements / `86.73%` lines.
  - `src/utils/platform-capabilities.ts` is now fully covered at `100%` across all metrics.

- 📦 **Reliable bundle analysis for this CLI**
  - Replaced the browser-oriented `npm run analyze` flow with a native `dist/` analyzer for Node CLI artifacts.

**Upgrade:**

```bash
npm install -g rapidkit@0.26.0
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.26.0.md)

---

## v0.25.7 (April 19, 2026)

### 🐹 v0.25.7 — Go Generator Template Consolidation (Patch)

This patch refactors the Go kit scaffolding internals to remove duplicated template blocks across `gofiber.standard` and `gogin.standard`, while keeping generated project behavior unchanged.

**What's New:**

- ♻️ **Shared Go generator template module**
  - Added `src/generators/go-kit-common.ts` for common builder logic.
  - Moved shared template construction for `Makefile`, `rapidkit` (shell launcher), and `rapidkit.cmd` (Windows launcher).

- 🧱 **Cleaner Go kit generators**
  - `src/generators/gofiber-standard.ts` and `src/generators/gogin-standard.ts` now focus on kit-specific variables and call shared builders.
  - Reduced code duplication and lowered maintenance cost for future Go kit changes.

- 🔒 **Pinned bootstrap tooling versions**
  - Generated launchers and make targets now use pinned tool installs for reproducibility:
    - `github.com/air-verse/air@v1.52.3`
    - `github.com/swaggo/swag/cmd/swag@v1.16.3`

- 🧹 **Simpler generated `go.mod` files**
  - Removed oversized indirect dependency blocks from default templates and kept direct dependency declarations.

**Upgrade:**

```bash
npm install -g rapidkit@0.25.7
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.25.7.md)

---

## v0.25.6 (April 19, 2026)

### 🔒⚡ v0.25.6 — Security Patch, Lazy Imports & Coverage (Patch)

Addresses a security advisory in devDependencies, reduces the cold-start bundle size by 51% through lazy imports, fixes an incorrect `fs-extra` import, and expands unit test coverage for error branches in the workspace creation pipeline.

**What's New:**

- 🔒 **0 vulnerabilities** (was 10: 1 critical, 7 high, 2 moderate)
  Resolved via `npm audit fix` on transitive devDependencies (`basic-ftp`, `rollup`, `flatted`, `minimatch`, `picomatch`, `vite`, `serialize-javascript`, `yaml`, `brace-expansion`). No production API changes.

- ⚡ **`dist/index.js` 258 KB → 126 KB (-51%)** via lazy imports
  Five heavy modules (`create`, `demo-kit`, `gofiber-standard`, `gogin-standard`, `doctor`) are now loaded on first use. Lightweight commands like `--version` / `--help` no longer parse all creation/doctor code at startup.

- 🚀 **Startup time 366 ms → 317 ms**

- 🐛 **Fixed `import fsExtra from 'fs-extra'`** — corrected from `import * as fsExtra` to a proper default import, avoiding subtle method-resolution issues at runtime.

- 🧪 **7 new unit tests** covering previously uncovered branches in `registerWorkspaceAtPath` and `createDemoWorkspace` (git init fail/success, poetry venv fallback, pipx install path, install throw, registry import silent fail, demo workspace git fail).

**Upgrade:**

```bash
npm install -g rapidkit@0.25.6
```

---

## v0.25.5 (April 18, 2026)

### 🪟 v0.25.5 — Windows Doctor Shadow Detection (Patch)

Prevents a Windows-specific edge case where a workspace-local `rapidkit.cmd` launcher shadows the global CLI during `rapidkit doctor --workspace`, causing unexpected behaviour.

**What's New:**

- 🪟 **Windows doctor shadow detection**
  When running `doctor --workspace` (or `doctor --scope workspace`) on Windows, the CLI now checks for a local `rapidkit.cmd` / `rapidkit.exe` in the workspace tree.
  If found, it prints a clear yellow warning and routes the doctor workflow through the npm-wrapper path directly — bypassing the ambiguous binary resolution.

- 🧪 **Extended test coverage** for the new detection logic in `phase3-commands.test.ts`

**Upgrade:**

```bash
npm install -g rapidkit@0.25.5
```

---

## v0.25.4 (April 16, 2026)

### ⚡ v0.25.4 — Update Check Caching (Patch)

Eliminates the blocking `npm view rapidkit version` network call on every CLI invocation by caching the result to disk.

**What's New:**

- ⚡ **4-hour disk cache for update checks**
  - Result is stored in `~/.rapidkit/cache/update-check.json`.
  - Subsequent invocations within 4 hours skip the network call entirely.
  - Cache is version-keyed: automatically invalidated when the installed CLI version changes.

- 🔒 **Silent failure guarantee preserved**
  - Cache write failures never block the CLI (same as before).
  - Network errors still fail silently.

**Upgrade:**

```bash
npm install -g rapidkit@0.25.4
```

---

## v0.25.3 (March 22, 2026)

### 🩺 v0.25.3 — Doctor Workspace Caching, Evidence, and Safer Auto-Fix (Patch)

This patch upgrades `rapidkit doctor workspace` performance and reliability with project-scan caching, machine-readable evidence output, post-fix verification, and safer Go auto-fix behavior when the Go toolchain is missing.

**What's New:**

- ⚡ **Workspace doctor caching + faster repeat checks**
  - Reuses cached workspace project scans when signatures are unchanged.
  - Emits cache metadata in JSON output for traceability.

- 🧾 **Evidence output for each doctor run**
  - Writes and refreshes run evidence at `.rapidkit/reports/doctor-last-run.json`.
  - Includes health summary, system checks, project findings, and cache context.

- 🧠 **Safer and clearer `doctor workspace --fix` flow**
  - URL-based fixes are recorded as manual guidance (not executed as shell commands).
  - `go mod tidy` fixes are skipped when Go is unavailable, with explicit install-and-rerun hints.
  - Post-fix verification runs automatically and refreshes evidence.

- 📚 **Doctor UX and docs alignment**
  - Clarified `doctor` (system check) vs `doctor workspace` (full workspace health) across CLI messaging and README.

**Upgrade:**

```bash
npm install -g rapidkit@0.25.3
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.25.3.md)

---

## Previous Release: v0.25.2 (February 27, 2026)

### 🧠 v0.25.2 — Smart Init Orchestration, Clearer Go UX, and Delegation Boundary Hardening (Patch)

This patch makes `rapidkit init` significantly more resilient across Python/Node/Go projects by enforcing wrapper-owned orchestration with runtime-aware fallbacks, then closes delegation edge-cases that caused noisy/misleading Go command failures.

**What's New:**

- 🧭 **Explicit command ownership matrix for wrapper vs core**
  - `init` is now an explicitly wrapper-orchestrated project command to keep policy + fallback behavior consistent.
  - Added contract doc: `docs/contracts/COMMAND_OWNERSHIP_MATRIX.md`.

- 🚀 **Smart multi-runtime `init` behavior**
  - Runtime inference improved via project metadata + file heuristics (`go.mod`, `package.json`, `pyproject.toml`, `requirements.txt`).
  - Python init now enforces project-local `.venv` usage and has pip-based fallback install paths.
  - Node init now attempts package-manager fallbacks when primary install path fails.

- 🛡️ **Delegation boundary hardening**
  - Go/Node lifecycle commands (`dev/start/build/test`) remain on wrapper/runtime adapter path where needed.
  - Prevents misrouting of flags (e.g., `dev --port`) into unintended local-launcher/Makefile paths.

- 🗣️ **Go missing-toolchain UX fix**
  - `rapidkit init` and lifecycle commands now emit clear actionable error messages when Go is missing, instead of silent/noisy failure patterns.

**Upgrade:**

```bash
npm install -g rapidkit@0.25.2
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.25.2.md)

---

## Previous Release: v0.25.1 (February 27, 2026)

### 🛠️ v0.25.1 — Poetry Fallback Stabilization, Multi-Platform Doctor Hardening, and Windows Workspace Launcher Coverage (Patch)

This patch release finalizes the new Poetry-missing fallback behavior, hardens cross-platform doctor/tool detection, and closes the remaining legacy Windows workspace launcher gap.

**What's New:**

- 🐍 **Poetry fallback stabilization in create flow**
  - If `installMethod=poetry` is selected but Poetry is unavailable, workspace creation now reliably auto-falls back to `venv` without blocking install prompts.
  - Behavior is applied consistently across interactive create and registration paths.

- 🌍 **Cross-platform detection hardening**
  - `doctor` now checks `python -m poetry` and `python -m pipx` across Python candidates when binaries are missing.
  - Tool path probing now relies on centralized platform-capability helpers rather than fragmented ad-hoc path assumptions.

- 🪟 **Legacy workspace launcher parity on Windows**
  - Workspace creation now emits both `rapidkit` and `rapidkit.cmd` wrappers so local workspace commands have native Windows entry points.

- 🧪 **Test contract alignment**
  - Updated create-internal Poetry tests to match intentional fallback semantics while preserving pipx behavior guarantees.
  - Full test suite remains green after alignment.

**Upgrade:**

```bash
npm install -g rapidkit@0.25.1
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.25.1.md)

---

## Latest Release: v0.25.0 (February 26, 2026)

### 🧭 v0.25.0 — Help Surface Unification, Workspace Policy/List Contract Completion, and Reliability Hardening (Minor)

This minor release unifies the root help UX across entry modes, completes workspace command contract coverage (`workspace list`, policy set/show) across docs/tests/help text, and hardens runtime/workspace reliability for production workflows.

**What's New:**

- 🧱 **Workspace command contract completion**
  - Standardized/expanded workspace command references (including `workspace list`) across:
    - root help output
    - README/docs command examples
    - docs drift guard expectations
    - CLI integration and contract test suites

- 🧪 **Phase-3 contract and process coverage expansion**
  - Extended process-level integration coverage for workspace policy operations and list flows.
  - Strengthened command contract tests for lifecycle/policy behavior and help consistency.
  - Added deterministic dist-refresh handling in CLI entry tests when build artifacts are missing/stale.

- ⚙️ **Runtime/workspace hardening updates**
  - Improved bridge/runtime execution reliability and adapter-path handling in wrapper-core integration.
  - Hardened workspace registry behavior (normalization/dedupe/pruning paths) and reduced noisy debug output.
  - Updated create/doctor/runtime flows to better align with workspace-first operations.

- 📚 **Governance and docs alignment**
  - Professionalized governance and setup docs to match current command contracts and release expectations.
  - CI/docs workflow alignment updates in:
    - `.github/workflows/ci.yml`
    - `.github/workflows/e2e-smoke.yml`

**Upgrade:**

```bash
npm install -g rapidkit@0.25.0
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.25.0.md)

---

## Latest Release: v0.24.2 (February 25, 2026)

### 🧱 v0.24.2 — Workspace Docs Governance, Runtime Warm-Setup Coverage, and CI Ownership Hardening (Patch)

This patch finalizes workspace-based architecture documentation and adds automated docs governance checks to keep command contracts, workflow ownership, and examples publish-safe for open-source release.

**What's New:**

- 📚 **Workspace architecture docs refresh**
  - Updated maintainer/user docs for canonical workspace lifecycle:
    - `docs/SETUP.md`
    - `docs/doctor-command.md`
    - `docs/README.md`
    - `docs/OPEN_SOURCE_USER_SCENARIOS.md`
  - Canonical doctor usage standardized to `rapidkit doctor workspace`.

- ✅ **Automated docs governance gates**
  - Added local markdown link validation:
    - `scripts/check-markdown-links.mjs`
  - Added docs drift guard for command/workflow contract presence in README:
    - `scripts/docs-drift-guard.mjs`
  - Added README command smoke script against built CLI:
    - `scripts/smoke-readme-commands.mjs`
  - Wired docs checks into npm scripts and CI Linux lane:
    - `package.json` (`check:markdown-links`, `check:docs-drift`, `smoke:readme`, `validate:docs`)
    - `.github/workflows/ci.yml`

- 🧪 **Workspace E2E ownership and focus clarity**
  - Expanded lifecycle/chaos coverage in:
    - `.github/workflows/workspace-e2e-matrix.yml`
  - Narrowed bridge-only regression smoke scope to avoid overlap:
    - `.github/workflows/e2e-smoke.yml`

- ⚙️ **Runtime/setup contract alignment**
  - Added setup cache warm hooks for Node/Go adapters and setup-time warm dependency behavior.
  - Standardized setup help/usage surface and docs with `--warm-deps`.
  - Normalized legacy doctor hints to canonical workspace command wording.

**Upgrade:**

```bash
npm install -g rapidkit@0.24.2
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.24.2.md)

---

## Latest Release: v0.24.1 (February 25, 2026)

### 🧩 v0.24.1 — Setup Contract Fixes, Cross-OS CI Stability, and Workspace Flow Alignment (Patch)

This patch release resolves setup/runtime contract regressions, hardens cross-OS matrix reliability, and aligns create/setup behavior with local E2E expectations.

**What's New:**

- ✅ **Setup command contract consistency**
  - `rapidkit setup <runtime>` now runs without requiring `RAPIDKIT_ENABLE_RUNTIME_ADAPTERS=1`.
  - Restores expected S-03 workspace E2E behavior for setup flows.

- 🪟🍎 **CI matrix reliability for optional Rollup binaries**
  - Added macOS arm64 optional Rollup install workaround in matrix workflow:
    - `.github/workflows/workspace-e2e-matrix.yml`
  - Complements existing Windows optional dependency workaround to prevent matrix install failures.

- 🧭 **Create/setup behavior alignment**
  - `create` prompt defaults now respect configured values (`pythonVersion`, `defaultInstallMethod`) in profile-first flows.
  - Python runtime adapter prereq check now gracefully falls back to legacy `doctor` when needed.

- 🧪 **Test and workspace hygiene updates**
  - Updated command/runtime/create tests for the current setup and profile behavior.
  - Added `.rapidkit/` to git ignore for local generated artifacts.

**Upgrade:**

```bash
npm install -g rapidkit@0.24.1
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.24.1.md)

---

## Latest Release: v0.24.0 (February 25, 2026)

### 🧭 v0.24.0 — Windows Bridge E2E, Mirror Lifecycle Hardening, and Runtime Adapter Stability (Minor)

This minor release improves cross-OS confidence (especially Windows), introduces a production-ready mirror lifecycle foundation, and hardens runtime adapter behavior for workspace bootstrap and project operations.

**What's New:**

- 🪟 **Windows-native CI validation**
  - Added dedicated Windows bridge workflow to validate real bridge + workspace lifecycle in native PowerShell:
    - `.github/workflows/windows-bridge-e2e.yml`
  - Added/updated workspace matrix coverage file:
    - `.github/workflows/workspace-e2e-matrix.yml`

- 🪞 **Mirror lifecycle foundation + governance docs**
  - Added mirror lifecycle engine:
    - `src/utils/mirror.ts`
  - Added enterprise/open-source operational docs and templates:
    - `docs/ENTERPRISE_GOVERNANCE_RUNBOOK.md`
    - `docs/OPEN_SOURCE_USER_SCENARIOS.md`
    - `docs/mirror-config.enterprise.example.json`
    - `docs/governance-policy.enterprise.example.json`
    - `docs/policies.workspace.example.yml`
  - Added docs example validator:
    - `scripts/validate-doc-examples.mjs`

- 🧪 **Expanded reliability test surface**
  - Added focused mirror and scenario tests:
    - `src/__tests__/mirror-lifecycle.unit.test.ts`
    - `src/__tests__/mirror-evidence-export.integration.test.ts`
    - `src/__tests__/mirror-sigstore-branches.test.ts`
    - `src/__tests__/user-level-scenarios.integration.test.ts`

- ⚙️ **Runtime adapter and bridge hardening**
  - Improved adapter environment/caching behavior for Python, Node, and Go runtimes.
  - Stabilized Python bridge execution environment handling in runtime adapter integration path.

- 📚 **UX/docs alignment and cleanup**
  - Continued alignment between CLI help, README, and command behavior.
  - Removed obsolete phase-specific docs from active documentation set.

**Upgrade:**

```bash
npm install -g rapidkit@0.24.0
```

[📖 Full Release Notes](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.24.0.md)

---

## Previous Releases

| Version                                                                                                    | Date         | Highlights                                                                                        |
| ---------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------- |
| [v0.81.0](https://github.com/chistiq/workspai/blob/v0.81.0/packages/cli/releases/RELEASE_NOTES_v0.81.0.md) | Nov 13, 2026 | Task-scoped context, byte-budgeted Graph views, manifest-derived lifecycle guidance               |
| [v0.79.1](https://github.com/chistiq/workspai/blob/v0.79.1/packages/cli/releases/RELEASE_NOTES_v0.79.1.md) | Oct 4, 2026  | Guided setup back navigation, simpler onboarding, and dependency security                         |
| [v0.25.3](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.25.3.md)    | Mar 22, 2026 | Doctor workspace caching/evidence, safer go fix gating, post-fix verification                     |
| [v0.25.2](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.25.2.md)    | Feb 27, 2026 | Smart init orchestration, wrapper/core ownership matrix, Go UX + delegation hardening             |
| [v0.25.1](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.25.1.md)    | Feb 27, 2026 | Poetry fallback stabilization, cross-platform doctor hardening, Windows workspace launcher parity |
| [v0.25.0](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.25.0.md)    | Feb 26, 2026 | Help surface unification, workspace policy/list contract completion, reliability hardening        |
| [v0.24.2](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.24.2.md)    | Feb 25, 2026 | Workspace docs governance, docs drift/link/smoke gates, CI ownership hardening                    |
| [v0.24.1](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.24.1.md)    | Feb 25, 2026 | Setup contract fixes, cross-OS matrix reliability, workspace flow alignment                       |
| [v0.24.0](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.24.0.md)    | Feb 25, 2026 | Windows-native bridge E2E, mirror lifecycle hardening, runtime adapter stability                  |
| [v0.23.1](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.23.1.md)    | Feb 22, 2026 | Audit stabilization, minimatch override, Windows CI path fix                                      |
| [v0.23.0](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.23.0.md)    | Feb 22, 2026 | Workspace architecture phases 1→4, runtime/command contracts, npm global install hotfix           |
| [v0.22.0](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.22.0.md)    | Feb 21, 2026 | Go/Fiber + Go/Gin kits, Go command parity, Swagger DX hardening                                   |
| [v0.21.2](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.21.2.md)    | Feb 20, 2026 | Release flow modernization, npm-only policy, security/doc alignment                               |
| [v0.21.1](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.21.1.md)    | Feb 18, 2026 | Context-aware init, create workspace mode, doctor workspace scan fix                              |
| [v0.20.0](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.20.0.md)    | Feb 14, 2026 | FastAPI DDD Kit, Domain-Driven Design template, offline support                                   |
| [v0.19.1](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.19.1.md)    | Feb 12, 2026 | Dependency refresh, lockfile sync, Python template compatibility                                  |
| [v0.19.0](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.19.0.md)    | Feb 10, 2026 | AI module recommender, semantic search, config commands                                           |
| [v0.18.1](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.18.1.md)    | Feb 9, 2026  | Windows CI path normalization fix                                                                 |
| [v0.18.0](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.18.0.md)    | Feb 9, 2026  | Contract sync, modules catalog API, Python bridge reliability                                     |
| [v0.17.0](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.17.0.md)    | Feb 6, 2026  | Enhanced doctor command, workspace health monitoring, auto-fix                                    |
| [v0.16.5](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.16.5.md)    | Feb 5, 2026  | Configuration file support, doctor command, diagnostics                                           |
| [v0.16.4](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.16.4.md)    | Feb 2, 2026  | Documentation quality, test stability, code polish                                                |
| [v0.16.3](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.16.3.md)    | Feb 1, 2026  | Template fixes, Python Core 0.2.2 compatibility, test updates                                     |
| [v0.16.0](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.16.0.md)    | Feb 1, 2026  | Workspace registry, unified signatures, cross-tool integration                                    |
| [v0.15.1](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.15.1.md)    | Jan 31, 2026 | Bridge stability, command fallback, improved test coverage                                        |
| [v0.15.0](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.15.0.md)    | Jan 30, 2026 | Core integration, workspace UX, Scenario C fix, tests & CI                                        |
| [v0.14.2](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.14.2.md)    | Jan 23, 2026 | Documentation & cleanup                                                                           |
| [v0.14.1](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.14.1.md)    | Dec 31, 2025 | Poetry virtualenv detection fix                                                                   |
| [v0.14.0](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.14.0.md)    | Dec 31, 2025 | Major dependency updates                                                                          |
| [v0.13.1](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.13.1.md)    | Dec 25, 2025 | Type safety & test coverage                                                                       |
| [v0.13.0](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.13.0.md)    | Dec 22, 2025 | NestJS test coverage boost                                                                        |
| [v0.12.9](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.12.9.md)    | Dec 22, 2025 | Unified npx commands                                                                              |
| [v0.12.8](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.12.8.md)    | Dec 13, 2025 | Windows spawn fix                                                                                 |
| [v0.12.7](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.12.7.md)    | Dec 13, 2025 | Windows support                                                                                   |
| [v0.12.6](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.12.6.md)    | Dec 12, 2025 | Quality & security infrastructure                                                                 |
| [v0.12.5](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.12.5.md)    | Dec 6, 2025  | CI/CD cross-platform fixes                                                                        |
| [v0.12.4](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.12.4.md)    | Dec 6, 2025  | Shell activation UX                                                                               |
| [v0.12.3](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.12.3.md)    | Dec 4, 2025  | Smart CLI delegation                                                                              |
| [v0.12.2](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.12.2.md)    | Dec 4, 2025  | Auto-activate in init command                                                                     |
| [v0.12.1](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.12.1.md)    | Dec 3, 2025  | NestJS port fix                                                                                   |
| [v0.12.0](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.12.0.md)    | Dec 3, 2025  | NestJS support                                                                                    |
| [v0.11.3](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.11.3.md)    | Dec 3, 2025  | Bug fixes                                                                                         |
| [v0.11.2](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.11.2.md)    | Dec 3, 2025  | Improvements                                                                                      |
| [v0.11.1](https://github.com/chistiq/workspai/blob/main/packages/cli/releases/RELEASE_NOTES_v0.11.1.md)    | Nov 28, 2025 | Features                                                                                          |
| [v0.11.0](CHANGELOG.md#0110---2025-11-14)                                                                  | Nov 14, 2025 | Major release                                                                                     |

For complete changelog, see [CHANGELOG.md](CHANGELOG.md).
