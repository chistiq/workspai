<!-- workspai-release-announcement
{
  "productId": "workspai-cli",
  "headline": "Workspai CLI adds verifiable acceptance criteria for agent tasks",
  "summary": "Turn task outcomes into project-scoped checks with fresh, auditable evidence for each criterion.",
  "highlights": [
    { "icon": "🎯", "text": "Define up to 16 explicit acceptance criteria in the task's original language" },
    { "icon": "🧪", "text": "Run only named checks declared by the selected project" },
    { "icon": "🧾", "text": "Record per-criterion receipts and recheck evidence freshness" },
    { "icon": "🔒", "text": "Keep criteria files, project checks, and source evidence within verified scope" }
  ]
}
-->

# Workspai CLI v0.85.0

Prepared December 17, 2026. **Publication status: pending.**

Workspai CLI 0.85.0 strengthens agent entry and task verification. Native hooks
can prepare a canonical project route before a supported host's tools run, and
the pre-tool gate denies calls when that session has no current route. Task
acceptance criteria let agents map requested outcomes to checks already declared
by the selected project, then report separate evidence for each criterion. A
configured hook does not prove that the host loaded it or that a model obeyed
the route; that boundary remains explicit in status and receipts.

## Prepare a route before native tools

For adopted projects, install the opt-in prompt-routing and pre-tool hooks for
Codex, Claude Code, and Gemini CLI:

```bash
npx workspai agent enforcement install --project "<canonical project root>" --for-agent all
npx workspai agent enforcement status --project "<canonical project root>" --json
```

The installer merges only Workspai-owned hook entries into each host's project
configuration. Start a new host session after installation. Status reports
configuration on disk; host trust/loading remains `not-observed`. The gate
checks the current session, canonical project/workspace binding, and original
working directory. If route preparation or state persistence fails, covered
pre-tool calls are denied. This is a workflow gate: it cannot sandbox bypass
paths or prove model compliance. Copilot is supported for route injection where
the host supplies the compatible transformed-prompt event; the installer does
not configure a Copilot pre-tool gate.

Pass arbitrary, multilingual requests without shell interpolation by using the
bounded UTF-8 stdin form:

```bash
npx workspai agent context --project "<canonical project root>" --task-stdin --view route
```

The request is limited to 4 KiB and invalid UTF-8 is rejected. The complete
request must be written to stdin by the calling host.

## Plan task acceptance

Create a UTF-8 JSON criteria file inside the selected workspace. It must contain
a short summary and between one and 16 requirements. Each requirement has a
stable lowercase ID, an expected outcome, and a verification rule. Keep the
summary and expected outcomes in the user's original language; IDs remain
language-neutral for reliable command use.

```json
{
  "summary": "Show a useful empty state when service search has no matches",
  "requirements": [
    {
      "id": "empty-state",
      "expected": "The Persian mobile page explains that no service matched.",
      "verification": {
        "kind": "project-check",
        "project": "frontiq",
        "name": "test:request-search",
        "path": "package.json"
      }
    }
  ]
}
```

```bash
npx workspai workspace goal plan task \
  --scope project:frontiq \
  --criteria task-criteria.json \
  --json
```

Planning validates criteria shape and scope and records the goal; it does not
resolve or execute checks. The validated criteria are stored in the goal
artifact, so later verification does not depend on the input file still being
present. Changing the summary, scope, or criteria plans a different goal and
does not reuse the previous goal's receipts. Task goals require an explicit
project or project set. Criteria files are limited to
32 KiB and must resolve inside the selected workspace. Unknown fields, duplicate
IDs, malformed UTF-8/JSON, unsafe paths, and criteria outside the selected scope
are rejected.

## Verify and review evidence

```bash
npx workspai workspace goal verify <goal-id> --json
npx workspai workspace goal verify <goal-id> --criterion empty-state --json
npx workspai workspace goal verify <goal-id> --no-run --json
```

- A `project-check` names an existing check in the selected project's own
  declarations, package scripts, or supported Make targets. The criteria file
  cannot supply an executable or arguments. Checks run with the caller's
  permissions and within their resolved project scope.
- If multiple requirements use the same resolved check, Workspai runs that
  check once for the verification attempt and records a receipt for each
  criterion that references it.
- The selected check must itself assert the expected outcome. A successful
  build command, source diff, or agent statement cannot prove a browser or
  other runtime behavior unless the check actually observes that behavior.
- `--criterion <id>` runs that criterion's check and then re-evaluates the other
  saved receipts against their current criteria, check declarations, and source
  inputs. `--no-run` only reviews saved evidence; it does not execute checks or
  update the saved status.
- Receipts include project and check identity, declaration manifest, working
  directory, bounded inputs, start/finish times, exit code, and scoped source
  fingerprints. If eligible project source changes while a check runs, that
  criterion is blocked. Stale or mismatched evidence cannot verify a goal.
- Results distinguish `passed`, `failed`, `blocked`, and `missing`. A goal is
  `verified` only when every criterion passes; any unresolved criterion keeps
  it unverified and the verification command exits with status 2. A check that
  cannot produce an exit code is `blocked`; stale, unavailable, or prose-only
  evidence is `missing`. Each check has a 120-second deadline. Receipts store
  check metadata and exit status, not stdout/stderr.
- For a multi-project task, use `--scope projects:api,web`, and bind each
  project-check criterion to one of those selected projects.
- For checks that invoke a bare `python` or `python3`, Workspai honors
  `WORKSPAI_PYTHON` when it points inside the project or check unit, then
  resolves the project `.venv`, check-unit `.venv`, an active virtual
  environment contained within that project or unit, and the selected
  workspace `.venv`, in that order. Otherwise it preserves the declared
  executable and the project's working directory.
- An `observation` criterion remains `missing`: prose from an agent or user is
  not machine-verifiable evidence. Bind outcomes that must count as verified to
  an automated check capable of testing them.

Task status is written to the verified-goal status artifact. Read that artifact
for criterion results; do not infer completion from an agent message, a source
diff, or the overall command exit alone. A task with unresolved criteria exits
with status 2.

## Contract and compatibility notes

The v1 verified-goal contract now includes the `task` goal kind and task
criteria. The v1 status contract permits an optional `project-check` receipt on
each check result. Consumers that validate goal kinds or status checks against
closed enums should accept these additions before consuming task-goal output.
Existing goal kinds and their verification rules are unchanged.

See the [verified task acceptance guide](../docs/workspace-intelligence-runner.md#verify-task-acceptance-one-criterion-at-a-time),
[command reference](../docs/commands-reference.md),
[goal contract](../contracts/workspace-intelligence/verified-goal.v1.json), and
[status contract](../contracts/workspace-intelligence/verified-goal-status.v1.json).

## Verification status

On December 17, 2026, the focused task-acceptance and verified-goal tests passed
(14 tests), the agent-handoff suite passed (13 tests), the backend framework
contract suite passed (67 tests), and the bounded stdin suite passed (3 tests).
The CLI build, typecheck, lint, local contract checks, and documentation
validation also passed. The full CLI suite, repository-wide format check,
bundle-size qualification, and cross-platform CI have not been run for this
release preparation; those remain release qualification gates.

## Install

This version is not published yet. After publication, install with:

```bash
npm install -g workspai@0.85.0
workspai --version
```

The optional short command is `wspai@0.85.0`. See the
[release gates](../docs/ci-workflows.md) for publication and target-commit
provenance.
