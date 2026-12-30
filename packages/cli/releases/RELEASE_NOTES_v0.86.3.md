<!-- workspai-release-announcement
{
  "productId": "workspai-cli",
  "headline": "Workspai CLI 0.86.3 improves agent routing for linked projects",
  "summary": "Resolve linked projects in MCP, recover from small packet limits and keep Graph evidence current across Python test runs.",
  "highlights": [
    { "icon": "🧭", "text": "Verify the selected project across task context, MCP and tool gates" },
    { "icon": "📏", "text": "Return actionable retries within the requested byte budget" },
    { "icon": "🔎", "text": "Keep Python bytecode caches out of Graph inputs" },
    { "icon": "🩺", "text": "Recognize Python namespace packages and dependency-free projects" }
  ]
}
-->

# Workspai CLI v0.86.3

Released December 29, 2026. **Publication status: Published December 29, 2026.**

Workspai CLI 0.86.3 improves project selection for coding agents and the
accuracy of Graph and Doctor evidence in mixed workspaces.

## Install

```bash
npm install -g workspai@0.86.3
workspai --version
```

The optional `wspai@0.86.3` alias pins the same CLI version.

## Follow a task from an adopted project

Run this example from the selected project in a POSIX shell. Piping the
request preserves literal code and keeps it out of the CLI argument list.

```sh
printf '%s\n' 'Find the tests for `parse_timeout`.' | workspai agent context --task-stdin --for-agent generic --view capabilities
```

- MCP resolves `prepareProjectTaskContext` by exact project name and verifies
  the local registration behind a portable identity such as `external/api`.
  Ambiguous or inconsistent registrations require a membership check.
- Task views reject paths that cross a nested project through a symlink.
  An installed pre-tool gate rechecks the physical working directory.
  A changed boundary requires a new handoff. Hosts control tool arguments
  and target paths.
- Unknown hosts, empty project selectors and invalid numeric options produce
  structured input errors. The handoff event formats and supported context
  hosts are listed in the [agent entry guide](../docs/agent-entry.md).

## Recover within a byte limit

The capability view measures the route and its actual tool descriptors.
The default packet budget is 24 KiB and the embedded route limit is 8 KiB.
On `insufficient-budget`, use the view in `route.recovery` and the value of
`route.budget.requiredBytes` for the retry. A selection refusal can omit
candidate names to stay within the limit. The v1 schemas remain compatible.

## Graph and Doctor

Git and filesystem inventories skip Python `__pycache__` directories.
Source changes and edits to host settings can still require a refresh.
Use the recovery action for the affected scope when a refresh is authorized.

Doctor no longer imposes a generated kit layout on independently adopted
Python namespace packages. A standalone static Python manifest without
dependencies still needs a working project interpreter. For dependency-free
Node and Python manifests, check the materialization probe's
`applicability` before reporting a local installation. Release readiness
requires separate evidence.

See the [capability contract](../docs/agent-capability-contract.md),
[host enforcement guide](../docs/agent-entry-enforcement.md),
[Doctor reference](../docs/doctor-command.md) and
[changes since v0.86.2](https://github.com/chistiq/workspai/compare/v0.86.2...v0.86.3).
