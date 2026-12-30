<!-- workspai-release-announcement
{
  "productId": "workspai-cli",
  "headline": "Workspai CLI brings package-scoped context to agent sessions",
  "summary": "Pass a bounded task route to your agent, discover the checks declared by the affected package, and create OpenRouter gateways with refreshed SDK pins.",
  "highlights": [
    { "icon": "🤖", "text": "Deliver a scoped task route through agent handoff" },
    { "icon": "🧪", "text": "Find named scripts and checks in the package that owns the source" },
    { "icon": "🔎", "text": "Use scoped Graph evidence and opt in to refreshing stale project inputs" },
    { "icon": "🔌", "text": "Create OpenRouter gateways with updated TypeScript and Python SDK pins" }
  ]
}
-->

# Workspai CLI v0.84.0

Released December 7, 2026. **Publication status: Published December 7, 2026.**

Workspai CLI 0.84.0 routes agent tasks to the registered project and package
that own the affected source. The release also improves workspace artifact
recovery and updates the OpenRouter gateway starters.

## Agent context and handoff

- `workspai agent handoff` accepts a trusted host event for Codex, Claude Code,
  Gemini CLI, or Copilot. Programmatic hosts can send the generic JSON event
  with a selected project and optional source path. The receipt records the
  route prepared by Workspai. The host can separately observe delivery,
  permissions, and command execution.
- Workspace instructions identify the workspace contract and direct project
  tasks to the selected member's entry and route. Handoff from a workspace
  root and `agent context` can return verified local member candidates before
  selection. Starting directly in a registered project resolves that member.
  Route actions carry the package manifest and working directory. Observed
  executable blockers and Goal applicability are reported separately.
- If another workspace member changes, a project route can still return
  validated local source files and symbols. Use the resulting coverage
  marker when deciding whether to refresh the workspace Graph for wider work.
- File-scoped plans narrow supported Python checks to the selected test and
  identify a repository's native test launcher when its default package
  script points to one.
- Python test plans can identify an existing interpreter in the project's
  registered workspace, including a linked managed default workspace. The
  test keeps its project working directory. Dependencies still require a
  check in the selected environment.
- Request a named package script, Make target, or check declared in
  `workspai.checks.json`. The route reports missing inputs, ambiguity, and
  unsupported manifests. Framework evidence and package-manager identity are
  included when available. Bun workspace members and React Router projects
  use the same ownership evidence in discovery and lifecycle planning.
- When a route needs a source path to identify its package, handoff retains
  the requested check names for the subsequent lifecycle lookup. A selected
  .NET test project can inherit its test declaration from `Directory.Build.props`.
- Keep the user's request in its original language and pass optional Graph
  terms, declared checks and browser intent separately. A route can surface a
  manifest-backed preview as a conditional capability while intent is unknown.
- The Python OpenRouter starter rejects oversized timeout values before
  conversion and includes configuration tests that run without the provider SDK.

See the [agent entry and handoff guide](../docs/agent-entry.md).

## Graph and recovery

- Task routes can use fresh scoped Graph evidence to find live files and
  select the owning package. An authorized `--refresh-if-stale` request can
  refresh evidence when stale inputs are confined to the selected project.
  The original project and workspace arguments are retained for this retry.
- Bounded Graph indexing keeps declaration evidence across sampled files.
  Module-level Python declarations and literal symbol names in task descriptions
  get priority when locating source.
- Existing snapshots built by an earlier extractor require a workspace
  intelligence refresh before task handoff can use the updated index.
- Graph queries reject invalid project scopes and ask the caller to confirm
  the workspace binding when the requested project is unknown.
- Adoption into an explicit empty workspace returns a single JSON document
  when requested with `--json`.
- Refresh an existing workspace with `workspai workspace sync --json`. The
  result distinguishes successful refresh, skipped projects, and failed stages.
- Doctor checks the bundled Go version against `go.mod` in the selected
  project without downloading another toolchain.
- Workspace artifact transactions restore prior published revisions without
  recopying them. When restoration fails, the error reports the original
  publishing failure and the location of any retained recovery copy.

## SDK updates

The source-ready OpenRouter kits use `@openrouter/sdk` **1.5.172** and
`openrouter` **1.3.239**. Go SDK **v0.9.166** was observed and remains
outside the gateway kit catalog. See the [gateway guide](../docs/model-gateways.md).

The [Agent Framework proposal](./AGENT_FRAMEWORK_CANDIDATES_v0.84.0.json)
matches the bundled baselines admitted by
[Agent Framework Adapter Matrix run 96](https://github.com/chistiq/workspai/actions/runs/47209693143).

| Adapter                          | Admitted package updates                          |
| -------------------------------- | ------------------------------------------------- |
| Microsoft Agent Framework Python | `azure-identity` 1.27.1                           |
| OpenAI Agents Python             | `openai-agents` 0.26.2                            |
| OpenAI Agents TypeScript         | `@openai/agents` 0.23.1 and `@types/node` 26.6.11 |
| Google ADK TypeScript            | `@types/node` 26.6.11                             |

Create and Attach use these exact baselines. The matrix also qualified Microsoft
Agent Framework .NET `1.28.0` and Google ADK Python `2.15.0`.
See the
[Agent Framework admission workflow](../docs/agent-framework-adapters.md#conformance-admission).

## Security

The CLI lockfile resolves `cross-spawn` to **7.1.2**, which contains the fix for
[CVE-2026-137199](https://github.com/advisories/GHSA-ghv9-86vm-4v8m).

## Verification

Local Linux verification passed 154 CLI tests, 26 Model Gateway tests,
and the four affected Agent Framework proposal lanes. The gateway checks
installed dependencies, built and tested both generated kits, and exercised
the Workspai workspace lifecycle. Build, type checking, lint, documentation
checks, and the `wspai` smoke test passed. Both full and production-only npm
audits reported zero findings for the release lockfile.

All 18 Agent Framework lanes passed on Linux, macOS, and Windows for source
commit `678208207c88c2eb684cc06aa84886cffe150e42`. The
[admission artifact](https://github.com/chistiq/workspai/actions/runs/47209693143/artifacts/15777726708)
records the matrix evidence and its release patch. The OpenRouter kits retain
their source-ready status pending cross-platform qualification.

## Install

```bash
npm install -g workspai@0.84.0
workspai --version
```

The optional short command is available from `wspai@0.84.0`. See the
[release gates](../docs/ci-workflows.md) for publication and target-commit
provenance.
