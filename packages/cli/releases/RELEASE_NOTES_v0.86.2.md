<!-- workspai-release-announcement
{
  "productId": "workspai-cli",
  "headline": "Workspai CLI 0.86.2 fixes agent capability packet byte accounting",
  "summary": "Stabilize task-scoped capability packet size before integrity sealing and enforce the exact UTF-8 wire budget.",
  "highlights": [
    { "icon": "📏", "text": "Report exact serialized JSON bytes, including the final newline" },
    { "icon": "🔒", "text": "Enforce the byte limit after the self-referential size is stable" },
    { "icon": "🧭", "text": "Clarify the host boundary for live model and tool capabilities" },
    { "icon": "🧩", "text": "Keep the agent capability packet v1 wire shape unchanged" }
  ]
}
-->

# Workspai CLI v0.86.2

Prepared December 24, 2026. **Publication status: pending.**

Workspai CLI 0.86.2 fixes byte accounting for `agent context --view
capabilities`. The packet's `budget.usedBytes` is now the exact UTF-8 byte
length of the serialized JSON plus its final newline. The CLI stabilizes the
self-referential count before sealing the integrity hash and checks the final
wire size against `budget.maxBytes`.

## Exact capability packet budget

The packet includes `usedBytes` inside the JSON whose size it reports. A
single measurement can be short when replacing the placeholder changes the
decimal width of that field. The CLI now iterates the count to a stable value,
fails closed if it cannot stabilize, and checks the serialized packet after
integrity sealing. The SHA-256 digest remains fixed-width, so sealing does not
change the measured size.

The existing `workspai.agent-capability-packet.v1` schema and wire shape are
unchanged. This release adds a precise description for `usedBytes`; consumers
can continue to validate the same packet schema and use the exact budget as a
bounded transport guarantee.

The contract documentation also makes the runtime boundary explicit: live
model features, provider quota, model fallback and aggregation of editor-native
tools are observed by the host. The CLI packet describes task-scoped Workspai
capabilities and records only model behavior the host can support with
evidence; it does not claim to negotiate provider features itself.

## Verification

Focused regression tests cover a decimal digit-boundary undercount, a packet
that exceeds its limit only after stabilization, and multibyte UTF-8 values.
Release verification also covers CLI build, typecheck, lint, formatting,
contract generation and synchronization, full CLI tests, documentation guards,
package-size checks, and package dry-run. Publication status will be updated
after the release gates pass and the npm packages are published.

## Install

After publication, install this version with:

```bash
npm install -g workspai@0.86.2
workspai --version
```

The optional short command is `wspai@0.86.2`. See the
[agent capability contract](../docs/agent-capability-contract.md) and
[command reference](../docs/commands-reference.md) for the packet schema and
task-context options.
