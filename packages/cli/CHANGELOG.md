# Changelog

All notable changes to Workspai CLI will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.86.3] - 2026-12-29

[Release notes](./releases/RELEASE_NOTES_v0.86.3.md) · [Changes since 0.86.2](https://github.com/chistiq/workspai/compare/v0.86.2...v0.86.3)

### Fixed

- Resolve linked projects in MCP through the local workspace registration.
  Reject stale, duplicate or conflicting project identities.
- Check physical project boundaries when preparing task context and before
  reusing a handoff. Require a new handoff when a working directory is redirected.
- Fit capability packets to their actual serialized size. Preserve selection
  and retry guidance at small byte limits and keep stdin requests off retry argv.
- Ignore Python `__pycache__` directories in Graph inputs while retaining changes
  to source and test files.
- Recognize independent Python layouts and dependency-free manifests in Doctor.
  Distinguish an unnecessary install from an observed one in Node and Python.

### Documentation

- Clarify task input validation, adapter support, Graph refresh and the
  responsibilities of hosts that enforce project-scoped tool use.

## [0.86.2] - 2026-12-24

### Fixed

- Stabilize capability packet `budget.usedBytes` at the final UTF-8 serialized
  size, including the newline, before integrity sealing. Reject packet budgets
  based on the exact final size rather than the one-pass estimate.

### Documentation

- Define the exact byte-accounting guarantee for `agent-capability-packet.v1`
  without changing its schema version or wire shape.
- Document that live model features, provider quota, and editor tool aggregation
  are host observations, not CLI-owned capability declarations.

## [0.86.1] - 2026-12-23

### Changed

- Document `agent context` as a JSON-only command and publish its complete task,
  project, host, view, limit, and refresh option surface in the runtime contract.
- Keep `project commands --help` and `-h` routed to the registered command help
  instead of the capability-report handler.

### Fixed

- Align the CLI runtime contract and command reference with the JSON packet
  emitted by `agent context`.

## [0.86.0] - 2026-12-18

### Added

- Add a versioned, model-neutral capability catalog for CLI MCP tools, scoped
  task-route actions, and adapter-contributed host capabilities.
- Add `agent context --view capabilities` to join a canonical task route with
  only its relevant descriptors, preserving the existing task-route contract
  and hash.
- Add read-only MCP capability discovery with query, owner, scope, and effect
  filters, bounded pagination, and opt-in input/output schemas.
- Add MCP invocation receipts with capability revision, declared scope and
  effect, observed server outcome, result digest, and explicit verification
  boundaries.

### Changed

- Include route-specific capability descriptors and a separate capability
  hash in prepared agent handoffs without changing the existing route hash.
- Generate and synchronize the capability schemas with the shared CLI and
  extension contract sources.

### Security

- Validate MCP inputs against each published capability schema and keep
  host-owned availability, authorization, model compliance, and task completion
  unobserved unless an adapter supplies attributable evidence.
- Keep prompts, secrets, source payloads, and unrestricted argument values out
  of invocation receipts; treat hashes as integrity identifiers, not signatures.

### Fixed

- Make conditional host and capability observation schemas compile under AJV
  strict mode by declaring provenance fields in each conditional schema.
- Preserve artifact-path boundary errors for traversal and absolute paths while
  rejecting an empty required path through the MCP input contract.

## [0.85.0] - 2026-12-18

### Added

- Add opt-in native prompt-routing and pre-tool gates for Codex, Claude Code,
  and Gemini CLI. Report hook configuration separately from host activation and
  model compliance; those remain unobserved without host evidence.
- Add bounded UTF-8 stdin transport for agent task context so multilingual
  prompts do not need to be interpolated into shell arguments.
- Add task acceptance goals with 1–16 explicit, language-independent
  requirements. Resolve verification only through declared project checks;
  criteria cannot provide arbitrary commands or arguments.
- Record per-criterion check receipts with project/check ownership, execution
  result, and scoped source fingerprints. Reuse evidence only while the
  criterion, check declaration, and verified source inputs remain current.
- Support one-criterion verification and re-evaluate the freshness of the
  remaining receipts. Keep prose-only observations unverified until an
  automated project check supplies evidence.

### Security

- Bound criteria input size and count, validate UTF-8 JSON and stable criterion
  IDs, and constrain criteria files and referenced project paths to their
  selected workspace and project scopes.
- Fail closed in the covered native pre-tool gate when no current canonical
  session route is available; preserve the host's unrelated hook configuration.

### Fixed

- Detect Python frameworks from declared dependencies instead of substring
  matches across manifest text, avoiding false framework claims from comments.

## [0.84.0] - 2026-12-07

### Security

- Update the transitive `cross-spawn` dependency to `7.1.2` to address
  CVE-2026-137199.

### Added

- Add `agent handoff` for opt-in delivery of a scoped task route through
  Codex, Claude Code, Gemini CLI and Copilot events, plus a native-neutral JSON
  response for programmatic host adapters. Handoff receipts identify prepared
  context and leave actual host delivery and execution unobserved.
- Resolve requested package scripts, Make targets, and checks declared in
  `workspai.checks.json` from the owning package. Report unresolved checks and
  unsupported manifests with scoped recovery guidance.
- Add opt-in incremental Graph refresh for a task whose validated snapshot is
  stale only within its selected project, then verify the resulting snapshot.
  Eligible routes include a structured retry that retains the original scope.

### Changed

- Keep verified local file and symbol discovery available when a different
  workspace member changes. Omit relationship claims and evidence expansion
  from this limited route.
- Prefer focused Python checks and verified native test launchers for
  selected test files. Report hint validation errors together and publish
  the workspace reports index after its refreshed evidence.
- Surface a verified workspace's Python interpreter as a test fallback when
  no project or unit environment exists, including for projects linked to the
  managed default workspace. Keep test arguments and cwd project-scoped.
- Route workspace-root agent entry to the selected member before source
  discovery. Native handoff can offer up to six verified local member paths
  for selection. Task context and generic handoff accept optional, language
  independent search terms, declared checks and browser intent. Routes surface
  supported previews as conditional capabilities when intent is unspecified.
- Document `workspace sync` for existing workspaces. Apply project grounding
  in the first sync pass and report skipped projects and failed stages with
  distinct exit codes.
- Align Bun runner ownership in project discovery, Doctor, and lifecycle
  planning, including declared workspace members. Include package framework
  evidence and package-manager identity in scoped task routes.
- Update the source-ready OpenRouter gateway pins to TypeScript `1.5.172`
  and Python `1.3.239`.
- Admit five Agent Framework SDK and support-package updates across four
  adapters. Record the manifest and platform implementation digests for all
  six adapters from [matrix run 96](https://github.com/chistiq/workspai/actions/runs/47209693143).
- Route agents to scoped manifest-backed validation when a project has no
  primary test stage. Include applicable UI observation and declared preview
  candidates with host availability left unobserved.
- Resolve known source paths against their verified ancestor manifests, including
  deep package boundaries, and carry bounded Graph recovery into task routes.
- Publish the same task-first read order in managed instructions and project
  metadata while preserving standalone bootstrap and legacy entry manifests.
- Select the lifecycle manifest, check and declared preview from fresh scoped
  source candidates when their owners agree. Defer selection when candidates
  point to competing owners.
- Surface authored service smoke checks and preview commands through the same
  task route. Include scoped Make targets, Deno tasks and Composer scripts.
- Give workspace and project entry files distinct scope and working-directory
  guidance. Link the workspace contract from the workspace entry.
- Recommend a uniquely owned, manifest-declared preview for an explicit browser
  check when source discovery returns no path.

### Fixed

- Require member selection when agent context starts at a workspace root with
  setup manifests. Support direct project entry, disclose out-of-scope Goals
  and report observed executable blockers before running scoped checks.
- Reject oversized Python OpenRouter timeout values before conversion while
  preserving valid decimal digits and surrounding whitespace. Ship offline
  configuration tests that can run without the provider SDK.
- Keep named checks in task routes and host handoffs when the owning package
  still needs a verified source path.
- Recognize selected .NET test projects that inherit test declarations from
  their nearest `Directory.Build.props`. Keep nested fixtures out of lifecycle
  discovery.
- Preserve declaration evidence across sampled Graph files and prioritize
  module-level Python declarations within a file. Rank literal identifiers
  in longer task descriptions ahead of incidental keyword matches.
- Reject empty, unknown, and unsupported Graph scopes before retrieving
  evidence from a broader workspace.
- Keep `adopt --json` machine-readable when it bootstraps an empty workspace.
- Report the local Go toolchain and the project's declared minimum in Doctor
  without triggering an automatic toolchain download.
- Restore published workspace artifacts by moving their prior revisions back
  into place. Failed restores retain recovery copies and report the original
  publishing error.
- Recognize the React Router framework used by the Remix kit in project
  discovery and agent task routes.
- Keep ambiguous language names in natural-language Graph queries from silently
  excluding valid source. Use a scoped, proof-backed file fallback for empty
  lexical task results.

- Index local names in flat JavaScript and TypeScript object destructuring to
  improve Graph discovery from task descriptions. Filter incidental pronouns
  from lexical ranking.
- Keep direct source matches ahead of shared imports in compact task routes.
  Prioritize shared calls when the source files match a common task term.
- Match task descriptions against complementary definitions in the same
  scoped file to surface source paths from multi-term requests.

## [0.83.0] - 2026-11-24

Released November 24, 2026.

### Changed

- Install and validate RapidKit Core 0.6.3 by default. The Core engine now
  requires Python `>=3.11,<4.0`. This applies to Core-backed scaffolding and
  module installation, including NestJS scaffolding through the bridge.
- Synchronize the FastAPI Standard, FastAPI DDD, and NestJS Standard
  templates with Core 0.6.3. Bundle the 52 validated free modules with their
  canonical IDs, capabilities, framework support, and declared dependencies.
- Update the source-ready OpenRouter gateway pins to TypeScript `1.5.131`
  and Python `1.3.206`.
- Qualify reviewed Agent Framework proposals on `main` through manual and
  weekly matrix runs. Export the verified baseline and admission receipt as one patch.
- Admit Microsoft Agent Framework Python `1.26.0` and .NET `1.28.0`, OpenAI
  Agents Python `0.25.0` and TypeScript `0.22.0`, and Google ADK Python `2.15.0`
  and TypeScript `2.5.0`. Microsoft Agent Framework Python now requires Python 3.11+.

### Added

- Add `npm --workspace workspai run sync-core` to refresh the kit templates
  and offline module catalog from a local Core checkout.

### Fixed

- Render a valid Python version constraint in offline FastAPI projects.
- Keep stdout valid JSON for `workspai modules list --json-schema 1`.
- Check the Python interpreter and Core version before accepting a bridge
  runner. Support the published Core console entry point.
- Generate module embeddings on demand when a cached vector is missing or its
  input no longer matches the current catalog.
- Save Agent Framework discovery reports even when registry or GitHub
  evidence blocks promotion. Keep reviewed proposals separate from the
  bundled baseline and validate the final admission after promotion.
- Stop package-manager descendants when a bounded `workspace run start`
  check finishes so they cannot keep writing to the project afterward.

## [0.82.0] - 2026-11-20

Released November 20, 2026.

### Added

- Add `agent context --view route`, a versioned, byte-bounded packet with up to
  three project-scoped actions for discovery, Graph access, and verification.
  The full task context remains the default for existing consumers.
- Preserve the verified project root and action working directory across
  follow-ups. `project lifecycle plan --strict` requires an existing path in
  the selected project and returns exit code 2 for a refused plan.
- Recognize root-owned pytest checks in locked uv workspaces and select an
  unambiguous Node or Bun test script for an explicitly selected test file.
  Track the source and test owner manifests separately and expose scoped setup
  and runner prerequisites as evidence.
- Use corroborated, fresh Graph relations and scoped TypeScript or JavaScript
  compiler aliases to surface shared source files. Keep the native search
  fallback for unavailable or inconclusive Graph evidence.
- Update generated entry guidance, including the Copilot gate, to request the
  compact route and pass a known test path on the first call. Reuse an
  applicable test action across follow-ups.

### Fixed

- Resolve local compiler aliases when the registered project root is reached
  through a filesystem alias, preserving shared dependency evidence in task routes.
- Keep source extraction and portable grounding available for readable projects
  when a different registered checkout has been removed.
- Recreate a deleted managed central workspace on explicit re-adoption after
  validating the prior project link. Preview without writes, reset only its
  stale discovery entry, and roll back workspace/project/registry changes if
  sealing fails. Occupied paths, modified bindings and custom destinations
  remain blocked; ordinary commands do not recreate missing workspaces.
- Preserve denied canonical evidence and membership reads as access failures,
  including artifact lookup. Ask for host read permission and retry the same
  project workspace binding; never report denied reads as corrupt Graph JSON,
  switch workspace or recommend an intelligence refresh to recover access.
- Keep returned project Graph matches usable in partial task packets. Surface
  their completed status, distinguish `graph.retrieval.status: no-matches`,
  and prevent IDE picker failures from triggering duplicate retrieval.
- Remove foreign Goal continuation and broad refresh/bootstrap suggestions from
  project task views with only advisory verification findings, retaining the
  findings and structural validation requirements.
- Canonicalize filesystem identity at project-discovery and graph-freshness
  boundaries. Equivalent temporary/workspace paths no longer duplicate an
  adopted project or invalidate workspace evidence; Git-root selection accepts
  the same physical repository across platform-specific path spellings.
- Separate structural grounding freshness from expired workspace verification
  reports so adoption can seal current source evidence without renewing Doctor,
  Analyze or Readiness TTLs. Keep stale reports visible and strict bootstrap
  degraded, while structural staleness remains blocking.
- Recover re-adoption from an intact local workspace link with missing project
  membership only after identity, contract and collision checks. Preserve normal
  membership enforcement, transactional rollback and authored instructions.
- Gate scoped lifecycle runs with canonical project Doctor evidence rather than
  unrelated workspace release findings. Reject ambiguous/empty selectors,
  conflicting external registrations and contradictory Doctor scopes.
- Preserve scoped Doctor warnings for strict runs. Do not require `node_modules`
  for a standalone Node manifest proving no dependency requirements; keep
  dependency and workspace ownership checks conservative for other manifests.
- Rank long task queries by their subject, retain Unicode identifiers and return
  explicit no-match recovery. Normalize proof paths before project ownership
  checks and attach test-discovery bounds to their owning project.
- Supply one compact, manifest-derived task Skill instead of requiring the
  workspace Skill catalog; omit proven foreign Skills from project host entries.
  Include declared Python validation extras in setup without inventing dependencies.
  Keep unrelated Goal warnings without exposing foreign Goal continuation routes.

- Refuse an unverified umbrella cwd before descendant lifecycle discovery;
  require project selection for missing source paths and nested project boundaries
  instead of substituting parent context. Keep explicit native projects and
  ordinary monorepo packages supported without automatic adoption.
- Return structured argv recovery preserving project, task, host, valid Graph
  match counts and byte budgets. Rebase canonical/nested roots and distinguish
  requests for missing selection input from executable retries.
- Require explicit project binding in compact agent gates and scope comparison
  before packet use; clarify prerequisite inspection and disclosure of unavailable
  grounding so a successful command is not mistaken for successful architecture use.
- Include the actual project-workspace resolution route in task context, distinguish
  the central managed default from parent and other linked workspaces without
  emitting local paths, and preserve stale/ambiguous bindings as blocked instead
  of misclassifying them as unmanaged.
- Let an agent request user approval before reading a project-scoped Graph from
  the managed central or another canonical workspace. Validate exact project
  membership on retry, keep the source scope unchanged, and never adopt, relink,
  refresh or disclose the workspace path as part of this read-only route.
- Make project-versus-workspace command scope explicit in task packets. Treat the
  packet's bounded Graph query as complete, keep separate Graph search optional,
  and distinguish unavailable host tools or permission failures from stale graph
  evidence. Do not recommend a workspace-wide refresh for a project-only task.
- Generate a compact shared entry and a native Copilot gate in
  `.github/copilot-instructions.md`, preserving authored bytes, tracked
  deletions and safe instruction symlinks across refresh and grounding modes.
- Verify current entry blocks and imported dependencies against manifest
  bindings instead of accepting file existence as proof of an intact gate.
  Legacy unbound entries report degraded host coverage.
- Distinguish generated artifact readiness and prepared task context from
  unobserved host loading and model compliance; keep detailed operating rules
  in the bounded task packet instead of duplicating them in always-loaded files.
- Block invalid current effects before either project or workspace verification.
  Evaluate the latest observation of each logical/canonical file while retaining
  every receipt in the immutable ledger, including update/delete/recreate
  sequences and overlapping project aliases.
- Resolve effect artifacts inside the registered project's canonical root before
  selecting the project gate; traversal and escaping symlinks use the full gate,
  and adopted projects and workspace path aliases keep their canonical ownership.
- Preserve the governed freshness boundary through workspace fallback and strict
  verification. Require actual post-effect runtime execution, reject reused or
  plan-only results, and retain execution timing and mode in keyed stage history.
- Keep project and transitive-dependent checks mandatory even when the Model has
  no structural diff; skipped or indeterminate checks cannot seal a Change.
- Publish and independently validate current capsule artifact projections while
  keeping legacy v1 histories readable, without trusting omitted receipt entries.
- Advance the Goal Pack kernel revision so the new project-verification
  criterion cannot reuse immutable Goal IDs produced by the prior compiler.

### Changed

- Follow the renamed `workspai-vscode` checkout for consumer contract sync; keep
  the legacy environment override compatible.

- Align current guides, scenario examples and release qualification with scoped
  execution, inline task Skills, explicit project selection and bounded Graph
  recovery. Simplify README create/adopt paths while preserving product slogans
  and distinguishing prepared context from observed model use.
- Keep a valid agent-context budget refusal available to host tools as structured
  JSON by default; automation can opt into a nonzero refusal with `--strict`.
- Add a project-scoped Proof-Carrying Change verifier for single-project Goals;
  it checks the selected project and affected transitive dependents while
  preserving workspace graph-integrity and policy gates. Workspace mutations,
  workspace-scoped Goals, and strict verification retain the full workspace gate.
- Teach generated agent guidance and the saved-output example to branch on
  `insufficient-budget` before reading grounding or Graph fields.
- Keep the published CLI command inventory snapshot aligned with the new
  `agent context --strict` option.
- Clarify that Proof-Carrying Change prediction applies within governed changes,
  and document that strict verification requires workspace-wide readiness and
  freshness.
- Make task execution roots explicit: lifecycle stages carry a project-relative
  working directory, and task context explains that source reads do not change
  the terminal's current directory.
- Resolve `workspace:` evidence against the canonical workspace using the
  documented `workspacePath` field, without treating it as project-local data
  or repeating grounding checks.
- Clarify package-script argument behavior, temporary Git fixture overrides,
  and when repository-generated artifacts should be refreshed.

## [0.81.0] - 2026-11-13

### Added

- Add `workspai agent context --task <request>` for a single bounded,
  project-scoped read packet combining canonical grounding, relevant Graph
  discovery and nearest-manifest lifecycle checks. Missing Workspai evidence
  remains explicit without blocking native project work; oversized packets
  return a typed whole-packet refusal.
- Add `workspai project lifecycle plan --json` for compact, manifest-derived
  lifecycle commands across detected runtime units. `--path` selects the closest
  package boundary and `--max-bytes` enforces an exact UTF-8 budget; unmapped
  paths and oversized complete plans return explicit non-partial outcomes.
- Add opt-in `workspace graph search --view agent --json` with an exact UTF-8
  wire budget, ranked match explanations, primary proofs, package boundaries and
  relevant and unscoped diagnostics. Oversized responses return a typed budget refusal rather
  than silently removing selected matches or findings.
- Return revision-bound `graph evidence` expansion arguments for full details;
  changed source or evidence requires a fresh search. Existing search output
  remains available, with `--view full` for full selected entity/proof fields.
- Add optional workspace-local delivery receipts so later compact searches in
  the same conversation can omit unchanged matches only when source revision
  and scope still match; missing or stale receipts return complete results.
- Index bounded test-source discovery with portable paths and lexical references,
  without promoting test fixtures into production architecture or claiming test
  execution. Source and test files expose their nearest package manifest paths.
- Add an opt-in `agent bootstrap --view agent --json` consumer projection with
  an exact UTF-8 output budget, source receipt lineage, explicit successful-check
  omissions and typed `insufficient-budget` rejection. Full v1 receipts remain
  the default; all warnings, failures, readiness and claim limits are retained.

### Changed

- Only report evaluation token-reduction percentages for task-aligned runs with
  the same recorded model configuration and complete, consistently measured
  token usage; raw deltas remain visible when comparisons are not admissible.
- Generate task-proportional, language-aware answer guidance across host adapters
  and operational Skills while preserving approval, transaction and verification
  requirements. Compact bootstrap views continue from completed preflight steps
  and route applicable Goal packs before scoped Skills and Graph retrieval.
- Use the user's task query in the project lens retrieval route, and keep
  workspace Skill guidance scoped to relevant context and evidence.
- Explain scoped native-search fallback when bounded Graph evidence is
  insufficient; missing matches do not prove that source or tests are absent.
- Make generated mutation policy proportional: routine project-local changes
  follow repository policy and native checks; use Goal-bound Change prediction,
  effect receipts and strict verification when project policy, cross-boundary
  scope or governed effects require them. Context retrieval alone creates no
  Goal or Change.

### Fixed

- Keep targeted Node workspace members on their declared owner's package
  manager, expose the owner manifest, and avoid independent member installs.
  Excluded and independent packages retain their own lifecycle.
- Identify freshness failures by logical scope and reason with bounded findings,
  omission counts and hashes instead of an unexplained `live-input-mismatch`.
  Task grounding and retrieval reuse one validated snapshot within the command;
  strict freshness and claim restrictions remain intact.
- Remove mandatory workspace report reads and workspace-wide verification
  fallbacks from local runtime/test/delivery/API/dependency Skills. Use task continuation and
  scoped evidence; keep release and cross-boundary governance requirements.
- Explain test prerequisites, reuse of running setup/checks, longer polling and
  separate reporting of setup failure, tests not started and test failures.
- Run generated task entry before source search and implementation/test reads,
  while allowing minimal path/instruction discovery and native fallback. Explain
  parsing saved JSON tool output as data regardless of file extension, avoiding
  execution and full-packet error echoes.
- Attach project references to source extraction and call-binding diagnostics.
  Compact project views omit only proven foreign findings, disclose omission
  counts, retain global/unknown/cross-project warnings and label coverage and
  freshness summaries as workspace aggregates. Full Graph evidence is unchanged;
  older unscoped diagnostics remain visible until intelligence is refreshed.
- Use task context as the primary generated entry across project instructions,
  portable Skills and host adapters; omit completed reads and Graph queries
  from the task continuation instead of requiring another bootstrap.
- Apply proportional mutation and response guidance consistently to workspace
  instructions, customization reports and agent profiles. Generated profiles
  expose terminal execution for their documented CLI reads and native checks.
- Share the whole task-context byte budget across components, return exact
  aggregate retry sizes and reject component-limit failures without partial
  evidence or ineffective budget retries. Resolve nested starts against the
  canonical project before selecting lifecycle commands.
- Accept integrity-bound legacy v1 entry and bootstrap mutation policies
  without rewriting metadata or silently relaxing their restrictions.
- Respect project scope for exact Graph relation evidence and shared-entity
  source proofs during discovery and evidence expansion.
- Reuse immutable Graph project-scope indexes and token postings for language
  affinity instead of repeatedly scanning the graph for each candidate.
- Reject persisted Graph snapshots from older provider generations, retain
  camel-case attribute tokens during retrieval and prioritize selected file
  proofs within the existing agent proof budget. Compact test references are
  filtered to the caller's query.
- Detect Rust application frameworks from production dependency declarations,
  including renamed and inherited dependencies, rather than shared workspace
  catalogs, development dependencies or incidental framework text.
- Preserve authored `AGENTS.md` whitespace, line endings and final-newline state
  when adding, refreshing or removing project grounding blocks.

## [0.80.0] - 2026-10-28

### Added

- Admit the current Microsoft Agent Framework, OpenAI Agents SDK, and Google
  ADK baselines for all six adapters after the complete Linux, macOS, and
  Windows qualification matrix passed in run 92.

### Changed

- Update Microsoft Agent Framework to Python `1.23.0` and .NET `1.26.0`,
  OpenAI Agents to Python `0.24.0` and TypeScript `0.21.0`, and Google ADK to
  Python `2.13.0` and TypeScript `2.3.0`. Google ADK Python now requires
  Python `>=3.11`.
- Refresh source-ready OpenRouter Client SDK pins to TypeScript `1.5.13` and
  Python `1.3.86`; gateway kits remain unqualified and Attach remains
  unsupported.

### Fixed

- Pin the Agent Framework Linux qualification lanes to Ubuntu 24.04 so
  Python `3.10.11` remains available after `ubuntu-latest` moved to Ubuntu 26.

## [0.79.1] - 2026-10-04

### Added

- Back navigation in interactive Create setup: selection menus offer `Back`,
  and text fields accept `/back`. Workspace profile and optional Python setup
  can be revisited before creation begins. Ctrl+C continues to cancel.

### Changed

- Simplified the product READMEs and documentation entry point with clearer
  first-run instructions and examples for new workspaces, backend/frontend
  projects, AI agents, and model gateways.
- Keep setup navigation instructions in the focused creation guide rather
  than the product READMEs.

### Fixed

- Preserve setup choices while navigating back and discard abandoned choices
  before any creation effect. External generator prompts are not replayed.
- Let setup text fields retain their default without requiring users to erase
  prefilled text before entering `/back`.

### Security

- Remove the unused root `chokidar` 3 dependency and upgrade `lint-staged` to
  `^16.4.0`, eliminating the vulnerable `braces` / `micromatch` chains while
  retaining Node.js 20.19+ compatibility.

## [0.79.0] - 2026-09-30

### Changed

- Updated tested Agent Framework baselines to Microsoft Agent Framework Python
  `1.19.0` with Foundry `1.13.1`, Microsoft Agent Framework .NET `1.22.0`
  with Foundry `1.22.0-preview.260918.1`, OpenAI Agents Python `0.22.3`, and
  Google ADK Python `2.10.0`. TypeScript agent starters now pin TypeScript
  `7.0.2` and `@types/node` `26.6.3`.
- Aligned generated Python lifecycle code with current upstream contracts:
  Microsoft agents are entered as async context managers, while Google ADK
  constructs an `App`, passes it to `Runner`, and closes the runner through
  its async context.
- Updated source-ready OpenRouter Client SDK baselines to TypeScript `1.3.33`
  and Python `1.2.32`. The beta Go SDK remains excluded at `v0.8.32`.

### Fixed

- Release admission, Create hints, and framework user-flow tests now assess
  the current adapter manifest and version baseline instead of treating the
  presence of stale inventory evidence as authorization. The complete six-kit
  baseline is now admitted from Agent Framework Adapter Matrix run 88 after all
  Linux, macOS, and Windows lanes passed.
- Validate and normalize an agent instance name before release-admission
  lookup so malformed path-shaped input fails deterministically.
- Resolve the September 30 security audit findings by pinning
  `brace-expansion` `5.0.12` and refreshing the AJV transitive dependency to
  `fast-uri` `3.1.8`.

## [0.78.0] - 2026-09-23

### Added

- Implemented Google Agent Development Kit adapters for Python (`google-adk`)
  and TypeScript (`@google/adk`) as independent runtimes in the existing Agent
  Framework registry. Create kit ids are `agent.google-adk.python` and
  `agent.google-adk.typescript`. Adapters are labeled `preview`. Gemini
  Developer API (`gemini-api`) and Vertex AI (`vertex-ai`) are provider
  profiles, not gateway kits. OpenRouter remains a separate Gateway category.
  The reviewed v2 release inventory now admits both adapters from the complete
  Linux, macOS, and Windows qualification matrix. Sequential, parallel, loop,
  graph Workflow Runtime, A2A, MCP, Agent Engine, and hosted Google tools stay
  unsupported.

### Changed

- Agent Framework Create refuses any kit that is absent from the reviewed v2
  admission inventory before `--dry-run` and before project or workspace
  filesystem mutation. The admitted Google ADK kits remain labeled `preview`
  while Create and Attach are enabled for their exact reviewed baselines.
- Google ADK starters emit `event.partial` fragments as display deltas and
  keep the SDK-recognized final response as canonical streamed text without
  re-emitting it after fragments. Intermediate metadata does not reset the
  fragment window; tool-call and function-response events do. Python and
  TypeScript both use the official final-response predicate. Telemetry stays
  off unless `WORKSPAI_AGENT_TRACING=1` is set from process startup;
  credentialless conformance observes a non-recording span without opt-in and
  a recording span in a separate opted-in process with a test TracerProvider.
  Starters consume the shared `agent-frameworks/context-loaders` sources
  instead of OpenAI-owned copies. `OTEL_SDK_DISABLED` is process-global;
  generated starters are isolated CLI processes. Conformance path filters now
  include Create, Doctor, and planner contract surfaces. Linux credentialless
  evidence records `streamingPartialSemantics`, `streamingMetadataInterleaving`,
  `streamingToolBoundary`, `telemetryDefaultNonRecording`, and
  `telemetryOptInRecording` as distinct verification-binding fields.
- Align the CLI bundle-size metrics gate with the existing 10000 KB limit
  already set on the graph worktree. This ADK branch still inherited the stale
  3000 KB `origin/main` value, which is why Linux metrics failed at 3068 KB.

### Fixed

- Require the packed enterprise CLI to expose the exact six-adapter release
  inventory, including Google ADK Python and TypeScript, so package smoke
  verifies the same admission state as source execution.
- Allow the generated OpenRouter TypeScript starter install enough time for a
  cold registry cache without weakening install or credentialless verification
  failures.

## [0.77.0] - 2026-09-21

### Added

- Introduced the first-class **AI Gateway** Create category (`Unified model
access and routing`) with OpenRouter Client SDK kits
  `gateway.openrouter.typescript` (`@openrouter/sdk` `1.3.11`) and
  `gateway.openrouter.python` (`openrouter` `1.2.11`). Generated projects are
  server-owned, pin reviewed SDK baselines, keep the model as runtime
  configuration, and do not call a model during Create. The official Go SDK
  remains beta and is not included on the Create surface. Attach is unsupported
  for this surface. Version discovery and three-OS qualification workflows are
  read-only and do not admit a Workspai release by themselves. This release
  keeps the surface `source-ready`; it does not label the kits `qualified` or
  `stable`.

### Changed

- Workspace Model kind/category enums, Create planner native kits, interactive
  Create, Workspace Run/Verify polyglot lifecycle, and doctor runtime adapters
  now recognize `gateway` as a first-class project category distinct from
  Agent Framework.
- Model Gateway qualification CI runs one job per OS that qualifies both
  TypeScript and Python adapters, instead of an unused kit axis that duplicated
  the same suites. Path-triggered runs and manual `full` mode use Linux, macOS,
  and Windows. Manual `fast` mode stays on Linux. Job-level cache env no longer
  uses `runner.temp` or a duplicate `NPM_CONFIG_CACHE`; `setup-node` owns the
  npm cache.
- Model Gateway version discovery prints the sdk-core candidate diff when the
  registry and GitHub agree. Exit status `10` means `update-available`; it is
  not a count of updates. Runtime-support pins are not candidates, and a `0.x`
  Go release stays excluded.

### Fixed

- Generated Python `max_price` validation now rejects overflow-to-infinity
  strings, NaN, and non-finite values while preserving accepted numeric strings
  for the SDK. Stream cleanup in both generated gateways is once-only and
  prefers iterator `return()`/`close()` over a second SDK close/cancel.
- Workspace Run stage commands, including `&&` chains, execute as argv and are
  not passed to a shell. An absolute interpreter path can no longer be expanded
  by the shell, and Python gateway projects whose install path contains spaces
  still fail closed on missing credentials.
- `validateCommand` accepts a space-containing executable path only when that
  path exists, then falls back to the first token so commands such as
  `go build ./...` still resolve through `which`.
- Model Gateway version discovery is a read-only `discover → propose → review
→ qualify → merge` path. Registry and GitHub must agree before a baseline
  proposal can be written. Workspace lifecycle qualification no longer returns
  green when package installation fails.
- Qualification treats sparse workspace-run init receipts (`errorCategory:
unknown` and `Stage failed with exit code 1`, including missing npm/pip
  excerpts) as registry infrastructure, not product failure, and retries once.
- Doctor and the workspace model keep an OpenRouter gateway as framework
  `openrouter` and kind `gateway`, instead of collapsing it to generic Python
  or Node.js. Python src-layout packages are no longer blocked for a missing
  `src/__init__.py` when a nested package already has one.

## [0.76.0] - 2026-09-20

### Added

- Implemented OpenAI Agents SDK adapters for Python `0.22.2` and TypeScript
  `@openai/agents` `0.18.0` with independent framework/runtime selection,
  credentialless conformance lanes, and Create kit ids `agent.openai.python` /
  `agent.openai.typescript`. Adapters are labeled `stable`. Create and Attach
  stay fail-closed until the reviewed v2 inventory is promoted from Linux,
  macOS, and Windows evidence for this release SHA.
  `--runtime python` without `--framework` requires an explicit framework
  because Microsoft and OpenAI are both published. Handoffs, MCP, sessions, and
  voice stay unsupported.

### Changed

- Conformance reports and admission candidates now retain a per-platform
  semantic implementation digest as audit provenance in addition to the
  adapter manifest digest. Runtime admission remains bound to the adapter
  version and manifest, framework baseline, runtime, and platform matrix; a
  routine implementation edit no longer requires a manually refreshed digest.
  Pull requests validate only affected families on Linux, while manual `full`
  qualification retains the complete twelve-lane release gate. V1 evidence
  cannot authorize Create or Attach.
- Generated OpenAI and Microsoft starters inspect admitted Workspai context
  through allowlisted read-only tools instead of pasting the JSON into
  instructions. Live entrypoints stream stdout, accept a prompt from argv or
  stdin, and redact Azure-shaped secrets in addition to `sk-` values.
  Microsoft Python adds a credentialless LocalChatClient loop when the
  framework is installed. Microsoft adapters remain `preview`.

### Fixed

- `agent framework list --json` includes each adapter's `stability`.
- Microsoft .NET context loader assigns `FileAttributes` before `GetAttributes`
  so CS0165 does not fail the restore/build lane.
- OpenAI Python tools pass `failure_error_function=None`, and OpenAI
  TypeScript tools pass `errorFunction: null`, so missing context fails the
  run instead of being swallowed into a second ScriptedModel turn.
- OpenAI TypeScript generated tests no longer embed `secret: '...'` object
  literals that the secret-non-persistence scan treats as credentials.
- Listed every published agent kit in interactive Create. Admission digest
  match and workspace profile must not hide OpenAI Python or any other
  catalog kit from that picker. Create and Attach still refuse a blocked
  adapter; picker visibility is not permission to write.
- Isolated generated OpenAI context tests so they backup and restore the
  operational `.workspai/reports/project-context-agent.json` file instead of
  deleting or overwriting it after a green run.
- Microsoft Python and .NET starters now match the OpenAI containment loader,
  require `FOUNDRY_MODEL` instead of hardcoding `gpt-4o`, and ship one official
  read-only typed context tool. Python is pip-editable. .NET enables
  `RestorePackagesWithLockFile` without inventing NuGet hashes, and restore
  docs no longer demand a lock file that Create does not emit.
- Generated OpenAI TypeScript tests include a credentialless ScriptedModel
  tool-call, matching the Python starter.
- Microsoft Python and .NET starters resolve the owning `agents/<instance>/`
  project instead of process cwd, matching `workspace run start`.
- Python lifecycle `build` prefers `${python} -m compileall .` when `main.py`
  exists, even if `pyproject.toml` declares `[build-system]`.
- OpenAI Python applies `ModelSettings.timeout` only on the live model path so
  ScriptedModel tool-call conformance does not hang on Python 3.13.
- Isolated Vitest from an outer Git worktree (`GIT_DIR` / `GIT_WORK_TREE`) so
  fixture repositories cannot commit into the host worktree during husky
  `pre-push`.
- Isolated the workspace-intelligence adversarial script the same way; it runs
  during `quality:push` and was still inheriting husky Git env.
- Kept published `agent framework list` OpenAI adapters visible; the enterprise
  package smoke requires OpenAI to stay labeled `stable` and requires the exact
  admitted set after promotion.
- Invoked npm through `npm_execpath` in the OpenAI TypeScript conformance smoke
  so Windows does not `spawn EINVAL` on `npm.cmd`.
- Ran the OpenAI TypeScript conformance install/test inside the generated
  agent package. Windows npm ignores `install --prefix <relative>` and then
  looks for `package.json` in the parent cwd.
- OpenAI Agents starters locate the Workspai project as the directory that
  owns `agents/<instance>/`, so `npm --prefix agents/<instance> start` and
  Python entrypoints read canonical context without cwd authority. Loaders
  canonicalize containment, open the regular file, cap reads at 128 KiB,
  require `project-context-agent.v1` JSON, and reject escaped symlinks
  without echoing file contents. Credentialless SDK checks now call the
  generated `buildAgent` / `build_agent` seam with official ScriptedModel
  doubles. Python `pyproject.toml` is pip-editable. OpenAI adapters are labeled
  `stable`; binding the new digest still requires the next green matrix.
  Context-path containment
  is a bounded fd read after `O_NOFOLLOW` when available, not a TOCTOU-free
  walk. Generator coverage remains in the Vitest gate alongside the OpenAI
  adapter sources.
- Bound Agent Framework qualification to deterministic semantic implementation
  digests in conformance-report v2, admission-candidate v2, and release-admission
  v2. Create and Attach are admitted by the exact Linux/macOS/Windows candidate
  from run `35483229302` on source commit `2b25305c`.
- Preflighted Python and `uv` before lifecycle mutation, restricted dependency
  installation to the owned virtual environment, preserved scoped run evidence
  timestamps, and rejected PCC goal binding after unreceipted filesystem drift.

## [0.75.2] - 2026-09-14

### Changed

- Pinned Microsoft Agent Framework tested baselines to Python `1.18.0` with
  `agent-framework-foundry` `1.13.0`, and .NET `1.21.0` with Foundry preview
  `1.21.0-preview.260911.1`, `Microsoft.NET.Test.Sdk` `18.10.0`, and
  `xunit.v3.mtp-v2` `4.0.1`.
- Made weekly agent-framework version discovery report-only so a newer
  registry version cannot commit, open a pull request, or regenerate Create
  contracts before a reviewed pin update.
- Added an explicit manual `primary` or `full` official-generator matrix choice;
  an all-generator executed `primary` run for the exact commit can satisfy the
  release gate, while targeted and contract-only runs remain ineligible.

### Fixed

- Re-observe Model, Graph, and project grounding after a governed agent
  scaffold so Create does not seal registration-time evidence before the nested
  `agents/<instance>` runtime exists.
- Stop assigning a synthetic HTTP port to Microsoft Agent Framework kits and
  keep authored Foundry environment names on the workspace contract.

## [0.75.1] - 2026-09-08

### Changed

- Handle lifecycle help before runtime probes, readiness writes or command
  execution, including when the project toolchain is unavailable.
- Mark generated source provenance during source extraction even when optional
  polyglot analysis is unavailable, preserving authored-source search priority.
- Let enterprise qualification preserve committed changes instead of attempting
  invalid resume/abort transitions on terminal transactions.
- Bind agent framework plans and effect receipts to portable artifact identities
  for adopted external projects while keeping managed writes in the project root.
- Stabilize cross-platform adoption integration coverage by restoring the real
  working directory, comparing canonical filesystem identity on macOS, and
  retrying only transient Windows filesystem locks during cleanup.
- Made interactive adoption outside a workspace offer a safe parent-workspace
  bootstrap only when the parent contains exactly the project being adopted;
  automation retains the managed-default behavior.
- Allowed `adopt --workspace <path>` to bootstrap an existing empty directory,
  while rejecting every non-empty non-workspace target without modification.
- Joined workspace bootstrap and adoption into one recoverable lifecycle so a
  later registry, Model, Graph, consumer-sync, or grounding failure restores
  both workspace and project preimages.
- Added a minimal interactive adoption progress indicator that follows the
  detect, link, intelligence-publish, and agent-grounding phases while keeping
  JSON and non-interactive output unchanged.

## [0.75.0] - 2026-09-06

### Added

- Added a framework-neutral Agent Framework Adapter Contract with explicit
  capability declarations, authority boundaries, version-pinned manifests,
  secure managed-file rules, and mandatory conformance evidence. No concrete
  agent framework adapter or scaffold is advertised by this contract-only
  foundation.
- Added a bounded manifest loader, typed authored-evidence detection for npm,
  PyPI, and NuGet projects, an ambiguity-safe adapter registry, and exact
  platform/runtime/framework-version conformance admission. Discovery never
  executes adapter packages or treats generated Workspai files as authored
  framework evidence.
- Added preview Microsoft Agent Framework adapters for Python 1.17 and .NET
  1.20 with deterministic scaffold/attach plans, ownership-safe rendering,
  secret-reference enforcement, runtime resolution, and independent validation.
  Selection fails closed unless every advertised conformance lane supplies
  digest-bound passing evidence for the exact shipped manifest.
- Added a six-lane Microsoft adapter conformance workflow that emits auditable
  per-check evidence even for blocked lanes, compiles the pinned Python and
  .NET projects on Linux, macOS, and Windows, and rejects incomplete,
  duplicated, stale-manifest, or evidence-missing report sets before admission.
- Added a PCC-backed agent-framework lifecycle that binds the exact project,
  adapter version, managed paths, and content digests before authorization,
  writes only after an explicit filesystem grant, and records portable effect
  and ownership receipts for safe idempotent refreshes.
- Added a review-pending admission candidate that binds the complete six-lane
  framework matrix, source commit, reports, and evidence files by SHA-256.
- Pinned Python conformance to the reproducible 3.10.11 cross-platform binary
  baseline and suppressed secondary artifact-upload failures when runtime setup
  prevents the conformance step from starting.
- Added a centralized `latest-admitted` Agent Framework version policy and a
  weekly PyPI/NuGet discovery workflow. New upstream releases automatically
  refresh a review-only candidate pull request and dispatch the full
  cross-platform admission matrix; stable and preview lanes remain independent
  and no candidate is merged automatically.
- Strengthened framework admission from compile/import coverage to a
  deterministic, credentialless context-to-agent-to-response lifecycle on every
  supported runtime and operating-system lane.
- Split interactive project creation into category and kit selection, with
  reserved Agent and Gaming categories that remain hidden until an admitted
  kit is actually available.
- Added `agent framework list`, `plan`, `attach`, and `apply` as the first
  user-facing Microsoft Agent Framework integration. Attach requests now become
  a scoped Goal and hash-bound Proof-Carrying Change; project files are written
  only after an explicit filesystem approval, while installs, credentials, and
  provider calls remain outside the implicit effect boundary.
- Added release-admitted `agent.microsoft.python` and
  `agent.microsoft.dotnet` project kits. Their scaffold runs inside project
  registration, Goal, PCC, ownership-receipt, and rollback boundaries instead
  of bypassing the governed attach lifecycle.
- Bound selectable built-in adapters to a reviewed release-admission receipt
  containing the exact adapter manifest, framework baseline, source commit, CI
  run, runtime, and platform matrix. Any drift fails closed, and version-update
  pull requests refresh the receipt only after all six conformance lanes pass.

### Changed

- Model admitted agent projects as an additive `agent` category while
  preserving Microsoft Agent Framework as the canonical identity across its
  Python and .NET runtimes. Preview projects emitted as generic workers migrate
  during modeling without rewriting user files.
- Publish agent kits in the native Create capability contract and generate one
  authoritative runtime manifest per instance, eliminating empty root
  manifests and phantom lifecycle units.
- Derive Python and .NET lifecycle claims from executable evidence; Python main
  modules gain deterministic compile and run stages, .NET console projects gain
  a run stage, and test support is not claimed without a test surface or an
  owned Core project runner.
- Execute independent same-runtime manifests as separate Workspace Run units
  instead of collapsing them into one root wrapper command.
- Generate credentialless context-boundary tests and environment-name examples
  for both agent kits. Python lifecycle plans select the platform Python 3
  launcher and use standard-library `unittest` unless pytest ownership is
  explicitly observed; .NET exposes a dedicated test project.
- Ignore only the exact empty root manifests emitted by older Workspai agent
  kits when a real `agents/primary` runtime exists. Any user edit restores the
  root as an independent lifecycle unit.

### Fixed

- Keep generated .NET agent tests outside the primary executable's compile
  glob, configure their dedicated xUnit project for Microsoft Testing Platform,
  and verify the entrypoint-to-context-loader binding across separate files.
- Run the bundle-size release gate in the CLI workspace and validate governed
  agent kits at their canonical nested runtime boundaries, keeping the official
  monorepo release dry-run aligned with the shipped project architecture.
- Materialize raw-byte hashes for physical artifacts in immutable PCC
  baselines, so provider, entity, and relation churn cannot be mistaken for a
  user file mutation while real additions, edits, and deletions remain
  fail-closed.
- Preserve actionable lifecycle failure evidence across nested Workspace Run
  and package-manager processes, classify external resource failures as
  dependency failures when native output is available, and provide the exact
  native rerun command when an interactive tool emits no capturable output.
- Reject an existing Python Core project target at the Workspai boundary before
  delegation, preserving the existing directory and replacing the internal
  Python traceback with a concise path-aware recovery message.
- Bind a framework-neutral architecture prediction into every planned adapter
  PCC, distinguish byte changes from relation-only Graph changes, and exclude
  concurrent mutations outside a project-scoped Change from receipt coverage.
- Abort generated Change evidence and cancel its generated Goal when planning
  is blocked or idempotently produces no work, and reject path-shaped agent
  names before lifecycle evidence is created.
- Preserve project-boundary metadata while building the Model so parent
  metadata and runtime heuristics cannot erase an authored framework identity.
- Add actionable install, verify, run, environment, and governance instructions
  to generated Python and .NET agent project READMEs.
- Scope PCC architecture overlays as well as receipt coverage to the immutable
  project or project-set lease, and treat Graph facts derived from a predicted
  artifact mutation as expected rather than independent surprise noise.
- Snapshot Workspace Verify evidence inside each Change before binding its
  receipt, so a later unrelated verification run cannot invalidate an older
  proof-carrying capsule through the mutable `last-run` pointer.
- Recognize bounded nested environment examples during Analyze so isolated
  agent instances do not receive a false missing-environment finding or need
  to duplicate secret-name documentation at the project root. Avoid
  recommending a container for local agent projects that do not declare a
  service deployment boundary.
- Keep Doctor aligned with Model and Analyze for governed agent projects:
  preserve their framework, runtime, agent kind, and application archetype;
  discover nested environment and dependency contracts; and target Python and
  .NET repair commands at the owned `agents/primary` runtime.

## [0.74.0] - 2026-09-05

### Added

- Added shared, cross-language health-surface discovery so Analyze, Doctor,
  Graph, and consumer evidence agree on health endpoints across Go, Python,
  Rust, .NET, and supported JavaScript frameworks.
- Extended enterprise workspace qualification to cover the complete Goal and
  proof-carrying change lifecycle, derive coverage only from completed checks,
  and prevent internal qualification paths from entering published artifacts.

### Changed

- Execute polyglot lifecycle stages through bounded native child processes,
  preserve process exit semantics, report timeouts as exit 124, and avoid
  duplicate ownership-level execution for nested Go and CMake projects.
- Resolve registered project identities, `infra`, snapshots, repair
  capabilities, and lifecycle targets through canonical workspace bindings,
  including callers that start inside an adopted external project.
- Preserve canonical contracts, registries, policy and toolchain inputs, and
  external-project identities in recovery snapshots.
- Make Graph retrieval use authored subject evidence and language affinity,
  reject generic distractors, prioritize lifecycle evidence for build queries,
  and keep short terms and multi-language Goal constraints unambiguous.
- Keep token-efficiency claims unknown without a usable model measurement and
  remove stale fixed provider-price estimates from `workspai ai info`.

### Fixed

- Accept the documented `--runtime` selector for verified test-coverage goals
  and keep the generated CLI/extension command contracts aligned.
- Reject ambiguous registry aliases and project paths that escape a workspace
  through symlinks, while preserving marker-defined identity across adoption,
  contracts, Doctor, Goals, remediation, snapshots, and agent evidence.
- Keep automatically observed nested manifests inside their managed aggregate
  project boundary. Explicitly registered nested projects remain independent
  and read their own metadata, preventing parent identity/runtime leakage and
  self-invalidating Graph fingerprints during adoption.
- Classify missing CMake packages as dependency failures and make runtime
  contract acceptance remain offline-safe instead of timing out while probing
  optional Python Core catalog commands.
- Prevent generated Goal evidence and workspace snapshots from invalidating
  their own Graph fingerprints during verification.

## [0.73.0] - 2026-09-04

### Added

- Added a machine-readable contributor issue registry and a freshness gate that
  keeps maintainer-routed work aligned with live GitHub issue state.
- Added path-aware CI classification so documentation-only changes retain fast,
  required validation without starting unrelated heavyweight matrices.

### Changed

- Made Node.js Graph queries cover authored JavaScript and TypeScript while
  treating runtime words as scope constraints rather than relevance evidence.
- Made natural-language Graph ranking prefer direct authored identities over
  incidental attributes and generated artifacts, with stable handling for
  common conversational and plural forms.
- Made explicit Workspace, Goal, and Change scopes callable from CI, IDE, MCP,
  and other consumers without requiring their process to enter the project
  directory first.
- Made official generator smoke validation reuse a proven daily primary result
  while retaining manual, scheduled, and relevant-change execution paths.
- Limited Project Agent Context diagnostics to its existing contract budget,
  preserving the canonical full set and reporting how many findings remain in
  the Workspace Knowledge Graph.

### Fixed

- Prevented Vitest scripts and stale managed adoption metadata from
  misclassifying a Node.js SDK as a Vite application.
- Prevented aggregate repositories and their registered nested projects from
  producing artificial dependency cycles through overlapping source scans.
- Invalidated stale Doctor project-scan evidence after framework and diagnostic
  semantics change.
- Prevented large repositories with more than 16 Graph diagnostics from
  failing adoption while generating the bounded project context artifact.

### Security

- Updated `fast-uri` to the patched release and applied explicit least-privilege
  permissions to remaining CI workflows.
- Excluded bot-authored pull requests from contributor welcome messaging and
  retained safe `pull_request_target` boundaries.

## [0.72.1] - 2026-09-01

### Changed

- Moved Windows `workspai` PATH precedence diagnostics into typed Doctor
  evidence so npm 11 can install the CLI without requesting install-script
  authorization.

### Fixed

- Removed package-level `postinstall` and redundant Husky `prepare` hooks that
  caused npm 11 to emit an `allowScripts` warning. Repository Git hooks remain
  owned by the monorepo root and are not consumer installation behavior.
- Prevented a failed Windows `where.exe` or npm-prefix probe from rejecting the
  entire Doctor command; probe failure now becomes explicit unverified
  evidence.

## [0.72.0] - 2026-09-01

### Added

- Added typed executable requirements, current-environment launchability,
  blocked reasons, retry boundaries, and canonical next-action projections to
  remediation plans.
- Added workspace ownership discovery for npm, pnpm, and Cargo lifecycle units.

### Changed

- Made Doctor and Repair share one executable launchability probe across
  supported runtimes, preventing unavailable host tools from entering an
  executable remediation path.
- Made workspace lifecycle planning collapse matching members under their
  owning workspace manifest and exclude embedded eval, benchmark, test-data,
  and fixture packages.
- Made Graph retrieval prefer authored source and resolve exact evidence and
  path targets inside the requested project scope.
- Made frontend application probes explicitly not applicable to library, SDK,
  platform, plugin, and monorepo archetypes.
- Made strict PCC verification return the evidence-blocked exit status when
  independent verification cannot close the change.

### Fixed

- Prevented aggregate projects from executing an explicitly registered nested
  project a second time.
- Prevented tooling-only development dependencies at private workspace roots
  from becoming false application framework detections.
- Prevented a missing runtime from producing repeated same-generation Repair
  plans that cannot execute.

## [0.71.0] - 2026-08-31

### Added

- Added one executable baseline registry for the npm-owned Go Fiber, Go Gin,
  Spring Boot, .NET Web API, and Rust Axum generators.
- Added generated Dependabot coverage for native package ecosystems and GitHub
  Actions, plus pinned toolchains and non-root runtime containers.

### Changed

- Updated owned native kits to reviewed Go 1.26, Spring Boot 3.5, Java 21,
  .NET 10 LTS, Rust 1.98, edition 2024, and current compatible framework and
  test dependencies.
- Made cold workspace initialization stream the executor that actually ran and
  use bounded runtime-aware budgets while preserving explicit timeout policy.
- Extended Goal lifecycle projections with their canonical Repair and PCC
  transaction links.
- Simplified the primary onboarding documentation around the complete
  adopt-to-verify loop, restored Live and Workspace Run discovery, and made the
  command reference explicit for PCC inspection/export and Graph benchmark
  suites.

### Fixed

- Prevented runtime-owned `.workspai-workspace` telemetry from invalidating the
  canonical Graph, immutable Goal binding, or PCC lease before an approved
  effect executes.
- Prevented generated GitHub agent definitions from becoming circular Graph
  inputs while preserving freshness for real repository source changes.
- Prevented an expected missing system Poetry executable from becoming stale
  blocker evidence when a project-local Poetry bootstrap is available.

## [0.70.0] - 2026-08-31

### Added

- Added typed deletion tombstones to PCC effect receipts and capsules so
  deleted artifacts remain independently checkable and artifact resurrection
  invalidates prior assurance.
- Added a repository Contribution Hub, skill-routed applicant and lifecycle
  messages, and a read-only `contributor:plan` that derives validation gates
  from changed files without entering the published CLI package.
- Added Live Board activity validation to the isolated 23-command real-world
  qualification gate.

### Changed

- Made PCC effect coverage reconcile overlapping aggregate and nested Graph
  labels through their contained physical target instead of requiring
  duplicate receipts for one mutation.
- Made Analyze report a deliberate multi-runtime aggregate boundary as
  informational rather than failing it as an unknown backend stack.
- Made agent bootstrap keep architecture evidence independent from an unrelated
  stale or invalid Goal while retaining a degraded Goal advisory.
- Updated contributor welcome, pull-request, merge, follow-up, issue, and
  validation guidance around bounded tasks and GitHub-owned acceptance criteria.

### Fixed

- Prevented a successful deletion from becoming unverifiable merely because
  the deleted file cannot provide an ordinary live-file digest.
- Prevented a recreated deleted artifact from passing capsule validation.
- Prevented a stale Goal scoped to one project from rolling back valid adoption
  or prohibiting architecture claims for an unrelated nested project.
- Prevented isolated qualification Activity state from escaping its disposable
  run root or producing an empty Live Board.

## [0.69.0] - 2026-08-30

### Added

- Added the Proof-Carrying Change lifecycle, including Goal-bound architecture
  leases, noncanonical predictions, bounded effect authorization, typed effect
  and verification receipts, fresh Graph observation, surprise reports, and
  validated portable capsules.
- Added an extraction-safe Decisions kernel with digest-linked events,
  replay-derived transaction projections, optimistic concurrency guards,
  checkpoints, durable blocked states, explicit resume, and evidence-preserving
  abort behavior.
- Added the `change begin`, `list`, `predict`, `authorize`, `resume`, `effect
record`, `verification record`, `status`, `explain`, `verify`, `abort`, and
  `capsule validate|export` command surfaces with versioned JSON contracts.
- Added read-only MCP discovery, inspection, and validation tools for
  Proof-Carrying Changes without exposing mutation or authorization over MCP.

### Changed

- Made Goal lifecycle verification accept a current sealed change capsule as a
  sanctioned architecture transition while preserving existing Repair and
  verified-Goal paths.
- Made generated agent grounding require a Goal-bound change before source
  mutation and distinguish prediction, observed effects, and independent proof.
- Made Graph change overlays report only artifacts backed by actual proof
  deltas, preventing unchanged shared manifests from appearing as mutations.
- Made polyglot runtime-unit identities canonical for nested manifests and made
  Workspace Run preserve the authored project name in Fleet and Live evidence.

### Fixed

- Prevented generic relationship words such as `connect`, `application`, and
  `integration` from displacing the named subject of a bounded Graph query.
- Prevented capsule evidence from escaping the workspace or a contract-declared
  linked project through absolute paths, symlinks, or non-file targets.
- Preserved the real command exit code when the npm-owned CLI path completes,
  allowing CI and automation to fail closed on PCC and other command errors.

## [0.68.0] - 2026-08-29

### Added

- Added bounded, typed evidence bindings to Live activity events, monitor
  snapshots, and Board projections for artifacts, projects, Graph entities,
  Graph relations, and proofs.
- Added the canonical Graph source hash to bounded Knowledge Graph search
  results so IDE and agent consumers can correlate identities with the exact
  revision that authored them.

### Changed

- Made authoritative artifact publication automatically emit an output evidence
  binding while attributing it to a stage only when the producer supplies the
  stage or exactly one non-root stage is active.
- Made activity projection validate, deduplicate, deterministically order, and
  bound evidence bindings without promoting observational activity into
  verification evidence.
- Made workspace repair planning preserve workspace-owned actions when a linked
  project is selected, while still using project identity to disambiguate
  project-owned actions.

### Fixed

- Prevented concurrent or ambiguous activity stages from receiving fabricated
  artifact-to-stage correlations.
- Prevented Graph identities returned by bounded search from being overlaid on
  a different canonical Graph revision.
- Prevented a workspace-scoped repair action from disappearing solely because
  its blocker evidence identifies an affected linked project.

## [0.67.0] - 2026-08-29

### Added

- Added versioned Live monitor snapshot, fleet, and renderer-neutral Board JSON
  contracts, including `live --once --json --projection board`.
- Added `workspace graph benchmark-suite agent-core.v1 --write --json` with five
  deterministic engineering scenarios, retrieval percentiles, exact-target
  coverage, baseline comparison, and explicit token-measurement provenance.
- Added Live monitor, Board, social SVG capture, benchmark-suite, canonical
  Intelligence loop, and project consumer verification to the enterprise
  real-repository qualification matrix.

### Changed

- Made natural-language Graph ranking require generic architecture intent boosts
  to retain a distinguishing query term when one is present.
- Made generated polyglot Skills retain the exact canonical model signal and
  scoped projects that justified their generation.
- Made the enterprise qualification runner classify strict Intelligence results
  as governed outcomes, preserve Doctor summary mode, support typed non-JSON
  commands, and verify adopted-project consumer entry points.
- Added content-addressed caching for repeat pre-push runtime-contract and
  official-generator dry-run gates while retaining fail-closed invalidation.

### Fixed

- Prevented a generic schema, service, or pipeline boost from outranking an
  authored artifact that matches the user's complete project-specific subject.
- Prevented project provider adapters from duplicating an existing authored
  `AGENTS.md` import while preserving the Workspai-managed host binding.
- Prevented generated high-confidence polyglot Skill decisions from carrying an
  empty signal list or a contradictory unsupported-capability explanation.

## [0.66.0] - 2026-08-28

### Added

- Added project-owned Knowledge Graph artifacts at each registered project's
  `.workspai/reports/workspace-knowledge-graph.json`, while preserving the
  complete workspace aggregate for cross-project consumers.
- Expanded evidence-backed lifecycle planning to Bun, Deno, Kotlin, Scala,
  Clojure, PHP, Ruby, and Elixir projects, including nested runtime units in
  polyglot repositories.

### Fixed

- Made Workspace Model publication atomically commit or roll back the model,
  workspace graph aggregate, and every project graph shard across nested and
  external project roots. Project shards retain only project-owned evidence and
  directly connected boundary entities, preventing full graphs from unrelated
  projects from being copied into the project.
- Made generated project context, agent-entry manifests, and bootstrap receipts
  distinguish the project-owned graph from the workspace aggregate. Agent
  bootstrap now blocks architecture claims when the local graph is missing,
  invalid, stale, tampered, or not the exact canonical project projection.
- Made `workspace graph emit` publish the canonical Workspace Model, aggregate
  Graph, and project Graph projections together; `--refresh-graph` now bypasses
  semantic Graph reuse instead of returning a transient, unpublished result.
- Recognized legacy Compose v1 service maps without weakening modern Compose
  reserved-key handling, so provider applicability cannot silently produce an
  empty topology, and discarded unresolved `depends_on` evidence instead of
  publishing orphan Graph proofs.
- Registered and contract-tested `--plan` and `--runtime` for `workspace run`,
  allowing runtime-unit plans to be inspected without executing project code.
- Accepted natural-language and decimal coverage targets such as `80 percent`
  and `82.5 percentage points` in Goal intent compilation.
- Kept read-only Graph retrieval cryptographically fresh while replacing full
  tracked-file walks with an exact Git index, worktree-diff, and safe untracked
  content fast path; uncertain and non-Git scopes still use complete scanning.
- Separated GraphQL executable documents from server schema contracts in the
  Knowledge Graph. Queries and fragments are now proof-backed consumer symbols
  instead of fabricated APIs, runtime-registration coverage is limited to
  explicitly runtime-served surfaces, and Rails route mounts are recognized.

## [0.65.0] - 2026-08-24

### Added

- Added proof-bounded runtime-generated API registration bindings with separate
  runtime-registration and endpoint-implementation coverage.
- Added repository, declared-external, observed-external, and unknown CI,
  release, and ownership governance profiles to the workspace contract, Model,
  Graph, facts, Analyze, project lens, and agent context.
- Added a portable project test-surface detector and runtime-aware Go lifecycle
  discovery for test, build, run, lint, format, and dependency commands.
- Added contract-enforced repair qualification across 13 runtime adapters, four
  workspace/project boundary types, ten failure families, and six terminal
  recovery paths.
- Added `workspace graph search --kind <entity-kind>` for precise bounded
  retrieval by canonical entity kind.
- Added proof-bounded source-symbol call binding across same-file and proven
  local-import boundaries, leaving ambiguous dispatch explicit for compiler or
  language-server adapters.
- Added project-scope incremental Knowledge Graph reuse based on live input
  fingerprints, with full workspace-control re-evaluation and an auditable
  cache provider receipt.

### Changed

- Expanded project classification for platforms, libraries, extensions,
  desktop applications, multi-command Go repositories, JVM aggregators, and
  native projects with language-binding ecosystems without relying on a
  repository-specific patch.
- Enriched the Workspace Model and Knowledge Graph with runtime units, test
  surfaces, lifecycle capabilities, governance controls, API registration,
  ownership, generated-source, package, and cross-project evidence.
- Made Goal grounding scope-aware and diversity-preserving so project names and
  generic objective words do not crowd source, package, test, lifecycle, and
  API evidence out of the bounded Goal Pack.
- Made Doctor, Analyze, and Readiness apply deployability, health, environment,
  dependency, test, and governance checks according to the detected project
  kind and proven runtime surface.
- Expanded isolated real-world qualification to assert deterministic Model,
  Graph, Doctor, Analyze, Goal, consumer artifact, and publication-safety
  behavior across large polyglot repositories.
- Clarified the canonical workspace and project-local metadata boundaries in
  the README files and added an actual Workspace Graph preview.
- Extended real-world qualification with collision-resistant canonical
  workspace names and project-scoped repair-adapter validation against the
  complete governed runtime matrix.
- Expanded runtime-generated API registration recognition for Next.js route
  manifests/modules and JVM REST action and handler registries.

### Fixed

- Made adoption snapshots include every generated agent entry and repository-
  local symlink target, and require rollback snapshots to match the exact
  canonical file set before restoration.
- Prevented runtime-neutral repositories from becoming false blocking Doctor
  failures while retaining an explicit advisory that runtime coverage is not
  proven.
- Prevented library, platform, plugin, SDK, and monorepo projects from receiving
  service-only deployment, health, migration, or environment requirements.
- Corrected Node, Go, JVM, native, and mixed-runtime lifecycle inference so
  incidental tooling and nested fixtures do not become the primary project
  identity or executable surface.
- Invalidated Workspace Model caches by semantic producer revision so local
  candidates and backports cannot reuse structurally valid but semantically
  obsolete project models under an unchanged package version.
- Bounded dynamic route discovery by runtime, production surface, filename, and
  per-API evidence limits to prevent generic framework symbols from inflating
  topology coverage.
- Excluded shared contract APIs without project ownership from project-local
  runtime-registration coverage, preserving honest coverage on shared-schema
  repositories.
- Prevented generated agent entry projections from becoming Graph source
  evidence or invalidating the Graph that produced them.
- Made large-repository Graph generation and freshness validation hash the
  exact same bounded inventory, including architecture manifests retained
  beyond the ordinary source scan limit.
- Preserved repository-authored provider symlinks across canonical path aliases
  while publishing each bounded project-grounding and host-entry block exactly
  once into a safe repository-local regular-file target.

## [0.64.0] - 2026-08-22

### Added

- Published workspace-profile, executable-kit, runtime, Python-engine, and
  creation-lifecycle semantics through the versioned Create Planner capability
  contract for IDE and agent consumers.
- Added hermetic state isolation for qualification runners and automation so
  test runs cannot read or modify the user's canonical workspace registry.

### Changed

- Made source-structure imports language-aware across JavaScript/TypeScript,
  Python, Rust, C/C++, JVM, .NET, Go, Ruby, PHP, Elixir, Dart, Lua, and R.
  C/C++ project-root includes now resolve to proof-backed header entities.
- Gave same-name monorepo packages distinct identities at their portable
  manifest boundaries while retaining ecosystem/name deduplication for
  external dependencies.
- Made Doctor dependency evidence explicit for aggregate, native, Deno, Cargo,
  Go, Bundler, Mix, and Clojure boundaries instead of overstating what a
  lockfile proves about an environment-specific dependency cache.
- Made Cargo workspaces with explicit default members outrank private Node
  tooling manifests when selecting the primary adopted runtime.
- Made workspace and project creation complete their canonical registry,
  contract, model, graph, agent-context, grounding, and evidence-index sync
  before reporting success. Dependency initialization and strict release
  verification remain explicit operations.
- Made workspace dependency initialization use canonical profile and kit
  metadata. Node, Go, Java, and .NET profiles no longer install the optional
  Python engine because a project exposes generic module support.

### Fixed

- Prevented Rust macros such as `register_extension!` from activating the Deno
  runtime-bridge provider, ignored `unknown` candidates when deciding whether a
  project is polyglot, and required generated-source markers to occur in source
  comments rather than arbitrary string literals.
- Made real-world qualification accept a completed child-process status over a
  non-fatal restricted-runner spawn warning and recognize explicit runtime
  selection as a valid polyglot Goal measurement preflight.
- Removed newly-created partial virtual environments after failed Python setup
  and rebuilt stale Workspai-owned workspace environments whose interpreter
  cannot launch pip.
- Distinguished Git repository initialization, staging, and initial-commit
  failures. Cancelling a configured commit signature now leaves the generated
  files staged and reports that exact state instead of claiming Git init failed.
- Made interactive Python selection explicitly describe the minimum supported
  version. Installer choices now reflect usable Poetry, venv, pip, and pipx
  capabilities; selected methods are honored without blind fallback; and missing
  system modules produce concise preflight guidance without bundled stack traces
  or machine-local paths. Failure receipts include platform-specific installation
  commands and official documentation for Python, venv, pip, pipx, and Poetry.
- Kept installer failures bound to the user's selected method: unavailable
  Poetry now reports Poetry installation paths, while pipx prerequisite guidance
  remains scoped to an explicitly selected pipx flow.

## [0.63.0] - 2026-08-21

### Added

- Added deterministic sequential causal queues for aggregate Studio cards. A
  workspace card can retain multiple blocking findings without widening one
  mutation transaction across unrelated projects or causes.
- Added explicit aggregate-repair and transaction-scope capabilities so IDEs
  and agents can distinguish a presentation boundary from the exact causal
  finding family owned by one repair transaction.
- Added canonical resolution for portable `external/<project>` references,
  allowing registered linked projects to participate in governed checkpoint,
  mutation, reconciliation, verification, and rollback without persisting a
  machine-local project root.

### Changed

- Made Workspace Repair select one blocking finding, one causal action family,
  and one canonical project at a time. After exact verification, fresh evidence
  determines the next queued target instead of reusing a stale aggregate plan.
- Made remediation plans portable for linked projects. Project paths, file
  proofs, transaction targets, and command working directories now use
  canonical external project references, while runtime execution resolves those
  references only inside the registered boundary.
- Made Workspai-owned `npx` repair invocations use `--no-install`, preventing a
  governed repair from fetching an unverified CLI when the required local
  executable is unavailable.
- Made Doctor intent-aware for environment contracts, Python command
  entrypoints, Python and Bun test surfaces, migration applicability, and HTTP
  health applicability.
- Made aggregate repository roots with multiple nested runtimes but no
  root-owned runtime manifest explicit composite boundaries instead of applying
  one nested runtime lifecycle to the complete repository.

### Fixed

- Prevented advisory dependency-baseline commands from becoming false blocking
  dependency-materialization findings when the runtime dependency tree is
  already present.
- Classified non-throwing `ENOENT` audit executions as `tool-unavailable` and
  never as a clean or malformed security result.
- Prevented host and shell variables from producing misleading `.env.example`
  repairs for desktop applications, developer tools, and aggregate platforms.
- Preserved canonical external-project casing across remediation actions,
  transaction stages, checkpoints, and adapters.
- Removed an unnecessary nested-runtime scan for projects that already own a
  root runtime manifest, reducing real Deno Doctor qualification from minutes
  to seconds while retaining cross-runtime evidence.

## [0.62.0] - 2026-08-20

### Added

- Added runtime-aware operational Skills derived from the canonical Workspace
  Model, plus test-evidence and delivery-evidence playbooks when the registered
  project capabilities and artifacts support those workflows.
- Added portable `SKILL.md` projections for `.agents`, GitHub Copilot, Claude,
  Cursor, and Grok skill surfaces while preserving host-native grounding for
  every supported consumer.
- Added safe reconciliation for generated operational Skills: stale
  Workspai-owned projections are removed deterministically, while authored
  Skills and unrelated host customization remain untouched.

### Changed

- Made the canonical agent entry bounded-first. Project manifests, bootstrap
  receipts, project lenses, and the workspace report index now route consumers
  through Goal state, compact context, the Skills index, task-scoped Graph
  search, and targeted live source reads instead of preloading the complete
  Workspace Model and Knowledge Graph.
- Made agent-facing workspace identity portable through `workspace:<name>`;
  runtime resolution may still use absolute paths locally, but durable reports,
  receipts, Skills, and host instructions prohibit their persistence or
  disclosure.
- Standardized generated operational Skills with portable frontmatter and a
  Workspai ownership marker suitable for deterministic regeneration across
  supported hosts.
- Kept complete Model and Graph artifacts as canonical deep evidence validated
  by bootstrap, while removing them from the default consumer read path.

### Fixed

- Preserved backward compatibility for legacy project-entry, project-context,
  and bootstrap-receipt payloads while allowing the new bounded Skills and
  Graph-search route under the same versioned contracts.
- Prevented agent customization reports, MCP design artifacts, project entry
  surfaces, and workspace context from persisting machine-local workspace
  roots.
- Corrected strict JSON Schema branch declarations so AJV can compile the
  backward-compatible bounded-entry contracts during adoption and Agent Sync.

## [0.61.0] - 2026-08-19

### Added

- Enriched `WorkspaceAgentContext` with summary fields from every intelligence
  artifact—impact, doctor, analyze, readiness, verify, explain, and diff—so
  agents get full situational awareness from a single context read.
- Added `replan` decision option to the Workspace Repair Engine, letting the
  model discard a failed plan and generate a fresh proposal for the same target.
- Added enterprise-level agent grounding for Cursor (5 rules + skill), Claude
  (workspace + evidence rules + skill), Windsurf (modern `.windsurf/rules/`
  format), Grok (grounding + evidence), and Amazon Q (workspace rule).
- Made portable grounding skills dynamic and project-aware: skills now include
  real workspace projects, blockers, and safe commands from current evidence.
- Added `safeReadWorkspaceJsonArtifact` helper for schema-validated artifact
  reading in context construction.

### Changed

- Upgraded README documentation with one-liner value proposition, before/after
  comparison, accurate two-level output tree (workspace + project), audience
  table, and MCP server details.
- Added user-friendly introduction to the Workspace Repair Engine documentation
  with a quick example and plain-language explanation.
- Upgraded docs index quickstart to "from zero to value in 60 seconds."
- Enhanced portable provider adapters (Gemini, Qwen, generic AGENTS.md
  consumers) with evidence discipline and answer contract sections.

## [0.60.1] - 2026-08-18

### Fixed

- Added an auditable Goal verification binding receipt so canonical Model and
  Graph evidence refreshed by one CLI-owned verification attempt remains valid
  for the next bounded attempt, while tampered status, unrelated source drift,
  and unmatched fingerprints continue to fail closed.

## [0.60.0] - 2026-08-18

### Changed

- Made test-coverage Goals runtime-bound across intent compilation, preflight,
  verified-goal identity, baseline, and verification. Polyglot scopes now use
  canonical Workspace Model choices and a reproducible `--runtime` binding
  instead of silently selecting or re-detecting a primary runtime.
- Added context-aware Goal scoping: adopted-project and single-project
  invocations bind automatically; multi-project terminals can choose one
  project, a project set, or the workspace; non-interactive consumers receive
  a machine-readable decision and explicit `--scope` choices.

### Fixed

- Reconciled the exact legacy Goal-index drift where `activeGoalId` selected a
  non-actionable planned or active entry, while continuing to reject malformed
  or tampered indexes.
- Prevented activation of Goal Packs that still require clarification,
  measurement evidence, or blocker resolution.
- Prevented managed `.workspai` grounding and report updates from invalidating
  their own Git-backed Model/Graph fingerprint during Goal `--refresh`.
- Prevented mixed-runtime project-set coverage Goals from silently verifying
  only the projects matching one selected runtime. Coverage runtime choices
  must now be canonical for every selected project, otherwise Workspai asks
  the user or agent to split the scope.

## [0.59.1] - 2026-08-17

### Changed

- Made contract delivery consumer-aware before publication: contract-affecting
  commits regenerate and synchronize local mirrors, pre-push requires generated
  CLI outputs to be committed, and consumer mirror drift cannot delay a
  backward-compatible npm delivery.
- Kept consumer release policy independent from CLI schema ownership, so an
  extension can require capabilities from an already published CLI without
  forcing a redundant CLI release.

### Fixed

- Stabilized the Windows coverage lane by bounding filesystem-heavy test
  concurrency, using platform-aware transaction budgets, making temporary
  workspace cleanup retry-safe, and allowing registry-lock acquisition to
  outlive its stale-lock recovery threshold.

## [0.59.0] - 2026-08-17

### Added

- Added a portable canonical-first project entry manifest, adapters for major
  coding-agent hosts, and machine-readable bootstrap/verification receipts that
  fail closed on broken workspace binding, schema, integrity, Model/Graph
  freshness, live input, or active Goal evidence.

### Changed

- Reworked root help around the complete `Understand → Impact → Act → Verify`
  path, outcome-first commands for new users, readable wrapping for long
  examples, and an ownership-grouped command map generated from the same
  runtime inventory consumed by `commands --json`.
- Made managed project grounding route agents through canonical Workspai
  evidence before broad source discovery while preserving authored instruction
  files, symbolic links, and explicit degraded-mode semantics.
- Made `generic` Workspace Intelligence publish one provider-neutral context
  plus every supported host entry surface, and promoted the mandatory Workspai
  gate ahead of authored repository guidance without replacing authored text.
- Distinguished logical workspace identity, project-local `.workspai` paths,
  portable `workspace:` URIs, and runtime-private absolute path resolution in
  every project entry contract and host adapter.

- Enforced ASCII English across authored source, tests, fixtures,
  documentation, release material, and filenames with full-repository and
  staged-content guards; language-neutral Unicode symbols remain supported.
- Kept valid user-defined engineering objectives executable even when the local
  deterministic classifier does not recognize their language or domain. Goal
  categories now tune retrieval and exact verification instead of acting as an
  allowlist; custom outcomes retain the original objective, governed scope,
  evidence bindings, approval, repair, rollback, and attempt policy.
- Extended model-proposal repair to source files in exactly one canonically
  registered linked project while retaining CLI-owned checkpoint, validation,
  verification, and rollback semantics.
- Enforced each Goal Pack's immutable `maxAttempts` policy in CLI verification
  using the durable verified-goal attempt record, so a restarted IDE or agent
  cannot reset the governed execution budget.
- Serialized Goal-bound proposal creation and verification, retained the
  bounded transaction history, and sealed every successful source transition
  with post-repair Model, Graph, stable Graph-input, checkpoint, and closure
  hashes so concurrent retries and unrelated source drift fail closed.
- Published explicit Goal source-transition and durable-attempt capability
  invariants so IDEs can reject older runtimes before a mutation begins instead
  of relying on package-version inference.

### Fixed

- Aligned `workspace verify --json` envelope exit codes with the evaluated gate
  and process exit code, so strict-mode consumers never receive `exitCode: 0`
  for a blocked verification artifact.
- Made Goal retrieval objective-first and relevance-ranked through the canonical
  Graph query engine, with bounded category fallback that cannot fill the agent
  evidence budget before the user's actual request is evaluated.
- Corrected general Goal completion language so Workspace Verify proves safety
  and evidence freshness without being presented as machine proof of an
  arbitrary semantic outcome, and recognized named-project phrasing such as
  `Prepare gRPC for release` as release readiness.
- Prevented Goal plans that still need evidence or confirmation from replacing
  an existing active objective; only `ready-to-plan` entries may become active.
- Deduplicated protected-path decision reasons so consumers receive one stable,
  actionable explanation instead of repeated canonical-evidence errors.
- Kept unchanged live source bindings valid across evidence-only Graph reruns by
  comparing the stable Graph input fingerprint rather than volatile artifact
  timestamps.
- Preserved stale or invalid selected Goals as present in agent bootstrap
  receipts and emitted an exact evidence-refresh command instead of reporting
  the Goal as absent or leaving the agent without a recovery path.
- Made each bootstrap receipt bind its `requiredReadOrder` to the resolved host
  (or `all` during a complete host audit) instead of routing every consumer
  back through the provider-neutral `generic` bootstrap step.

### Security

- Kept linked-project repair fail-closed for absolute, unregistered, sibling,
  parent, and symbolic-link boundaries; portable execution paths remain durable
  CLI identity and must be projected project-relative by consumers.
- Prevented agent entry manifests and bootstrap receipts from emitting
  machine-local absolute paths; contract and integrity validation now happens
  before an agent may claim complete architecture or verification.
- Classified the explicit workspace resolver's absolute paths as runtime-only,
  non-portable data that agents must not persist, disclose, or copy into shared
  output.

## [0.58.0] - 2026-08-16

### Added

- Added the governed `goal <intent>` front door with immutable Goal Packs,
  consumer handoffs, deterministic retrieval anchors, measurement-capability
  preflight, and an agent-discoverable active-goal lifecycle index.
- Added explicit Goal lifecycle controls for status, list, activate, cancel,
  deterministic verification preparation, and CLI-owned verification; repair
  proposals may bind to an active Goal without widening its project scope.
- Unified all successful Goal lifecycle JSON responses behind the published
  `workspai.goal-lifecycle-result.v1` contract and made lifecycle failures use
  operation-specific machine-readable error codes.

### Changed

- Made Goal integrity semantics explicit: structural Model hashes and canonical
  JSON Graph/Goal hashes are distinct from the stable Goal identity fingerprint.
- Hardened Goal lifecycle recovery and state invariants: successful
  prepare/verify flows retain one selected objective, verified completion clears
  it, stale goals remain listable/cancellable, and malformed or duplicate index
  entries fail closed.
- Added strict option exclusivity, empty-scope and empty-retrieval blocking,
  broader local-path/secret rejection, shell-safe generated commands, and
  permanent real-repository Goal qualification scenarios.
- Sealed canonical Model/Graph freshness after CLI-managed agent grounding so
  a completed Intelligence chain cannot invalidate itself before Goal, Graph,
  IDE, or agent consumers read it.
- Made real-world qualification snapshot-first and added cumulative
  workspace-scoped Goal assertions without retaining raw output or local paths.

## [0.57.0] - 2026-08-15

### Changed

- Reworked Doctor's human output around an authoritative verdict and separate
  blocking, advisory, unknown, contradiction, and not-applicable accounting;
  the legacy percentage is now explicitly a diagnostic pass rate rather than a
  workspace health claim.
- Added independent project archetype classification so libraries, SDKs,
  plugins, monorepos, and cross-language platforms do not receive service-only
  migration, health-endpoint, environment, or boot-entrypoint warnings.
- Made Doctor's default terminal output summary-first, portable-path safe, and
  remediation-plan first; `--verbose` retains full probe and lifecycle detail.
- Made source-structure extraction resolve local imports against the complete
  bounded fingerprint inventory while retaining a smaller extraction sample,
  reducing false unresolved edges in large repositories without unbounded
  graph growth.
- Made multi-term graph retrieval require meaningful term coverage before a
  generic service/API intent boost can qualify a result.
- Added versioned `workspai.adopt-effects.v1` preview data so adoption consumers
  can show project metadata, repository-control reconciliation, and downstream
  workspace intelligence operations before writing.
- Added reproducible isolated and cumulative real-world qualification harnesses
  for polyglot repositories and the read-mostly enterprise command surface.
- Made qualification reports publication-safe by default: machine-specific
  roots are mandatory runtime inputs, project identifiers are anonymized, raw
  command output and invocation paths are omitted, and a fail-closed guard
  rejects local paths before a report can be written.
- Made nested runtime composition first-class across adoption, Doctor, project
  metadata, and command capabilities; composite repositories now state when
  lifecycle coverage belongs only to the primary runtime adapter.
- Added bounded JSON receipts for full `workspace graph emit` and
  `workspace contract graph` exports when `--output` is supplied, preventing
  large graph artifacts from flooding agent, IDE, or CI stdout buffers.

### Fixed

- Fixed `doctor workspace` and `doctor --workspace` failing to resolve the
  canonical workspace when invoked from an adopted or linked project.
- Fixed managed project grounding recreating an intentionally deleted tracked
  `AGENTS.md` file.
- Fixed re-adopt dry runs reporting that workspace commands could not resolve
  even when the existing project binding was valid.
- Fixed strict Workspace Intelligence summaries reporting zero blocking reasons
  without identifying that strict policy had gated advisory or incomplete
  evidence.
- Fixed local import relations targeting source files outside the extraction
  sample producing missing target entities.
- Fixed adoption following or replacing authored `AGENTS.md` symbolic links;
  repository symlinks are preserved while portable project grounding remains
  available under `.workspai`.
- Fixed empty manifest identifiers producing schema-invalid Knowledge Graph
  entity labels; providers now reject empty identifiers and the graph state
  enforces non-empty labels and aliases as a final invariant.
- Fixed snapshot create, list, inspect, and restore failures emitting human
  prose under `--json`; failures now use the shared versioned operation-error
  envelope for CI, IDE, and agent consumers.
- Updated the transitive development-toolchain `nanoid` dependency to the
  patched release so both production and full npm audits report zero known
  vulnerabilities.
- Fixed canonical Git containment checks across macOS physical-path aliases and
  Windows cross-drive workspace paths so managed grounding preserves authored
  tracked deletion without misclassifying unrelated repositories.
- Restored the complete cross-platform native dependency lock and added
  install/pre-push validation derived from Rolldown, Rollup, and esbuild
  metadata, preventing platform-pruned locks from reaching build or test
  startup.

## [0.56.0] - 2026-08-11

### Added

- Added a universal Doctor diagnosis boundary with stable finding identities,
  causal groups, confidence, proof bindings, repair disposition, explicit
  unknowns, contradictions, and six-domain completeness.
- Added versioned Doctor capability, validation, diagnosis, summary, and receipt
  contracts for CLI, IDE, CI, and agent consumers.
- Added a 17-adapter, 44-framework capability registry and a deterministic
  170-case validation corpus with explicit platform and limitation metadata.
- Added `doctor capabilities` filters, validation, and governed artifact output,
  plus bounded `--json=summary` and cache-bypassing `--fresh` Doctor modes.
- Added a live-input fingerprint to every persisted Knowledge Graph. Git
  worktrees use a bounded `git-worktree-v2` signature and other sources use a
  content-Merkle fallback, so read queries reuse persisted graphs only while
  their model, proofs, project scopes, and source contents still match.
- Added `--refresh-graph` as an explicit bypass for persisted graph retrieval,
  plus project-scoped Graph search and benchmark execution.
- Added proof-backed C/C++ language, CMake/Bazel package, runtime-unit, and
  lifecycle-stage graph coverage, including CMake and Meson fleet plans.
- Added Protocol Buffers service/message identity variants and cross-language
  protocol bindings without collapsing distinct definitions that share an FQN.
- Added bounded agent search projections with explicit omission budgets for
  entities, relations, proofs, aliases, attributes, and proof references.

### Changed

- Made Readiness, Verify, remediation planning, and Repair consume the canonical
  Doctor diagnosis rather than independently interpreting legacy issue strings.
- Made not-applicable checks non-inflating and stale or unobserved providers
  explicit unknowns instead of implied success.
- Kept multi-project remediation actions attached to their diagnosis finding and
  causal key through planning and transaction closure.
- Bound missing verification evidence to the exact step `sourceCommand` and
  `sourceArtifact` so consumers refresh the correct producer.
- Made re-adoption refresh Workspai-managed runtime, framework, kit, registry,
  and workspace-contract metadata instead of retaining stale detection state.
- Made broad architecture queries intent-aware and project scope
  relation-aware, so shared APIs, schemas, owners, pipelines, and language
  bridges remain discoverable without leaking unrelated project facts.
- Made `workspace run` discover polyglot runtime units and support dry planning
  with `--plan` plus runtime selection with `--runtime <runtime>`.
- Made graph benchmarks resolve portable `external/<project>/...` proof paths
  through the workspace contract for linked projects.
- Made pre-commit staged and read-only, and consolidated pre-push validation so
  full tests, builds, contracts, and conformance gates do not run repeatedly.

### Fixed

- Fixed generic `run-analyze` guidance being attached to missing project
  init/test/build/start evidence owned by `workspace run`.
- Fixed unrelated causal findings leaking into a selected repair transaction or
  preventing truthful target closure.
- Fixed advisory dependency subjects and not-applicable probes being counted as
  blocking vulnerabilities or warnings.
- Fixed fresh Doctor runs reusing stale project scan state beyond the governed
  cache boundary.
- Fixed backward-compatible CLI releases automatically raising the extension
  compatibility floor and creating artificial cross-repository drift.
- Fixed root CMake/Meson C/C++ repositories being downgraded to `unknown` or a
  secondary binding runtime when nested Python or Node manifests were present.
- Fixed C++ headers being classified as C in C++-primary repositories and fixed
  empty generated graph labels that violated the graph contract.
- Fixed scoped search excluding workspace-level shared entities connected to
  the selected project and fixed same-FQN Protobuf definitions being merged
  into ambiguous identities.
- Fixed Analyze, Doctor, Workspace Run, and graph benchmarking treating linked
  external projects as absent or resolving their portable artifacts beneath
  the central workspace directory.
- Fixed re-adopt terminal output showing `Stack: unknown` when the detected
  runtime/framework supplied a truthful display label.
- Fixed Git-backed graph fingerprints falling back to content hashing when
  macOS `/var` aliases or Windows workspace junctions made the logical scope
  path differ from Git's physical worktree path.

### Verification

- The complete restricted-environment suite produced 2,413 passes and 8
  explicit skips. Seven loopback-listener cases were environment-blocked; all
  three owning suites passed 60/60 when rerun with loopback access.
- 234 focused adoption, lifecycle, model, graph, query, consumer, and contract
  tests passed across 10 files.
- The 170-case Doctor validation corpus passed across all 17 runtime adapters.
- Type checking, linting, formatting, contract synchronization, contract
  parity, and documentation validation passed.
- A nine-project polyglot fixture exercised the complete Workspace Intelligence
  chain and a typed, approval-bound Repair plan.
- A real linked gRPC repository produced 4,692 entities, 5,287 relations, and
  7,332 proofs with 100% proof coverage, zero conflicts, zero unknowns, and a
  non-truncated 10,439-file live-input fingerprint. Its bounded benchmark read
  all 1,062 proof artifacts and reduced the estimated query payload from
  2,644,948 to 4,665 tokens (99.82%; results vary by workspace and query).

## [0.55.1] - 2026-08-08

### Changed

- Added typed decision causes for missing executables, unsupported adapters,
  failed preconditions, risk approval, policy exceptions, and source repairs so
  IDE and agent consumers can present the next safe action without parsing prose.
- Made multi-project Doctor repairs publish workspace scope unless one exact
  project is selected, preventing follow-up work from being routed to an
  arbitrary project.
- Added explicit release verdict, evidence freshness, and blocking posture to
  Workspace Explain reports.

### Fixed

- Fixed `needs-attention` Explain evidence with zero blocking reasons being
  rendered as a release blocker by downstream consumers.
- Fixed repair transactions exposing only a human-readable decision reason,
  which forced extensions and agents to guess whether a missing tool, policy
  exception, source repair, or approval was required.
- Fixed a Doctor transaction spanning multiple projects being advertised as
  project-scoped without an exact project identity.

### Verification

- Focused Explain, repair capability, and Repair Engine contract tests passed.
- Type checking, contract synchronization, CLI/extension contract parity, and
  package validation passed.

## [0.55.0] - 2026-08-07

### Changed

- Made approval bind to the complete semantics of every selected causal action
  and refresh the exact card producer before checkpoint or mutation.
- Made Python dependency materialization select Poetry, uv, or a project-local
  `.venv` from the declared project surface instead of assuming one manager.
- Replaced the unused big-library size preset with the file-only size plugin,
  preserving the bundle budget without its browser-time dependency chain.

### Fixed

- Fixed missing Python launchers leaking a raw `--version exited with code
undefined` failure instead of the actionable `PYTHON_NOT_FOUND` diagnostic.
- Fixed `workspace repair capabilities --project <name>` inspecting the
  workspace root instead of the selected managed or externally linked project.
- Fixed the final agent report index being published before Explain and the
  canonical run receipt existed, which could expose stale `exists: false`
  entries immediately after a completed Workspace Intelligence run.

### Verification

- Full CLI tests passed across 215 test files with 2,328 passing tests and 8
  explicit skips; type checking, documentation gates, contract synchronization,
  package validation, bundle limits and zero-vulnerability npm audit passed.

## [0.54.0] - 2026-08-07

### Added

- Added typed `dependency-materialization` repair transactions for projects
  whose declared dependencies exist but installed dependency state is missing.
- Added Doctor repair capabilities that carry project scope, package-manager
  invocation, risk, approval, transaction kind, and canonical verification
  requirements to downstream consumers.
- Added explicit repair adapters and executable preconditions for npm, pnpm,
  Yarn, Bun, Poetry, uv, pip, Go, Cargo, Composer, Bundler, Mix, Deno, dotnet,
  Maven, Gradle, Leiningen, and sbt project surfaces.
- Added target-aware transaction receipts with separate target status,
  workspace status, and remaining target-action identifiers.

### Changed

- Made Doctor remediation planning prioritize blocking findings and exclude
  unrelated advisory actions from the selected repair transaction.
- Made dependency materialization complete reconcile, audit, declared tests,
  declared build, and strict Workspace Intelligence verification without
  requiring a causal manifest or lockfile mutation.
- Made canonical verification evaluate transaction closure against the selected
  target while retaining unrelated workspace blockers as workspace evidence.
- Made unavailable conditional tooling fail closed with an explicit decision
  instead of falling through to shell or model inference.
- Kept new v1 verification receipt fields optional for backward-compatible
  loading while requiring the current engine to write them on new executions.

### Fixed

- Fixed a successful dependency install being rejected because no source file
  needed to change.
- Fixed advisory coverage or quality actions blocking a Doctor security or
  dependency-materialization transaction.
- Fixed a repaired project being rolled back or left blocked solely because a
  different project still failed the workspace-wide gate.
- Fixed Maven and Gradle executable normalization on Windows and executable
  basename handling across platforms.
- Fixed multi-runtime repair planning depending on npm-specific assumptions or
  first-project selection.

### Verification

- Full CLI tests passed across 215 test files with 2,317 passing tests and 8
  explicit skips; type checking and focused repair-engine suites passed.
- Contract synchronization, shared-contract parity, and CLI/extension contract
  parity passed.
- A real NestJS workspace repair installed 849 packages, completed a clean
  audit, passed 6 Jest suites and 10 tests, passed the production build, and
  closed the selected target while truthfully retaining an unrelated workspace
  blocker.

## [0.53.0] - 2026-08-06

### Added

- Added the CLI-owned `workspace repair` engine with durable `capabilities`,
  `plan`, `propose`, `approve`, `execute`, `resume`, `status`, `list`, `decide`,
  `rollback`, and `cancel` actions.
- Added published repair-capabilities, Studio card-repair, proposal, and
  transaction contracts for CLI, IDE, CI, and agent consumers.
- Added immutable plan hashes, executable/source preconditions, explicit
  approval, bounded file checkpoints, durable stage events, owner locking, and
  strict canonical verification.
- Added guarded model proposals for bounded complete-file writes and deletes
  plus structured audit, test, and build invocations.
- Added package-manager-aware repair adapters for Node, Python, Go, Rust,
  Composer, Bundler, Elixir, Deno, .NET, Maven, and Gradle project surfaces.
- Added multi-adapter project planning and a runtime acceptance matrix that
  distinguishes full, conditional, and unsupported repair paths.

### Changed

- Made the CLI the only authority that may execute, reconcile, verify, close,
  or roll back a workspace repair transaction.
- Made dependency-manifest proposals inherit reconcile, audit, declared test,
  declared build, and strict Workspace Intelligence verification stages.
- Made required executable resolution part of both planning and immediate
  pre-execution validation, expiring stale approvals instead of starting a
  partial transaction.
- Made RapidKit Core optional in Doctor unless the current workspace actually
  requires the Python-backed engine.
- Aligned runtime command contracts, artifact catalogs, Doctor documentation,
  Workspace Run documentation, and consumer compatibility inventories with the
  executable CLI surface.

### Fixed

- Fixed Studio consumers needing to recreate repair execution rules or infer
  completion from a source edit alone.
- Fixed concurrent repair writers and unsafe lock stealing by introducing a
  workspace owner lock with live-process checks.
- Fixed rollback restoring over externally changed files or unverified backups;
  conflicts now produce an explicit decision instead.
- Fixed path, symbolic-link, Git-internal, evidence-artifact, dependency-tree,
  secret-file, and stale-source proposal escape paths.
- Fixed multi-runtime stage identifier collisions and cross-ecosystem Doctor
  actions triggering an unrelated adapter.
- Fixed Doctor missing a workspace-local RapidKit Core installation when run
  from a nested project.
- Fixed transient Windows `EPERM`/contention failures and stale or malformed
  canonical artifact lock handling.

### Verification

- Full CLI tests, coverage, type checking, formatting, linting, production
  build, contract generation, shared-contract parity, runtime acceptance, and
  CLI/extension integration passed.
- Package metrics reported 81% coverage, zero ESLint errors, and zero known
  dependency vulnerabilities.

## [0.52.3] - 2026-08-03

### Changed

- Made Governance Pipeline Doctor stages snapshot their exact policy profile
  and project-level blockers before later stages can refresh shared evidence.
- Made workspace Readiness evaluate every runtime represented by registered
  projects instead of reducing a polyglot workspace root to an unknown runtime.
- Made artifact remediation plans derive ordered project-scoped producers from
  missing or stale Workspace Verify evidence and run them without recursively
  re-entering blocked aggregate gates.
- Made aggregate readiness, verification, and pipeline actions declare their
  non-invasive upstream remediation dependencies.
- Made long-lived `workspace run start` stages use bounded startup verification:
  configured framework health checks when available and a finite liveness smoke
  otherwise, followed by deterministic process cleanup.
- Refreshed the release toolchain dependency graph to patched `brace-expansion`,
  `fast-uri`, `ip-address`, and `postcss` releases.

### Fixed

- Fixed Pipeline evidence collapsing actionable Doctor failures into the
  generic `doctor workspace gate failed` message.
- Fixed Workspace Verify remediation plans that only reran the aggregate gate
  instead of producing missing `init`, `test`, `build`, or `start` evidence for
  the affected project.
- Fixed runtime pin blockers that lacked explicit `setup` and ordered
  `bootstrap` remediation actions.
- Fixed aggregate gate reruns being presented before their contract-owned root
  actions had been addressed.
- Fixed service start verification waiting for a permanent process until the
  generic stage timeout instead of producing bounded, reusable evidence.
- Fixed exact root overrides retaining vulnerable transitive releases after a
  normal `npm audit fix` transaction.

### Verification

- Full CLI suite completed across 214 test files; 207 files passed in the
  restricted run, and the 3 local-HTTP files blocked by sandbox socket policy
  passed 60/60 when rerun with loopback access. Four files remain explicitly
  skipped.
- TypeScript, focused Pipeline/Readiness/Workspace Run/remediation tests,
  contract synchronization, CLI/extension contract parity, and production
  build passed.
- `npm audit --audit-level=high` reports zero known vulnerabilities.
- The updated CLI was exercised against a real multi-project workspace: the
  Pipeline persisted the `release` Doctor profile, ten project-level Doctor
  blockers, and the separate Python toolchain readiness blocker.

## [0.52.2] - 2026-08-02

### Changed

- Made npm dependency remediation compare exact candidate versions with the
  installed versions recorded in the project lockfile before advertising a
  repair path.
- Made repeated npm audit records converge on one stable, sorted remediation
  candidate while preserving the most conservative breaking-change risk.
- Made unresolved direct and transitive advisories retain structured owner,
  constraint, replacement, exception, and upstream-wait resolution evidence.
- Made supported non-Node audit findings use the same guarded resolution model
  while preserving each runtime's native manifest, lock/baseline, and scanner.

### Fixed

- Fixed downgrade-only or already-installed npm candidates being exposed to
  Studio as actionable dependency repairs.
- Fixed one logical npm repair candidate appearing multiple times when both a
  direct package and a transitive advisory reported the same resolution.
- Fixed invalid dependency candidates causing repeated Resume attempts even
  though no compatible source repair could close the Doctor blocker.
- Fixed Doctor treating “no direct automatic fix” as “no compatible source
  path” before guarded compatibility discovery and transaction verification.

### Verification

- Dependency-audit tests cover downgrade-only, already-installed, duplicated,
  transitive-owner, safe-range, multi-ecosystem, compatible, mixed,
  breaking-only, unavailable, and clean outcomes.
- Version alignment, release-document validation, type checking, formatting,
  and focused Doctor dependency tests passed.

## [0.52.1] - 2026-08-02

### Changed

- Made Doctor distinguish compatible dependency repairs from breaking-only,
  mixed, unavailable, and unknown remediation paths.
- Made dependency repair intent a freshly derived policy on every Doctor run,
  preventing cached scans from retaining an obsolete automatic action.
- Made remediation plans preserve non-executable dependency decisions as
  explicit `manual-review` steps with project scope, risk, transaction, and
  verification context.
- Extended project and workspace Doctor evidence contracts with normalized
  remediation disposition and candidate details for CLI, IDE, CI, and agent
  consumers.

### Fixed

- Fixed npm audit payloads with boolean `fixAvailable` values being ignored or
  misclassified.
- Fixed breaking-only dependency paths being exposed as safe automatic fixes.
- Fixed review-required Doctor capabilities being hidden from remediation
  plans when no executable safe command existed.
- Fixed stale derived repair intent taking precedence over the current Doctor
  capability classification.

### Verification

- Full CLI suite: 2,257 tests passed across 210 test files, with 8 explicit
  skips and no failures.
- Doctor dependency-audit, surface-probe, remediation-plan, canary, and schema
  suites cover compatible, mixed, breaking-only, unavailable, cached, and
  manual-review outcomes.
- Contract synchronization, shared-contract parity, and parity snapshots
  passed.

## [0.52.0] - 2026-07-31

### Added

- Added durable Verified Engineering Goals with `workspace goal
plan|status|verify` for `release-readiness`, `dependency-security`, and
  `test-coverage` outcomes.
- Added workspace- and project-scoped goal contracts that preserve success
  criteria, safety constraints, baseline measurements, progress, evidence,
  next actions, and a governed final verdict.
- Added bounded multi-ecosystem dependency baselines with manifest and lockfile
  hashes, Node dependency-range snapshots, path validation, and explicit
  controls for breaking or forced changes.
- Added the public
  `workspai.doctor-dependency-repair-transaction.v1` contract with required
  reconcile, audit, test, build, and canonical verification stages.
- Added project-aware dependency repair transactions to Doctor evidence,
  remediation plans, and Studio blocker handoff contracts.
- Added contract-validated Discord release announcements, a shared release
  document parser, a release-product catalog, and a GitHub Actions workflow
  that can safely create or update one announcement per published release.

### Changed

- Made dependency repair completion require manifest/lockfile consistency,
  clean focused audit evidence, declared tests, declared build, and canonical
  Workspace Intelligence verification.
- Made Verified Goal verification reuse the canonical intelligence chain and
  publish `.workspai/reports/verified-goal-last-run.json` as part of the
  governed artifact set.
- Made remediation plans retain the affected project, ecosystem, commands,
  ordered transaction, and verification requirements instead of reducing a
  dependency blocker to generic evidence refreshes.
- Extended runtime command, published-contract, extension-compatibility,
  artifact, and Workspace Intelligence chain contracts with Verified Goal and
  dependency-transaction capabilities.
- Made GitHub release notes and Discord announcements consume the same
  versioned release document and validated announcement metadata.
- Kept the full official-generator matrix independent from npm publishing while
  retaining the focused primary generator smoke as the required release gate.
- Bumped the monorepo root, `workspai`, and `wspai` packages to `0.52.0`, and
  aligned the alias dependency on `workspai@0.52.0`.

### Fixed

- Fixed dependency repair flows that could treat a manifest-only edit as a
  completed source repair and run full workspace verification before the
  lockfile and installed dependency tree were reconciled.
- Fixed Doctor remediation output that omitted actionable, project-scoped
  transaction state for dependency-security blockers.
- Fixed canonical report-path and schema literals for Verified Goal status by
  deriving them from the Workspace Intelligence artifact registry.
- Fixed producer-binding guards so every canonical artifact path and schema is
  represented exactly once in the runtime registry.
- Fixed action-scoped Help so `workspace goal ... --target` describes a test
  coverage percentage instead of inheriting an unrelated target description.

### Verification

- Full CLI suite: 2,248 tests passed across 209 test files, with 8 explicit
  skips and no failures.
- Verified-goal tests cover all goal kinds, workspace/project scope, coverage
  targets, dependency safety baselines, breaking-change policy, persisted
  status, resumption, and canonical chain integration.
- Doctor and remediation tests cover transaction creation, project identity,
  stage order, contract parity, and Studio handoff.
- Workspace Intelligence runtime conformance passed 11 stages with 16 governed
  artifacts; all 12 adversarial groups passed.
- TypeScript, ESLint, format, Markdown links, documentation drift/examples,
  GitHub release-note and Discord announcement validation, package size,
  alias smoke, generated/mirrored contracts, and CLI/extension parity passed.
- `npm audit --audit-level=moderate` reported zero vulnerabilities.

## [0.51.0] - 2026-07-28

### Added

- Added explicit Knowledge Graph provider applicability so current runs
  distinguish `passed`, `partial`, `skipped`, and `failed` providers without
  presenting non-applicable sources as discovered evidence.
- Added deterministic stopword filtering and inverse-document-frequency
  weighting to bounded graph search while preserving exact identity, label,
  alias, proof, and stable-order guarantees.
- Added logical interface reconciliation for duplicated contract copies while
  retaining separate source-file entities and proofs.
- Added nested runtime-candidate discovery for adopted polyglot monorepos.
- Added a contract-driven official-generator smoke matrix with per-generator
  artifact, metadata, registry, build, and Doctor validation.
- Added a profile-aware, lifecycle-synchronized workspace `README.md` and a
  concise terminal receipt for workspace creation.

### Changed

- Made graph quality count applicable-but-empty providers, bounded scans,
  unresolved source relations, and binding gaps as explicit unknowns.
- Made workspace creation and lifecycle sync source the displayed
  `Understand → Change → Evidence → Gate → Ground → Distribute → Explain`
  sequence directly from the versioned chain contract.
- Made workspace README synchronization preserve user-authored content and
  update only the Workspai-managed section.
- Made Doctor preserve Electron as `desktop` and VS Code extensions as
  `extension` instead of applying unrelated frontend gates.
- Made newly generated typed Doctor repairs use the `workspai:` namespace while
  retaining legacy-token parsing for durable-session compatibility.
- Synchronized canonical FastAPI and NestJS template changes from RapidKit
  Core.
- Bumped the monorepo root, `workspai`, and `wspai` packages to `0.51.0`, and
  aligned the alias dependency on `workspai@0.51.0`.

### Fixed

- Fixed graph quality reports that could show complete provider execution while
  applicable Kubernetes, CODEOWNERS, CI, infrastructure, or decision sources
  produced no evidence.
- Fixed natural-language graph queries where common words could outrank rare,
  relevant project terms.
- Fixed repeated logical API/service results consuming a disproportionate
  share of bounded retrieval results.
- Fixed profile changes that updated workspace registry identity without
  synchronizing the canonical workspace contract profile.
- Fixed Electron Doctor output that reported a Vite frontend and warned about
  missing `dev`/`build` scripts despite valid Electron Forge
  `start`/`package`/`make` commands.
- Fixed repeated Doctor Quick Fix commands in human and machine-readable
  outputs.
- Removed duplicated, runtime-specific post-create guidance that obscured the
  Workspace Intelligence result.

### Verification

- Graph suites cover provider applicability, unknown accounting, identity
  reconciliation, natural-language ranking, nested runtime discovery,
  profile synchronization, and model/hash binding.
- Creation and Doctor suites cover the managed README, compact receipt,
  lifecycle refresh, desktop/extension taxonomy, repair compatibility, and
  deduplicated fixes.
- A real 10-project polyglot workspace exercised Model, Graph search/evidence,
  project and workspace Doctor, sync, and the strict intelligence chain.
- TypeScript, lint, format, documentation, contract, package, and full CLI
  suites remain release gates.

## [0.50.0] - 2026-07-27

### Added

- Added first-class project entry contracts and a validated, gitignored
  `.workspai/workspace-link.local.json` so workspace-aware commands can resolve
  the canonical workspace from an adopted, imported, or created project.
- Added portable project grounding and
  `.workspai/reports/project-context-agent.json` with bounded identity,
  commands, topology, related projects, APIs, deployment/test surfaces,
  blockers, proof paths, and Model/Graph freshness.
- Added graph-aware Doctor diagnosis with project roots, structural paths,
  impact candidates, proofs, verification targets, and explicit evidence
  freshness/availability states.
- Added versioned ingestion plan/result contracts for local paths, Git
  repositories, project archives, and workspace archives.
- Added Backend, Frontend, Desktop, and Extension kit categories plus
  Rust/Axum, Tauri, Electron Forge, VS Code Extension, and Laravel creation
  flows.
- Added `project coverage --run --target <percent> --strict --json` and a
  versioned project test-coverage artifact contract.
- Added explicit workspace archive capability, manifest, and operation-result
  contracts for verify, doctor, import, and hydration flows.

### Changed

- Made successful workspace/project creation, adoption, import, connection, and
  registry sync refresh the canonical Model, model-bound Knowledge Graph,
  project lenses, report index, grounding, and supported agent surfaces.
- Made official ecosystem generators request their latest stable channel while
  recording resolved generator/runtime evidence and enforcing host
  compatibility.
- Made current-folder workspace registration foundation-only; non-Python
  project creation no longer installs the optional Python engine or Poetry.
- Deepened Doctor runtime-native dependency, security, test, quality,
  deployment, migration, and health probes across supported project families.
- Strengthened the Model/Graph artifact-set lock, structural hash binding,
  rollback behavior, project topology, facts, proofs, and incremental
  invalidation boundaries.
- Simplified root CLI Help around the product lifecycle, canonical
  Model-to-Graph architecture, and command discovery while keeping detailed
  command help and `commands --json`.
- Bumped the monorepo root, `workspai`, and `wspai` packages to `0.50.0`, and
  aligned the alias dependency on `workspai@0.50.0`.

### Fixed

- Fixed project-local workflows that previously required users or agents to
  discover and change into the workspace root manually.
- Prevented machine-local absolute workspace paths from leaking into portable
  grounding, project context, commits, or agent evidence.
- Fixed lifecycle gaps where a newly created, adopted, or imported project
  could be registered without refreshing downstream intelligence consumers.
- Fixed nested workspace creation so a child workspace cannot be accidentally
  created inside the active workspace boundary.
- Fixed non-Python creation paths that incorrectly initialized Poetry or
  installed RapidKit Core while only establishing a Workspai foundation.
- Fixed ambiguous create/import/adopt routing with explicit ingestion
  classification and deterministic project/workspace ownership decisions.
- Fixed Help noise that repeated global setup, observability, project, and
  quickstart sections under unrelated subcommands.
- Isolated enterprise prepack creation and registry smoke tests from the
  publisher's real home and Workspai registry.

### Verification

- Full CLI suite: 2,218 tests passed across 205 test files, with 8 explicit
  skips and no failures.
- Project-entry, graph-aware Doctor, ingestion, archive, categorized-kit,
  latest-stable generator, project-coverage, project-grounding, and
  Model/Graph atomicity suites cover the new public boundaries.
- TypeScript, ESLint, format, documentation, package, generated/mirrored
  contracts, runtime conformance, and cross-platform invariants remain in the
  release validation path.

## [0.49.0] - 2026-07-25

### Added

- Added the public `workspace-graph-stream.v1` contract for transport-neutral,
  revision-safe graph snapshots, deltas, progress, quality, invalidation,
  resynchronization, lifecycle, heartbeat, and error events.
- Added `workspace watch --graph-stream --json` so IDEs and other long-running
  consumers can hydrate once and receive bounded Knowledge Graph changes
  without repeatedly loading the complete graph.
- Added graph-stream capability and contract discovery to the runtime command
  inventory, published contract catalog, extension compatibility contract, and
  artifact documentation.
- Added a repository-wide brand contract that protects canonical Chistiq,
  Workspai, repository, documentation, support, and contribution references.
- Added a release-note generator and validation gate for publishing the exact
  versioned release document as the GitHub Release body.

### Changed

- Moved Workspai repository ownership, issue, discussion, contribution, image,
  and release links from RapidKit Labs to Chistiq while preserving the
  Workspai product and npm package identities.
- Simplified existing-project onboarding: `workspai adopt .` now creates or
  reuses a minimal default workspace and prints the exact workspace shell step
  and canonical intelligence command to run next.
- Made `generic` the vendor-neutral agent example while retaining the supported
  agent-specific output selectors.
- Reworked root, CLI, alias, scenario, workspace-operation, Doctor, CI, and
  runner documentation around plain-language user paths and canonical
  `.workspai` evidence.
- Bumped the monorepo root, `workspai`, and `wspai` packages to `0.49.0`, and
  aligned the alias dependency on `workspai@0.49.0`.

### Fixed

- Fixed GitHub Release links so every release points to its tag-bound document
  under `packages/cli/releases` instead of a nonexistent repository-root path.
- Hardened release validation to reject relative, noncanonical, mismatched-tag,
  and missing-current-version release-note links before publishing.
- Fixed workspace-watch integration so each emitted event can expose its
  authoritative in-memory model to the graph-stream publisher without
  introducing a second model source of truth.
- Fixed onboarding examples that implied users must manually create a workspace
  before adopting an existing project.
- Fixed Windows and cross-platform test assumptions in frontend creation,
  offline scaffold, networking, and phase-three CLI coverage.

### Verification

- Full CLI suite: 2,088 tests passed across 194 test files, with 8 explicit
  skips and no failures.
- Graph-stream schema and publisher tests cover initial snapshots, hash-linked
  deltas, revision continuity, proof timestamp stability, and resync events.
- Release-note tests cover canonical GitHub body generation and fail-closed
  aggregate-link validation.
- Published and mirrored command/contract inventories include the graph-stream
  surface for CLI, CI, IDE, and extension consumers.

## [0.48.0] - 2026-07-22

### Added

- Added a governed Workspace Intelligence evaluation workflow with
  `workspace eval init`, `record`, `status`, `report`, and `compare` for
  measuring retrieval payloads and model-usage observations without making
  unsupported universal token-saving claims.
- Added portable Knowledge Graph exports for JSON-LD, GraphML, and GEXF, plus
  typed entity, evidence, path, search, benchmark, and change-overlay surfaces.
- Added versioned evaluation, evaluation-comparison, and model-usage-event
  contracts and registered their artifacts for CLI, CI, IDE, MCP, and agent
  consumers.
- Added a documentation content contract and stronger drift guards covering
  Graph commands, Evaluation artifacts, runtime selectors, source-of-truth
  boundaries, examples, and README command smoke tests.

### Changed

- Expanded the machine-readable Workspace Intelligence architecture and
  runtime command-surface contracts so Graph and Evaluation capabilities are
  discoverable from the same contract inventory used by the CLI.
- Clarified that the Workspace Model is the system source of truth, while the
  evidence-backed Knowledge Graph is a deterministic, model-bound derived
  representation with multiple portable projections.
- Reworked the root and CLI READMEs around user goals, the canonical lifecycle,
  generated evidence, consumer paths, and verifiable claim boundaries.
- Expanded the `wspai` alias README with installation guidance, delegation
  semantics, canonical state behavior, and direct documentation links.
- Bumped the monorepo root, `workspai`, and `wspai` packages to `0.48.0`, and
  aligned the alias dependency on `workspai@0.48.0`.

### Fixed

- Fixed CLI validation for the documented Graph options:
  - `workspace graph search --limit`
  - `workspace graph overlay --from`
- Fixed architecture-contract drift that omitted current Graph query/export
  commands and the complete Evaluation capability and artifact inventory.
- Removed stale documentation language that described the current graph as a
  dependency-only or JavaScript/TypeScript-only view.
- Made `--skip-install` a host-toolchain-free scaffold boundary for Java, Go,
  and .NET generators, preventing Maven/Java process trees from stalling
  Windows coverage jobs after installation was explicitly skipped.
- Made workspace-registry transactions retain one immutable canonical, legacy,
  and candidate path snapshot while waiting for the lock, preventing concurrent
  Windows workers from losing registrations when HOME or APPDATA changes.
- Made demo-kit fixtures use atomically unique temporary directories and kept
  structure-only NestJS tests out of unrelated Git setup, preventing Windows
  coverage workers from deleting or delaying one another's generated files;
  the 28-file integration case now has an explicit bounded Windows-safe budget.

### Verification

- Full CLI suite: 2,076 tests passed across 191 test files, with 8 explicit
  skips and no failures.
- TypeScript, ESLint, documentation links/examples/drift guards, README command
  smoke, generated contracts, shared-contract parity, and `git diff --check`
  passed.
- A real isolated workspace exercised Model and Graph generation, bounded
  search, JSON-LD/GraphML/GEXF exports, Evaluation init/status/report, and the
  complete strict Workspace Intelligence runner.

## [0.47.0] - 2026-07-21

### Added

- Added the versioned, evidence-backed Workspace Knowledge Graph as an atomic
  derivative of the canonical Workspace Model.
- Added bounded `workspace graph search`, typed entity/evidence/path queries,
  portable graph emission, change/PR overlays, and reproducible retrieval
  payload benchmarks.
- Added versioned contracts for Knowledge Graph, change overlay, bounded search,
  and token-efficiency results.
- Added MCP graph search/evidence/path tools and graph discovery through agent
  context, report indexes, customization packs, runtime command discovery, and
  workspace contract graph output.
- Added a user-focused graph guide, benchmark methodology, AI/IDE/MCP scenario,
  plain-language glossary, and contract catalog discovery guidance.

### Changed

- Made `workspace-knowledge-graph.json` a required Model-stage artifact in the
  unified Workspace Intelligence runner and bound it to the exact model hash.
- Expanded graph facts and proofs across source, packages, APIs, events,
  containers, Kubernetes, Terraform, CI, documentation, ADRs, tests, ownership,
  and service contracts.
- Changed agent guidance to prefer `AGENTS.md` and `INDEX.json`, then bounded
  graph retrieval and proof traversal, before loading complete model/graph
  artifacts.
- Expanded published contract, runtime surface, architecture, artifact producer,
  and documentation drift checks for the new graph surfaces.
- Rewrote optional AI module-recommender documentation to distinguish it from
  deterministic Workspace Intelligence and remove unqualified score, cost, and
  production-readiness claims.
- Bumped the monorepo root, `workspai`, and `wspai` packages to `0.47.0`, and
  aligned the `wspai` dependency on `workspai@0.47.0`.

### Fixed

- Canonicalized Python/Core bridge project metadata from legacy `.rapidkit`
  locations into `.workspai` without overwriting existing canonical files.
- Fixed artifact, contract, command, and documentation gaps for graph consumers
  across CLI, CI, IDE, MCP, and agent surfaces.
- Updated `brace-expansion` to the patched release required by the high-severity
  npm audit advisory.
- Updated `fast-uri` to `3.1.4` to resolve its high-severity host-confusion
  advisory; the final online npm audit reports zero vulnerabilities.
- Removed misleading documentation that treated future package extraction as
  missing product capability; Graph, MCP, shared contracts, and SDK-facing
  surfaces remain available through the current CLI.

### Verification

- Full CLI suite: 2,062 tests passed with 8 explicit skips.
- Workspace Intelligence runtime conformance passed all 11 ordered stages and
  required artifacts.
- Documentation links, examples, drift guard, README command smoke, and live
  CLI command-surface parity passed.

## [0.46.0] - 2026-07-18

### Added

- Added the contract-backed `workspace intelligence run` command as the unified
  execution surface for the mandatory Workspace Intelligence lifecycle.
- Added the versioned `workspai-workspace-intelligence-run-v1` report contract,
  runtime registry integration, artifact producer ownership, and semantic
  validation of ordered stage evidence.
- Added transactional workspace lifecycle utilities with rollback coverage for
  create, adopt, import, register, and mirrored project operations.
- Added first-class frontend project execution coverage and hardened generators
  for Node, Go, Java, and .NET project families.

### Changed

- Hardened the canonical intelligence sequence across sync, model, contract
  verify, doctor, analyze, readiness, snapshot, diff, impact, verify, context,
  agent sync, watch, explain, trace, and remediation planning.
- Made the unified runner report each required stage with deterministic status,
  command, timing, artifact, and failure evidence suitable for CI and agents.
- Expanded CLI documentation, command help, runtime contracts, artifact
  catalogs, CI examples, and agent-grounding guidance around the same mandatory
  lifecycle source of truth.
- Hardened Python-engine discovery and workspace metadata propagation while
  preserving Python 3.10 as the minimum supported version and allowing newer
  installed interpreters to be detected.
- Bumped the monorepo root, `workspai`, and `wspai` packages to `0.46.0`, and
  aligned the `wspai` dependency on `workspai@0.46.0`.
- Expanded the release-gated suite to 2,042 passing tests, with targeted
  coverage for Workspace Intelligence runner ordering and evidence, semantic
  contract boundaries, Doctor remediation, workspace lifecycle recovery,
  runtime adapters, archives, platform behavior, and low-coverage utilities.
- Raised the verified CLI coverage to 81.66% statements, 71.27% branches,
  91.95% functions, and 82.38% lines; `workspace-run.ts` now reaches 81.07%
  statements and 82.30% lines.

### Fixed

- Fixed lifecycle partial-write gaps by rolling back newly created metadata,
  registry entries, mirrors, and project files when an operation fails.
- Fixed project metadata path validation and registry/mirror consistency across
  create, adopt, import, archive, and restore workflows.
- Fixed platform capability probes and runtime adapter behavior for Python, Go,
  Java, and .NET environments.
- Fixed documentation and config-example drift, including removal of an
  accidental Python-version pin from the canonical and legacy examples.
- Fixed Windows lifecycle journal writes so GitHub-hosted filesystems may reject
  `fsync` with `EPERM`, `EINVAL`, or `ENOSYS` without discarding an otherwise
  atomic workspace transaction; concurrent journal initialization is now
  recovery-safe.
- Fixed macOS path assertions to compare canonical real paths and corrected the
  Windows-layout Doctor fixture to model `pip --format=json` stdout accurately.
- Fixed the npm dependency tree used by CycloneDX SBOM generation by removing an
  unsafe global `minimatch` override and resolving the Nunjucks/Tsup `chokidar`
  peer versions without invalid packages.
- Hardened metrics collection so test, lint, and audit execution or parse
  failures fail closed instead of being reported as zero errors or
  vulnerabilities; the existing 80% aggregate coverage target remains enforced.
- Fixed metrics collection for the expanded enterprise suite by publishing a
  machine-readable Vitest report during `test:coverage` and consuming that same
  result in `metrics`, eliminating the duplicate full-suite run and fragile
  console-summary parsing. A larger subprocess budget remains for standalone
  metrics compatibility.
- Removed type-only declarations and compatibility-only re-export barrels from
  the executable coverage denominator while retaining TypeScript enforcement
  and explicit public-export contract tests.
- Fixed cross-platform test and runtime drift across Python venv orchestration,
  Windows-layout pip metadata, PowerShell Doctor remediation parsing, Go
  Makefile selection, npm environment-key casing, package-runner path flavor,
  and POSIX-only file-mode assertions.
- Made Python project orchestration dependency-injectable so venv, Poetry, and
  pip fallback tests use deterministic platform-native fixtures without leaking
  host tools or Unix shell scripts into macOS and Windows jobs.

### Verification

- `corepack npm run check`
- `corepack npm --workspace workspai run contracts:check`
- `corepack npm --workspace workspai run docs:validate`
- `corepack npm --workspace workspai run test`
- Unified runner contract, CLI-chain, lifecycle transaction, frontend execution,
  Python-engine state, and package-publish contract suites.
- 2,042 tests passed with 8 explicitly skipped; aggregate coverage passed the
  80% release threshold at 82% in the metrics gate.

## [0.45.0] - 2026-07-15

### Added

- Added the versioned `workspai-cli-runtime-command-inventory-v1` contract,
  generated directly from the live Commander tree and published through
  `commands --json`.
- Added command-surface verification that fails on registered/declared drift
  across top-level, scoped, manual workspace, and Core-backed commands.
- Added producer-command ownership to artifact contract descriptors, including
  supplemental governance, recovery, infra, and Workspace Intelligence
  artifacts.
- Added machine-readable command documentation for canonical argv, stdin input
  contracts, output media modes, and process exit semantics.
- Added complete workspace action discovery to `workspace --help`.

### Changed

- Expanded the runtime command surface and published contract catalog with
  command documentation, npm ownership, artifact schemas, and producer links.
- Included the runtime inventory in generated shared contracts and enterprise
  prepack verification.
- Documented the required stdin contract for `workspace feedback record` and
  the raw renderer behavior of graph DOT/Mermaid output.
- Registered `workspace feedback record --json` as a producer of the governed
  Workspace Intelligence history artifact.
- Completed the Workspace Intelligence subcommand classification with contract,
  graph, watch, feedback, and MCP capabilities for downstream consumers.
- Bumped the monorepo root, `workspai`, and `wspai` packages to `0.45.0`, and
  aligned the `wspai` dependency on `workspai@0.45.0`.

### Fixed

- Fixed `pipeline --strict` semantics so warning-only pipelines remain advisory
  by default and become process-blocking only in strict mode; failed stages
  remain blocking in every mode.
- Hardened concurrent dist-test build locking so waiting processes re-check
  freshness only after the active builder releases the lock.
- Kept live command inventory generation deterministic across test and package
  builds.

## [0.44.0] - 2026-07-14

### Added

- Added Workspace Intelligence architecture and chain contracts to make the
  model → snapshot → diff → impact → verify → context → agent-sync flow
  explicit and runtime-verifiable.
- Added generated contract coverage for runtime command discovery, CLI operation
  results, published contract catalogs, command capabilities, and version
  discovery.
- Added runtime conformance and adversarial validation scripts for Workspace
  Intelligence command/artifact alignment.
- Added archive capability, manifest, and operation result contracts for ZIP64,
  streaming workspace archives, hydrate, inspect, verify, doctor, and failure
  envelopes.
- Added `readiness --workspace <path>` for release-readiness checks outside the
  workspace current working directory.

### Changed

- Bumped the monorepo root, `workspai`, and `wspai` packages to `0.44.0`, and
  aligned the `wspai` dependency on `workspai@0.44.0`.
- Expanded operational JSON schemas for autopilot, doctor, infra, product,
  workspace list/sync/watch/cache, and Workspace Intelligence artifacts.
- Hardened workspace snapshot, archive, contract verify, graph freshness,
  workspace history, explain, MCP, and agent-grounding outputs.
- Updated CLI and docs so Workspace Intelligence evidence flags are documented
  consistently for model, snapshot, diff, impact, verify, graph, and context
  workflows.
- Updated npm release workflow behavior so reruns can tolerate already-published
  versions.

### Fixed

- Fixed `pipeline --no-agent-sync` so it no longer writes agent-grounding
  artifacts when the flag is passed through the CLI.
- Fixed Workspace Intelligence option validation so `workspace impact` and
  `workspace verify` accept `--include-paths`, `--include-evidence`, and
  `--scan-depth <count>`.
- Fixed the artifact catalog mapping for `autopilot-release.v1.json`.
- Fixed release-readiness workspace targeting parity with `analyze --workspace`
  and workspace-level command flows.
- Fixed Windows artifact writes so `EPERM` from filesystem `fsync` does not
  fail workspace init, contract sync, or Workspace Intelligence evidence writes
  after the artifact payload has been written.
- Increased timeout headroom for slower CLI process and HTTP retry integration
  tests under full-suite load.

### Verification

- `corepack npm run check`
- `corepack npm --workspace workspai run contracts:check`
- `corepack npm --workspace workspai run check:workspace-intelligence-runtime`
- `corepack npm --workspace workspai run check:workspace-intelligence-adversarial`
- `corepack npm --workspace workspai run docs:validate`
- `corepack npm test`
- Real workspace smoke tests across `my-new-wsp`, `my-works`, `my-workspace`,
  and `my-workspoly`.

## [0.43.1] - 2026-07-09

### Added

- Added `WORKSPAI_DEBUG_ARGS=1` as the Workspai-native debug environment flag
  for CLI argument and bridge diagnostics.
- Added Workspace Intelligence chain validation coverage across minimal and
  polyglot test workspaces, including sync, contract verify, model, context,
  agent sync, graph, diff, impact, verify, trace, explain, run, share, export,
  and feedback history.
- Added E2E workflow coverage for the managed Workspai workspace home at
  `~/.workspai/workspaces`, with legacy RapidKit workspace fallbacks retained.

### Changed

- Kept `RAPIDKIT_NPM_DEBUG_ARGS=1` as a legacy fallback so existing local
  debugging workflows continue to work.
- Aligned the private monorepo, `workspai`, and `wspai` package versions on
  `0.43.1`.
- Updated the `wspai` alias package dependency to require the matching
  `workspai@0.43.1` version.
- Guarded Python dependency sync repair by default so Doctor emits deterministic
  guidance unless explicit dependency-install opt-in is provided.

### Fixed

- Fixed project-scope Doctor fix evidence so project repairs write to the
  project `.workspai/reports` directory instead of overwriting workspace-level
  Doctor fix artifacts.
- Fixed Doctor fix/apply exit-code behavior so unresolved repairs fail
  deterministically, including local-profile flows.
- Fixed Workspace Run diagnostics so Python wrapper failures such as
  `No module named pytest` are classified as setup failures instead of
  `unknown`.

### Verification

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

## [0.43.0] - 2026-07-07

### Added

- Added the `wspai` npm alias package so users can run the canonical Workspai
  CLI through `npx wspai ...`.
- Added monorepo release guards that keep `wspai` and `workspai` versions aligned
  before dry-run and production publishing.

### Changed

- Promoted the Workspai npm package as the canonical CLI surface while keeping
  RapidKit Core as the Python engine bridge.
- Reorganized the npm CLI into the `packages/cli` workspace package for the new
  Workspai monorepo layout.
- Updated publish, smoke, and documentation surfaces for the `workspai` package
  plus the short `wspai` alias package.

### Fixed

- Removed the unavailable `wai` alias path and standardized the short npm alias
  on the available `wspai` package name.

### Verification

- `corepack npm --workspace workspai test -- src/__tests__/package-publish-contract.test.ts`
- `corepack npm run smoke:alias-package`
- `node scripts/enterprise-package-smoke.mjs`
- `corepack npm publish --dry-run --access public --workspace wspai`

## [0.42.0] - 2026-07-06

### Added

- Added optional Python engine creation for Python-aware workspaces via
  `create workspace --skip-python-engine`, with explicit skipped-engine metadata
  in workspace manifests, workspace markers, toolchain evidence, and local
  launcher guidance.
- Added shared workspace profile compatibility checks across `create project`,
  `import`, `adopt`, and `bootstrap` compliance so runtime/profile drift is
  reported consistently.
- Added broader runtime detection for profile compatibility decisions, including
  non-native scaffold ecosystems such as Rust, C, and C++.

### Changed

- Decoupled Workspace Intelligence foundation files from the workspace-local
  Python engine. `minimal`, `java-only`, `node-only`, `go-only`, and
  `dotnet-only` workspaces no longer create Python engine artifacts at the
  workspace root.
- Narrowed RapidKit module mutation to the RapidKit-owned module-enabled kits:
  `fastapi.standard`, `fastapi.ddd`, and `nestjs.standard`.
- Preserved adopt/import governance for arbitrary projects while disabling
  module mutation unless project metadata identifies a supported RapidKit kit.
- Updated command reference and CLI help guidance around skipped Python engines,
  profile realignment, and module-enabled kit guarantees.

### Fixed

- Fixed Python-free and skipped-engine workspaces creating misleading
  `pyproject.toml` / `poetry.toml` stubs in the workspace root.
- Fixed skipped-engine launcher messaging so users are directed to npm-owned
  workspace commands and the intentional engine-install path.

### Verification

- `npm exec -- vitest run src/__tests__/e2e.test.ts src/__tests__/create-internal.test.ts src/__tests__/workspace-python-engine-install-gate.test.ts`
- `npm run typecheck -- --pretty false`
- `npm run lint`
- `npm run build`
- `npm exec -- vitest run`

## [0.41.5] - 2026-07-04

### Changed

- Documented `create workspace <name> [--here|--output <parent-dir>]` in the
  command reference so custom workspace parents are visible in the CLI contract.

### Fixed

- Fixed `create workspace` duplicate-name checks so an explicitly selected
  target parent (`Current directory`, `--here`, or `--output <parent-dir>`) is
  not blocked by a same-name workspace in the managed home. Creating into an
  already-existing target path is still blocked.
- Fixed `doctor workspace` so an empty workspace shell is not misclassified as a
  project because of root-level toolchain files.
- Fixed default-mode Workspace Verify gate exit codes so `needs-attention`
  passes with exit code `0`, while strict mode continues to fail non-ready
  verification.

### Verification

- `npm exec -- vitest run src/__tests__/workspace-create-location.test.ts`
- `npm run typecheck -- --pretty false`
- `npm run build`

## [0.41.4] - 2026-07-02

### Added

- Added `workspace remediation-plan [--json] [--write] [--ci] [--include-paths]` to build a
  cross-artifact Studio repair plan from blocked governance reports in
  `.rapidkit/reports/`.
- Added `artifact-remediation-plan.v1` (`contracts/artifact-remediation-plan.v1.json`) with
  ordered safe/guarded/invasive actions, file operations, verify commands, rollback
  metadata, and approval state for Bootstrap, Doctor, Analyze, Readiness, Pipeline,
  Workspace Run, and Workspace Verify cards.
- Published the new command on `runtime-command-surface.v1`, extension CLI compatibility,
  agent customization pack, workspace model evidence refs, and agent-sync catalog entries.

### Changed

- Updated operational skills and README guidance so agents read
  `artifact-remediation-plan-last-run.json` before inventing per-card repair logic.
- Documented the artifact catalog entry and commands reference for the remediation-plan
  handoff path.

### Verification

- `npm run typecheck`
- `npm run validate:contracts`
- `npm test`
- `npm run smoke:enterprise-package`
- `npm run prepack`

## [0.41.3] - 2026-07-02

### Added

- Added `doctor-remediation-plan.v1` as the Studio-ready repair contract for
  ordered safe/guarded remediation steps, verification commands, file hints,
  rollback metadata, and policy-aware repair capability state.
- Added `fact-freshness.v1` and fact-level freshness metadata across Workspace
  Intelligence artifacts so agents can distinguish durable facts, derived facts,
  evidence-backed facts, live facts, and facts that require verification before
  use.
- Added multi-stack doctor canary coverage for frontend, backend, and polyglot
  project surfaces.

### Changed

- Deepened `doctor workspace`, `doctor workspace --fix`, `doctor project`, and
  `doctor project --fix` with broader language/framework/runtime probes for
  dependency contracts, environment/config baselines, tests, quality tooling,
  security tooling, containers, deployment surfaces, migrations, health probes,
  and runtime entrypoints.
- Hardened doctor repair planning so Workspai Studio can present the smallest
  safe repair first, preserve guarded steps for review, and verify from the
  correct workspace/project scope.
- Extended Workspace Intelligence model, context, history, verify, and agent
  sync outputs to carry the newer doctor, remediation, and freshness evidence
  without forcing consumers to infer it from display text.
- Hardened CLI routing and enterprise gates around npm-vs-Python RapidKit
  command ownership, package smoke, and manual release workflow validation.

### Fixed

- Fixed stale or misleading doctor/project evidence paths in mixed workspace
  and project scopes.
- Fixed doctor status normalization around warning/error severities so TypeScript
  and downstream JSON consumers agree on status values.
- Fixed repair command safety gaps where Studio-facing consumers needed a
  deterministic repair action instead of shell-chained command text.

### Verification

- `npm run typecheck`
- `npm run validate:contracts`
- `npm test`
- `npm run smoke:enterprise-package`
- `npm run prepack`

## [0.41.2] - 2026-06-28

### Added

- Added `workspace why` and `workspace trace` to the published Workspace
  Intelligence subcommand surface in `runtime-command-surface.v1`.
- Added additive `incidentSummary` metadata to
  `studio-blocker-handoff.v1` for Workspai Studio incident flows.
- Added README category positioning for Open-Source Workspace Intelligence and
  a framework-agnostic mental model for created, imported, and adopted projects.

### Changed

- Hardened `enterprise-package-smoke` to use an isolated writable npm cache and
  tolerate npm lifecycle output before `npm pack --json` payloads.
- Updated contract documentation to list current Workspace Intelligence schemas
  and the canonical `.rapidkit/AGENT-GROUNDING.md` artifact path.
- Removed non-null assertions from Workspace Impact centrality/hotspot handling.

### Verification

- `npm run lint`
- `npm run typecheck`
- `npm run format:check`
- `npm run validate:docs`
- `npm run check:generated-contracts`
- `npm run check:shared-contracts`
- `npm test` (1573 passed, 8 skipped)
- `npm run smoke:enterprise-package`
- `npm run prepack`

## [0.41.1] - 2026-06-28

### Added

- Added enterprise npm package smoke and prepack gates:
  `scripts/enterprise-package-smoke.mjs`, `scripts/prepack-enterprise.mjs`,
  `npm run smoke:enterprise-package`, and `prepack` validation before
  `npm pack` / publish.
- Added pipe-safe CLI coverage for `--version --json` so release gates can
  validate machine-readable output through stdout pipes.
- Added a command-safe package-runner invocation contract for npm-family
  subprocesses (`npm`, `npx`, `pnpm`, `yarn`), including `npm_execpath`,
  well-known npm CLI locations, and `corepack npm` fallback.
- Added richer `workspace-dependency-graph.v1` operational profile, topology
  stats, coverage, and diagnostics fields for Workspai graph consumers.

### Changed

- Hardened frontend scaffold execution, Node runtime package-manager detection,
  and workspace fleet init preflight to use the shared package-runner contract
  instead of raw PATH-only `npm` / `npx` lookup.
- Made CLI entrypoint stdout/stderr pipe-safe before fast process exits, fixing
  empty-output behavior in spawned integration commands.
- Updated package metadata/files policy so publish artifacts include enterprise
  smoke/prepack scripts and critical runtime assets.
- Synced FastAPI common environment examples from the core kit source.

### Fixed

- Fixed workspace-root `rapidkit init` failing child Node project init when npm
  was available through npm/corepack resolution but not discoverable by a raw
  `which npm` preflight.
- Fixed nested npx execution inheriting parent `npm_config_package` pins that
  could force inner generators to resolve the wrong package.
- Fixed stale CLI test builds by tracking runner and platform-capability source
  files in the dist build helper.

### Verification

- `./node_modules/.bin/tsc --noEmit`
- `./node_modules/.bin/vitest run` (1573 passed, 8 skipped)
- `node scripts/enterprise-package-smoke.mjs`
- `node scripts/prepack-enterprise.mjs`

## [0.41.0] - 2026-06-23

### Added

- Added **Phase 4 operational intelligence** CLI surfaces: `workspace explain`,
  `workspace why` (alias), `workspace trace --from <diff>`, `workspace feedback
record`, and read-mostly `workspace mcp serve` (stdio JSON-RPC over workspace
  evidence).
- Added versioned contracts under `contracts/workspace-intelligence/`:
  `workspace-explain.v1`, `workspace-contract-verify.v1`,
  `blocker-resolution.v1`, `doctor-fix-result.v1`, `studio-blocker-handoff.v1`,
  `agent-action-outcome.v1`, `workspace-skills-index.v1`, and
  `workspace-operational-skill.v1`.
- Added operational skills generation via `workspace agent-sync --write`
  (`.rapidkit/skills/*.md`, `workspace-skills-index.json`) — no separate
  `skills generate` command; see `docs/contracts/NAMING_AND_COEXISTENCE.md`.
- Added structured **doctor fix result** output (`fixResult`) for
  `doctor workspace --fix --json` and contract
  `rapidkit-doctor-fix-result-v1`.
- Added `workspace contract verify` evidence artifact and reader alignment for
  IDE/CI consumers.
- Added blocker **resolution hints** on `workspace verify` when steps fail or
  evidence is missing.
- Added `src/contracts/published-contract-versions.ts` and expanded
  `extension-cli-compatibility.v1.json` schema matrix for Workspai extension
  parity.

### Changed

- Extended `workspace verify` plan: per-project **init** and **start** fleet
  evidence when declared in `fleetStages`; optional **doctor-fix** step reads
  `fixResult` from `doctor-last-run.json`.
- Extended `workspace run` enterprise controls: **custom stages** from
  `.rapidkit/context.json` `commands`, **stage dependencies** from framework
  registry, and **`--reuse-passed`** to skip projects already passing in
  `workspace-run-last.json`.
- Refactored framework registry with `resolveFrameworkRegistryEntry()` for
  dependency and stage resolution reuse.
- Updated `docs/contracts/ARTIFACT_CATALOG.md`, `docs/workspace-run.md`, and
  runtime/extension CLI compatibility contracts.

### Notes

- `workspace graph explain <project>` remains the graph-topology slice;
  `workspace explain project:<name>` is the unified narrative surface.
- MCP serve is read-mostly; write/fix tools stay approval-gated per MCP design
  artifact.

### Verification

- `npm run build`
- `npx vitest run` (1550+ tests)
- `npm run validate:contracts`

## [0.40.1] - 2026-06-23

### Changed

- Rewrote root CLI help (`npx rapidkit`, `--help`, `-h`, `help`) to lead with
  **Workspace Intelligence** positioning: lifecycle (Create → Model → Context →
  Impact → Verify), curated command groups, agent grounding, and mental model.
- Kept the full flat command reference, workspace profiles, options, project
  commands, and flag clarifications — no commands removed from help output.
- Updated README **Start here**: split **Install** (global) from **CLI help**
  (`npx rapidkit --help` without implying global install).

### Verification

- `npx vitest run src/__tests__/index.test.ts -t "Version and Help"`

## [0.40.0] - 2026-06-23

### Added

- Added the versioned **Agent Customization Pack** contract
  (`contracts/agent-customization-pack.v1.json`,
  `src/contracts/agent-customization-pack-contract.ts`) with preset/target
  matrices, standard answer contract, drift rules, and output kinds (`hook`,
  `mcp-design`).
- Upgraded `workspace agent-sync` from grounding sync to full pack generation:
  writes `.rapidkit/reports/agent-customization-pack.json` on every successful
  sync.
- Added `--preset minimal|enterprise`, `--target` (including `vscode` alias),
  `--dry-run --json`, and `--strict --json` to `workspace agent-sync`.
- Added enterprise VS Code/Copilot surfaces: workspace/evidence instructions,
  diagnose/repair/release/project-onboard/adopt prompts, the
  `rapidkit-workspace-intelligence` skill (with artifact/command/scope/runtime
  resources + `mcp-tools.md`), and specialized `workspai-*` custom agents.
- Added optional advisory VS Code agent hooks behind `--experimental-hooks`
  (`.vscode/rapidkit-agent-hooks.json`, disabled by default).
- Added read-mostly MCP-ready design artifact
  (`.rapidkit/reports/rapidkit-mcp-design.json`).
- Added `scripts/check-agent-customization-drift.mjs` and
  `npm run check:agent-customization-drift` for CI drift detection on generated
  agent customization files.

### Changed

- Extended `workspace agent-sync` strict validation for required report
  presence/staleness, path containment, pack inventory, answer contract, and
  English-only generated instruction surfaces.
- Updated `docs/examples/ci-agent-grounding.yml`, `docs/ci-workflows.md`,
  `docs/commands-reference.md`, artifact catalog, and README for enterprise pack
  workflows.
- Synced `agent-customization-pack.v1.json` to Workspai contract
  mirrors via shared-contract scripts.

### Notes

- Standard agent answer contract: **Scope → Evidence → Diagnosis → Fix Plan →
  Run → Verify → Assumptions** (with display vs execute command distinction).
- Hooks are advisory and disabled by default; MCP design is read-mostly until
  write tools have explicit approval boundaries.

### Verification

- `npx vitest run src/__tests__/workspace-agent-sync.test.ts`
- `npx vitest run src/__tests__/contracts/`
- `npx tsc --noEmit`
- `npm run check:shared-contracts`
- `npm run check:agent-customization-drift -- --workspace <workspace-root>` (in
  git worktrees)

## [0.39.0] - 2026-06-22

### Added

- Added a first-class, deterministic dependency graph to the workspace model
  (`contracts/workspace-intelligence/workspace-dependency-graph.v1.json`),
  embedded in `workspace-model.v1` with stable hashing.
- Added a multi-source, language-agnostic edge-inference engine: `package-dep`
  edges from `package.json` (JS/TS), `pyproject.toml` path dependencies
  (Python), and `go.mod` replace directives (Go); `contract dependsOn` and
  event publish/subscribe edges from the workspace contract (all runtimes);
  `code-import` edges for JS/TS; and `manual` override edges. Every edge carries
  provenance (`source`/`confidence`/`evidence`).
- Added a shared graph-traversal utility (forward/reverse dependencies,
  transitive closure, blast radius, cycle detection) reused by impact and
  verify.
- Added graph-aware impact: transitive blast radius with `distance`, `path`, and
  `via` per affected project, plus centrality-weighted critical-path hotspots
  (`fanIn`/`fanOut`/`reach`/`betweenness`).
- Added graph-aware verify: the verdict now gates the entire affected subgraph
  (changed projects plus transitive dependents) and surfaces graph integrity
  issues (cycles, dangling edges, orphans).
- Added `rapidkit workspace graph` with `emit`, `explain <project>`, `dot`, and
  `mermaid` subactions for inspecting and visualizing the dependency graph.
- Added a workspace model + graph cache keyed by a structural `inputsHash`
  (`workspace-model-cache.v1`) and `rapidkit workspace model --incremental` for
  graph-aware incremental rebuilds that reuse unchanged project models and
  re-infer only incident edges.
- Added graph-aware transitive freshness with an explicit `fresh | stale |
unknown` verdict in `workspace verify`, chaining each project's content hash
  through its dependencies.
- Added a definitive verify gate (`evaluateWorkspaceVerifyGate`) surfaced as a
  `gate` object in `workspace verify --json`; `--strict` additionally fails on
  `needs-attention` and `stale` freshness.
- Added structured `policyMode` + `policyViolations[]` to `workspace verify`
  output so IDEs and CI can render policy/contract blockers directly.
- Added a bounded health/impact history
  (`.rapidkit/reports/workspace-intelligence-history.json`,
  `workspace-intelligence-history.v1`) with retention.
- Added `rapidkit workspace watch` daemon mode that keeps the model + graph in
  memory and streams `workspace-watch-event.v1` change events
  (`ready`/`changed`/`unchanged`/`error`) via fast incremental rebuilds.
- Added a deterministic large-monorepo performance benchmark
  (`npm run benchmark:intelligence`).

### Changed

- Registered `graph` and `watch` in `WORKSPACE_SUBCOMMANDS` and the generated
  `runtime-command-surface.v1` contract so IDE/CI surfaces detect them from the
  contract.
- Extended the `workspace-impact.v1` and `workspace-verify.v1` schemas additively
  (transitive blast radius, hotspots, affected subgraph, graph integrity,
  freshness, policy violations); existing consumers remain compatible.
- Updated the README, contracts artifact catalog, and Workspace Intelligence
  enterprise roadmap to document the graph-aware engine.

### Notes

- The entire Workspace Intelligence consumer layer (model, graph traversal,
  impact, verify, freshness, centrality, integrity, watch, history, gate, and
  policy) is language- and framework-agnostic and behaves identically for
  created, imported, and adopted projects. Automatic `code-import` edge
  inference is JS/TS-only and degrades gracefully; other runtimes derive
  inter-project edges from manifests, the workspace contract, and manual
  overrides.

### Verification

- `npx vitest run` (full suite: 1517 passed, 11 skipped, 0 failures)
- `npx tsc --noEmit`
- `npm run check:shared-contracts`
- `npm run test:drift`

## [0.38.0] - 2026-06-21

### Added

- Added the Create Planner capability contract at
  `contracts/create-planner-capabilities.v1.json`.
- Added `native-create`, `external-create-adopt`, and `adopt-only` capability
  lanes for scaffold planning.
- Added planned external create-adopt modeling for WordPress, Laravel, Symfony,
  and Rails.
- Added adopt-only runtime modeling for PHP, Ruby, Rust, Elixir, Clojure,
  Scala, and Kotlin.
- Added create planner documentation under `docs/create-planner-capabilities.md`.
- Added generated-contract and parity coverage for the create planner contract.
- Added `createCapability` to workspace model and workspace context project
  summaries.

### Changed

- Extended `contracts/runtime-command-surface.v1.json` with a create planner
  summary so downstream IDE and AI surfaces can consume the same capability
  lanes.
- Updated contract generation and parity sync scripts to include
  `create-planner-capabilities.v1.json`.
- Updated contract documentation and the artifact catalog with the new create
  planner artifact.

### Fixed

- `rapidkit create project` now blocks unsupported native-create attempts before
  delegating to the underlying scaffolder.
- WordPress, Laravel, generic PHP, and other unsupported native-create requests
  no longer fall through to an incorrect RapidKit native kit.

### Verification

- `./node_modules/.bin/vitest run src/__tests__/create-planner-capabilities.test.ts src/__tests__/handle-create-flags.test.ts src/__tests__/contracts/generated-contracts.test.ts src/__tests__/contracts/npm-contracts-parity.test.ts src/__tests__/workspace-model.test.ts src/__tests__/workspace-context.test.ts`
- `./node_modules/.bin/tsc --noEmit`
- `./node_modules/.bin/prettier --check src/utils/create-planner-capabilities.ts src/contracts/create-planner-capabilities-contract.ts src/contracts/runtime-command-surface-contract.ts src/workspace-model.ts src/workspace-context.ts src/__tests__/create-planner-capabilities.test.ts src/__tests__/handle-create-flags.test.ts src/__tests__/contracts/generated-contracts.test.ts src/__tests__/contracts/npm-contracts-parity.test.ts src/__tests__/workspace-model.test.ts src/__tests__/workspace-context.test.ts docs/create-planner-capabilities.md docs/contracts/README.md docs/contracts/ARTIFACT_CATALOG.md`

## [0.37.1] - 2026-06-19

### Changed

- Updated npm package metadata to align with the Open-Source Workspace Intelligence positioning.
- Published the full `docs/` directory in the npm package so README-linked documentation and image assets are included.
- Replaced the npm README Mermaid diagram with a raw GitHub image URL and moved the Mermaid source into internal documentation.
- Added `workspace verify --json` to workspace agent context safe commands so agents and IDE surfaces can evaluate the official evidence gate.
- Documented freshness rules for `workspace verify` evidence in workspace operations docs.

### Fixed

- `workspace verify` now requires project-scoped `workspace-run-last.json` evidence to match the affected project by project name, relative path, or project path.
- `workspace verify` now blocks stale evidence generated before the current impact report.
- Project evidence from another project can no longer satisfy a required affected-project verification step.
- CLI process integration tests now strip Vitest environment variables from child CLI executions.

### Verification

- `node node_modules/vitest/vitest.mjs run src/__tests__/workspace-context.test.ts src/__tests__/workspace-verify.test.ts src/__tests__/workspace-intelligence.test.ts src/__tests__/workspace-intelligence-cli-chain.test.ts src/__tests__/contracts src/__tests__/package-publish-contract.test.ts`
- `node node_modules/typescript/bin/tsc --noEmit`
- `node node_modules/eslint/bin/eslint.js src --ext .ts`
- `node scripts/check-markdown-links.mjs`
- `node scripts/docs-drift-guard.mjs`
- `node node_modules/tsup/dist/cli-default.js`
- `node scripts/verify-package-cli.mjs`
- `node scripts/smoke-readme-commands.mjs`

## [0.37.0] - 2026-06-17

### Added

- **CLI Observability & Logging Infrastructure**
  - New `src/observability/` module for structured CLI logging and progress tracking.
  - `cli-log-event.ts` — Standardized log event capture and formatting.
  - `cli-log-format.ts` — Consistent CLI output formatting.
  - `cli-progress.ts` — Progress indicators for long-running operations.
  - `cli-run-context.ts` — Runtime context tracking for observability.
  - `src/contracts/cli-log-event-contract.ts` — Log event schema contract.
  - New contract schema `contracts/cli-log-event.v1.json`.

- **CLI UI Components & Theme**
  - New `src/cli-ui/` module for unified user interface.
  - `brand.ts` — Brand and version information.
  - `kit-picker-choices.ts` — Kit selection UI with enhanced choices.
  - `messages.ts` — Centralized CLI messages and prompts.
  - `prompts.ts` — Interactive prompt utilities.
  - `spinner.ts` — Loading spinners and progress indicators.
  - `theme.ts` — Color and formatting themes.

- **Workspace Registry & Governance**
  - `src/utils/workspace-registry-summary.ts` — Registry project enumeration and summarization.
  - `src/utils/governance-report-metadata.ts` — Governance artifact metadata extraction.
  - `src/utils/managed-agent-markers.ts` — Managed agent identification and tracking.
  - New contract schemas:
    - `contracts/workspace-registry.v1.json` — Registry structure and validation.
    - `contracts/release-readiness.v1.json` — Release readiness criteria.
    - `contracts/analyze-last-run.v1.json` — Analyze command evidence schema.
    - `contracts/doctor-project-evidence.v1.json` — Project health evidence.
    - `contracts/doctor-workspace-evidence.v1.json` — Workspace health evidence.
    - `contracts/workspace-run-last.v1.json` — Workspace run execution evidence.

- **Workspace Management & Agent Sync**
  - `src/workspace-agent-sync.ts` — Workspace synchronization with managed agents.
  - `src/utils/workspace-create-location.ts` — Workspace creation location resolver.
  - `src/utils/workspace-onboarding.ts` — Workspace onboarding utilities.
  - `src/utils/workspace-run-evidence.ts` — Workspace run evidence collection and reporting.

- **Documentation & Examples**
  - `docs/contracts/ARTIFACT_CATALOG.md` — Complete artifact schema catalog.
  - `docs/examples/ci-agent-grounding.yml` — CI/CD agent integration examples.
  - New comprehensive test coverage for governance, contracts, and workspace features.

- **Test Coverage**
  - `src/__tests__/cli-observability.test.ts` — CLI logging and observability tests.
  - `src/__tests__/cli-prompts.test.ts` — Interactive prompt tests.
  - `src/__tests__/contracts/governance-artifact-schemas.test.ts` — Governance schema validation.
  - `src/__tests__/contracts/release-readiness-schema.test.ts` — Release readiness validation.
  - `src/__tests__/governance-report-metadata.test.ts` — Governance metadata handling.
  - `src/__tests__/kit-picker-choices.test.ts` — Kit picker UI tests.
  - `src/__tests__/workspace-agent-sync.test.ts` — Agent sync functionality.
  - `src/__tests__/workspace-create-location.test.ts` — Workspace location resolution.
  - `src/__tests__/workspace-create-registry.integration.test.ts` — Registry integration.
  - `src/__tests__/workspace-registry-summary.test.ts` — Registry summarization.
  - `src/__tests__/workspace-run-evidence.test.ts` — Evidence collection and reporting.

### Changed

- Enhanced `src/commands/ai.ts` with improved type safety and module selection.
- Enhanced `src/commands/config.ts` with governance and lifecycle support.
- Updated `src/ai/embeddings-manager.ts` with better module recommendations.
- Improved `src/analyze.ts` with enhanced readiness checks.
- Enhanced `src/autopilot-release.ts` with governance-aware release candidate evaluation.
- Improved `src/create.ts` with location awareness and registry integration.
- Updated `src/doctor.ts` with comprehensive workspace and project evidence.
- Enhanced `src/index.ts` with observability context initialization.
- Improved `src/logger.ts` with structured logging integration.
- Updated `src/pipeline.ts` with governance gates.
- Enhanced `src/readiness.ts` with release-readiness evaluation.
- Improved `src/workspace-context.ts` with extended context information.
- Enhanced `src/workspace-intelligence.ts` with governance signals.
- Updated `src/workspace-run.ts` with evidence collection and reporting.
- Improved `src/workspace-verify.ts` with enhanced verification.
- Updated `src/workspace.ts` with registry and onboarding integration.
- Enhanced `vitest.config.ts` with improved test configuration.
- Updated `src/utils/workspace-contract.ts` with additional validation.
- Updated `src/utils/workspace-foundation.ts` with extended utilities.

- Documentation improvements:
  - Enhanced `docs/ci-workflows.md` with agent integration examples.
  - Updated `docs/commands-reference.md` with new commands and flags.
  - Enhanced `docs/contracts/README.md` with catalog references.

- Package updates:
  - Updated dependencies and dev dependencies.
  - Updated npm lock file.

### Fixed

- Fixed TypeScript compilation errors in `src/commands/ai.ts`: added type assertion for `selectedModules` from prompt result (type unknown → string[]).
- Fixed unused variable warnings in `src/utils/workspace-registry-summary.ts`: removed unused `registrySummaryPath` and `legacyWorkspaceJsonPath` variables.
- Fixed unused function warning in `src/workspace-run.ts`: removed unused `writeJsonFile` async function.

### Verification

- `npm run quality` passes with zero TypeScript compilation errors.
- Full test suite passes with new coverage for observability, governance, and workspace features.
- Contract schema validation passes for all governance artifacts.
- Integration tests validate workspace registry, agent sync, and evidence collection workflows.

## [0.36.0] - 2026-06-16

### Added

- Autopilot release now writes both `.rapidkit/reports/autopilot-release-last-run.json` and alias `.rapidkit/reports/autopilot-release.json` for dashboard and `--output` parity.
- Autopilot reports include `enterpriseControls` and `artifacts.aliasEvidencePath`.
- Workspace run reports include `enterpriseControls.evidencePath` for `.rapidkit/reports/workspace-run-last.json`.
- Workspace manifest records `profile_requested` and `bootstrap_note` when create/bootstrap falls back to a Python-free profile.
- Exported `buildWorkspaceManifest()` for contract-stable workspace metadata generation.
- Mirror sync/verify/rotate JSON reports include `mirror: { configExists, lockExists, artifactsCount }` inventory metadata.

### Changed

- Analyze treats zero-project workspaces as `warn` (not `fail`) for `workspace.projects.missing` across all profiles; verdict stays `needs-attention` instead of `blocked`.
- Analyze `nextActions` for registered empty workspaces prioritize create/import project over create-workspace CTAs.
- Workspace impact softens bootstrap-only git/validation noise to low risk for any profile with zero registered projects.
- `buildWorkspaceImpact` forwards `gitObservation` and skips invalid git path reads when `fromPath` is `git`.
- Readiness env gate uses workspace-scoped Python wording when no projects are registered.
- Workspace run `--strict` exit codes: skipped gates no longer fail the run; enforced `warn`/`fail` gates still block under strict mode.

### Fixed

- Empty workspace `workspace run --strict` with gates disabled returns exit code `0` instead of `1`.
- Workspace intelligence `validation.changed` risk mapping no longer compares against impossible `critical` severity on info/warning-only diffs.

### Verification

- `npm test -- src/__tests__/analyze.test.ts src/__tests__/autopilot-release.test.ts src/__tests__/readiness.test.ts src/__tests__/workspace-intelligence.test.ts src/__tests__/workspace-run.test.ts src/__tests__/workspace-manifest-bootstrap.test.ts src/__tests__/phase3-commands.test.ts`
- `npm run quality`

## [0.35.0] - 2026-06-16

### Added

- Added `rapidkit adopt [path]` for in-place project adoption into a workspace without moving or copying source files.
- Added adoption metadata at `.rapidkit/adopt.json` and `.rapidkit/adopt-readiness.json`.
- Added `rapidkit create frontend <id> <name>` with official generators for Next.js, Remix, Vite (React/Vue/Svelte/Solid/Vanilla), Nuxt, Angular, Astro, and SvelteKit.
- Added frontend generator smoke workflow (`smoke:frontend-generators`) and CI coverage for official scaffold commands.
- Added workspace intelligence surfaces: `workspace model`, `workspace context`, `workspace snapshot`, `workspace verify`, `workspace diff`, and `workspace impact`.
- Added workspace intelligence JSON contracts under `contracts/workspace-intelligence/`.
- Added frontend framework detection contracts and doctor frontend signals (Next.js, React, Vite, Vue, Angular, SvelteKit, Nuxt, Astro, Remix, Solid).
- Added stack-aware suggested default names for interactive `create project`.
- Added node lifecycle script resolution, runtime executors, and lifecycle probes for enterprise/polyglot workspaces.
- Added enterprise lifecycle contract helpers and expanded infra stack catalog/contract coverage.
- Added generated shared-contracts pipeline (`generate:contracts`, `validate:contracts`).
- Added Git observation helpers for workspace intelligence snapshots.
- Expanded runtime command surface and import-stack parity snapshots for frontend kits and adoption flows.

### Changed

- Workspace contract and model discovery now include adopted external projects from the workspace registry.
- Node project detection prefers concrete frontend framework signals before falling back to generic Node.
- Doctor project evidence is richer (frontend probes, project kind, lifecycle signals, vulnerability summaries).
- Project command capabilities matrix reflects frontend vs backend module support accurately.
- Import readiness and module-support flows align with adopted/imported project metadata.
- NestJS kit templates use canonical `src/modules/free/` layout and updated Docker/tsconfig paths.
- README and command ownership matrix document adopt, create frontend, and workspace intelligence workflows.

### Fixed

- Runtime acceptance matrix no longer runs global CLI scenarios from the npm repo root (avoids Vite project false positives).
- Workspace acceptance matrix creates workspaces under an isolated run directory with `--output .` and unique names.
- Init-scenario integration tests isolate `HOME` so default workspace slot resolution stays deterministic.
- Hardened analyze/readiness handling for workspace shell roots that are not analyzable projects.

### Security

- Bumped transitive `js-yaml` to address moderate DoS advisory (GHSA-h67p-54hq-rp68).

### Verification

- Validated with `npm run validate`, `npm run validate:contracts`, `npm run security`, and `npm run test:runtime-matrix:full`.

## [0.34.0] - 2026-06-14

### Added

- Added wrapper-owned `rapidkit pipeline` command to orchestrate sync → doctor → analyze → readiness → autopilot and write `.rapidkit/reports/pipeline-last-run.json`.
- Added `contracts/pipeline-last-run.v1.json` schema for pipeline evidence.
- Added `doctor workspace|project --strict` and `--ci` exit-code gates for CI pipelines.
- Added readiness **analyze** gate consuming `analyze-last-run.json`.
- Added CLI-native verify fallback via inline `workspace contract verify` with evidence at `workspace-contract-verify-last-run.json`.
- Added `--skip-verify` on `readiness` and `pipeline` for environments without extension verify artifacts.
- Added `workspace sync --json` machine-readable output for CI.
- Added shared `findWorkspaceRootUp()` in `src/utils/workspace-root.ts`.
- Added analyze stage to `autopilot release` and `skipPipelineStages` when invoked from pipeline.
- Added regression coverage for doctor gate exit codes, readiness verify/analyze gates, and pipeline ownership.

### Changed

- Bootstrap now auto-syncs workspace registry and contract after successful init.
- `bootstrap --json --compliance-only` skips init for compliance-only CI gates; default `bootstrap --json` runs init after compliance checks.
- Readiness verify gate accepts extension verify-pack artifacts **or** CLI contract verification.
- Updated CLI help, README, and command ownership matrix for the governance loop.

### Fixed

- Doctor JSON/project modes now return CI gate exit codes consistently via `computeDoctorGateExitCode()`.
- Autopilot doctor stage respects `--ci` / `--strict` subprocess exit codes from the npm wrapper.

### Verification

- Validated with `npm run typecheck`, `npm run lint`, `npm run format:check`, and `npm test` (1224 tests).

## [0.33.2] - 2026-06-12

### Added

- Added cross-platform regression coverage for workspace-local Core runner discovery, marker-based virtualenv paths, user-local/pipx Core installs, and generated launcher recursion guards.
- Added a focused Windows bridge resolver regression step to the native `windows-latest` E2E workflow.

### Changed

- Hardened generated workspace launchers so missing local virtualenvs fall back to a non-local npm wrapper before deterministic user-local Core executables.
- Updated Python Core runner resolution to honor `.rapidkit-workspace` `metadata.python.venvPath` for non-standard workspace-local engine installs.
- Updated user-local Core discovery to scan pipx/Python script locations even when those locations are not on `PATH`.

### Fixed

- Fixed Windows `npx --package rapidkit rapidkit ...` flows being shadowed by a workspace-local `rapidkit.cmd` that could not locate Core.
- Fixed launcher recursion by marking forwarded calls with `RAPIDKIT_LOCAL_LAUNCHER_BYPASS` so the npm wrapper does not delegate back to the same local launcher.
- Fixed an interactive npm-owned generator regression test that could hit git initialization and timeout during coverage runs.

### Verification

- Validated with `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, and `npm run test:coverage`.
- Validated focused bridge coverage with platform, launcher, workspace runner, Python bridge, and create fallback regression tests.

## [0.33.1] - 2026-06-10

### Added

- Added `coreForwarding` bridge helpers with explicit rules for wrapper-shared CLI flags and Python core context engines.
- Added regression coverage for module lifecycle `--dry-run` forwarding and bare workspace name boundaries.

### Fixed

- Fixed npm bridge mis-routing when `--dry-run` prevented core module lifecycle commands (`rollback`, `uninstall`, `upgrade`, `diff`, `checkpoint`) from reaching Python core.
- Fixed bare workspace names such as `my-workspace --dry-run` being forwarded to core instead of staying on the npm wrapper.
- Extended in-project Python core delegation from `pip` only to `poetry`, `venv`, `pipx`, and `python` install backends.

### Changed

- Refactored `shouldForwardToCore()` to recognize core-owned commands before wrapper-shared flag short-circuit.

### Verification

- Validated with `npm run build` and targeted forwarding tests in `coreForwarding.test.ts` and `phase3-commands.test.ts`.

## [0.33.0] - 2026-06-10

### Added

- Added wrapper-owned `rapidkit infra plan|up|down|status` for contract-driven local infrastructure sidecars (PostgreSQL, Redis, Mailpit, MinIO, and related services) via `.rapidkit/infra/docker-compose.yml`.
- Added `contracts/infra-stack.v1.json` plus discovery from installed modules, project `.env.example`, workspace contract env, and `.rapidkit/infra/overrides.json`.
- Added infra plan artifacts under `.rapidkit/reports/infra-plan.json` and connection env previews under `.rapidkit/infra/.env.example`.
- Added `npx rapidkit workspace foundation ensure` to reconcile workspace.json, policies, toolchain, and related foundation files.
- Added canonical module layout contract (`contracts/module-layout.v1.json`) with doctor workspace module-path audit and `--module-paths` support on `workspace contract verify --strict`.
- Added regression coverage for infra planning/commands, module layout parity, workspace foundation, and CLI help snapshots.

### Changed

- Updated workspace contract discovery to export project scanning helpers used by infra and layout tooling.
- Updated NestJS kit templates to use the canonical `src/modules/free/` module root and aligned TypeScript path mapping.
- Updated CLI help, README, and command ownership matrix to document `infra` and foundation ensure.
- Published `contracts/` in the npm package tarball so bundled contract resolution works outside the repo root.

### Fixed

- Fixed infra contract loading to resolve from the installed package instead of `process.cwd()`.
- Fixed infra compose generation for empty plans and aligned Postgres container env/healthchecks with workspace `.env.example` defaults.
- Improved Docker Compose invocation with compose v2/v1 fallback, normalized `-f` paths, and actionable errors for disk/full-daemon failures.

### Verification

- Validated with `npm run build`, infra unit/command tests, ownership matrix drift guard, and SaaS workspace sidecar smoke (`infra plan`, `infra up`, `infra status --strict`).

## [0.32.2] - 2026-06-08

### Added

- Added Node-based wrappers for drift guard, local scenario matrix execution, package size reporting, and Husky preparation so release and validation scripts behave consistently across operating systems.
- Added regression coverage for mixed-runtime workspace initialization when an extended runtime is missing from the user's machine.
- Added an offline embeddings artifact validation script for deterministic package preparation.

### Changed

- Hardened Python bridge interpreter selection to prefer explicit overrides, local core virtual environments, versioned Python binaries, and platform defaults before failing.
- Updated release and e2e shell scripts to select only Python interpreters with working `venv` support.
- Updated `workspace run init` to continue initializing remaining projects when a project fails because an optional runtime SDK is unavailable.
- Updated packaging docs to describe validation of the committed embeddings artifact instead of regenerating it during `prepack`.
- Updated generated ASP.NET project launchers so `dev` uses stable `dotnet run` behavior instead of `dotnet watch`.

### Fixed

- Fixed mixed workspaces where a missing `.NET`, Java, or other extended runtime could prevent first-class FastAPI or NestJS projects from initializing.
- Fixed package release flows where Husky output could pollute `npm pack --json` output.
- Fixed release scripts that depended on Unix-only environment assignment or filesystem commands.
- Fixed bridge fallback behavior when `python3` exists but cannot create a virtual environment.
- Fixed generated ASP.NET builds failing on missing XML documentation comments by suppressing `CS1591` while keeping other warnings as errors.

### Verification

- Validated with `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, and `npm run test:runtime-matrix`.
- Validated release and docs gates with `npm run validate:docs`, `npm run check:contracts`, `npm run test:parity-contract`, `npm run verify:package-cli`, and `npm pack --ignore-scripts --dry-run --json --silent`.
- Validated local first-use scenarios with `npm run test:scenarios`.

## [0.32.1] - 2026-06-08

### Added

- Added the shared runtime command surface contract to keep `rapidkit-npm` and the Workspai VS Code extension aligned on lifecycle commands, module mutation support, scaffold kits, and runtime support tiers.
- Added contract regression coverage for runtime command surface parity and module marketplace boundaries.

### Changed

- Updated parity contract sync tooling so import-stack parity and runtime command surface parity are checked together.
- Hardened generated Go/Fiber and Go/Gin Windows launchers to use native Go commands instead of requiring GNU Make.

### Fixed

- Fixed Windows Go project launcher behavior for users without GNU Make installed.
- Fixed a tooling drift gap where npm and extension command surfaces could evolve without a shared tested contract.

### Verification

- Validated with `npm run typecheck`.
- Validated with `npm run lint`.
- Validated runtime command surface coverage with `vitest` contract and Go generator tests.

## [0.32.0] - 2026-06-07

### Added

- Added the runtime acceptance matrix script as local release evidence for workspace and project commands across FastAPI, NestJS, Go/Fiber, Go/Gin, Spring Boot, ASP.NET Core, and observed runtimes.
- Added runtime acceptance matrix documentation covering report persistence, release rules, and local-only execution expectations.

### Changed

- Updated runtime acceptance reports to write under a stable system temp report directory by default so evidence survives temporary workspace cleanup.
- Hardened the security workflow so `npm audit --audit-level=moderate` fails the workflow instead of continuing after audit findings.
- Refreshed vulnerable transitive dependency locks, including the Vitest toolchain, to clear npm audit findings before publish.

### Verification

- Validated with `npm run validate`.
- Validated package publishing with `npm publish --dry-run --access public`.
- Validated security posture with `npm audit --audit-level=moderate`.

## [0.31.0] - 2026-06-02

### Added

- Added portable workspace archive handoff flows for exporting, inspecting, verifying, doctoring, and hydrating workspace archives.
- Added Workspace Contract Registry support for canonical workspace topology, services, ports, dependencies, events, and ownership metadata.
- Added deterministic contract graph and verification utilities so workspace topology can be inspected before sharing or release.
- Added package CLI resolution checks to catch Windows/global install collisions where the Python Core executable could be resolved before the npm wrapper.

### Changed

- Hardened npm-owned command routing so wrapper-level commands stay inside the npm CLI instead of falling through to the Python bridge.
- Updated workspace archive behavior for stronger multi-OS path handling and safer archive portability.
- Improved workspace handoff alignment with Workspai extension import/export and remote import workflows.
- Strengthened package publish contract coverage around CLI entrypoints and wrapper ownership.

### Fixed

- Fixed archive hydrate path containment so archives cannot write outside the requested destination.
- Fixed workspace archive and contract validation edge cases that could accept malformed or unsafe paths.
- Fixed npm command ownership regressions affecting users who run `npx rapidkit ...` or globally installed `rapidkit` on Windows.

### Verification

- Recommended release checks: `npm run typecheck`, `npm run test`, `npm run build`, `npm run verify:package-cli`, and `npm audit --audit-level=moderate`.

## [0.30.0] - 2026-05-30

### Added

- Added `rapidkit analyze [--workspace <path>] [--json] [--strict] [--output <file>]` for workspace analysis and CI-ready evidence export.
- Added `npm run generate-embeddings` for real OpenAI module embedding generation.
- Added `npm run test:prepare-embeddings` for deterministic mock module embedding generation.

### Changed

- Added `prepack` hook to regenerate `data/modules-embeddings.json` before packaging.
- Updated package content and docs to support embedding-based AI recommendation workflows.

### Fixed

- Fixed `rapidkit analyze` workspace path validation and strict mode CLI behavior.
- Fixed deterministic AI module catalog tests and bridge mocking for stable CI coverage.

## [0.29.1] - 2026-05-26

### Changed

- Hardened CLI process test builds with a shared locked `dist/index.js` build helper to avoid parallel rebuild races across integration suites.
- Updated direct CLI bootstrap detection to support generated `dist/index.js` and source-entry execution paths consistently.
- Updated CI with a dedicated backend project import rollback guard.

### Fixed

- Fixed workspace project import cleanup so failed local copies and git clones remove partially prepared destination directories.
- Fixed workspace import source boundary checks to use `path.relative` semantics for safer cross-platform path handling.
- Fixed CLI subprocess output reliability by forcing stdout/stderr into blocking mode during direct CLI execution.
- Refreshed transitive dependency locks to clear npm audit findings for `basic-ftp`, `brace-expansion`, `fast-uri`, `ip-address`, `postcss`, and `ws`.

## [0.29.0] - 2026-05-26

### Added

- Added workspace snapshot support with manifest-based workspace and project snapshot schema.
- Added workspace snapshot regression coverage and integration tests.

### Changed

- Updated repository metadata and documentation references from `getrapidkit` to `rapidkitlabs`.

### Fixed

- Fixed release note and docs references following the workspace snapshot support update.

## [0.28.0] - 2026-05-22

### Added

- Added new release orchestration command:
  - `npx rapidkit autopilot release --mode <audit|safe-fix|enforce> [--json] [--output <file>] [--since <ref>] [--parallel] [--max-workers <n>]`
- Added dedicated autopilot report contract and artifact output:
  - `.rapidkit/reports/autopilot-release-last-run.json`
- Added dedicated regression coverage for autopilot release orchestration:
  - `src/__tests__/autopilot-release.test.ts`

### Changed

- Updated npm-only top-level command ownership and help surface to include `autopilot` as a wrapper-owned command.
- Updated README command docs and ownership matrix to include `autopilot release` behavior and usage.
- Hardened `autopilot release` enforce policy with deterministic blocker reasons for warning-grade gate results.
- Hardened `autopilot release --mode safe-fix` to re-run doctor/readiness after apply and derive final verdict from post-apply gate status.
- Hardened command execution classification in `autopilot release` to map process-level crashes to explicit execution-error exit code `3`.

### Fixed

- Expanded autopilot regression coverage with a lightweight end-to-end enforce flow test over a real workspace fixture and warned stage gate behavior.

## [0.27.6] - 2026-05-19

### Added

- Added shared workspace project discovery utility to unify scan behavior across `workspace run` and `workspace share`.
- Added centralized timeout policy helpers for probe/network/bridge paths:
  - `src/utils/command-timeouts.ts`
- Added doctor remediation planning and non-interactive apply flows:
  - `npx rapidkit doctor workspace --plan`
  - `npx rapidkit doctor workspace --apply`
  - `npx rapidkit doctor project --plan`
  - `npx rapidkit doctor project --apply`
- Added dedicated doctor regression coverage for `--plan` and `--apply` modes.

### Changed

- Unified AI/user config schema usage through `.rapidkitrc.json` with legacy fallback compatibility for older AI config path.
- Hardened user config file permissions for sensitive key material on Unix-like systems.
- Updated update-checker and Python bridge paths to use centralized timeout policy instead of scattered literals.
- Updated README doctor command surface and behavior docs to include remediation planning and non-interactive apply guidance.

### Fixed

- Fixed doctor fix execution scope regression (`goToolchainAvailable` resolution) causing compile failure in fix flows.
- Removed duplicated workspace discovery implementations that could drift behavior between command surfaces.

## [0.27.5] - 2026-05-15

### Added

- Added live non-JSON progress output for `workspace run <stage>` execution, including per-project start/completion visibility with completion percentage and per-project duration.
- Added doctor regression coverage for global-only RapidKit Core installations where workspace `.venv` is missing, ensuring optional advisory messaging remains stable.

### Changed

- Updated global RapidKit Core reuse behavior in create/bootstrap flows to be version-aware and constraint-compatible before skip/reuse decisions.
- Updated doctor guidance text for global-only RapidKit Core setups to recommend workspace-level bootstrap via:
  - `npx rapidkit workspace run init`

### Fixed

- Reduced operator ambiguity during long `workspace run init` executions by surfacing real-time terminal progress instead of end-only summary output.

## [0.27.4] - 2026-05-11

### Added

- Added new shared contract parity tests to keep npm import-stack mapping aligned with the shared snapshot contract:
  - `src/__tests__/contracts/import-stack-parity.snapshot.test.ts`
- Added backend framework contract utility and coverage to normalize framework/runtime detection and canonical stack mapping:
  - `src/utils/backend-framework-contract.ts`
  - `src/__tests__/backend-framework-contract.test.ts`
- Added new workspace import command support for bringing local folders or git repositories into a workspace:
  - `rapidkit import <path|git-url> [--workspace <path>] [--name <project-name>] [--git] [--json]`
  - `src/import-project.ts`
  - `src/imported-projects-registry.ts`
  - `src/__tests__/import-project.test.ts`
- Added regression coverage for strict doctor scope semantics:
  - guards against workspace-root misclassification in project mode.
  - guards against invalid workspace marker-only structures in workspace mode.

### Changed

- Hardened parity contract validation with strict schema pinning and bidirectional key-set checks to fail fast on contract drift.
- Updated CI to enforce shared import-stack parity via dedicated parity test gate (`npm run test:parity-contract`).
- Updated doctor/readiness/workspace-share evidence compatibility handling to safely reject unknown schema versions while preserving legacy evidence compatibility.
- Expanded doctor JSON metadata with canonical framework identity for automation:
  - `frameworkKey`
  - `importStack`
- Improved workspace project detection and stage command framework normalization for better runtime/framework command routing consistency.
- Hardened doctor scope resolution boundaries to avoid confusing parent fallback behavior:
  - `doctor project` now resolves only real project scope inside a workspace and no longer treats workspace-root backend markers as project target.
  - `doctor workspace` now enforces stricter workspace-root architecture validation before execution.
- Improved project-scope failure messaging so users get deterministic guidance when running `doctor project` outside a valid project directory.

### Fixed

- Fixed import rollback flow to remove imported files and registry entries when post-import workspace sync fails.
- Fixed explicit workspace import behavior to fail deterministically for invalid workspace paths (no silent fallback).
- Fixed potential path brittleness in parity tests by adding resilient shared snapshot resolution and optional env override support.

## [0.27.3] - 2026-05-09

### Added

- Added canonical `doctor project` scope support in CLI and docs (`npx rapidkit doctor project`).
- Added project-scoped doctor evidence contract fields and scoring metadata for automation consumers:
  - `contract`
  - `scoreBreakdown`
  - `summary.scopeProvenance`
  - `driftDelta`
- Added deterministic project probes and adapter-contract coverage in doctor tests, including nested-directory project resolution scenarios.
- Added enterprise-grade workspace stage orchestrator implementation and coverage:
  - `src/workspace-run.ts`
  - `src/framework-registry.ts`
  - `src/__tests__/workspace-run.test.ts`

### Changed

- Updated root init semantics so workspace-root aliases share one full-init orchestration flow:
  - `npx rapidkit init`
  - `npx rapidkit workspace init`
  - `npx rapidkit workspace run init`
- Updated workspace command surface to include `workspace run <init|test|build|start>` options for affected-only execution, blast-radius expansion, JSON output, parallel execution, and gate controls.
- Updated docs to be OSS-focused by removing enterprise-only runbook links from open-source README indices.

### Fixed

- Enforced workspace-root-only behavior for workspace management actions (for professional/strict operation semantics).
- Fixed init argument target parsing to ignore flags and resolve only explicit path targets.
- Fixed phase-3 integration timeout flake for workspace-root init wrapper scenario by aligning test timeout with full-init pre-step behavior.
- Removed duplicate enterprise governance runbook from npm OSS docs path (`docs/ENTERPRISE_GOVERNANCE_RUNBOOK.md`).

## [0.27.2] - 2026-05-04

### Added

- Enriched `doctor workspace` JSON output with AI/automation profile fields:
  - `runtimeFamily`
  - `projectKind`
  - `supportTier`
  - `frameworkConfidence`
- Expanded framework/runtime detection coverage in `doctor workspace` across Node, Python, Go, Java, PHP, Ruby, and .NET marker sets.

### Changed

- Upgraded Node framework classification from static assumptions to signal-based detection (for example, `Next.js`, `Nuxt`, `NestJS`, `Express`, `Fastify`, `Koa`, `React`, `Vue`, `Angular`, `SvelteKit`).
- Added framework profile rendering in human-readable doctor output (`runtime`, `kind`, `support`, `confidence`).
- Updated doctor workspace project-scan cache signature with schema versioning and broader manifest markers to prevent stale framework classification reuse.
- Updated README command docs to explicitly include `rapidkit readiness` at CLI level and clarify `doctor workspace --fix` advisory behavior.

### Fixed

- Fixed frontend misclassification in `doctor workspace` where Next.js projects could be reported as NestJS.
- Fixed advisory warning visibility alignment so environment/security advisory context is represented consistently in doctor summary outputs.
- Removed unrelated extension guidance drift line from `releases/RELEASE_NOTES_v0.27.1.md`.

## [0.27.1] - 2026-05-03

### Added

- Added executable install flow in `rapidkit ai recommend`: when users confirm selected modules, the CLI now runs `rapidkit add module ...` through the core bridge instead of stopping at a placeholder message.
- Added command-scope drift guard coverage between npm ownership contract and implementation:
  - `src/__tests__/contracts/ownership-matrix.test.ts` ensures wrapper-owned command list stays in sync with `docs/contracts/COMMAND_OWNERSHIP_MATRIX.md`.
- Added AI smoke tests for user-facing reliability:
  - `src/__tests__/commands/ai.command.test.ts`
  - `src/__tests__/ai/embeddings-manager.test.ts`

### Changed

- Updated module catalog parsing to contract-first identity resolution for `ModulesListResponseV1`:
  - Canonical module ID now prefers `slug` before fallback fields (`name`, `id`, `module_id`).
- Improved module search quality by making keyword matching truly case-insensitive.
- Updated coverage policy to include previously excluded high-impact CLI paths (`src/index.ts`, `src/commands/**`, `src/ai/embeddings-manager.ts`) in aggregate coverage accounting.
- Synchronized extension command-scope guidance with npm ownership updates by adding `npx rapidkit readiness` to AI context hints.

### Fixed

- Removed AI recommend UX dead-end where users were prompted to install modules but received a “not implemented” message.
- Resolved contract drift risk where missing `slug` support could generate invalid quick-install targets in mixed registry payloads.
- Aligned embeddings prompt messaging with mock-mode behavior so key/no-key guidance is consistent with runtime behavior.

## [0.27.0] - 2026-04-27

### Fixed

- Fixed Commander action handler binding for `rapidkit workspace share` so options are resolved from command context and no longer misparsed in `npx` flows.
- Restored reliable support for `workspace share` flags:
  - `--output <file>`
  - `--include-paths`
  - `--no-doctor`

## [0.26.0] - 2026-04-24

### Added

- Added the new `springboot.standard` generator with Spring Boot project scaffolding, Docker/dev launcher assets, GitHub Actions CI, and generated operational defaults.
- Added a Java runtime adapter for `init`, `dev`, `test`, `build`, `start`, prerequisite checks, and cache warmup flows.
- Added full regression coverage for the Spring generator, Java runtime adapter, and platform capability helpers.

### Changed

- Raised bundle-analysis reliability for this Node CLI by replacing the browser-oriented `analyze` flow with a native `dist/` analyzer that reports raw and gzip sizes for generated bundles.
- Increased project-wide automated coverage to 986 passing tests with stronger Java/Spring and cross-platform branch coverage.

### Fixed

- Hardened Java wrapper execution on Unix by repairing missing executable bits and falling back to `sh` when direct wrapper execution is not possible.
- Enforced Java version preflight checks against `pom.xml` requirements, including nested Java projects discovered from workspace roots.
- Hardened generated Spring CI so wrapper bootstrap is OS-aware and no longer depends on brittle ambient behavior on Windows.
- Closed multiple Windows/pathing gaps through full coverage of `src/utils/platform-capabilities.ts`.

## [0.25.7] - 2026-04-19

### Changed

- Extracted shared Go generator helpers into `src/generators/go-kit-common.ts` and rewired both `gofiber.standard` and `gogin.standard` generators to use common template builders for `Makefile`, `rapidkit`, and `rapidkit.cmd`.
- Centralized shared defaults and utilities for Go kit generation (`DEFAULT_GO_VERSION`, `toPascalCase`, `writeGeneratorFile`) to reduce duplicated logic.

### Fixed

- Pinned generated Go tool installation targets for reproducible bootstrap flows:
  - `github.com/air-verse/air@v1.52.3`
  - `github.com/swaggo/swag/cmd/swag@v1.16.3`
- Simplified generated `go.mod` templates for both Go kits by removing large indirect dependency blocks and retaining direct requirements.

## [0.25.6] - 2026-04-19

### Added

- 7 new unit tests in `src/__tests__/register-workspace.test.ts` and `src/__tests__/create-internal.test.ts` covering previously uncovered branches in `registerWorkspaceAtPath` and `createDemoWorkspace`: git init failure warn, git commit success path, poetry probe → venv fallback, pipx install path, install throw → `spinner.fail` + rethrow, registry import silent fail, demo workspace git fail warn.

### Fixed

- `import fsExtra from 'fs-extra'` — corrected from `import * as fsExtra` to a proper default import in `src/index.ts`.
- Resolved 10 security vulnerabilities (1 critical `basic-ftp`, 7 high, 2 moderate) in devDependencies via `npm audit fix`.

### Performance

- `dist/index.js` reduced from 258 KB to 126 KB (-51%) by converting five static module imports (`create`, `demo-kit`, `gofiber-standard`, `gogin-standard`, `doctor`) to inline lazy `await import()` calls at their respective call sites.
- Cold-start time reduced from 366 ms to 317 ms on reference hardware.

### Added

- `detectWindowsDoctorWorkspaceShadow()` — detects when a workspace-local `rapidkit.cmd` / `rapidkit.exe` launcher on Windows would shadow the global CLI during `doctor --workspace` runs; prints a yellow warning and falls back to the npm-wrapper doctor workflow to avoid ambiguous binary resolution.

### Fixed

- Formatter whitespace alignment in multi-line string concatenations and ternary expressions (`src/index.ts`)

## [0.25.4] - 2026-04-16

### Added

- ⚡ **Update check caching** — `checkForUpdates()` now caches the npm registry result to `~/.rapidkit/cache/update-check.json` with a 4-hour TTL. Subsequent CLI invocations within the TTL window skip the `npm view rapidkit version` network call entirely, eliminating up to 3 seconds of blocking startup time on slow or offline networks.
- 🔒 Cache is automatically invalidated when the installed CLI version changes (version-keyed), so upgrade notifications are never missed.

## [0.25.3] - 2026-03-22

### Added

- 🩺 Added workspace doctor project-scan cache with signature invalidation and reuse metadata (`.rapidkit/reports/doctor-workspace-cache.json`).
- 🧾 Added doctor evidence export on each workspace run (`.rapidkit/reports/doctor-last-run.json`) with system/project summary and cache context.
- ✅ Added regression coverage for workspace scan caching/evidence generation and Go toolchain-missing auto-fix gating.

### Changed

- ⚡ Parallelized system tool checks in workspace doctor path to reduce runtime for repeat diagnostics.
- 🛠️ Updated `doctor workspace --fix` to run post-fix verification and refresh evidence automatically.
- 📚 Clarified command ownership and doctor scope messaging (`doctor` vs `doctor workspace`) in CLI help and README.

### Fixed

- 🧠 Fixed fix-command parsing for project-scoped commands so `go mod tidy` detection is reliable in auto-fix flow.
- 🐹 Fixed Go auto-fix behavior to skip `go mod tidy` when Go toolchain is unavailable, with explicit guidance instead of failed shell execution.

## [0.25.2] - 2026-02-27

### Added

- 🧭 Added explicit command ownership contract for wrapper/core boundaries:
  - Wrapper-orchestrated project command set now explicitly includes `init`.
  - Added ownership reference doc: `docs/contracts/COMMAND_OWNERSHIP_MATRIX.md`.
- 🧪 Added forwarding-boundary assertions to prevent `init` delegation regressions.

### Changed

- 🚀 Upgraded `init` orchestration to runtime-aware smart behavior:
  - Detects runtime by project markers and file heuristics (`go.mod`, `package.json`, `pyproject.toml`/`requirements.txt`).
  - Keeps `init` on npm wrapper path to apply policy context + fallback logic consistently.
- 🐍 Python `init` now enforces project-local `.venv` binding and falls back to direct `pip` installation paths when primary flow cannot complete.
- 🌐 Node `init` now has resilient package-manager fallback attempts (`npm` → `pnpm` → `yarn`) based on tool availability.
- 🛡️ Lifecycle delegation for Go/Node projects is kept on wrapper/runtime adapter path to avoid local launcher argument drift (`dev --port` misrouting).

### Fixed

- 🧩 Fixed scenario where `rapidkit init` could succeed without creating project-local `.venv` in Python projects due to cached/global Poetry env binding.
- 🧱 Fixed Go lifecycle command forwarding issue that could pass unsupported args to `make` via local launcher delegation.
- 🗣️ Fixed silent `rapidkit init` behavior for Go projects without Go installed by surfacing clear user-facing error messaging.

## [0.25.1] - 2026-02-27

### Added

- 🪟 Added Windows workspace launcher generation (`rapidkit.cmd`) for legacy workspace-local CLI wrappers.
- 🧭 Added cross-platform local-bin path candidates utility for Python tool discovery:
  - `src/utils/platform-capabilities.ts`

### Changed

- 🐍 Updated Poetry-missing behavior in workspace creation to auto-fallback to `venv` without blocking on Poetry installation prompts.
- 🌍 Hardened cross-platform tool/path detection in doctor checks:
  - Poetry detection now probes `python -m poetry` across Python candidates.
  - pipx detection now probes `python -m pipx` when `pipx` binary is unavailable.
  - RapidKit binary discovery now uses centralized platform capability helpers.
- 🧪 Updated internal create-flow tests to reflect Poetry→venv fallback behavior while keeping pipx flow expectations intact.

### Fixed

- ⛔ Fixed blocking UX where selecting Poetry could trigger install-prompt expectations/tests even when fallback-to-venv path should proceed non-interactively.
- 🧹 Removed hardcoded Unix-only Python path assumptions in runtime Python discovery for create flow.
- 🧱 Closed legacy cross-platform gap for workspace-local launcher availability on Windows.

## [0.25.0] - 2026-02-26

### Added

- 🧱 Extended workspace command contract coverage for `workspace list` and policy command surfaces across docs/help/tests.
- 🧪 Expanded process-level Phase-3 integration coverage for workspace list/policy and lifecycle contract scenarios.
- 🧰 Added deterministic dist artifact refresh behavior for CLI entry process tests when `dist/index.js` is missing/stale.
- 🧭 Added platform capability utility surface:
  - `src/utils/platform-capabilities.ts`

### Changed

- 🖥️ Unified root help UX so `rapidkit`, `rapidkit --help`, and `rapidkit help` render aligned output.
- 📚 Refreshed release-facing and governance docs for current workspace command model:
  - `README.md`
  - `docs/README.md`
  - `docs/SETUP.md`
  - `docs/doctor-command.md`
  - `docs/OPEN_SOURCE_USER_SCENARIOS.md`
  - `docs/ENTERPRISE_GOVERNANCE_RUNBOOK.md`
  - `docs/config-file-guide.md`
  - `docs/policies.workspace.example.yml`
- ⚙️ Updated runtime adapter and bridge paths (`python`, `node`, `go`) for stronger workspace-aware execution behavior.
- 🔁 Updated CI/e2e workflow alignment for release and docs governance expectations:
  - `.github/workflows/ci.yml`
  - `.github/workflows/e2e-smoke.yml`

### Fixed

- 🧩 Reduced test instability caused by absent build artifacts in process-invoked CLI tests.
- 🧹 Reduced noisy workspace/debug output and improved workspace registry hygiene paths.

## [0.24.2] - 2026-02-25

### Added

- 🧰 Added docs governance scripts:
  - `scripts/check-markdown-links.mjs`
  - `scripts/docs-drift-guard.mjs`
  - `scripts/smoke-readme-commands.mjs`
- ✅ Added docs validation npm pipeline:
  - `check:markdown-links`, `check:docs-drift`, `smoke:readme`, `validate:docs`.

### Changed

- 📚 Refreshed workspace-based docs and canonical command contracts:
  - `docs/SETUP.md`
  - `docs/doctor-command.md`
  - `docs/README.md`
  - `docs/OPEN_SOURCE_USER_SCENARIOS.md`
- 🩺 Standardized workspace doctor references to `rapidkit doctor workspace`.
- 🧪 Expanded workspace matrix lifecycle/chaos E2E coverage and narrowed bridge-only smoke workflow scope.
- ⚙️ Improved runtime setup flow with optional warm dependency behavior (`--warm-deps`) and adapter cache warm hooks.

### Fixed

- 🧭 Reduced docs/CI drift risk by enforcing command/workflow ownership presence checks in README.
- 🪟🍎 Improved cross-workflow CI ownership clarity to avoid duplicated regression surface.

## [0.24.1] - 2026-02-25

### Fixed

- 🧩 Restored setup command contract so `rapidkit setup <python|node|go>` no longer depends on `RAPIDKIT_ENABLE_RUNTIME_ADAPTERS=1`.
- 🍎 Added macOS arm64 Rollup optional dependency workaround in CI matrix to avoid install-time module resolution failures.

### Changed

- 🧭 Updated create prompt defaults to honor configured workspace defaults (`pythonVersion`, `defaultInstallMethod`) in profile-first flows.
- 🐍 Python runtime adapter prereq checks now fall back to legacy `doctor` when `doctor check` is unavailable/non-zero.
- 🧪 Aligned create/setup/runtime contract tests with current wrapper behavior.
- 🧹 Ignored local `.rapidkit/` generated artifacts to keep commits clean.

## [0.24.0] - 2026-02-25

### Added

- 🪟 Added Windows-native bridge + workspace lifecycle CI workflow:
  - `.github/workflows/windows-bridge-e2e.yml`
- 🧪 Added/updated cross-OS workspace matrix workflow:
  - `.github/workflows/workspace-e2e-matrix.yml`
- 🪞 Added mirror lifecycle engine with integrity, attestation, evidence, and policy hooks:
  - `src/utils/mirror.ts`
- 📚 Added operational/public docs for governance and user scenarios:
  - `docs/ENTERPRISE_GOVERNANCE_RUNBOOK.md`
  - `docs/OPEN_SOURCE_USER_SCENARIOS.md`
  - `docs/mirror-config.enterprise.example.json`
  - `docs/governance-policy.enterprise.example.json`
  - `docs/policies.workspace.example.yml`
- 🧰 Added docs example schema/shape validator:
  - `scripts/validate-doc-examples.mjs`
- ✅ Added new mirror and scenario test suites:
  - `src/__tests__/mirror-lifecycle.unit.test.ts`
  - `src/__tests__/mirror-evidence-export.integration.test.ts`
  - `src/__tests__/mirror-sigstore-branches.test.ts`
  - `src/__tests__/user-level-scenarios.integration.test.ts`

### Changed

- ⚙️ Hardened runtime adapter behavior across Python/Node/Go paths (cache/env and workspace-aware execution behavior).
- 🧠 Improved Python bridge execution integration path (`pythonRapidkitExec` and adapter wiring).
- 🧾 Expanded docs and developer guides for setup, doctor, optimization, and utility references.

### Fixed

- 🧩 Continued help/UX and docs consistency updates around command surfaces and runtime adapter expectations.

### Removed

- 🗑️ Removed obsolete phase handoff/conformance docs:
  - `docs/BLUEPRINT_CONFORMANCE_PHASE4.md`
  - `docs/RELEASE_HANDOFF_PHASE4.md`

### Testing

- ✅ Extended regression coverage for index/runtime adapters/python bridge/update checker paths.
- ✅ Added dedicated Windows bridge first-run checklist for CI triage and failure signatures:
  - `docs/WINDOWS_BRIDGE_FIRST_RUN_CHECKLIST.md`

## [0.23.1] - 2026-02-22

### Fixed

- 🧹 Removed deprecated `node-domexception` install warning by upgrading `openai` SDK to `^6.22.0` (no transitive `formdata-node` chain).
- 🧯 Recovered dependency drift introduced by `npm audit fix --force` by restoring a compatible lint toolchain (`eslint@9` + `@typescript-eslint@8`) and removing unused `c8`.
- 🪟 Fixed Windows CI test flakiness by making workspace foundation file path assertions cross-platform (`/` and `\\`).

### Security

- ✅ Verified runtime dependency surface with `npm audit --omit=dev` reports zero vulnerabilities.
- ✅ Added npm override for `minimatch@^10.2.1` to mitigate high-severity ReDoS findings in dev dependency graphs.

## [0.23.0] - 2026-02-22

### Added

- 🧱 Added workspace foundation artifacts during create/register flows:
  - `.rapidkit/workspace.json`
  - `.rapidkit/toolchain.lock`
  - `.rapidkit/policies.yml`
  - `.rapidkit/cache-config.yml`
- 🔌 Added runtime adapter layer with first-class adapters for Python, Node, and Go.
- 🧪 Added Phase 3 command test suites:
  - unit contract coverage for `bootstrap`, `setup`, `cache`
  - integration coverage for adapter-enabled mode
  - process-level CLI integration coverage for `setup`, `cache`, and `bootstrap`

### Changed

- 🧭 Added npm-level command contract handlers for `bootstrap`, `setup`, and `cache`.
- 🧠 Updated command forwarding boundaries so `bootstrap/setup/cache` stay wrapper-local and are not forwarded to core.
- ⚙️ Extended runtime-aware command dispatch (`init/dev/test/build/start`) with feature-flagged adapter routing (`RAPIDKIT_ENABLE_RUNTIME_ADAPTERS=1`).
- 🗂️ Extracted runtime detection helpers into `src/utils/runtime-detection.ts` for shared project-type detection (`isGoProject`, `isNodeProject`, `isPythonProject`).

### Fixed

- 🩹 Fixed npm global install failure by including `scripts/enforce-package-manager.cjs` in published package files so `preinstall` no longer fails with `MODULE_NOT_FOUND`.

### Testing

- ✅ Added deterministic dist-refresh logic in process-level CLI tests to prevent stale-build false failures.
- ✅ Verified Phase 3 test matrix passes end-to-end (unit + integration + process-level + typecheck).
- ✅ Added non-regression integration coverage for the three `rapidkit init` scenarios (normal folder, workspace root, project folder).
- ✅ Added Phase 4 CI hardening gate for runtime-adapter contracts and `init` scenario non-regression suites.

## [0.22.0] - 2026-02-21

### Added

- 🐹 Added first-class Go kits in npm CLI: `gofiber.standard` and `gogin.standard`.
- 🧭 Added Go kit support in interactive `create project` kit selection flow.

### Changed

- 🔁 Standardized generated Go project commands (`init`, `dev`, `docs`, `test`, `build`, `start`) for parity with RapidKit DX.
- 🛠️ Hardened Go Makefile/tooling flow by using explicit GOPATH binaries for `air` and `swag`, including docs generation in dev loop.
- 🩺 Enhanced `doctor` command with Go toolchain checks and Go project health detection/reporting.
- 📚 Updated README with Go/Fiber and Go/Gin usage and clarified module support scope.

### Fixed

- ✅ Fixed wrapper test/runtime instability by avoiding CLI auto-delegation during Vitest execution.
- 🧪 Fixed timezone-sensitive date assertion in edge-case tests.

## [0.21.2] - 2026-02-20

### Added

- 📦 Added npm release shortcut scripts:
  - `npm run release:dry`
  - `npm run release:patch`
  - `npm run release:minor`
  - `npm run release:major`
- 📘 Added explicit package manager policy doc: `docs/PACKAGE_MANAGER_POLICY.md`.

### Changed

- 🔧 Modernized `scripts/release.sh` to remove hardcoded versions and support:
  - semantic bump args (`patch|minor|major|x.y.z`)
  - `--no-publish`, `--yes`, and `--allow-dirty`
  - dynamic tag/release handling (`v<package.json version>`)
- 🧰 Standardized repo contributor workflow to npm-only:
  - updated contributor docs and setup docs
  - updated E2E scripts to use npm paths

### Fixed

- 🛡️ Enforced npm-only installs via `preinstall` guard (`scripts/enforce-package-manager.cjs`).
- 📄 Aligned `docs/SECURITY.md` supported-version policy with the current `0.x` release line.
- ✅ `release:dry` now supports local preflight checks on dirty working trees via `--allow-dirty` while keeping publish flow strict.
- 🩺 Doctor workspace scan now ignores common build artifact directories (`dist*`, `build*`) to avoid false-positive project detection.

## [0.21.1] - 2026-02-18

### Added

- ✨ Added `create workspace` command mode in npm wrapper:
  - `npx rapidkit create workspace` (interactive naming)
  - `npx rapidkit create workspace <name>` (direct named creation)
- 🧠 Added context-aware `init` orchestration in wrapper:
  - In plain folder: auto-creates default workspace (`my-workspace`, with numeric fallback)
  - In workspace root: installs workspace dependencies and then initializes detected child projects
  - In project inside workspace: initializes only that project

### Changed

- 🔄 Unified workspace creation UX between legacy and new command paths.
- 🗂️ Updated README quick-start and command docs for:
  - Fastest onboarding via `npx rapidkit init`
  - Legacy + explicit workspace creation flows
  - Interactive prompt behavior for `create workspace`

### Fixed

- 🩺 Doctor workspace scan now avoids counting workspace-root `.rapidkit` as a project unless project markers exist.
- ✅ Added doctor test coverage for workspace root filtering behavior.

## [0.21.0] - 2026-02-16

### Added

- ⚡ **Performance Optimizations** (Phase 1)
  - 🚀 Dynamic imports for heavy dependencies (OpenAI ~30-40KB, Inquirer ~25-30KB)
  - 📊 Performance benchmarking script (`npm run bench`)
  - 📦 Bundle size monitoring with 200KB limit (`npm run size-check`)
  - 📈 Visual bundle analyzer (`npm run analyze`)
  - 🎯 Code splitting enabled (7 chunks)
  - 🌲 Aggressive tree shaking configuration
  - ⚡ **50-60% faster startup** for common commands (--help, --version, list)
  - 💾 Bundle size: **27.8 KB** compressed (106.62 KB raw)

- 📚 **Documentation Organization**
  - ✅ Separated public docs from internal development docs
  - 📖 Updated docs index with proper categorization
  - 🎯 Clear distinction between user and developer documentation

- 🛠️ **New Scripts**
  - `analyze` - Visual bundle analysis with vite-bundle-visualizer
  - `size-check` - Automated bundle size validation
  - `bench` - Performance benchmarking for CLI commands
  - `quality` - Comprehensive quality check (typecheck + lint + format + test + size)

### Changed

- 🔧 **Optimized Files**
  - `src/ai/openai-client.ts` - Lazy load OpenAI
  - `src/ai/embeddings-manager.ts` - Lazy load Inquirer
  - `src/commands/ai.ts` - Dynamic Inquirer import
  - `src/commands/config.ts` - Dynamic Inquirer import
  - `tsup.config.ts` - Enhanced with splitting and aggressive tree shaking

- 📁 **Documentation Structure**
  - Moved internal planning and tracking docs to separate folder
  - Updated `docs/README.md` with complete file listing
  - Better organization for open source community

### Technical

- 📦 Added devDependencies: `@size-limit/preset-big-lib@^12.0.0`, `vite-bundle-visualizer@^1.2.1`
- 🎯 Bundle target: Node 20
- 🔄 Code splitting: 7 chunks generated
- 📊 Performance metrics tracked (avg 510ms startup)
- 🚀 Dynamic imports save ~40KB on initial load

### Fixed

- 🐛 Fixed tsup.config.ts syntax error (duplicate closing brace)

## [0.20.0] - 2026-02-14

### Added

- 📦 **FastAPI DDD Kit** - Domain-Driven Design template with clean architecture
  - 🏗️ Complete DDD structure (Domain, Application, Infrastructure layers)
  - 🎯 39 production-ready template files
  - 🔄 Synced from Python Core (`fastapi.ddd` kit)
  - 📚 Full offline fallback support (236KB compressed)
  - ✨ Same quality as `fastapi.standard` with advanced patterns

### Changed

- 🔧 Updated `sync-kits.sh` to include all 3 kits (fastapi-standard, fastapi-ddd, nestjs-standard)
- 🗺️ Enhanced `demo-kit.ts` mapping for proper kit name resolution
- ⚡ Improved kit generation logic in `index.ts` and `workspace.ts`
- 🛠️ Updated FastAPI standard CLI template with enhanced commands

### Technical

- 📊 Total npm package size: ~512KB (all 3 kits included)
- 🎁 Complete offline experience with full kit templates
- 🔄 Seamless fallback when Python Core unavailable

## [0.19.1] - 2026-02-12

### Changed

- ⬆️ Upgraded `inquirer` from `^9.2.23` to `^13.2.2` to modernize prompt stack and reduce dependency noise.
- 🔄 Refreshed lockfiles (`package-lock.json`, `yarn.lock`) to align transitive dependency graph with the upgrade.
- 🧩 Updated generated demo Poetry template in `src/create.ts` from `python = "^3.10.14"` to `python = "^3.10"` for wider Python 3.10 patch compatibility.

### Security

- ✅ Verified `npm audit --audit-level=high` reports zero known vulnerabilities after dependency update.

### Testing

- ✅ Verified `npm test` passes after the upgrade (no regressions observed).

## [0.19.0] - 2026-02-10

### Added

- 🤖 **AI Module Recommender** - Intelligent module suggestions using OpenAI embeddings
  - 🧠 Semantic search for modules (understands intent, not just keywords)
  - 🔄 **Dynamic module fetching from Python Core** (`rapidkit modules list --json`)
  - 📦 27+ production-ready modules cataloged (auth, database, payment, communication, infrastructure)
  - 🤖 **Auto-generate embeddings** - Automatic setup on first use with interactive prompts
  - ✅ **Mock mode** - Test without API key using deterministic embeddings
  - 🎯 Cosine similarity algorithm for accurate recommendations (92%+ match scores)
  - 🔗 Dependency detection and installation order calculation
  - 💰 Ultra-cheap: ~$0.0002 per query (practically free after $0.50 setup)
  - ⚡ 5-minute cache for optimal performance (~50ms per query)
  - 🛡️ Graceful fallback to 11 hardcoded modules if Python Core unavailable
- 🛠️ **New CLI Commands**:
  - `rapidkit ai recommend [query]` - Get module recommendations with match scores and reasons
  - `rapidkit ai recommend [query] -n <N>` - Get top N recommendations (default: 5)
  - `rapidkit ai recommend [query] --json` - JSON output for scripting
  - `rapidkit ai generate-embeddings` - Generate embeddings (one-time setup)
  - `rapidkit ai generate-embeddings --force` - Force regenerate embeddings
  - `rapidkit ai update-embeddings` - Update embeddings with latest modules
  - `rapidkit ai info` - Show AI features, pricing, and getting started guide
  - `rapidkit config set-api-key` - Configure OpenAI API key (interactive or --key option)
  - `rapidkit config show` - View current configuration (masked key)
  - `rapidkit config remove-api-key` - Remove stored API key
  - `rapidkit config ai enable|disable` - Toggle AI features
- 📦 **New Dependencies**:
  - openai@^4.80.0 - Official OpenAI SDK for embeddings
  - inquirer@9.2.23 - Interactive prompts for auto-setup
  - ora@8.0.1 - Elegant terminal spinners for generation progress
- 📚 **Documentation**:
  - [docs/AI_FEATURES.md](docs/AI_FEATURES.md) - Complete AI features guide with troubleshooting
  - [docs/AI_QUICKSTART.md](docs/AI_QUICKSTART.md) - Get started in 60 seconds
  - [docs/AI_EXAMPLES.md](docs/AI_EXAMPLES.md) - Real-world use cases (SaaS, E-commerce, Healthcare, Gaming)
  - [docs/AI_DYNAMIC_INTEGRATION.md](docs/AI_DYNAMIC_INTEGRATION.md) - Dynamic integration architecture
  - Updated README with comprehensive AI section
- 🔒 **Security**:
  - API keys stored in ~/.rapidkit/config.json (600 permissions, owner only)
  - Environment variable support (OPENAI_API_KEY)
  - Embeddings file (data/modules-embeddings.json) added to .gitignore
  - No local paths or personal information in distributed package (verified)
- ✅ **Testing**:
  - 76 AI tests (100% passing)
  - 90% overall coverage, 76% AI module coverage
  - Mock mode tests (no API key needed)
  - Integration tests for auto-generation flow

### Changed

- 🔄 **Dynamic Module Catalog** - AI now fetches module list from Python Core in real-time
  - Automatically syncs with Python Core module registry
  - Single source of truth (Python Core)
  - No duplicate data maintenance
  - Always up-to-date recommendations
  - Falls back to 11 core modules if Python unavailable
- 🎨 **Enhanced User Experience**:
  - Interactive prompts for missing embeddings (3 options: generate/manual/cancel)
  - Cost estimation before generation (~$0.50 for 27 modules)
  - Progress indicators for long operations
  - Better error messages (401 invalid key, 429 quota exceeded, connection errors)
  - Mock mode automatically activates when no API key configured

### Technical

- New module: `src/config/user-config.ts` - User configuration management (API key, AI toggle)
- New module: `src/ai/module-catalog.ts` - Dynamic module catalog with Python Core integration
- New module: `src/ai/openai-client.ts` - OpenAI API wrapper with mock mode support
- New module: `src/ai/recommender.ts` - AI recommendation engine with cosine similarity
- New module: `src/ai/embeddings-manager.ts` - Auto-generation and management of embeddings
- New script: `scripts/generate-mock-embeddings.ts` - Generate deterministic mock embeddings for testing
- AI uses text-embedding-3-small model (1536 dimensions, $0.02/1M tokens)
- Build size: 58.57 KB (ESM bundle)
- 5-minute cache TTL for module list
- Automatic fallback to hardcoded catalog (11 modules)

### Fixed

- 🐛 **AI Module Name Format** - Fixed critical module ID format mismatch
  - Module IDs now preserve underscores (ai_assistant, auth_core, db_postgres) matching Python Core format
  - Previously converted underscores to dashes (ai-assistant), breaking module lookups
  - Updated to JSON Schema v1 API: `rapidkit modules list --json-schema 1`
  - Added JSON extraction to handle emoji output from Python Core
  - Fixed command routing: AI and config commands now handled by npm CLI (not forwarded to Python Core)
  - Externalized openai package (prevents bundling 10MB SDK)
  - **Impact:** AI recommendations now correctly match Python Core module registry

## [0.18.1] - 2026-02-09

### Fixed

- 🐛 Fixed cross-platform path normalization test for Windows CI
  - Updated path test to use regex pattern accepting both Unix (/) and Windows (\\) path separators
  - Resolves Windows CI failure in create-helpers.test.ts

## [0.18.0] - 2026-02-09

### Added

- 🔗 **Contract Sync Infrastructure** - Added contract schema synchronization between Core and NPM package
  - Added `sync:contracts` and `check:contracts` npm scripts
  - Integrated contract validation into CI workflow and pre-commit hooks
  - Automatically checks Core ↔ NPM contracts when Core schema is available
  - Gracefully skips when Core schema is not found (supports standalone usage)
- 📊 **Modules Catalog Support** - Added `getModulesCatalog()` API to fetch modules list from Core
  - Supports JSON schema v1 with filters (category, tag, detailed)
  - 30-minute TTL caching for better performance
  - Backward compatible with legacy `modules list --json` format
- 🎯 **Commands JSON API** - Core bridge now prefers `rapidkit commands --json` for faster command discovery
  - Falls back to `--help` parsing if JSON API unavailable
  - Improved bootstrapped command set with `commands` included

### Improved

- 🔧 **Python Bridge Robustness** - Major enhancements to Core installation and error handling
  - **Multi-venv Support**: Each Core package spec gets isolated venv (`venv-<hash>` pattern)
  - **Smart Legacy Migration**: Automatically reuses legacy venv for unpinned specs
  - **Retry Logic**: 2 retries with exponential backoff for pip operations (configurable via env vars)
  - **Better Error Messages**: Granular error codes (VENV_CREATE_FAILED, PIP_BOOTSTRAP_FAILED, etc.)
  - **Timeout Protection**: Configurable timeouts for venv creation (60s) and pip operations (120s)
  - **Enhanced Validation**: Validates rapidkit-core installation before reusing cached venvs
- 👀 **Doctor Command** - Enhanced to display multiple RapidKit Core installations
  - Shows all found installations (Global pipx, pyenv, system, workspace .venv)
  - Displays version number for each installation path
  - Color-coded version display with arrow format (`-> v0.3.0`)
- 🧪 **Test Coverage** - Enhanced drift guard tests with contract validation
  - Tests `version --json`, `commands --json`, and `project detect --json` schemas
  - Validates JSON payloads against contract schema definitions
  - Ensures schema_version compatibility across Core APIs
- 📦 **Demo Kit** - Added missing template context variables
  - Added `node_version` (default: '20.0.0')
  - Added `database_type` (default: 'postgresql')
  - Added `include_caching` (default: false)
  - Better error logging for template rendering failures

### Fixed

- 🐛 **NestJS Template** - Fixed nunjucks ternary operator syntax in docker-compose.yml
  - Fixed nested ternary without parentheses causing parser error
  - Changed from `{{ 'pnpm' if ... else package_manager if ... else 'npm' }}`
  - Changed to `{{ ('pnpm' if ... else (package_manager if ... else 'npm')) }}`
  - Resolves "expected variable end" error at Line 12, Column 74
- 🗑️ **Template Cleanup** - Removed redundant `.env.example.j2` template from NestJS standard kit
- 🔄 **Bootstrap Commands** - Added `commands` to BOOTSTRAP_CORE_COMMANDS_SET for cold-start support

### Environment Variables

New environment variables for Python bridge configuration:

- `RAPIDKIT_BRIDGE_PIP_RETRY`: Retry count for pip operations (default: 2)
- `RAPIDKIT_BRIDGE_PIP_RETRY_DELAY_MS`: Base delay for exponential backoff (default: 800ms)
- `RAPIDKIT_BRIDGE_PIP_TIMEOUT_MS`: Timeout for pip operations (default: 120000ms)
- `RAPIDKIT_CORE_PYTHON_PACKAGE_ID`: Additional identifier for venv isolation

## [0.17.0] - 2026-02-06

### Added

- 🩺 **Enhanced Doctor Command** - Major upgrade to `rapidkit doctor --workspace` with comprehensive health monitoring
  - **Framework Detection**: Automatically identifies FastAPI 🐍 or NestJS 🦅 projects
  - **Health Score System**: Visual percentage-based scoring with pass/warn/error breakdown (📊 80%)
  - **Project Statistics**: Module count from registry.json, file counts, and project size
  - **Last Modified Tracking**: Git-based last modification timestamps (🕒 "today", "2 days ago")
  - **Test Detection**: Identifies presence of test directories
  - **Docker Support Check**: Validates Dockerfile existence
  - **Code Quality Tools**: Checks for ESLint (NestJS) or Ruff (FastAPI) configuration
  - **Security Scanning**: npm audit integration for Node.js vulnerabilities
  - **Actionable Fix Commands**: Project-specific commands to resolve issues (🔧 Quick Fix)
  - **JSON Output Mode**: Machine-readable format for CI/CD (`--json` flag)
  - **Auto-Fix Capability**: Interactive fix application with confirmation (`--fix` flag)
  - **Version Compatibility Warnings**: Alerts on Core/CLI version mismatches
  - **Module Health Checks**: Validates Python `__init__.py` files in modules
  - **Environment File Validation**: Detects missing `.env` files with copy suggestions
  - **Improved Dependency Detection**: Better verification for both Node.js and Python projects
  - **Multi-Project Type Support**: Handles mixed FastAPI + NestJS workspaces seamlessly

### Improved

- ⚙️ **RapidKit Core Priority**: Workspace venv now checked before global installation
  - Ensures isolated workspace environments are prioritized
  - Displays appropriate context ("Installed in workspace virtualenv" vs "Installed at /path")
- 🎯 **Project Health Display**: Enhanced visual output with comprehensive status indicators
  - Framework icons (🐍 FastAPI / 🦅 NestJS)
  - Kit information display (e.g., "FastAPI (fastapi.standard)")
  - Organized status lines with color coding (✅ green, ⚠️ yellow, ❌ red)
  - Compact additional checks display (Tests • Docker • ESLint/Ruff)
  - Project statistics and modification times
- 🐛 **Bug Fixes**
  - Fixed fs-extra ESM import compatibility (changed from namespace to default import)
  - Fixed command execution in auto-fix (now uses shell mode for proper command resolution)
  - Improved project detection with deep recursive scan fallback (max depth 3)
  - Better handling of Node.js vs Python project-specific checks

### Documentation

- 📚 Added comprehensive `DOCTOR_ENHANCEMENTS.md` guide
- 📖 Updated README with detailed doctor command usage examples
- 🎯 Added use case examples for development workflow and CI/CD integration

## [0.16.5] - 2026-02-05

### Added

- ⚙️ **Configuration System** - New `rapidkit.config.js` file support for workspace and project defaults
  - Workspace settings: `defaultAuthor`, `pythonVersion`, `installMethod`
  - Project settings: `defaultKit`, `addDefaultModules`, `skipGit`, `skipInstall`
  - Priority: CLI args > rapidkit.config.js > .rapidkitrc.json > defaults
  - Auto-discovery: searches current directory and parent directories
  - Supports .js, .mjs, and .cjs formats
- 🩺 **Doctor Command** - New `rapidkit doctor` command for system diagnostics
  - Checks Python installation and version
  - Validates pip, pipx, and Poetry installation
  - Verifies RapidKit Core installation
  - Provides troubleshooting recommendations
  - Generates detailed JSON report

### Improved

- 📚 **Documentation** - Added comprehensive guides
  - Configuration file usage guide (`docs/config-file-guide.md`)
  - Doctor command documentation (`docs/doctor-command.md`)
  - Configuration example file (`rapidkit.config.example.js`)
- 🔧 **CLI Experience** - Enhanced help text and command structure
  - Improved README with configuration examples
  - Better error messages for config loading

## [0.16.4] - 2026-02-02

### Changed

- 📝 **Documentation Quality** - Standardized documentation language and format
  - Workspace comparison guide reviewed and polished
  - Development runbooks enhanced for clarity and consistency
  - All user-facing documentation now consistently formatted and reviewed

### Improved

- 🧪 **Test Stability** - Enhanced test robustness for workspace registration and marker functionality
  - Updated tests to account for Python discovery side-effects in Poetry workflows
  - Improved assertions to be more flexible and resilient to implementation changes
- 🔍 **Code Quality** - Maintained test coverage above 80% threshold
  - Added workspace-marker tests with real temporary directories for realistic behavior
  - Reduced brittle test assertions that depend on exact call sequences
- 📊 **Build & Quality** - All metrics validated
  - Bundle size: 116 KB
  - Test coverage: 80%+ (passing)
  - ESLint: 0 errors, minimal warnings
  - All 488+ tests passing

## [0.16.3] - 2026-02-01

### Fixed

- 🔧 **Template Compatibility** - Added `generate_secret` Nunjucks filter to match Python Core's Jinja2 filter
  - Fixes NestJS template rendering errors for secret generation
  - Uses crypto.randomBytes for cryptographically secure secrets
- 🧪 **Test Suite Updates** - Updated tests for Python Core 0.2.2+ compatibility
  - Skipped .rapidkit folder tests (Core 0.2.2+ uses global CLI instead of project-local files)
  - Fixed docker-compose.yml.j2 nested ternary syntax for Nunjucks
  - Renamed env.example.j2 to .env.example.j2 for correct output path
  - All 488 tests passing (11 skipped)

## [0.16.0] - 2026-02-01

### Added

- 📋 **Workspace Registry** - Shared workspace registry at `~/.rapidkit/workspaces.json` enables cross-tool workspace discovery
  - `registerWorkspace()` function automatically registers workspaces in shared registry
  - `workspace list` command to view all registered workspaces (npm-only, no Python dependency)
  - VS Code Extension can discover npm-created workspaces
  - npm package can discover Extension-created workspaces

### Changed

- 🏷️ **Unified Workspace Signature** - Changed workspace marker signature from `RAPIDKIT_VSCODE_WORKSPACE` to `RAPIDKIT_WORKSPACE`
  - Improves cross-tool compatibility between npm package and VS Code Extension
  - Backward compatible: Both signatures are recognized
  - Workspace markers now clearly identify creator: `createdBy: 'rapidkit-npm'`

- 🔍 **Command Routing** - `workspace` command now handled by npm package only (not forwarded to Python Core)
  - Enables workspace management without Python dependency
  - Faster execution for workspace listing

### Documentation

- 📝 Added comprehensive workspace registry documentation to README
- 📝 Documented workspace marker format and cross-tool compatibility
- 📝 Added examples for `workspace list` command

## [0.15.1] - 2026-01-31

### Added

- 🧪 **Bridge tests:** Added comprehensive unit tests for Python bridge internals, including command discovery, system Python detection, and bootstrap command handling.
- 🧩 **Bootstrap command coverage:** Explicit tests for core bootstrap command sets to prevent regressions during cold start and help-command failures.

### Changed

- 🧠 **Command discovery logic:** Improved `getCoreTopLevelCommands()` fallback behavior to ensure a stable, non-empty command set when `--help` probing fails.
- ⚙️ **CI smoke workflow:** Updated e2e smoke workflow to stay aligned with the refined bridge and command discovery behavior.

### Fixed

- 🛠️ **Bridge edge cases:** Fixed scenarios where command discovery could return inconsistent or partial results due to help-command failures or cached state.
- 🧪 **Test stability:** Reduced brittle assertions in bridge tests to make them resilient to internal implementation changes.

### Notes

- This patch release focuses on stability, test coverage, and safer command discovery behavior in the npm ↔ Python Core bridge layer.

## [0.15.0] - 2026-01-30

### Added

- 🔧 **CLI wrapper flags:** `--create-workspace` and `--no-workspace` are now handled by the npm wrapper for `create project` flows. Wrapper processes workspace creation UX before invoking the Python engine and filters wrapper-only flags so they are not forwarded to the core CLI.
- 🧩 **`registerWorkspaceAtPath()` helper:** Register an existing directory as a RapidKit workspace. Creates `.rapidkit-workspace`, `.gitignore`, workspace launcher (`rapidkit`, `rapidkit.cmd`), `README.md` and installs RapidKit engine (Poetry/venv/pipx).
- 🧪 **Tests:** Unit tests and e2e smoke tests for workspace registration and Scenario C regression tests added to prevent regressions.
- ⚙️ **CI workflow:** `.github/workflows/e2e-smoke.yml` added to run focused e2e smoke and Scenario C regression tests on PRs.

### Changed

- 🐍 **Poetry behavior:** `installWithPoetry()` now configures `poetry config virtualenvs.in-project true` to ensure in-project `.venv` is created by default (parity with VS Code extension behavior).
- 🧭 **Create UX:** Creating a project outside a workspace prompts the user by default (unless `--yes` or wrapper flags specify otherwise).

### Fixed

- 🛠️ **Scenario C:** Improved Python core detection heuristics in the bridge to avoid bootstrapping a bridge venv when the system Python already has `rapidkit-core` installed. This prevents unnecessary environment changes and confusing UX.

### Documentation

- 📝 Updated README and docs to document new flags and the create-project outside-workspace UX.

### Notes

- This release stabilizes CLI-to-core interactions and UX around workspace creation to align npm wrapper behavior with the VS Code extension.

## [0.14.1] - 2025-12-31

### Fixed

- 🐛 **Poetry virtualenv detection** - Support Poetry virtualenvs outside project directory
  - rapidkit now detects Poetry virtualenv via `poetry env info --path`
  - No longer requires `.venv` in project directory
  - Works with Poetry's default cache location (`~/.cache/pypoetry/virtualenvs/`)
  - Eliminates need for `poetry config virtualenvs.in-project true`
- 🔧 **Shell script improvements** - Updated `.rapidkit/rapidkit.j2` to auto-detect Poetry venv
- 💬 **Better feedback** - Shows virtualenv location when using Poetry cache

## [0.14.0] - 2025-12-31

### Changed

- ⬆️ **Node.js requirement** - Updated to >=20.19.6 (LTS Iron)
  - Better compatibility with latest Node.js LTS
  - Improved performance and security
- ⬆️ **Python dependencies** - Updated to latest stable versions
  - Python: ^3.10.14 for broader compatibility
  - FastAPI: 0.128.0
  - Uvicorn: 0.40.0
  - Pydantic: 2.12.5
  - pydantic-settings: 2.12.0
- ⬆️ **Python dev tools** - Updated to latest versions
  - pytest: 9.0.2
  - black: 25.12.0
  - ruff: 0.14.10
  - mypy: 1.19.1
  - isort: 7.0.0
  - httpx: 0.28.1 (synced across all templates)
- ⬆️ **NestJS dependencies** - Updated to latest stable versions
  - @nestjs/common, @nestjs/core, @nestjs/platform-express: 11.1.10
  - Jest: 30.2.0
  - TypeScript: 5.9.3
  - All related dev dependencies updated

### Fixed

- 🐛 **Consistency** - Synced httpx version to 0.28.1 across all templates
  - Fixed version mismatch between create.ts and template files

## [0.13.0] - 2025-12-22

### Added

- 🧪 **NestJS test suite** — 13 new tests for NestJS project generation
  - Tests for project structure, config, tsconfig, .env.example
  - Tests for package manager variants (npm, yarn, pnpm)
  - Mocked execa for fast, reliable package manager tests

### Improved

- 📈 **Test coverage boost** — demo-kit.ts coverage: 75% → 90%+
  - Total tests: 431 → 444
  - Overall coverage: 93.5% → 95.35%
- 📝 **Documentation fixes** — Updated dates and minor corrections

## [0.12.9] - 2025-12-22

### Improved

- 📝 **Unified CLI commands** - All documentation and success messages now use `npx rapidkit` consistently
  - Same command works everywhere: `npx rapidkit <name> --template <type>`
  - No more confusion between `rapidkit create` and `npx rapidkit`
- 💡 **Helpful tip after project creation** - Added tip: "Install globally (npm i -g rapidkit) to use without npx"
  - Helps first-time users understand their options
- 📚 **Documentation updates** - Simplified README with clearer command examples
  - Updated all template READMEs to use `npx rapidkit` commands

## [0.12.8] - 2025-12-13

### Fixed

- 🐛 **Windows spawn EINVAL error** - Fixed `spawn EINVAL` error when running `rapidkit init` on Windows
  - Added `shell: true` option for spawning `.cmd` files on Windows
  - Windows requires command interpreter to execute batch files

### Improved

- 📝 **Python not found message** - Better error message when Python is not installed
  - Shows multiple installation options (Microsoft Store, python.org, winget, chocolatey)
  - Clear instructions to restart terminal after installation

## [0.12.7] - 2025-12-13

### Added

- 🪟 **Windows Support** - Full Windows compatibility for `rapidkit` commands
  - Added `rapidkit.cmd` Windows batch wrapper for FastAPI projects
  - Added `rapidkit.cmd` Windows batch wrapper for NestJS projects
  - Global CLI now auto-detects `.cmd` files on Windows
  - `rapidkit init/dev/test/...` now works natively on Windows (no `.\` prefix needed)

### Fixed

- 🐛 **Windows CLI Delegation** - Fixed "rapidkit is not recognized" error on Windows
  - `findLocalLauncherUpSync()` now checks `.cmd` files first on Windows
  - `delegateToLocalCLI()` now checks `.cmd` files first on Windows
  - Early pip engine detection updated for Windows compatibility

## [0.12.6] - 2025-12-12

### Added

- ✅ **Quality metrics system** — Comprehensive metrics tracking for bundle size, test coverage, ESLint warnings, and security vulnerabilities
  - New `scripts/metrics.ts` for automated metrics collection
  - Metrics validation against defined targets (bundle < 500KB, coverage > 80%, 0 errors)
  - New `npm run metrics` command for on-demand quality checks
  - Complete documentation in `docs/METRICS.md`
- ✅ **Enhanced pre-commit hooks** — Stricter quality gates before commits
  - Added type checking (`npm run typecheck`)
  - Added format validation (`npm run format:check`)
  - Added test execution (`npm test`)
  - Clear progress messages for each validation step
- ✅ **Commit message validation** — New `.husky/commit-msg` hook
  - Enforces [Conventional Commits](https://www.conventionalcommits.org/) format
  - Provides helpful error messages with examples
  - Supports all standard types (feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert)
- ✅ **Security automation** — GitHub Actions workflows for continuous security monitoring
  - Daily security audits via `.github/workflows/security.yml`
  - npm audit with artifact uploads for historical tracking
  - Dependency update checks with `npm-check-updates`
- ✅ **Quality automation** — GitHub Actions workflow for metrics tracking
  - Automated metrics collection on every PR and push
  - Bundle size validation (fails if > 500KB)
  - Coverage upload to Codecov
  - Quality gates for CI/CD pipeline

### Improved

- 🎯 **ESLint configuration** — Smarter linting with context-aware rules
  - Reduced warnings from 61 to 1 by allowing `any` in test files
  - Added override rules for test files (`**/__tests__/**/*.ts`, `**/*.test.ts`)
  - Improved ignore patterns to include `coverage/`
  - Only production code subject to strict `any` warnings
- 📚 **npm scripts** — New quality and security commands
  - `npm run quality` — Run all quality checks (validate + security + metrics)
  - `npm run security:fix` — Auto-fix security vulnerabilities
  - `npm run metrics` — Collect and validate metrics

### Documentation

- 📖 **METRICS.md** — Complete guide to quality metrics
  - Defined targets for all metrics
  - Instructions for manual and automated collection
  - Troubleshooting and best practices
  - CI/CD integration documentation
- 📊 **QUALITY_IMPROVEMENTS.md** — Implementation summary
  - Detailed breakdown of all improvements
  - Current metrics status
  - Usage examples and next steps

### Fixed

- 🧹 **Code quality** — Cleaner codebase with reduced linter warnings
  - 60 ESLint warnings eliminated in test files
  - Only 1 warning remaining in production code

## [0.12.5] - 2025-12-06

### Fixed

- 🛠️ **CI/CD cross-platform compatibility** — Fixed GitHub Actions workflow for all platforms
  - Added platform-specific rollup binary installation (darwin-arm64, win32-x64-msvc)
  - Works around npm optional dependency bug on macOS and Windows
  - Explicit bash shell for cross-platform script compatibility
- 🛠️ **Node.js 20 only** — Removed Node.js 18 from test matrix (vitest 4.0.15+ requires Node 19+)

## [0.12.4] - 2025-12-06

### Added

- ✅ **Friendly activation UX** — `rapidkit shell activate` now prints a prominent green header with a clear one-line instruction followed by the eval-able activation snippet
- ✅ **Unit tests for shell activation** — Added comprehensive tests validating output formatting and behavior

### Fixed

- 🛠️ **Shell-activate robustness** — Now gracefully handles missing or unparseable `context.json` by falling back to `.venv` or `.rapidkit/activate`
- 🛠️ **ESLint violations** — Fixed no-inner-declarations, no-constant-condition, no-useless-escape, unused variable warnings
- 🛠️ **Code quality** — All 431 tests passing, 0 lint errors, 61 warnings only

### Changed

- 📝 **Improved documentation** — Updated README and release notes with v0.12.4 details

## [0.12.3] - 2025-12-04

### Changed

- 🎯 **Smart CLI Delegation** - Global `rapidkit` command now auto-detects project context
  - Running `rapidkit init/dev/test/...` inside a project automatically delegates to local `./rapidkit`
  - No more confusion between global npm command and local project commands
  - Users can now run `rapidkit init` anywhere without `./` prefix or `source .rapidkit/activate`
  - Workflow: `npx rapidkit my-api --template fastapi && cd my-api && rapidkit init && rapidkit dev`

## [0.12.2] - 2025-12-04

### Changed

- ⚡ **Simplified Workflow** - `rapidkit init` now auto-activates environment
  - No longer need to run `source .rapidkit/activate` manually
  - `rapidkit init` sources activate script internally before installing dependencies
  - Streamlined developer experience: just `cd project && rapidkit init && rapidkit dev`
- 📝 **Updated Documentation** - Removed `source .rapidkit/activate` from all docs
  - README.md updated with simplified workflow
  - All docs/ files updated
  - Success messages show simplified 2-step workflow

### Fixed

- 🐛 **Environment Activation** - Fixed Poetry/npm not found errors when running `rapidkit init`
  - `rapidkit init` now properly sets up PATH before running package manager

## [0.12.1] - 2025-12-03

### Fixed

- 🐛 **NestJS Output Messages** - Fixed port display in CLI output (was showing 3000, now correctly shows 8000)

## [0.12.0] - 2025-12-03

### Added

- 🆕 **Two Modes of Operation**
  - **Direct Project Mode** (`--template`) - Create standalone FastAPI/NestJS projects
  - **Workspace Mode** (default) - Create workspace for multiple projects
- 🆕 **NestJS Template** - Full NestJS project support with TypeScript
  - Swagger/OpenAPI documentation at `/docs`
  - Example CRUD module
  - Testing setup with Jest
  - ESLint + Prettier configuration
- 🆕 **Makefile Support** - Alternative commands for FastAPI projects
  - `make dev`, `make test`, `make lint`, etc.
- 🆕 **Default Port 8000** - Both FastAPI and NestJS now use port 8000

### Changed

- 📝 **Updated CLI** - `npx rapidkit` now supports both modes
  - `npx rapidkit my-api --template fastapi` → Direct project
  - `npx rapidkit my-workspace` → Workspace mode
- 🔧 **Improved Project CLI**
  - Better error messages with actionable hints
  - `--reload-dir src` for FastAPI dev server
  - Port/host configuration via `--port` and `--host` flags
- 📝 **Updated Documentation** - All docs reflect new workflow

### Fixed

- 🐛 **Python Detection** - Smart fallback chain for finding Python
- 🐛 **NestJS Port** - Changed default from 3000 to 8000 for consistency

## [0.11.3] - 2025-12-03

### Added

- 🆕 **Local RapidKit Commands** - Demo projects now support `rapidkit` CLI commands
  - Added `.rapidkit/` folder with local launcher and CLI handler
  - `rapidkit init` - Install dependencies via poetry
  - `rapidkit dev` - Start development server with hot reload
  - `rapidkit start` - Start production server
  - `rapidkit test` - Run tests
  - `rapidkit help` - Show available commands
- ✅ **New Tests** - 6 new tests for `.rapidkit/` folder generation (431 total)
  - Test `.rapidkit/` folder structure generation
  - Test executable permissions on Unix systems
  - Test `project.json` content validation
  - Test `cli.py` command handlers
  - Test rapidkit launcher script content

### Changed

- 📝 **Updated Documentation** - All documentation uses `rapidkit` commands
  - README.md updated to use `rapidkit init` and `rapidkit dev`
  - Demo workspace structure shows `.rapidkit/` folder
  - README.md.j2 template updated with rapidkit commands
  - Success messages show rapidkit commands with emoji descriptions
- 🎯 **Improved UX** - Better user experience for demo projects
  - Commands aligned with full RapidKit CLI syntax
  - Consistent command interface across demo and full modes

### Fixed

- 🐛 **Template String Escaping** - Fixed bash variable syntax in embedded scripts
  - Properly escaped `${1:-}` in JavaScript template literals

## [0.11.2] - 2025-06-22

### Changed

- 📝 **CLI Command Documentation** - Updated command references throughout
  - Changed `rapidkit run dev` → `rapidkit dev` (simplified)
  - Changed `poetry install` → `rapidkit init` (preferred method)
  - Updated README templates and success messages
- 🌐 **Documentation URLs** - Changed `rapidkit.dev` → `getrapidkit.com`
- 🏥 **FastAPI Health Router** - Enhanced health.py template
  - Added `/health/modules` endpoint to catalog module health routes
  - Integrated with health registry for dynamic module discovery
  - Router now includes prefix and tags directly

### Fixed

- 🐛 **FastAPI Templates** - Fixed router mount duplication
  - Removed redundant prefix/tags from api_router.include_router()
  - Router configuration now managed at router definition level

## [0.11.1] - 2025-11-14

### Added

- ✅ **Enhanced Test Coverage** - Increased from 72.69% to 74.63% (426 tests)
  - 37 new CLI integration tests for index.ts
  - 6 new decorator tests for performance monitoring
  - 3 new error handling tests for demo workspace creation
  - Test coverage for version, help, dry-run, debug modes
  - Edge case testing for invalid inputs, special characters
  - Git failure and error recovery testing

### Changed

- 🔧 **TypeScript Configuration** - Enabled experimental decorators
  - Added `experimentalDecorators` for performance decorator support
  - Added `emitDecoratorMetadata` for enhanced decorator functionality

### Fixed

- 🐛 **Test Suite** - Fixed async/await syntax error in create-helpers.test.ts
  - Path operation tests now properly handle async imports
- 🐛 **Performance Utilities** - Achieved 100% test coverage
  - All decorator edge cases covered
  - Error handling in decorated methods validated
  - Context preservation (this binding) tested
- 🐛 **Code Quality** - Fixed ESLint errors and formatting issues
  - Removed unused imports across 5 test files
  - Fixed code formatting with Prettier (5 files)
  - Added format check to pre-push validation hook
  - Ensured CI compliance for all code quality checks

### Testing

- **Total Tests**: 426 (up from 393)
- **Coverage**: 74.63% overall
  - config.ts: 100%
  - errors.ts: 100%
  - logger.ts: 100%
  - update-checker.ts: 100%
  - performance.ts: 100% (improved from 79%)
  - cache.ts: 96.7%
  - validation.ts: 96%
  - demo-kit.ts: 94.82%
  - create.ts: 91.06% (improved from 90.07%)

## [0.11.0] - 2025-11-14

### Fixed

- 🐛 **Version Display** - Fixed version command showing incorrect hardcoded version
  - Now reads version dynamically from package.json
  - Ensures --version always shows correct installed version
  - package.json automatically copied to dist during build

## [0.10.0] - 2025-11-08

### Changed

- ⚡ **Bundle Optimization** - Migrated from TypeScript compiler to tsup
  - 80% bundle size reduction (208KB → 40KB)
  - Production build now minified and tree-shaked
  - Removed source maps from production builds
  - Single bundled file for faster installation
  - Optimized for Node.js 18+ with modern features
- 🔄 **Versioning Strategy** - Switched from beta to 0.x.x versioning
  - Indicates pre-stable development phase
  - Will release 1.0.0 when RapidKit Python is published on PyPI

### Developer Experience

- 🛠️ **Build System** - Added tsup configuration for optimized builds
- 📦 **Bundle Size** - Automated bundle size monitoring in build process
- 🚀 **Performance** - Faster CLI startup time with optimized bundle

## [1.0.0-beta.9] - 2025-11-07

### Added

- ✅ **E2E Integration Tests** - Comprehensive end-to-end testing suite
  - Demo workspace creation tests
  - Invalid input validation tests
  - Dry-run mode verification
  - Version and help command tests
- ✅ **CI/CD Pipeline** - GitHub Actions workflow
  - Multi-platform testing (Ubuntu, macOS, Windows)
  - Multiple Node.js versions (18, 20)
  - Automated linting, type-checking, and testing
  - Security audit integration
  - Bundle size monitoring
  - Code coverage upload to Codecov
- ✅ **Enhanced Error System**
  - `NetworkError` - Network-related failures with troubleshooting steps
  - `FileSystemError` - File operation errors with detailed guidance
  - Improved `InstallationError` with actionable troubleshooting
  - Better `RapidKitNotAvailableError` with clear alternatives
- ✅ **New NPM Scripts**
  - `npm run test:e2e` - Run end-to-end tests
  - `npm run security` - Security audit with moderate severity threshold
  - `npm run bundle-size` - Check compiled bundle size

### Changed

- 🔧 **Improved Error Messages** - All errors now include detailed troubleshooting steps
- 🔧 **Better Error Details** - Installation errors show common solutions
- 🔧 **Enhanced UX** - Clearer error feedback for users

### Fixed

- 🐛 **Error Stack Traces** - Proper stack trace capture in all custom error classes
- 🐛 **Error Message Formatting** - Consistent formatting across all error types

## [1.0.0-beta.8] - 2025-11-01

### Changed

- 🎯 **Simplified CLI command** - Changed bin name from `create-rapidkit` to `rapidkit`
  - Now use `npx rapidkit` instead of `npx create-rapidkit`
  - More intuitive and aligned with package name
- ✨ **Updated command name** in CLI from `create-rapidkit` to `rapidkit`
- 📝 **Updated welcome messages** to use "RapidKit" branding
- 🔧 **Updated internal references** - All comments and documentation updated
- 🐛 **Fixed VS Code extension integration** - CLI wrapper now uses correct command name

### Fixed

- Reserved package names validation updated to reflect new bin name

## [1.0.0-beta.7] - 2025-10-31

### Fixed

- Fixed package name in demo workspace generator script (changed from `create-rapidkit` to `rapidkit`)
- Fixed help text examples to use correct package name `rapidkit` instead of `create-rapidkit`

## [1.0.0-beta.6] - 2025-10-31

### Added

- **Code Quality Tools**
  - ESLint with TypeScript support (latest @typescript-eslint v8.21.0)
  - Prettier for consistent code formatting
  - Husky v9 for Git hooks
  - Lint-staged for pre-commit validation
  - Pre-commit hooks that auto-fix and format code
- **Performance Utilities**
  - Two-layer cache system (memory + disk) with 24-hour TTL
  - Performance monitoring with metrics tracking
  - `getCachedOrFetch` helper for easy caching integration
  - `measure` helper for performance tracking
  - `measurePerformance` decorator for methods
- **New NPM Scripts**
  - `npm run lint` - Check code with ESLint
  - `npm run lint:fix` - Auto-fix linting errors
  - `npm run format` - Format code with Prettier
  - `npm run format:check` - Check formatting
  - `npm run typecheck` - Type checking without build
  - `npm run validate` - Complete validation pipeline

### Changed

- **Documentation** - All documentation converted to English
  - Reorganized documentation into `docs/` folder
  - `docs/DEVELOPMENT.md` - Development guide
  - `docs/SETUP.md` - Quick setup and commands
  - `docs/OPTIMIZATION_GUIDE.md` - Optimization suggestions
  - `docs/UTILITIES.md` - Cache and performance utilities
  - `docs/README.md` - Documentation index
- **Type Safety Improvements**
  - Replaced `any` types with proper TypeScript types
  - Better type inference in cache and performance utilities
  - Stricter ESLint rules for unused variables
- **Code Quality**
  - All TypeScript files formatted with Prettier
  - Zero linting errors and warnings
  - All 26 tests passing
  - Better error handling with proper type guards

### Fixed

- TypeScript 5.9.3 compatibility (updated @typescript-eslint packages)
- Unused variable warnings fixed with proper naming conventions
- Cache type inference issues resolved

### Security

- Security audit of dependencies performed
- 7 moderate vulnerabilities identified (in dev dependencies only)

## [1.0.0-beta.5] - 2025-10-23

### Added

- **Custom error classes** with detailed error codes and messages
  - `RapidKitError` base class with `code` and `details` properties
  - Specific errors: `PythonNotFoundError`, `PoetryNotFoundError`, `PipxNotFoundError`, etc.
- **Comprehensive input validation** for project names
  - NPM package name validation
  - Python naming convention validation
  - Reserved name checking
  - Length validation (2-214 characters)
- **Configuration file support** (`~/.rapidkitrc.json`)
  - Set default values for all options
  - Per-user customization
  - Environment variable support
- **Debug mode** (`--debug` flag)
  - Verbose logging for troubleshooting
  - Shows config loading, path resolution, and installation details
- **Dry-run mode** (`--dry-run` flag)
  - Preview what would be created without actually creating it
  - Shows file structure, configuration, and next steps
- **Update checker**
  - Automatically checks for newer versions on npm
  - Non-intrusive notification with update instructions
- **Graceful interrupt handling**
  - SIGINT/SIGTERM handlers for clean shutdown
  - Automatic cleanup of partial installations on Ctrl+C
- **Improved progress reporting**
  - Step-by-step progress with clear states
  - Better spinner messages
  - Detailed success/error messages
- **Testing framework**
  - Vitest with 26 tests covering core functionality
  - Test coverage reporting
  - Tests for validation, errors, and config
- **Template versioning**
  - `kit.json` metadata for each template
  - Version tracking and compatibility information

### Changed

- **Removed hardcoded paths** - No personal data in source code
  - Test mode now uses `RAPIDKIT_DEV_PATH` environment variable
  - Falls back to config file `testRapidKitPath`
  - Clear error messages if path not configured
- **Better error handling** throughout codebase
  - All errors extend `RapidKitError` base class
  - Consistent error messages with helpful details
  - Machine-readable error codes
- **Improved CLI help and usage**
  - More descriptive option descriptions
  - Better examples in README
  - Comprehensive development guide

### Fixed

- TypeScript strict mode compliance
- Unused variable warnings
- Missing type definitions

### Security

- Removed hardcoded file paths that could leak developer information
- Environment variable support for sensitive configuration
- User config file excluded from git

## [1.0.0-beta.4] - 2025-10-05

### Added

- Demo mode with bundled templates
- Multiple install methods (Poetry, venv, pipx)
- Test mode for local RapidKit installation

### Fixed

- Poetry package-mode configuration
- Cross-platform path handling

## [1.0.0-beta.3] - 2025-09-20

### Added

- Initial beta release
- Basic project creation
- README generation

## Configuration Examples

### User Configuration (~/.rapidkitrc.json)

```json
{
  "defaultKit": "fastapi.standard",
  "defaultInstallMethod": "poetry",
  "pythonVersion": "3.11",
  "author": "Your Name",
  "license": "MIT",
  "skipGit": false
}
```

### Environment Variables

```bash
export RAPIDKIT_DEV_PATH=/path/to/local/rapidkit
```

## Migration Guide

### From beta.4 to beta.5

No breaking changes. All existing commands work the same way.

New optional features:

- Add `--debug` for verbose logging
- Add `--dry-run` to preview changes
- Create `~/.rapidkitrc.json` for custom defaults
- Set `RAPIDKIT_DEV_PATH` for test mode (replaces hardcoded path)

## Deprecations

None in this release.

## Roadmap

### v1.0.0 (Stable Release) - Coming Soon

- [ ] RapidKit Python package on PyPI
- [ ] Full installation mode without --test-mode
- [x] NestJS template support ✅
- [ ] Interactive config wizard
- [ ] Auto-update functionality

### v1.1.0

- [ ] Plugin system for custom templates
- [ ] Cloud deployment integrations
- [ ] CI/CD template generation
- [ ] Multi-language support

### v2.0.0

- [ ] Complete rewrite with enhanced architecture
- [ ] GraphQL support
- [ ] Microservices orchestration
- [ ] Kubernetes deployment templates
