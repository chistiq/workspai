/** Presentation guidance shared by CLI-owned host renderers; authority stays with evidence. */
export const PROJECT_TASK_CONTEXT_COMMAND =
  'workspai agent context --task "<user request>" --for-agent generic --project . --view route';
export const PROJECT_TASK_READ_ORDER = [
  `command:${PROJECT_TASK_CONTEXT_COMMAND}`,
  'continuation:actions',
  'source:targeted-live-files',
] as const;

/** Small always-loaded entry; detailed execution rules travel in the task packet. */
export function buildAgentEntryGuidance(host = 'generic', options?: { compact: boolean }): string {
  const command = `workspai agent context --task "<user request>" --for-agent ${host} --project "<verified source root>" --view route`;
  const bootstrap = `workspai agent bootstrap --for-agent ${host} --strict --json --view agent`;
  if (options?.compact) {
    return `Read the selected project's instructions before source discovery. Reuse its current host-delivered route or run once:

\`${command}\`

Pass the complete request as one argument. Include \`--path\` for a known test or source file. Retry without \`--view\` only if unsupported. Check \`status\`, \`recovery\` and \`scope\`. Resolve \`execution.projectRoot.relativePath\` against the absolute \`--project\` root. Use it for \`<verified-source-root>\`; join each action's \`cwd\` to it and set the tool's working directory before running.

Reuse candidates and checks in \`actions\`. Confirm the source belongs to the reported manifest. For previews, use the declared \`cwd\`, await readiness and open the reported URL. Use strict lifecycle lookup only when a new path needs another check. Follow \`graph.reason\`, \`graph.recovery\` or \`graph.access\` when needed. Resolve \`workspace:\` locators against the canonical workspace. Honor authored rules and mutation policy. Check prerequisites once and report checks actually run.

Without a task: \`${bootstrap}\`.`;
  }
  return `Before source search or implementation/test reads, read the selected project instructions. Reuse its current host-delivered route or run once:

\`${command}\`

Pass the complete request as one argument. Include \`--path\` for a known test or source file. Retry once without unsupported \`--view\`. If the CLI is unavailable, use scoped host or native tools.

Check \`status\` first. Follow \`recovery\` once on refusal. Compare \`scope\` with the user target. Resolve \`execution.projectRoot.relativePath\` against the absolute \`--project\` root and use it for \`<verified-source-root>\`. Join the action's \`cwd\` to that root and set the execution tool's working directory before the first command and every retry. A \`cwd\` of \`.\` means the project root.

Reuse candidates and checks in \`actions\`. While the binding matches and evidence stays current, do not repeat bootstrap, membership lookup or Graph retrieval. Confirm the source belongs to the reported manifest. For previews, use the declared \`cwd\`, await readiness and open the reported URL. Use \`project lifecycle plan --strict\` only when a new path needs another check. Check prerequisites once. Run declared setup only with authorization.

When Graph evidence is unavailable, use scoped live source and report the limitation. If the task requires Graph, follow \`graph.access\`, \`graph.reason\` or \`graph.recovery\` (\`graph.userAction\` in the full view). Ask once for the indicated authorization, host read access or workspace choice. Reuse the approved binding for retries and evidence expansion.

Preserve authored rules and live-source authority. Routine local edits use native tools; use Goal/Change when policy or scope requires it, never merely for context retrieval. Follow applicable Goal evidence and the returned mutation policy. Report checks actually run after the last edit.

\`workspace:\` paths belong to the canonical workspace; resolve only when needed via \`workspai project workspace status --json\`. Keep local paths out of shared artifacts.

Without a task: \`${bootstrap}\`.`;
}

export const AGENT_ENTRY_GUIDANCE = buildAgentEntryGuidance();

export const AGENT_RESPONSE_GUIDANCE =
  "Answer in the user's language, with detail proportional to the request and no mandatory headings. Report the result, relevant scope/evidence, checks actually run and unresolved work. Applied changes are not verified outcomes; preserve uncertainty and CLI-owned approval, transaction and verification requirements.";

export const AGENT_MUTATION_GUIDANCE =
  'Routine project-local changes follow repository instructions and use native tools. Use Goal/Proof-Carrying Change when repository policy requires it, the change crosses project or architecture boundaries, or a governed Workspai effect needs authorization. Do not create a Goal/Change or run workspace-wide repair just to satisfy context retrieval. When a Change is required, predict expected project-relative artifacts before writing, obtain only the required exact authorization, record actual effects, verify after the last mutation and report unresolved blockers.';

export const AGENT_JSON_CONSUMPTION_GUIDANCE =
  'Parse JSON as data. Check status before fields; refusals may omit grounding and graph. For ready/partial, read graph.status, graph.matches, graph.proofs and lifecycle.units; there is no top-level evidence field. Reuse results/no-matches even if grounding is degraded or an IDE picker fails. request-filesystem-read means obtain host read access and retry unchanged using the existing binding. request-project-graph-access means obtain a workspace choice before --workspace-default or --workspace. Neither grants host permission. Run recovery argv from its declared cwd, never as shell text. --limit counts matches; --max-bytes counts UTF-8 bytes. Do not echo complete packets or parse-error payloads.';

export const AGENT_CONTINUATION_GUIDANCE =
  'Follow only remaining grounding.requiredReadOrder entries. canonicalEvidence paths are locators, not a reading checklist. A workspace: locator belongs to the canonical workspace; never prepend the source project directory. Prefer a host URI resolver when available. Otherwise resolve workspacePath once with workspai project workspace status --json from the selected project root and join the locator suffix there. This local path lookup is artifact access, not a repeat of grounding; reuse it only while project/workspace identity stays the same. Keep resolved absolute paths out of portable evidence. Do not reload workspace INDEX, context or verify reports for a local task unless a finding or the user request needs them. Once a source path is known, use --path to select its closest lifecycle boundary when needed.';

export const AGENT_VERIFICATION_GUIDANCE =
  'Inspect the affected manifest and test prerequisites before running checks; command discovery is not proof that dependencies are installed. Check the declared runner, interpreter and required modules once from the stage cwd before executing tests. A missing prerequisite is a setup limitation, not a failing test; do not cycle through unrelated package managers or runners without manifest evidence. Lifecycle stage cwd is relative to the canonical project root. Source-tool reads do not change terminal cwd: set the working directory explicitly for every command, including retries. If a lifecycle unit names workspaceOwner, resolve setup from that root manifest rather than installing independently in the member. Inspect a package script before appending arguments; appended arguments do not replace hardcoded destinations. Reuse a running install/check instead of starting duplicates. While progress continues, wait using the host’s longer polling interval (up to 30 seconds) and give concise updates; silence alone is not failure. Diagnose stalled work before cancellation. For tests that create temporary Git repositories, inspect editor/signing prerequisites; if they block automation, use command-scoped Git overrides for those fixtures, preserve inherited overrides and never change the user’s global Git configuration or disable signing for real commits. Regenerate checked-in artifacts only when repository rules or an observed affected check establishes their dependency on the change. Report setup, test execution and test results separately. Cover actual caller types, input boundaries and resource limits with relevant regression checks.';

export const AGENT_CONTEXT_GUIDANCE = [
  'Prefer `agent context --view route` for a new task. Consume the suggested actions once from the verified project root. The following field guidance also applies when using the full context view for deeper evidence or CLI compatibility.',
  'For project work, start with the exact project and task. Read the nearest repository instructions and reuse a current host-delivered route. Otherwise run `workspai agent context --task "..." --project "<verified source root>"` once before source search or implementation/test reads; minimal path and instruction discovery is allowed. Always pass --project with the verified source root; reading a file does not select its directory for the shell. Add --path only when the project-relative source or manifest is known. The packet attempts to provide scoped grounding, Graph and lifecycle evidence: read each component status and do not repeat evidence that is present and current. Compare packet scope with the user target before using it. For `project-selection-required` or `insufficient-budget`, follow one structured recovery action; this valid refusal exits successfully by default. Use `--strict` only when automation requires a nonzero exit for that refusal. Use standalone `agent bootstrap --view agent --json` only for entry inspection without a task. If CLI execution is unavailable, use scoped Workspai tools actually exposed by the host, or disclose unavailable context and continue authorized native work. Use the packet’s project-scoped skill, cited source and the closest manifest-backed checks; consult additional Skills only for specialized guidance. In mixed repositories, the root runtime does not describe every package.',
  'A task context always targets one project. Keep source edits, project Doctor, lifecycle checks and Graph queries scoped to that project. Use workspace-wide Doctor, verify, Graph or intelligence refresh only when the user asks for cross-project/workspace work or the packet identifies a workspace-wide dependency; never widen scope just because a project operation failed.',
  'Read `scope.workspaceResolution` as the actual resolver result: resolution checks a marked parent, then validated local link, then registry. `managedDefault` identifies the central workspace without exposing its path. A blocked higher-priority route is not permission to fall through or adopt. Workspace names are identities, not paths; resolve `workspace:` locators only with the declared command.',
  'When Graph is needed, distinguish graph.userAction kinds: request-filesystem-read requires host read permission for the existing binding, then the same command; request-project-graph-access requires a workspace choice before --workspace-default or --workspace. Do not guess roots, bypass denial by switching workspace, or repeat requests after decline. CLI selection does not grant host permissions.',
  'Read graph.status independently: a partial packet may contain usable results/no-matches. Reuse them; an IDE picker failure does not invalidate the CLI query. Unavailable means missing evidence, not missing source. Do not refresh to fix a host permission denial.',
  'Project-entry readiness proves the generated files match their bindings, not that a host loaded them or exposed native tools. `delivery.hostLoading` and `delivery.modelCompliance` are `not-observed`; claim a host tool is available only when the current host actually exposes it.',
  AGENT_JSON_CONSUMPTION_GUIDANCE,
  AGENT_CONTINUATION_GUIDANCE,
  AGENT_VERIFICATION_GUIDANCE,
  'Graph results are bounded discovery evidence, not proof of implementation, tests or completion. Expand only relevant IDs with revision-bound evidence. Reuse a delivery receipt only in the same conversation while its graph hash and scope still match; missing or stale Graph context does not prove source is absent.',
  AGENT_MUTATION_GUIDANCE,
  'Never invent permission, commands, evidence or test results. If a required project policy cannot be satisfied, preserve the block and explain it. A passing project test verifies that check only; a project-scoped Change also requires its CLI project-verification receipt, while a workspace-scoped Change still requires the workspace-wide receipt.',
  'Reuse prior inspection only while project identity, scope, source and environment remain valid. After edits, inspect the final diff and run the closest applicable checks from the project manifest.',
].join(' ');
