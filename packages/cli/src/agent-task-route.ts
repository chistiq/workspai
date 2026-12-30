import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { projectDeclarationLine } from './graph-package-workspace-algorithms.js';
import {
  AGENT_TASK_ROUTE_CAPABILITIES,
  AGENT_TASK_ROUTE_SCHEMA_VERSION,
  type AgentTaskRouteStatus,
} from './contracts/agent-capability-identifiers.js';
export { AGENT_TASK_ROUTE_SCHEMA_VERSION } from './contracts/agent-capability-identifiers.js';
import type { AgentTaskContext, AgentTaskContextSelectionRequired } from './agent-task-context.js';
import type { WorkspaceProjectCandidate } from './agent-project-selection.js';
import { inspectAgentExecutionPreflight } from './agent-execution-preflight.js';
import { assertJsonSchemaContract } from './utils/json-schema-contract.js';
import { scopedProjectPath } from './utils/scoped-project-path.js';
import {
  projectRouteRelationHint,
  type ProjectRouteRelationAnchor,
} from './graph-package-query-adapter.js';
import type { WorkspaceKnowledgeGraph } from './contracts/workspace-knowledge-graph-contract.js';
import {
  isAgentTaskGraphRefreshEligible,
  type WorkspaceKnowledgeGraphSnapshotResult,
} from './workspace-knowledge-graph-snapshot.js';
import type { WorkspaceGraphInputFinding } from './workspace-knowledge-graph.js';
import {
  selectProjectLifecycleUnit,
  type ProjectTaskValidation,
} from './project-task-validation.js';
import type { LifecycleFinding, ProjectLifecycleUnit } from './project-lifecycle-context.js';
import type { ProjectCheckRequest } from './project-check-declarations.js';

export const AGENT_TASK_ROUTE_CONTRACT =
  'contracts/workspace-intelligence/agent-task-route.v1.json';
export const DEFAULT_AGENT_TASK_ROUTE_MAX_BYTES = 8192;
const MAX_ACTIONS = 3;
const MAX_FILES = 3;

type Evidence = Pick<AgentTaskContext, 'scope' | 'selection' | 'grounding' | 'graph'>;
type Lifecycle = AgentTaskContext['lifecycle'];
type Stack = Pick<ProjectLifecycleUnit, 'runtime' | 'ecosystem' | 'packageManager' | 'framework'>;
type SnapshotMiss = Extract<WorkspaceKnowledgeGraphSnapshotResult, { status: 'miss' }>;
type Locator = {
  path: string;
  line?: number;
  evidenceId?: string;
  relation?: { id: string; kind: 'imports' | 'calls' | 'tests' };
};
type Recovery = Pick<
  AgentTaskContextSelectionRequired['recovery'][number],
  'kind' | 'requiredOption' | 'message'
>;

type Action =
  | (typeof AGENT_TASK_ROUTE_CAPABILITIES.inspect & { files: Locator[] })
  | (typeof AGENT_TASK_ROUTE_CAPABILITIES.search & { cwd: '.' })
  | (typeof AGENT_TASK_ROUTE_CAPABILITIES.access & {
      when: 'graph-needed';
      approval: 'host-read' | 'canonical-workspace-selection';
      retry: 'same-command' | 'approved-workspace';
      options?: ['--workspace-default', '--workspace'] | ['--workspace'];
    })
  | (typeof AGENT_TASK_ROUTE_CAPABILITIES.test & {
      when: 'after-source-change';
      cwd: string;
      manifest: string;
      command: string;
      argvSequence?: { executable: string; args: string[] }[];
      workspacePython?: NonNullable<ProjectLifecycleUnit['stages'][number]['workspacePython']>;
      preflight: 'executable-and-inputs' | 'executable';
      confidence: 'high' | 'medium';
      provenance: 'manifest-derived';
      selectedBy: 'exact-manifest' | 'source-runtime' | 'single-unit';
      sourceManifest?: string;
      setup?: { executable: string; args: string[] };
      runner: 'inspect-once';
      focus?: string;
      workspaceOwner?: { root: string; manifest: string };
      validation?: ProjectTaskValidation;
      stack?: Stack;
    })
  | (typeof AGENT_TASK_ROUTE_CAPABILITIES.select & {
      when: 'source-path-known';
      cwd: '.';
      executable: 'workspai';
      args: string[];
    })
  | (typeof AGENT_TASK_ROUTE_CAPABILITIES.review & {
      when: 'after-source-change';
      reason: 'no-suggested-test' | 'requested-checks';
      manifest?: string;
      validation?: ProjectTaskValidation;
      finding?: LifecycleFinding;
      stack?: Stack;
    });

type RouteBudget = { maxBytes: number; usedBytes: number; accounting: 'utf8-json-with-newline' };
type Route = {
  schemaVersion: typeof AGENT_TASK_ROUTE_SCHEMA_VERSION;
  status: Extract<AgentTaskRouteStatus, 'ready' | 'partial'>;
  scope: Evidence['scope'];
  selection: Evidence['selection'];
  cwdBase: 'canonical-project-root';
  execution: {
    projectRoot: { anchor: 'request-project-root'; relativePath: string };
    preflight?: ReturnType<typeof inspectAgentExecutionPreflight>;
  };
  host: { availability: 'not-observed'; permission: 'not-observed'; execution: 'not-observed' };
  grounding: {
    status: Evidence['grounding']['status'];
    sourceMutation: 'governed-cli-transaction-only' | 'risk-and-project-policy-based' | 'unknown';
    findings: string[];
    activeGoal?: { appliesToProject: boolean; status: 'ready' | 'stale' | 'invalid' };
    goalEvidence?: string[];
  };
  graph: {
    status: 'candidates' | 'no-matches' | 'unavailable' | 'insufficient-budget';
    coverage?: 'project-source-only';
    reason?: string;
    evidence?: { executable: 'workspai'; args: string[]; cwd: '.' };
    recovery?: {
      code: SnapshotMiss['reason'];
      fallback: 'inspect-live-source';
      inputs?: {
        findings: {
          scope: 'workspace' | 'selected-project' | 'other-project';
          reason: WorkspaceGraphInputFinding['reason'];
        }[];
        omittedFindings: number;
      };
      retry?: {
        scope: 'project';
        when: 'graph-required';
        authorization: 'required';
        effect: 'write-workspace-metadata';
        strategy: 'repeat-original-invocation';
        appendArgs: ['--refresh-if-stale'];
      };
      refresh?: {
        scope: 'workspace';
        when: 'graph-required';
        authorization: 'required';
        effect: 'write-workspace-metadata';
        executable: 'workspai';
        args: string[];
        cwdBase: 'canonical-workspace-root';
      };
    };
  };
  actions: Action[];
  budget: RouteBudget;
  integrity: { algorithm: 'sha256'; payloadHash: string };
};

type Refusal = {
  schemaVersion: typeof AGENT_TASK_ROUTE_SCHEMA_VERSION;
  status: Extract<AgentTaskRouteStatus, 'project-selection-required' | 'insufficient-budget'>;
  reason: string;
  recovery: Recovery[];
  candidates?: WorkspaceProjectCandidate[];
  budget: RouteBudget & { requiredBytes?: number };
};

export type AgentTaskRouteResult = Route | Refusal;

function bytes(value: object): number {
  return Buffer.byteLength(`${JSON.stringify(value)}\n`, 'utf8');
}

function settleBudget(value: AgentTaskRouteResult): void {
  while (value.budget.usedBytes !== bytes(value)) value.budget.usedBytes = bytes(value);
}

export function buildRouteRefusal(input: {
  status: Refusal['status'];
  reason: string;
  recovery: Recovery[];
  maxBytes: number;
  requiredBytes?: number;
  candidates?: readonly WorkspaceProjectCandidate[];
  /** Space left inside a smaller enclosing response for optional selection hints. */
  availableBytes?: number;
}): Refusal {
  const refusal: Refusal = {
    schemaVersion: AGENT_TASK_ROUTE_SCHEMA_VERSION,
    status: input.status,
    reason: input.reason,
    recovery: input.recovery.map(({ kind, requiredOption, message }) => ({
      kind,
      ...(requiredOption ? { requiredOption } : {}),
      message,
    })),
    ...(input.candidates?.length ? { candidates: [...input.candidates] } : {}),
    budget: {
      maxBytes: input.maxBytes,
      usedBytes: 0,
      accounting: 'utf8-json-with-newline',
      ...(input.requiredBytes === undefined ? {} : { requiredBytes: input.requiredBytes }),
    },
  };
  settleBudget(refusal);
  const available = Math.min(input.maxBytes, input.availableBytes ?? input.maxBytes);
  while (refusal.budget.usedBytes > available && refusal.candidates?.length) {
    refusal.candidates.pop();
    if (!refusal.candidates.length) delete refusal.candidates;
    settleBudget(refusal);
  }
  assertJsonSchemaContract(refusal, AGENT_TASK_ROUTE_CONTRACT, 'Agent task route refusal');
  return refusal;
}

/** Validate a live locator at the point it would become an action. */
function projectFile(root: string, relative: string): boolean {
  try {
    const file = scopedProjectPath(root, relative);
    return file !== undefined && fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

const fileEvidenceKinds = new Set([
  'file',
  'symbol',
  'test-suite',
  'endpoint',
  'schema',
  'document',
]);

function discovery(
  input: Evidence & {
    root: string;
    artifactPrefix?: string;
    selectedPath?: string;
    validatedGraph?: WorkspaceKnowledgeGraph;
  }
) {
  const files = new Map<string, Locator>();
  const seeds: ProjectRouteRelationAnchor[] = [];
  const directPaths: string[] = [];
  const selectedFile =
    input.selectedPath && projectFile(input.root, input.selectedPath)
      ? input.selectedPath
      : undefined;
  if (selectedFile) files.set(selectedFile, { path: selectedFile });
  const { graph } = input;
  if (
    graph.status === 'results' &&
    graph.scope.project === input.scope.project &&
    graph.scope.workspace === input.scope.workspace &&
    graph.validation.liveInputsValidated &&
    input.artifactPrefix
  ) {
    const prefix = `${input.artifactPrefix}/`;
    const proofs = new Map(graph.proofs.map((proof) => [proof.id, proof]));
    for (const match of graph.matches) {
      if (files.size >= MAX_FILES) break;
      if (
        match.project !== input.scope.project ||
        !fileEvidenceKinds.has(match.kind) ||
        !match.proofId
      )
        continue;
      const proof = proofs.get(match.proofId);
      if (!proof || proof.freshness !== 'fresh' || !proof.artifact.startsWith(prefix)) continue;
      const relative = proof.artifact.slice(prefix.length);
      if (
        selectedFile &&
        graph.validation.scope === 'project-source-only' &&
        relative !== selectedFile
      )
        continue;
      if (files.get(relative)?.evidenceId || !projectFile(input.root, relative)) continue;
      if (match.reason.basis === 'lexical') {
        seeds.push({ id: match.id, artifact: proof.artifact, terms: match.reason.terms });
        directPaths.push(relative);
      }
      const line =
        proof.line ??
        (match.kind === 'symbol' &&
        proof.provider === match.project + ':workspai.graph.package' &&
        proof.contentHash
          ? projectDeclarationLine(input.root, relative, match.label, proof.contentHash)
          : undefined);
      files.set(relative, {
        path: relative,
        ...(line && line > 0 ? { line } : {}),
        evidenceId: match.id,
      });
    }
    if (input.validatedGraph) {
      const hint = projectRouteRelationHint(input.validatedGraph, input.scope.project, seeds, {
        allowImportHint: files.size < MAX_FILES,
      });
      if (hint?.proof.artifact.startsWith(prefix)) {
        const relative = hint.proof.artifact.slice(prefix.length);
        if (!files.has(relative) && projectFile(input.root, relative)) {
          const ranked = [...files.values()];
          ranked.splice(hint.kind === 'imports' ? ranked.length : 1, 0, {
            path: relative,
            ...(hint.proof.line ? { line: hint.proof.line } : {}),
            evidenceId: hint.entityId,
            relation: { id: hint.relationId, kind: hint.kind },
          });
          return {
            action: { ...AGENT_TASK_ROUTE_CAPABILITIES.inspect, files: ranked.slice(0, MAX_FILES) },
            directPaths,
          };
        }
      }
    }
  }
  const action: Action = files.size
    ? { ...AGENT_TASK_ROUTE_CAPABILITIES.inspect, files: [...files.values()] }
    : { ...AGENT_TASK_ROUTE_CAPABILITIES.search, cwd: '.' };
  return { action, directPaths };
}

function graphAccess(graph: Evidence['graph']): Action | undefined {
  if (graph.status !== 'unavailable' || !graph.userAction) return undefined;
  if (graph.userAction.kind === 'request-filesystem-read') {
    return {
      ...AGENT_TASK_ROUTE_CAPABILITIES.access,
      when: 'graph-needed',
      approval: 'host-read',
      retry: 'same-command',
    };
  }
  return {
    ...AGENT_TASK_ROUTE_CAPABILITIES.access,
    when: 'graph-needed',
    approval: 'canonical-workspace-selection',
    retry: 'approved-workspace',
    options:
      graph.userAction.status === 'workspace-choice-unverified'
        ? ['--workspace']
        : ['--workspace-default', '--workspace'],
  };
}

function selectLifecycle(
  requestedChecks: readonly ProjectCheckRequest[] = [],
  browserRequested?: boolean
): Action {
  return {
    ...AGENT_TASK_ROUTE_CAPABILITIES.select,
    when: 'source-path-known',
    cwd: '.',
    executable: 'workspai',
    args: [
      'project',
      'lifecycle',
      'plan',
      '--project',
      '<verified-source-root>',
      '--path',
      '<verified-source-path>',
      '--strict',
      '--json',
      ...(browserRequested === undefined
        ? []
        : ['--observe', browserRequested ? 'browser' : 'off']),
      ...requestedChecks.flatMap(({ runner, name }) => [
        '--check',
        runner ? `${runner}/${name}` : name,
      ]),
    ],
  };
}

/**
 * Use a Graph candidate for lifecycle planning only when the direct source
 * candidates agree on the owning unit. Each plan inspects that path's
 * ancestors, including package boundaries beyond the general scan depth.
 */
function resolveLifecycle(
  readLifecycle: (path?: string) => Lifecycle,
  selectedPath: string | undefined,
  directPaths: string[]
): Lifecycle | undefined {
  if (selectedPath || directPaths.length === 0) return readLifecycle(selectedPath);
  let first: { owner: string; lifecycle: Lifecycle } | undefined;
  for (const candidate of directPaths) {
    const lifecycle = readLifecycle(candidate);
    if (lifecycle.status !== 'ready') return undefined;
    const selected = selectProjectLifecycleUnit(
      lifecycle.units,
      lifecycle.selection.path ?? undefined
    );
    const manifests = new Set(lifecycle.validation?.checks.map(({ manifest }) => manifest));
    const owner = selected
      ? JSON.stringify([
          selected.unit.id,
          selected.unit.manifest,
          selected.unit.workspaceOwner?.manifest,
        ])
      : manifests.size === 1 && lifecycle.units.length === 0
        ? [...manifests][0]
        : undefined;
    if (!owner || (first && owner !== first.owner)) return undefined;
    first ??= { owner, lifecycle };
  }
  return first?.lifecycle;
}

function literalCheckArgv(
  command: string
): Array<{ executable: string; args: string[] }> | undefined {
  // Keep the command as a preview when it uses quoting or shell syntax.
  if (!/^[A-Za-z0-9_./-]+(?: [A-Za-z0-9_./:,-]+)*$/u.test(command)) return undefined;
  const [executable, ...args] = command.split(' ');
  return [{ executable, args }];
}

function verification(input: {
  root: string;
  lifecycle: Lifecycle;
  requestedChecks?: readonly ProjectCheckRequest[];
  browserRequested?: boolean;
}): Action {
  const { lifecycle } = input;
  const validation = 'validation' in lifecycle ? lifecycle.validation : undefined;
  const requiresPath = 'units' in lifecycle && lifecycle.selection.requiresPath;
  const selected =
    lifecycle.status === 'ready' && !requiresPath
      ? selectProjectLifecycleUnit(lifecycle.units, lifecycle.selection.path ?? undefined)
      : undefined;
  const unit = selected?.unit;
  const stage = unit?.stages.find((candidate) => candidate.stage === 'test');
  const owner = unit?.workspaceOwner;
  const stack: Stack | undefined = unit
    ? {
        runtime: unit.runtime,
        ecosystem: unit.ecosystem,
        ...(unit.packageManager ? { packageManager: unit.packageManager } : {}),
        ...(unit.framework ? { framework: unit.framework } : {}),
      }
    : undefined;
  if (validation?.requestedChecks?.some(({ status }) => status === 'path-required')) {
    return selectLifecycle(input.requestedChecks, input.browserRequested);
  }
  if (validation?.requestedChecks) {
    return {
      ...AGENT_TASK_ROUTE_CAPABILITIES.review,
      when: 'after-source-change',
      reason: 'requested-checks',
      ...(unit && projectFile(input.root, unit.manifest) ? { manifest: unit.manifest } : {}),
      ...(lifecycle.finding ? { finding: lifecycle.finding } : {}),
      ...(stack ? { stack } : {}),
      validation,
    };
  }
  if (
    selected &&
    unit &&
    stage &&
    scopedProjectPath(input.root, stage.cwd) &&
    (!stage.ownerManifest || projectFile(input.root, stage.ownerManifest)) &&
    projectFile(input.root, unit.manifest) &&
    (!owner || projectFile(input.root, owner.manifest))
  ) {
    const { command, cwd, preflight, confidence } = stage;
    const argvSequence = stage.argvSequence ?? literalCheckArgv(command);
    return {
      ...AGENT_TASK_ROUTE_CAPABILITIES.test,
      when: 'after-source-change',
      cwd,
      manifest: stage.ownerManifest ?? unit.manifest,
      ...(stage.ownerManifest && stage.ownerManifest !== unit.manifest
        ? { sourceManifest: unit.manifest }
        : {}),
      ...(stage.setup ? { setup: stage.setup } : {}),
      ...(stage.focus ? { focus: stage.focus } : {}),
      runner: 'inspect-once',
      command,
      ...(argvSequence ? { argvSequence } : {}),
      ...(stage.workspacePython ? { workspacePython: stage.workspacePython } : {}),
      preflight,
      confidence,
      provenance: unit.provenance,
      selectedBy: selected.selectedBy,
      ...(owner ? { workspaceOwner: { root: owner.root, manifest: owner.manifest } } : {}),
      ...(stack ? { stack } : {}),
      ...(validation ? { validation } : {}),
    };
  }
  if (
    !requiresPath &&
    (lifecycle.selection.path ||
      validation ||
      lifecycle.status === 'no-lifecycle-units' ||
      (lifecycle.status === 'ready' && lifecycle.units.length === 1))
  ) {
    return {
      ...AGENT_TASK_ROUTE_CAPABILITIES.review,
      when: 'after-source-change',
      reason: 'no-suggested-test',
      ...(lifecycle.finding ? { finding: lifecycle.finding } : {}),
      ...(stack ? { stack } : {}),
      ...(unit && projectFile(input.root, unit.manifest) ? { manifest: unit.manifest } : {}),
      ...(validation ? { validation } : {}),
    };
  }
  return selectLifecycle(input.requestedChecks, input.browserRequested);
}

function describeGraphRecovery(
  miss: SnapshotMiss,
  project: string,
  canRetryScopedGraphRefresh: boolean
): NonNullable<Route['graph']['recovery']> {
  const input = miss.inputValidation;
  const maxFindings = 3;
  const priority = (finding: WorkspaceGraphInputFinding) =>
    finding.scope.kind === 'workspace' ? 1 : finding.scope.id === project ? 0 : 2;
  const findings = [...(input?.findings ?? [])].sort(
    (left, right) => priority(left) - priority(right)
  );
  return {
    code: miss.reason,
    fallback: 'inspect-live-source',
    ...(input
      ? {
          inputs: {
            findings: findings.slice(0, maxFindings).map(({ scope, reason }) => ({
              scope:
                scope.kind === 'workspace'
                  ? 'workspace'
                  : scope.id === project
                    ? 'selected-project'
                    : 'other-project',
              reason,
            })),
            omittedFindings:
              input.omittedFindings + Math.max(0, input.findings.length - maxFindings),
          },
        }
      : {}),
    ...(canRetryScopedGraphRefresh
      ? {
          retry: {
            scope: 'project',
            when: 'graph-required',
            authorization: 'required',
            effect: 'write-workspace-metadata',
            strategy: 'repeat-original-invocation',
            appendArgs: ['--refresh-if-stale'],
          },
        }
      : {}),
    ...(miss.reason === 'live-input-mismatch' && !isAgentTaskGraphRefreshEligible(miss, project)
      ? {
          refresh: {
            scope: 'workspace',
            when: 'graph-required',
            authorization: 'required',
            effect: 'write-workspace-metadata',
            executable: 'workspai',
            args: [
              'workspace',
              'intelligence',
              'run',
              '--for-agent',
              'generic',
              '--strict',
              '--json',
            ],
            cwdBase: 'canonical-workspace-root',
          },
        }
      : {}),
  };
}

/** Project facts drive the route. Task text never supplies permissions or shell syntax. */
export function buildAgentTaskRoute(
  input: Evidence & {
    root: string;
    selectedPath?: string;
    artifactPrefix?: string;
    rootRelativeToRequest: string;
    validatedGraph?: WorkspaceKnowledgeGraph;
    snapshotMiss?: SnapshotMiss;
    canRetryScopedGraphRefresh: boolean;
    workspaceChoice?: 'explicit' | 'managed-default';
    readLifecycle: (path?: string) => Lifecycle;
    requestedChecks?: readonly ProjectCheckRequest[];
    browserRequested?: boolean;
    maxBytes: number;
  }
): AgentTaskRouteResult {
  const { graph, grounding, scope, selection, maxBytes } = input;
  const { action: first, directPaths } = discovery(input);
  const lifecycle = resolveLifecycle(input.readLifecycle, input.selectedPath, directPaths);
  const check = lifecycle
    ? verification({
        root: input.root,
        lifecycle,
        requestedChecks: input.requestedChecks,
        browserRequested: input.browserRequested,
      })
    : selectLifecycle(input.requestedChecks, input.browserRequested);
  const validation = 'validation' in check ? check.validation : undefined;
  const preview =
    validation?.behavior?.when === 'requested' ? validation.behavior.preview : undefined;
  const preflight = inspectAgentExecutionPreflight(input.root, [
    ...(check.id === 'lifecycle.test' ? [check] : []),
    ...(validation?.checks ?? []),
    ...(preview ? [preview] : []),
  ]);
  const access = graphAccess(graph);
  const actions = [first, check, ...(access ? [access] : [])].slice(0, MAX_ACTIONS);
  const hasGrounding = 'checks' in grounding;
  const activeGoal =
    hasGrounding && grounding.activeGoal.present ? grounding.activeGoal : undefined;
  const applicableGoal = activeGoal?.appliesToProject
    ? [activeGoal.goalPack, activeGoal.agentHandoff].filter((value): value is string =>
        Boolean(value)
      )
    : [];
  const route: Route = {
    schemaVersion: AGENT_TASK_ROUTE_SCHEMA_VERSION,
    status:
      scope.binding === 'canonical-project-member' &&
      grounding.status === 'ready' &&
      graph.status === 'results' &&
      (lifecycle?.status === 'ready' || lifecycle?.status === 'no-lifecycle-units') &&
      !lifecycle.finding &&
      !lifecycle.validation?.requestedChecks?.some(({ status }) => status !== 'found')
        ? 'ready'
        : 'partial',
    scope,
    selection,
    cwdBase: 'canonical-project-root',
    execution: {
      projectRoot: { anchor: 'request-project-root', relativePath: input.rootRelativeToRequest },
      ...(preflight ? { preflight } : {}),
    },
    host: { availability: 'not-observed', permission: 'not-observed', execution: 'not-observed' },
    grounding: {
      status: grounding.status,
      sourceMutation: hasGrounding ? grounding.claims.sourceMutation : 'unknown',
      findings: hasGrounding
        ? [...new Set(grounding.checks.findings.map((finding) => finding.id))]
        : [],
      ...(activeGoal?.status && activeGoal.status !== 'none'
        ? {
            activeGoal: {
              appliesToProject: activeGoal.appliesToProject,
              status: activeGoal.status,
            },
          }
        : {}),
      ...(applicableGoal.length ? { goalEvidence: applicableGoal } : {}),
    },
    graph: {
      status: graph.status === 'results' ? graph.retrieval.status : graph.status,
      ...(graph.status === 'results' && graph.validation.scope
        ? { coverage: graph.validation.scope }
        : {}),
      ...(graph.status === 'unavailable' ? { reason: graph.reason } : {}),
      ...(graph.status === 'unavailable' && input.snapshotMiss
        ? {
            recovery: describeGraphRecovery(
              input.snapshotMiss,
              scope.project,
              input.canRetryScopedGraphRefresh
            ),
          }
        : {}),
      ...(graph.status === 'results' &&
      graph.expand &&
      first.id === 'source.inspect' &&
      first.files.some((file) => file.evidenceId)
        ? {
            evidence: {
              executable: 'workspai',
              cwd: '.',
              args: [
                ...graph.expand.argv,
                ...(input.workspaceChoice ? ['--workspace', '<approved-workspace-root>'] : []),
              ],
            },
          }
        : {}),
    },
    actions,
    budget: { maxBytes, usedBytes: 0, accounting: 'utf8-json-with-newline' },
    integrity: { algorithm: 'sha256', payloadHash: '0'.repeat(64) },
  };
  settleBudget(route);
  if (route.budget.usedBytes > maxBytes) {
    const retry = { ...route, budget: { ...route.budget } };
    do {
      retry.budget.maxBytes = retry.budget.usedBytes;
      settleBudget(retry);
    } while (retry.budget.usedBytes > retry.budget.maxBytes);
    return buildRouteRefusal({
      status: 'insufficient-budget',
      reason: 'route-exceeds-budget',
      recovery: [
        {
          kind: 'retry',
          message:
            'Retry once with the same task, hints, project, workspace choice and --view route, using budget.requiredBytes.',
        },
        {
          kind: 'native',
          message:
            'Use scoped native source and verification tools if the route remains unavailable.',
        },
      ],
      maxBytes,
      requiredBytes: retry.budget.maxBytes,
    });
  }
  const { integrity: _integrity, ...unsigned } = route;
  route.integrity.payloadHash = createHash('sha256').update(JSON.stringify(unsigned)).digest('hex');
  assertJsonSchemaContract(route, AGENT_TASK_ROUTE_CONTRACT, 'Agent task route');
  return route;
}
