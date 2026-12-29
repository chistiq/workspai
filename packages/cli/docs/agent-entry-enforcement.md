# Agent entry enforcement

## Workspai enforcement boundary

The CLI provides bounded UTF-8 task input, a native prompt handoff, and an
opt-in pre-tool gate for Codex, Claude Code, and Gemini CLI. The gate checks
that the current host session has a recent route bound
to the same canonical project, workspace and working directory before it
allows a tool call. A new prompt invalidates the previous route before preparing
the next one. When project selection, workspace membership, route preparation,
or local state persistence fails, the gate denies the tool call.
The gate rechecks the physical working directory on each event. A new
nested Git or Workspai project boundary or a redirect of the recorded
directory requires another handoff from the intended project. The host
remains responsible for checking the tool's arguments and target paths.

Enable it explicitly from an adopted project:

```bash
workspai agent enforcement install --project "<canonical project root>" --for-agent all
workspai agent enforcement status --project "<canonical project root>" --json
```

The installer merges only its own hook entries into host configuration and
preserves other JSON settings and hooks. Remove those entries with
`workspai agent enforcement uninstall`. Start a new host session after
installation or removal. `status` reports file configuration only; host loading
and trust remain `not-observed` until confirmed in that host's diagnostics.
Installation is currently project-scoped and requires the canonical adopted
project root. Copilot route injection remains available through the handoff
adapter for Copilot CLI's `userPromptTransformed` event. The CLI installer does
not install Copilot hooks: VS Code documents `userPromptSubmitted` and
`preToolUse`, while command-hook prompt rewriting is not consumed there and the
transformed-prompt event is not listed for that surface. Installing a shared
pre-tool hook could therefore block tools without first delivering the route.
A session started at a multi-project workspace root is governed by the
workspace entry/context flow; this project hook does not claim to gate that
separate session scope.

Host configuration files can also contain project settings. Installing or
removing hooks can therefore change Graph inputs. If a task needs the Graph
and reports stale inputs, follow the route's refresh instructions with the
appropriate permission. Hook installation does not refresh the workspace.

Session state is local and short-lived. It contains a hash of the host session
identifier, canonical project/workspace paths, route hash and timestamps; it
does not persist prompt text or raw session identifiers. The route has an
eight-hour upper bound and is invalidated as soon as the next recognized prompt
hook runs.

This is a **workflow gate**, not an operating-system security boundary. It
proves that Workspai prepared a route before a covered native tool call; it
cannot prove that the model read or obeyed the route. It does not sandbox
commands, enforce file-level scopes after routing, or cover tools which the host
does not send through its hook. Some host timeout and trust paths remain
fail-open. Use host-managed permissions or a controlled runtime when bypass
must be impossible.

## Guarantee model

Workspai instructions and task routes improve grounding, but they do not control
an agent's native filesystem, shell, browser, or MCP tools. A model can ignore
instructions or begin source inspection first. A reliable entry path must be
implemented by the host that owns those tools.

Use the strongest level available for the integration:

1. **Portable guidance:** generated project and workspace instructions name the
   task route, scope, recovery path, and checks. This is a fallback for hosts
   without lifecycle hooks; it is not enforcement.
2. **Prompt-submit handoff:** a trusted host hook passes the structured prompt
   event to `workspai agent handoff`. The CLI resolves project/workspace scope
   and returns task context before the model chooses its next action. The
   current adapters also invalidate any previous session gate at this point.
3. **Pre-tool policy:** the installed native hook checks for the current route
   receipt before allowing a tool. The receipt binds the host session hash,
   selected project/workspace, original working directory, route hash and
   expiry. It is invalidated when another recognized prompt is submitted or
   when canonical membership/path checks no longer match. This initial policy
   gates entry into native tools; it does not yet constrain each post-route
   tool to an allowlisted path or inspect the semantics of arbitrary shell/MCP
   calls.
4. **Controlled agent runtime:** an application invokes Workspai routing before
   its first model turn, then exposes only scoped tools backed by a server-side
   policy. Keep raw filesystem and unrestricted shell tools unavailable until
   policy permits them. Verify completion from host tool traces and command
   receipts, never from the model's self-report.

The fourth level is the strongest architecture. MCP tool descriptions and
`required` server startup settings alone do not force a model to call a tool:
MCP tools are model-controlled. The application must run the preflight and
enforce the resulting policy outside the model loop.

## Host control surface

The available control differs by host version and tool path. As of 2026-12-17:

| Host | Useful control | Limits that affect enforcement |
| --- | --- | --- |
| Codex | `PreToolUse` can deny supported local shell, patch, MCP, and local function tools. | Hosted tools and some specialized tool paths are outside the hook path; hooks must be trusted. |
| Claude Code | `PreToolUse` can deny; installed command hook uses `onFailure: "block"` where supported. | Older versions, hook trust, timeouts and uncovered tools can weaken enforcement. |
| Copilot CLI | `userPromptTransformed` can inject route context. | The CLI installer does not enable its shared project hook; command hooks and VS Code do not have an equivalent documented prompt-rewrite path. |
| VS Code Copilot | `preToolUse` can deny supported tool calls. | The documented command `userPromptSubmitted` output does not rewrite the prompt; without a compatible preflight, a shared route gate can deadlock the session. |
| Gemini CLI | `BeforeTool` can deny; `BeforeToolSelection` can restrict available functions before tool choice. | Command failure handling, tool selection and MCP behavior depend on installed version. |
| MCP clients generally | Server-side authorization can reject a request after the model selects a tool. | MCP alone is model-controlled and does not require the client to call Workspai first. |

Therefore, a hook configuration is not enough by itself. A practical controlled
setup combines prompt-submit preflight, a pre-tool decision, a short-lived
receipt and per-host validation in a disposable trusted session. A managed host
policy must prevent users or plugins from bypassing the guard if the workflow
is a requirement. Where that cannot be guaranteed, report the enforcement
level as best-effort and host activation as `not-observed`.

## Host limits

Hook schemas, trust, and failure behavior differ by host and version. Keep
adapters host-specific and verify the installed host in a disposable trusted
session. Some hosts let users disable repository hooks, require a trusted
workspace, or fail open on hook timeout/error. Those hooks improve compliance
but are not a security boundary unless a managed host policy prevents bypass
and the failure path blocks the protected tool.

## Request transport

Pass prompt text as structured data. Prefer the host's structured argument or
stdin channel; use `agent handoff` when the host supplies a prompt event. The
`agent context --task-stdin` input is bounded to 4 KiB and rejects malformed
UTF-8. Never interpolate arbitrary user text into shell syntax. Reuse a route
already delivered for the same request and scope.

## Operational proof

Record only what the host can observe: handoff invocation, route hash, selected
project/workspace identity, source-tool decision, command/exit code, and whether
verification ran after the last source change. Avoid storing prompt or source
content unless a user-facing feature explicitly requires it. Mark unavailable
host traces as `not-observed`; do not infer tool use from the final answer.

Before describing a host adapter as enforcing, verify all of the following in
that host/version: the hook source loaded and was trusted; a failing or timed
out gate blocks the operation; file/search/edit/shell/MCP/browser and subagent
paths are covered; session and project changes invalidate the receipt; and the
normal native permission path cannot silently bypass the policy. Otherwise the
adapter only improves compliance.

## Official host references

- [VS Code agent hooks](https://code.visualstudio.com/docs/agent-customization/hooks)
- [VS Code customization behavior](https://code.visualstudio.com/docs/agents/concepts/customization)
- [Codex hooks](https://developers.openai.com/codex/hooks)
- [Claude Code hooks](https://code.claude.com/docs/en/hooks)
- [Claude Code permissions](https://code.claude.com/docs/en/permissions)
- [GitHub Copilot hooks](https://docs.github.com/en/copilot/reference/hooks-reference)
- [VS Code agent hooks](https://code.visualstudio.com/docs/agent-customization/hooks)
- [Gemini CLI hooks](https://geminicli.com/docs/hooks/reference/)
- [MCP tools](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/server/tools.mdx)
- [OpenAI Agents API MCP connections](https://developers.openai.com/api/docs/guides/agents-api/tools/mcp)
