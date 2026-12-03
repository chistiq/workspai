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

Prepared December 3, 2026. **Publication status: pending.**

Workspai CLI 0.84.0 routes agent tasks to the registered project and package
that own the affected source. The release also improves workspace artifact
recovery and updates the OpenRouter gateway starters.

## Agent context and handoff

- `workspai agent handoff` accepts a trusted host event for Codex, Claude Code,
  Gemini CLI, or Copilot. Programmatic hosts can send the generic JSON event
  with a selected project and optional source path. The receipt records the
  route prepared by Workspai. The host can separately observe delivery,
  permissions, and command execution.
- Workspace instructions identify the workspace contract and registered
  projects. Project instructions direct the agent to its task route. Route
  actions carry the package manifest and working directory.
- Request a named package script, Make target, or check declared in
  `workspai.checks.json`. The route reports missing inputs, ambiguity, and
  unsupported manifests. Framework evidence and package-manager identity are
  included when available. Bun workspace members and React Router projects
  use the same ownership evidence in discovery and lifecycle planning.

See the [agent entry and handoff guide](../docs/agent-entry.md).

## Graph and recovery

- Task routes can use fresh scoped Graph evidence to find live files and
  select the owning package. An authorized `--refresh-if-stale` request can
  refresh evidence when stale inputs are confined to the selected project.
- Workspace artifact transactions restore prior published revisions without
  recopying them. When restoration fails, the error reports the original
  publishing failure and the location of any retained recovery copy.

## SDK updates

The source-ready OpenRouter kits use `@openrouter/sdk` **1.5.172** and
`openrouter` **1.3.239**. Go SDK **v0.9.166** was observed and remains
outside the gateway kit catalog. See the [gateway guide](../docs/model-gateways.md).

The [Agent Framework proposal](./AGENT_FRAMEWORK_CANDIDATES_v0.84.0.json)
contains the versions queued for the admission matrix.

| Adapter                          | Proposed packages                                 |
| -------------------------------- | ------------------------------------------------- |
| Microsoft Agent Framework Python | `azure-identity` 1.27.1                           |
| OpenAI Agents Python             | `openai-agents` 0.26.2                            |
| OpenAI Agents TypeScript         | `@openai/agents` 0.23.1 and `@types/node` 26.6.11 |
| Google ADK TypeScript            | `@types/node` 26.6.11                             |

Create and Attach use the currently admitted baselines until the reviewed
matrix patch is applied. The Microsoft .NET baseline already matches
discovery. Google ADK Python stays on its admitted pin while PyPI and GitHub
disagree on the latest eligible release. See the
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

The Agent Framework proposal still requires admission on the full
Linux, macOS, and Windows matrix. The OpenRouter kits retain their
source-ready status pending cross-platform qualification.

## Install after publication

```bash
npm install -g workspai@0.84.0
workspai --version
```

The optional short command is available from `wspai@0.84.0`.
Publication follows the [release gates](../docs/ci-workflows.md) for the
target commit.
