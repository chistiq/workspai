<!-- workspai-release-announcement
{
  "productId": "workspai-cli",
  "headline": "Workspai CLI 0.86.1 clarifies agent context and command help",
  "summary": "Align agent task-context contracts with JSON output, document the complete scoped option surface, and keep project command help available.",
  "highlights": [
    { "icon": "🧭", "text": "Document task-scoped agent context and capability packets" },
    { "icon": "📦", "text": "Publish the complete JSON command contract and bounds" },
    { "icon": "⌨️", "text": "Preserve project command help shortcuts" }
  ]
}
-->

# Workspai CLI v0.86.1

Released December 23, 2026. **Publication status: Published December 23, 2026.**

Workspai CLI 0.86.1 aligns the `agent context` runtime contract and command
reference with the JSON packets emitted by the CLI. It also ensures project
command help requests reach the registered command help rather than being
handled as capability-report requests.

## Agent context contract

`workspai agent context` is documented as emitting one JSON object on stdout,
including for structured input errors. `--view` selects the packet shape:
`full`, `route`, or `capabilities`. The capability view keeps the task-scoped
route and adds descriptors relevant to its actions.

The runtime contract now lists the supported task input, hints, project and
workspace selection, stale-input refresh, host selection, bounded result count,
byte budget, and strict mode. The command reference describes the same surface
and clarifies that host adapters can use the capability packet without treating
host availability or model compliance as observed.

## Project command help

`workspai project commands --help` and `-h` are passed to the registered
Commander help output. They no longer enter the project capability-report
handler.

## Verification status

The staged changes add regression coverage for the JSON contract and project
command help routing. The full CLI quality and release gates have not been run
for this preparation; no pass is claimed. Run the required release checks
against the final release commit before publishing.

## Install

Install the published release and confirm the version:

```bash
npm install -g workspai@0.86.1
workspai --version
```

The optional short command is `wspai@0.86.1`. See the
[agent capability contract](../docs/agent-capability-contract.md),
[agent entry guide](../docs/agent-entry.md), and
[command reference](../docs/commands-reference.md).
