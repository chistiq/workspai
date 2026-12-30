import chalk from 'chalk';
import { createHash } from 'crypto';
import { execa } from 'execa';
import fsExtra from 'fs-extra';
import type { Dirent } from 'fs';
import path from 'path';
import { parse as parseToml } from 'smol-toml';
import { logger } from './logger.js';
import { emitActivityBlock } from './activity/activity-runtime.js';
import { prompt } from './cli-ui/prompts.js';
import { readImportedProjectsRegistry } from './imported-projects-registry.js';
import { buildCleanGitEnv } from './utils/git-worktree.js';
import { isPythonVirtualEnvironmentDirectory } from './utils/workspace-scan-policy.js';
import {
  getPythonCommandCandidates,
  getRapidkitLocalScriptCandidates,
  getUserLocalBinCandidates,
  getVenvRapidkitPath,
  getVenvPythonPath,
  isWindowsPlatform,
  shouldUseShellExecution,
} from './utils/platform-capabilities.js';
import {
  detectBackendFrameworkFromProject,
  detectNestedRuntimeCandidatesFromProject,
  hasNativeWorkspaceTopology,
  isWorkspaiManagedLinkedProjectMetadata,
  type BackendFrameworkDetection,
  type BackendPlatformKey,
  type BackendImportStack,
  type BackendRuntimeFamily,
} from './utils/backend-framework-contract.js';
import { detectFrontendFrameworkFromProject } from './utils/frontend-framework-contract.js';
import { detectNodeRuntime } from './utils/node-package-manager.js';
import {
  assessFrontendSourceTree,
  buildFrontendDoctorProbes,
  detectNodeEslintConfigured,
  detectNodeTestSurface,
} from './utils/doctor-frontend-signals.js';
import {
  resolveProjectCommandCapabilities,
  type ProjectCommandCapabilities,
} from './utils/project-command-capabilities.js';
import { discoverWorkspaceProjects } from './utils/workspace-discovery.js';
import { getFrameworkSupportTier } from './utils/support-matrix.js';
import {
  assertDoctorEvidenceSemanticInvariants,
  DOCTOR_PROJECT_EVIDENCE_SCHEMA,
  DOCTOR_WORKSPACE_EVIDENCE_SCHEMA,
  isDoctorEvidencePayloadCompatible,
} from './utils/doctor-evidence-contract.js';
import {
  resolveGovernanceRunId,
  withGovernanceRunMetadata,
} from './utils/governance-report-metadata.js';
import {
  firstExistingWorkspaceArtifactPath,
  writeWorkspaceArtifactJson,
  writeWorkspaceArtifactJsonSet,
} from './utils/artifact-path-compat.js';
import {
  hasWorkspaceRootMarkers as hasKnownWorkspaceRootMarkers,
  projectMetadataCandidates,
  workspaceMetadataCandidates,
} from './utils/workspace-paths.js';
import { resolveWorkspaceProjectFilesystemPath } from './utils/workspace-project-paths.js';
import { readWorkspaceMarker, resolveWorkspaceRegistrationName } from './workspace-marker.js';
import { getProbeTimeoutMs } from './utils/command-timeouts.js';
import { executableAvailable } from './utils/executable-availability.js';
import {
  buildDoctorFixExecutionResult,
  DOCTOR_FIX_VERIFY_RECOMMENDED,
  type DoctorAppliedFix,
  type DoctorFixExecutionResult,
} from './contracts/doctor-fix-result-contract.js';
import type {
  DoctorDependencyRepairTransaction,
  DoctorRepairCapability,
  DoctorRepairOperation,
  DoctorRepairStrategyStage,
} from './utils/doctor-repair-capabilities.js';
import {
  buildDependencyMaterializationRepairCapability,
  parseDoctorRepairOperation,
} from './utils/doctor-repair-capabilities.js';
import {
  buildEnterpriseSurfaceProbes,
  detectProjectContainerSurface,
} from './utils/doctor-surface-probes.js';
import { historyEntryFromDoctorFixResult, recordWorkspaceHistory } from './workspace-history.js';
import { findWorkspaceRootUp, isWorkspaceShellDirectory } from './utils/workspace-root.js';
import { detectProjectTestSurface } from './utils/project-test-surface.js';
import {
  WORKSPACE_INTELLIGENCE_ARTIFACTS,
  WORKSPACE_SUPPLEMENTAL_ARTIFACT_CONTRACTS,
  WORKSPACE_SUPPLEMENTAL_ARTIFACTS,
} from './contracts/workspace-intelligence-runtime-registry.js';
import { assertJsonSchemaContract } from './utils/json-schema-contract.js';
import {
  collectDoctorDependencyAudit,
  type DoctorDependencyAuditEvidence,
} from './utils/doctor-dependency-audit.js';
import {
  buildDoctorGraphDiagnosis,
  buildWorkspaceDoctorGraphDiagnoses,
} from './utils/doctor-graph-diagnosis.js';
import type { DoctorGraphDiagnosis } from './contracts/doctor-graph-diagnosis-contract.js';
import { DOCTOR_SUMMARY_SCHEMA_VERSION } from './contracts/doctor-summary-contract.js';
import { buildDoctorDiagnosis, type DoctorDiagnosis } from './doctor/index.js';
import { detectProjectHealthSurface } from './utils/project-health-surface.js';
import { inferWorkspaceProjectKind } from './utils/project-kind.js';
import { resolveWorkspaceRegisteredProjects } from './utils/workspace-registry-summary.js';
import { evaluatePythonVersionConstraint } from './utils/python-version-constraint.js';
import {
  checkCliResolution,
  type CliResolutionDiagnostic,
} from './utils/cli-resolution-diagnostic.js';

export const DOCTOR_WORKSPACE_REPORT_PATH = WORKSPACE_INTELLIGENCE_ARTIFACTS.doctor;

function uniquePaths(paths: string[]): string[] {
  return [
    ...new Set(paths.filter((candidatePath) => candidatePath && candidatePath.trim().length > 0)),
  ];
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter((value) => value && value.trim().length > 0))];
}

function getPoetryPathCandidates(): string[] {
  const fromLocalBins = getUserLocalBinCandidates().map((dir) =>
    path.join(dir, isWindowsPlatform() ? 'poetry.exe' : 'poetry')
  );

  const windowsExtras = isWindowsPlatform()
    ? [
        path.join(process.env.APPDATA || '', 'Python', 'Scripts', 'poetry.exe'),
        path.join(
          process.env.USERPROFILE || '',
          'AppData',
          'Roaming',
          'Python',
          'Scripts',
          'poetry.exe'
        ),
      ]
    : [];

  const unixExtras = isWindowsPlatform() ? [] : ['/usr/local/bin/poetry', '/usr/bin/poetry'];
  return uniquePaths([...fromLocalBins, ...windowsExtras, ...unixExtras]);
}

function getRapidkitBinaryCandidates(
  homeDir: string,
  workspacePath: string = process.cwd()
): Array<{ location: string; path: string }> {
  const localBinCandidates = getUserLocalBinCandidates().map((dir) => ({
    location: 'Global (user-local)',
    path: path.join(dir, isWindowsPlatform() ? 'rapidkit.exe' : 'rapidkit'),
  }));

  const defaults = [
    { location: 'Global (pipx)', path: path.join(homeDir, '.local', 'bin', 'rapidkit') },
    {
      location: 'Global (pipx)',
      path: path.join(homeDir, 'AppData', 'Roaming', 'Python', 'Scripts', 'rapidkit.exe'),
    },
    { location: 'Global (pyenv)', path: path.join(homeDir, '.pyenv', 'shims', 'rapidkit') },
    { location: 'Global (system)', path: '/usr/local/bin/rapidkit' },
    { location: 'Global (system)', path: '/usr/bin/rapidkit' },
  ];

  const workspaceVenvPath = getVenvRapidkitPath(path.join(workspacePath, '.venv'));
  const workspaceLaunchers = getRapidkitLocalScriptCandidates(workspacePath);

  const workspaceCandidates = [
    { location: 'Workspace (.venv)', path: workspaceVenvPath },
    ...workspaceLaunchers.map((launcherPath) => ({
      location: 'Workspace (launcher)',
      path: launcherPath,
    })),
  ];

  const all = [...localBinCandidates, ...defaults, ...workspaceCandidates];
  const seen = new Set<string>();
  return all.filter((entry) => {
    if (seen.has(entry.path)) return false;
    seen.add(entry.path);
    return true;
  });
}

function sortRapidkitInstalledPaths(
  paths: { location: string; path: string; version: string }[]
): { location: string; path: string; version: string }[] {
  const locationPriority = new Map<string, number>([
    ['Workspace (.venv)', 0],
    ['Global (user-local)', 1],
    ['Global (pipx)', 2],
    ['Global (pyenv)', 3],
    ['Global (system)', 4],
  ]);

  return [...paths].sort((a, b) => {
    const aPriority = locationPriority.get(a.location) ?? Number.MAX_SAFE_INTEGER;
    const bPriority = locationPriority.get(b.location) ?? Number.MAX_SAFE_INTEGER;
    if (aPriority !== bPriority) return aPriority - bPriority;
    return a.path.localeCompare(b.path);
  });
}

interface HealthCheckResult {
  status: 'ok' | 'warn' | 'error';
  applicability?: 'applicable' | 'not-applicable';
  message: string;
  details?: string;
  paths?: { location: string; path: string; version?: string }[]; // Multiple installation paths
}

function optionalizeHealthCheck(check: HealthCheckResult, reason: string): HealthCheckResult {
  const details = [check.details, reason]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join(' ');
  return {
    ...check,
    status: check.status === 'error' ? 'warn' : check.status,
    applicability: 'not-applicable',
    ...(details ? { details } : {}),
  };
}

function contextualizeDoctorSystemChecks(
  checks: {
    python: HealthCheckResult;
    poetry: HealthCheckResult;
    pipx: HealthCheckResult;
    go: HealthCheckResult;
    rapidkitCore: HealthCheckResult;
    cliResolution: CliResolutionDiagnostic;
  },
  projects: ProjectHealth[]
): typeof checks {
  const hasPythonProject = projects.some((project) => project.runtimeFamily === 'python');
  const hasGoProject = projects.some((project) => project.runtimeFamily === 'go');
  const incompatiblePythonProject = projects.find(
    (project) => project.pythonRequirement?.satisfied === false
  );
  const unverifiablePythonProject = projects.find(
    (project) => project.pythonRequirement?.satisfied === null
  );
  const contextualPython = incompatiblePythonProject?.pythonRequirement
    ? {
        ...checks.python,
        status: 'error' as const,
        message: `Python ${incompatiblePythonProject.pythonRequirement.detectedVersion ?? 'unknown'} does not satisfy ${incompatiblePythonProject.pythonRequirement.specifier}`,
        details: `Project ${incompatiblePythonProject.name} declares requires-python ${incompatiblePythonProject.pythonRequirement.specifier}.`,
      }
    : unverifiablePythonProject?.pythonRequirement
      ? {
          ...checks.python,
          status: checks.python.status === 'error' ? ('error' as const) : ('warn' as const),
          details: `Project ${unverifiablePythonProject.name} declares requires-python ${unverifiablePythonProject.pythonRequirement.specifier}, but compatibility could not be evaluated.`,
        }
      : checks.python;
  return {
    ...checks,
    python: hasPythonProject
      ? contextualPython
      : optionalizeHealthCheck(
          checks.python,
          'Python is optional because this scope has no detected Python project.'
        ),
    poetry: hasPythonProject
      ? checks.poetry
      : optionalizeHealthCheck(checks.poetry, 'Poetry is not applicable to this project scope.'),
    pipx: hasPythonProject
      ? checks.pipx
      : optionalizeHealthCheck(checks.pipx, 'pipx is not applicable to this project scope.'),
    go: hasGoProject
      ? checks.go
      : optionalizeHealthCheck(checks.go, 'Go is not applicable to this project scope.'),
    rapidkitCore:
      /not installed/i.test(checks.rapidkitCore.message) ||
      (!hasPythonProject && checks.rapidkitCore.status !== 'error')
        ? optionalizeHealthCheck(
            checks.rapidkitCore,
            'RapidKit Core is an optional engine for Python-backed kits and modules; Workspai CLI diagnostics remain available without it.'
          )
        : checks.rapidkitCore,
  };
}

type DetectedFramework =
  | 'Microsoft Agent Framework'
  | 'OpenAI Agents SDK'
  | 'Google Agent Development Kit'
  | 'OpenRouter'
  | 'FastAPI'
  | 'Django'
  | 'Flask'
  | 'Python'
  | 'NestJS'
  | 'Next.js'
  | 'Remix'
  | 'Nuxt'
  | 'React'
  | 'Vue'
  | 'Angular'
  | 'SvelteKit'
  | 'Svelte'
  | 'Vite'
  | 'Astro'
  | 'Solid'
  | 'Express'
  | 'Fastify'
  | 'Koa'
  | 'Tauri'
  | 'Electron'
  | 'VS Code Extension'
  | 'Echo'
  | 'Node.js'
  | 'Go'
  | 'Go/Fiber'
  | 'Go/Gin'
  | 'Java'
  | 'Spring Boot'
  | 'Rust'
  | 'Elixir'
  | 'Phoenix'
  | 'Clojure'
  | 'Scala'
  | 'Kotlin'
  | 'C'
  | 'C++'
  | 'Deno'
  | 'Bun'
  | 'PHP'
  | 'Laravel'
  | 'Ruby'
  | 'Ruby on Rails'
  | 'ASP.NET'
  | 'Unknown';

type FrameworkSupportTier = 'first-class' | 'extended' | 'observed';
type ProjectRuntimeFamily =
  | 'python'
  | 'node'
  | 'go'
  | 'java'
  | 'rust'
  | 'elixir'
  | 'clojure'
  | 'deno'
  | 'bun'
  | 'php'
  | 'ruby'
  | 'dotnet'
  | 'scala'
  | 'kotlin'
  | 'c'
  | 'cpp'
  | 'unknown';
type ProjectKind =
  | 'backend'
  | 'agent'
  | 'gateway'
  | 'frontend'
  | 'desktop'
  | 'extension'
  | 'fullstack'
  | 'platform'
  | 'library'
  | 'generic';
type ProjectArchetype =
  'application' | 'service' | 'library' | 'sdk' | 'platform' | 'plugin' | 'monorepo' | 'unknown';
type FrameworkConfidence = 'high' | 'medium' | 'low';

interface ProjectHealth {
  name: string;
  path: string;
  venvActive: boolean;
  depsInstalled: boolean;
  coreInstalled: boolean;
  coreVersion?: string;
  issues: string[];
  fixCommands?: string[];
  hasEnvFile?: boolean;
  modulesHealthy?: boolean;
  missingModules?: string[];
  framework?: DetectedFramework;
  frameworkKey?: BackendPlatformKey;
  importStack?: BackendImportStack;
  supportTier?: FrameworkSupportTier;
  runtimeFamily?: ProjectRuntimeFamily;
  runtimeFamilies?: ProjectRuntimeFamily[];
  projectKind?: ProjectKind;
  projectArchetype?: ProjectArchetype;
  frameworkConfidence?: FrameworkConfidence;
  isGoProject?: boolean;
  kit?: string;
  stats?: {
    modules: number;
    files?: number;
    size?: string;
  };
  lastModified?: string;
  hasTests?: boolean;
  hasDocker?: boolean;
  hasCodeQuality?: boolean;
  vulnerabilities?: number;
  dependencyAudit?: DoctorDependencyAuditEvidence;
  probes?: ProjectProbeResult[];
  verdict?: DoctorVerdict;
  probeSummary?: DoctorProbeSummary;
  repairCapabilities?: DoctorRepairCapability[];
  commandCapabilities?: ProjectCommandCapabilities;
  graphDiagnosis?: DoctorGraphDiagnosis;
  diagnosis?: DoctorDiagnosis;
  /** Internal project/runtime compatibility used to contextualize host checks. */
  pythonRequirement?: {
    specifier: string;
    detectedVersion?: string;
    satisfied: boolean | null;
  };
  /** Internal scan control; removed before evidence serialization. */
  _freshDependencyAudit?: boolean;
}

type DoctorScopeLabel = 'host-system' | 'workspace-aggregate' | 'project-scoped';
export type DoctorPolicyProfileName = 'local' | 'ci' | 'release' | 'enterprise-strict';
type DoctorVerdict = 'passed' | 'attention' | 'blocked';

interface DoctorProbeSummary {
  total: number;
  passed: number;
  warnings: number;
  failed: number;
  blockingFindings: number;
  advisoryFindings: number;
  unknownFindings: number;
  contradictionFindings: number;
  verdict: DoctorVerdict;
}

interface DoctorPolicyProfile {
  name: DoctorPolicyProfileName;
  exitOnErrors: true;
  exitOnWarnings: boolean;
  warningExitCode: 0 | 1 | 2;
  advisoryWarningsBlockRelease: boolean;
  description: string;
}

type DoctorFreshnessCategory = 'structure' | 'verification' | 'state';
type DoctorFreshnessStatus = 'fresh' | 'stale' | 'unknown';
type DoctorIssueClass =
  | 'dependency'
  | 'environment'
  | 'security'
  | 'test'
  | 'quality'
  | 'container'
  | 'deployment'
  | 'runtime'
  | 'workspace-contract'
  | 'source-tree'
  | 'framework'
  | 'configuration'
  | 'custom'
  | 'unknown';
type DoctorOperationalImpact =
  | 'none'
  | 'developer-friction'
  | 'ci-risk'
  | 'release-risk'
  | 'security-risk'
  | 'runtime-risk'
  | 'customer-risk';
type DoctorStudioActionMode =
  | 'none'
  | 'run-command'
  | 'edit-file'
  | 'review-required'
  | 'verify-before-fix'
  | 'refresh-evidence'
  | 'manual-guidance';

interface DoctorFreshnessContract {
  category: DoctorFreshnessCategory;
  generatedAt: string;
  ttlSeconds: number | null;
  expiresAt?: string;
  status: DoctorFreshnessStatus;
  verifyBeforeUse: boolean;
  reason: string;
}

interface DoctorRepairIntent {
  mode: DoctorStudioActionMode;
  confidence: 'high' | 'medium' | 'low';
  primaryActionLabel: string;
  requiresApproval: boolean;
  requiresFreshEvidence: boolean;
  reason: string;
  relatedCommands: string[];
}

interface ProjectProbeResult {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  severity: 'info' | 'warn' | 'error';
  scope: DoctorScopeLabel;
  applicability?: 'applicable' | 'not-applicable' | 'unknown';
  reason: string;
  recommendation?: string;
  repairCapability?: DoctorRepairCapability;
  freshness?: DoctorFreshnessContract;
  issueClass?: DoctorIssueClass;
  operationalImpact?: DoctorOperationalImpact;
  repairIntent?: DoctorRepairIntent;
}

interface ScoreBreakdownItem {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'error';
  scope: DoctorScopeLabel;
  policyRuleId: string;
  reason: string;
}

interface DoctorContractMetadata {
  version: 'doctor-evidence-v1';
  scoringPolicyVersion: 'doctor-score-policy-v2';
  generatedBy: 'workspai';
  deterministicScoreBreakdown: true;
  scopeModel: 'workspace-aggregate-or-project-scoped';
}

interface HealthScore {
  total: number;
  passed: number;
  warnings: number;
  errors: number;
  verdict: DoctorVerdict;
  presentation: {
    policy: 'doctor-multi-axis-v1';
    diagnosticPassRatePercent: number | null;
    blockingFindings: number;
    advisoryFindings: number;
    unknownFindings: number;
    contradictionFindings: number;
    notApplicableChecks: number;
    /** A pass rate is accounting telemetry, never an overall health claim. */
    label: 'diagnostic-pass-rate';
  };
  components: {
    host: {
      total: number;
      passed: number;
      warnings: number;
      errors: number;
    };
    projects: {
      total: number;
      passed: number;
      warnings: number;
      errors: number;
    };
  };
}

interface WorkspaceHealth {
  workspacePath: string;
  workspaceName: string;
  python: HealthCheckResult;
  poetry: HealthCheckResult;
  pipx: HealthCheckResult;
  go: HealthCheckResult;
  rapidkitCore: HealthCheckResult;
  cliResolution: CliResolutionDiagnostic;
  projects: ProjectHealth[];
  healthScore?: HealthScore;
  coreVersion?: string;
  npmVersion?: string;
  projectScanCached?: boolean;
  projectScanSignature?: string;
  projectScanCachePath?: string;
  evidencePath?: string;
  receiptPath?: string;
  scoreBreakdown?: ScoreBreakdownItem[];
  driftDelta?: DoctorDriftDelta;
  scopeProvenance?: ScopeProvenanceSummary;
  policyProfile?: DoctorPolicyProfile;
  evidenceFreshness?: EvidenceFreshnessSummary;
}

interface ProjectHealthEnvelope {
  workspacePath?: string;
  projectPath: string;
  projectName: string;
  python: HealthCheckResult;
  poetry: HealthCheckResult;
  pipx: HealthCheckResult;
  go: HealthCheckResult;
  rapidkitCore: HealthCheckResult;
  cliResolution: CliResolutionDiagnostic;
  project: ProjectHealth;
  healthScore: HealthScore;
  evidencePath?: string;
  receiptPath?: string;
  scoreBreakdown?: ScoreBreakdownItem[];
  driftDelta?: DoctorDriftDelta;
  scopeProvenance?: ScopeProvenanceSummary;
  policyProfile?: DoctorPolicyProfile;
  evidenceFreshness?: EvidenceFreshnessSummary;
}

interface EvidenceFreshnessSummary {
  generatedAt: string;
  status: DoctorFreshnessStatus;
  staleProbeCount: number;
  unknownProbeCount: number;
  liveStateProbeCount: number;
  verifyBeforeUseProbeCount: number;
  oldestProbeGeneratedAt?: string;
}

interface DoctorCountSummary {
  projectsScanned: number;
  affectedProjects: number;
  projectsBlocked: number;
  projectsNeedingAttention: number;
  blockingCauses: number;
  advisoryFindings: number;
  unknownFindings: number;
  contradictionFindings: number;
  repairableFindings: number;
  manualFindings: number;
  unsupportedFindings: number;
  dependencyAdvisorySubjects: number;
  dependencyVulnerabilityFindings: number;
  notApplicableChecks: number;
  systemErrors: number;
}

interface ScopeProvenanceSummary {
  scopedCount: number;
  aggregatedCount: number;
  mixedCount: number;
  dominantScope: 'scoped' | 'aggregated' | 'mixed' | 'unknown';
}

interface DoctorDriftDelta {
  baselineAvailable: boolean;
  previousGeneratedAt?: string;
  newIssueCount: number;
  resolvedIssueCount: number;
  netIssueDelta: number;
  scoreDeltaPercent: number | null;
  systemStatusChanges: Array<{
    id: 'python' | 'poetry' | 'pipx' | 'go' | 'rapidkitCore' | 'cliResolution';
    from: HealthCheckResult['status'];
    to: HealthCheckResult['status'];
  }>;
  regressedProjects: string[];
  improvedProjects: string[];
}

function getProjectAdvisoryWarningCount(project: ProjectHealth): number {
  const probeWarnings = (project.probes ?? []).filter((probe) => probe.status === 'warn').length;
  let advisoryWarnings = probeWarnings;

  const hasEnvIssue = project.issues.some((issue) =>
    issue.toLowerCase().includes('environment file missing')
  );
  const hasEnvProbe = (project.probes ?? []).some((probe) => probe.id === 'surface-env-contract');
  const hasSecurityProbe = (project.probes ?? []).some(
    (probe) => probe.id === 'surface-security-hygiene'
  );

  // `.env` absence is shown as a warning row in output; count it even when no fixable issue exists.
  if (project.hasEnvFile === false && !hasEnvIssue && !hasEnvProbe) {
    advisoryWarnings += 1;
  }

  if (
    typeof project.vulnerabilities === 'number' &&
    project.vulnerabilities > 0 &&
    !hasSecurityProbe
  ) {
    advisoryWarnings += 1;
  }

  return advisoryWarnings;
}

function shouldWarnAboutDoctorVersionCompatibility(input: {
  coreVersion?: string;
  npmVersion?: string;
}): boolean {
  const coreMajor = input.coreVersion?.split('.')[0];
  const npmMajor = input.npmVersion?.split('.')[0];
  if (!coreMajor || !npmMajor) return false;
  return coreMajor !== npmMajor;
}

interface DoctorWorkspaceCacheEntry {
  schemaVersion: (typeof WORKSPACE_SUPPLEMENTAL_ARTIFACT_CONTRACTS)['doctorWorkspaceCache']['schemaVersion'];
  signature: string;
  generatedAt: string;
  projects: ProjectHealth[];
}

type DoctorEvidenceLike = {
  schemaVersion?: string;
  evidenceType?: 'workspace' | 'project';
  generatedAt?: string;
  healthScore?: HealthScore;
  summary?: {
    totalIssues?: number;
  };
  projects?: Array<{ name?: string; path?: string; issues?: number | string[] }>;
  project?: { name?: string; path?: string; issues?: number | string[] };
  system?: {
    python?: HealthCheckResult;
    poetry?: HealthCheckResult;
    pipx?: HealthCheckResult;
    go?: HealthCheckResult;
    rapidkitCore?: HealthCheckResult;
    cliResolution?: CliResolutionDiagnostic;
  };
};

const DOCTOR_PROJECT_SCAN_SCHEMA = 'doctor-project-scan-v2';
// Bump whenever project diagnosis or executable-remediation semantics change.
// This keeps unchanged source trees from reusing evidence produced by an older
// Doctor policy after a CLI upgrade.
const DOCTOR_PROJECT_SCAN_POLICY_VERSION = 'doctor-project-scan-policy-v8';
const DOCTOR_WORKSPACE_CACHE_SCHEMA =
  WORKSPACE_SUPPLEMENTAL_ARTIFACT_CONTRACTS.doctorWorkspaceCache.schemaVersion;
const DOCTOR_CONTRACT_METADATA: DoctorContractMetadata = Object.freeze({
  version: 'doctor-evidence-v1',
  scoringPolicyVersion: 'doctor-score-policy-v2',
  generatedBy: 'workspai',
  deterministicScoreBreakdown: true,
  scopeModel: 'workspace-aggregate-or-project-scoped',
});

const DOCTOR_POLICY_PROFILES: Record<DoctorPolicyProfileName, DoctorPolicyProfile> = Object.freeze({
  local: {
    name: 'local',
    exitOnErrors: true,
    exitOnWarnings: false,
    warningExitCode: 0,
    advisoryWarningsBlockRelease: false,
    description: 'Local diagnostics: report warnings without blocking the developer loop.',
  },
  ci: {
    name: 'ci',
    exitOnErrors: true,
    exitOnWarnings: true,
    warningExitCode: 2,
    advisoryWarningsBlockRelease: false,
    description: 'CI diagnostics: errors fail, warnings return a distinct warning exit code.',
  },
  release: {
    name: 'release',
    exitOnErrors: true,
    exitOnWarnings: true,
    warningExitCode: 1,
    advisoryWarningsBlockRelease: true,
    description: 'Release gate: any warning/error blocks release readiness.',
  },
  'enterprise-strict': {
    name: 'enterprise-strict',
    exitOnErrors: true,
    exitOnWarnings: true,
    warningExitCode: 1,
    advisoryWarningsBlockRelease: true,
    description:
      'Enterprise strict gate: all warnings/errors block release and must carry evidence or repair guidance.',
  },
});

function getDoctorContractMetadata(): DoctorContractMetadata {
  return { ...DOCTOR_CONTRACT_METADATA };
}

export function resolveDoctorPolicyProfile(options: {
  profile?: string;
  strict?: boolean;
  ci?: boolean;
}): DoctorPolicyProfile {
  const requested = options.profile?.trim() as DoctorPolicyProfileName | undefined;
  if (requested && requested in DOCTOR_POLICY_PROFILES) {
    return { ...DOCTOR_POLICY_PROFILES[requested] };
  }
  if (options.strict) return { ...DOCTOR_POLICY_PROFILES.release };
  if (options.ci) return { ...DOCTOR_POLICY_PROFILES.ci };
  return { ...DOCTOR_POLICY_PROFILES.local };
}

function toHealthPercent(score: HealthScore | undefined): number | null {
  if (!score || score.total <= 0) {
    return null;
  }
  return Math.round((score.passed / score.total) * 100);
}

function classifyDoctorProbeFreshness(probe: ProjectProbeResult): {
  category: DoctorFreshnessCategory;
  ttlSeconds: number | null;
  reason: string;
} {
  if (
    probe.id === 'surface-security-hygiene' &&
    /vulnerabilit/i.test(`${probe.reason} ${probe.recommendation ?? ''}`)
  ) {
    return {
      category: 'state',
      ttlSeconds: 5 * 60,
      reason:
        'Dependency vulnerability evidence is live state and must be refreshed before release use.',
    };
  }

  if (
    probe.id.includes('script') ||
    probe.id.includes('test') ||
    probe.id.includes('quality') ||
    probe.id.includes('format') ||
    probe.id.includes('runtime') ||
    probe.id.includes('lockfile')
  ) {
    return {
      category: 'verification',
      ttlSeconds: 24 * 60 * 60,
      reason:
        'Verification/tooling evidence can drift with dependency and config changes; refresh daily or before release.',
    };
  }

  if (
    probe.id.includes('dependency') ||
    probe.id.includes('env') ||
    probe.id.includes('container') ||
    probe.id.includes('docker') ||
    probe.id.includes('deploy') ||
    probe.id.includes('kubernetes') ||
    probe.id.includes('source-tree') ||
    probe.id.includes('framework') ||
    probe.id.includes('typescript')
  ) {
    return {
      category: 'structure',
      ttlSeconds: 7 * 24 * 60 * 60,
      reason:
        'Structural workspace/project evidence is durable but should be refreshed when files or manifests change.',
    };
  }

  return {
    category: 'verification',
    ttlSeconds: 24 * 60 * 60,
    reason: 'Default Doctor evidence freshness contract for project-scoped verification.',
  };
}

function buildDoctorFreshnessContract(
  probe: ProjectProbeResult,
  generatedAt: string
): DoctorFreshnessContract {
  const classification = classifyDoctorProbeFreshness(probe);
  const generatedTime = Date.parse(generatedAt);
  const ttlMs =
    typeof classification.ttlSeconds === 'number' ? classification.ttlSeconds * 1000 : null;
  const expiresAt =
    ttlMs !== null && Number.isFinite(generatedTime)
      ? new Date(generatedTime + ttlMs).toISOString()
      : undefined;
  const status: DoctorFreshnessStatus =
    !Number.isFinite(generatedTime) || (ttlMs !== null && !expiresAt)
      ? 'unknown'
      : ttlMs !== null && Date.now() > generatedTime + ttlMs
        ? 'stale'
        : 'fresh';

  return {
    category: classification.category,
    generatedAt,
    ttlSeconds: classification.ttlSeconds,
    ...(expiresAt ? { expiresAt } : {}),
    status,
    verifyBeforeUse: classification.category !== 'structure' || status !== 'fresh',
    reason: classification.reason,
  };
}

function classifyDoctorIssueClass(probe: ProjectProbeResult): DoctorIssueClass {
  const id = probe.id.toLowerCase();
  const text = `${probe.label} ${probe.reason} ${probe.recommendation ?? ''}`.toLowerCase();
  if (id.includes('dependency') || id.includes('lockfile') || text.includes('lockfile')) {
    return 'dependency';
  }
  if (id.includes('security') || text.includes('vulnerabilit') || text.includes('audit')) {
    return 'security';
  }
  if (id.includes('env') || text.includes('.env') || text.includes('environment')) {
    return 'environment';
  }
  if (id.includes('test')) return 'test';
  if (id.includes('quality') || id.includes('format') || id.includes('lint')) return 'quality';
  if (id.includes('docker') || id.includes('container')) return 'container';
  if (id.includes('deploy') || id.includes('kubernetes')) return 'deployment';
  if (id.includes('migration') || id.includes('database')) return 'configuration';
  if (id.includes('runtime')) return 'runtime';
  if (id.includes('contract')) return 'workspace-contract';
  if (id.includes('source-tree')) return 'source-tree';
  if (id.includes('framework') || id.includes('typescript')) return 'framework';
  if (id.includes('custom')) return 'custom';
  if (id.includes('script') || id.includes('config')) return 'configuration';
  return 'unknown';
}

function doctorGraphDiagnosisProbes(project: ProjectHealth) {
  const dependencySubjects = project.dependencyAudit?.subjects.map((subject) => subject.name) ?? [];
  return (project.probes ?? []).map((probe) => ({
    ...probe,
    ...(probe.id === 'surface-security-hygiene' && dependencySubjects.length > 0
      ? { subjects: dependencySubjects }
      : {}),
  }));
}

function inferDoctorOperationalImpact(
  probe: ProjectProbeResult,
  issueClass: DoctorIssueClass
): DoctorOperationalImpact {
  if (probe.status === 'pass') return 'none';
  if (issueClass === 'security') return 'security-risk';
  if (issueClass === 'deployment' || issueClass === 'runtime') return 'runtime-risk';
  if (
    issueClass === 'dependency' ||
    issueClass === 'test' ||
    issueClass === 'quality' ||
    issueClass === 'workspace-contract'
  ) {
    return probe.severity === 'error' || probe.status === 'fail' ? 'release-risk' : 'ci-risk';
  }
  if (issueClass === 'container' || issueClass === 'environment') return 'release-risk';
  return 'developer-friction';
}

function buildDoctorRepairIntent(input: {
  probe: ProjectProbeResult;
  freshness: DoctorFreshnessContract;
  issueClass: DoctorIssueClass;
  operationalImpact: DoctorOperationalImpact;
}): DoctorRepairIntent {
  const { probe, freshness } = input;
  const capability = probe.repairCapability;

  if (probe.status === 'pass') {
    return {
      mode: 'none',
      confidence: 'high',
      primaryActionLabel: 'No action required',
      requiresApproval: false,
      requiresFreshEvidence: false,
      reason: 'Probe is passing.',
      relatedCommands: [],
    };
  }

  if (freshness.status !== 'fresh') {
    return {
      mode: 'refresh-evidence',
      confidence: 'high',
      primaryActionLabel: 'Refresh evidence',
      requiresApproval: false,
      requiresFreshEvidence: true,
      reason: `Evidence is ${freshness.status}; refresh Doctor before applying repairs.`,
      relatedCommands: ['npx workspai doctor project --json'],
    };
  }

  if (capability?.status === 'manual' || capability?.requiresReview) {
    return {
      mode: 'review-required',
      confidence: 'medium',
      primaryActionLabel: 'Review fix path',
      requiresApproval: true,
      requiresFreshEvidence: freshness.verifyBeforeUse,
      reason: capability?.reason ?? probe.recommendation ?? probe.reason,
      relatedCommands: uniqueStrings(
        capability?.refreshCommands ?? ['npx workspai doctor project --json']
      ),
    };
  }

  if (freshness.verifyBeforeUse && freshness.category === 'state') {
    return {
      mode: 'verify-before-fix',
      confidence: 'high',
      primaryActionLabel: 'Verify live state',
      requiresApproval: false,
      requiresFreshEvidence: true,
      reason: 'Live state evidence must be re-read before Studio claims a fix path.',
      relatedCommands: ['npx workspai doctor project --json'],
    };
  }

  if (capability?.status === 'available' && capability.canAutoFix) {
    const editMode = capability.canEditFiles;
    return {
      mode: editMode ? 'edit-file' : 'run-command',
      confidence: 'high',
      primaryActionLabel: editMode ? 'Apply file fix' : 'Run fix command',
      requiresApproval: capability.requiresApproval,
      requiresFreshEvidence: freshness.verifyBeforeUse,
      reason: capability.reason,
      relatedCommands: uniqueStrings([
        ...(capability.command ? [capability.command] : []),
        ...(capability.verifyCommand ? [capability.verifyCommand] : []),
        ...capability.refreshCommands,
      ]),
    };
  }

  if (probe.recommendation) {
    return {
      mode: 'manual-guidance',
      confidence: 'medium',
      primaryActionLabel: 'Inspect guidance',
      requiresApproval: false,
      requiresFreshEvidence: freshness.verifyBeforeUse,
      reason: probe.recommendation,
      relatedCommands: ['npx workspai doctor project --json'],
    };
  }

  return {
    mode: 'manual-guidance',
    confidence: 'low',
    primaryActionLabel: 'Inspect issue',
    requiresApproval: false,
    requiresFreshEvidence: freshness.verifyBeforeUse,
    reason: 'Doctor classified the issue but does not have a deterministic repair path yet.',
    relatedCommands: ['npx workspai doctor project --json'],
  };
}

function normalizeDoctorProbe(probe: ProjectProbeResult, generatedAt: string): ProjectProbeResult {
  const freshness = buildDoctorFreshnessContract(
    probe,
    probe.freshness?.generatedAt ?? generatedAt
  );
  const issueClass = probe.issueClass ?? classifyDoctorIssueClass(probe);
  const operationalImpact =
    probe.operationalImpact ?? inferDoctorOperationalImpact(probe, issueClass);
  // Repair intent is derived policy, not source evidence. Rebuild it on every
  // Doctor run so cached project scans cannot retain an obsolete Studio action
  // after capability classification or orchestration policy changes.
  const repairIntent = buildDoctorRepairIntent({
    probe,
    freshness,
    issueClass,
    operationalImpact,
  });

  return {
    ...probe,
    freshness,
    issueClass,
    operationalImpact,
    repairIntent,
  };
}

function normalizeProjectProbeFreshness(project: ProjectHealth, generatedAt: string): void {
  if (!Array.isArray(project.probes)) return;
  project.probes = project.probes.map((probe) => normalizeDoctorProbe(probe, generatedAt));
}

function applyUniversalDoctorDiagnosis(project: ProjectHealth): void {
  project.diagnosis = buildDoctorDiagnosis({
    projectName: project.name,
    projectPath: project.path,
    runtimeFamily: project.runtimeFamily,
    runtimeFamilies: project.runtimeFamilies,
    framework: project.framework,
    projectKind: project.projectKind,
    projectArchetype: project.projectArchetype,
    probes: project.probes ?? [],
    legacyIssues: project.issues,
    dependencySubjects: project.dependencyAudit?.subjects,
  });
}

function finalizeUniversalDoctorDiagnosis(
  project: ProjectHealth,
  generatedAt: string = new Date().toISOString()
): void {
  // Project and workspace Doctor must build the canonical diagnosis from the
  // same fully normalized probe set. Capability attachment after diagnosis
  // would otherwise make project evidence disagree with workspace evidence.
  normalizeProjectProbeFreshness(project, generatedAt);
  applyCommandCapabilities(project, project.path);
  applyUniversalDoctorDiagnosis(project);
}

function enrichDoctorDiagnosisWithGraph(project: ProjectHealth): void {
  if (!project.diagnosis || project.graphDiagnosis?.status !== 'available') return;
  const graphFindings = new Map(
    project.graphDiagnosis.findings.map((finding) => [finding.issueId, finding])
  );
  for (const finding of project.diagnosis.findings) {
    const graphFinding = graphFindings.get(finding.probeId);
    if (!graphFinding) continue;
    const graphProofs = [
      {
        kind: 'graph' as const,
        role: 'impact' as const,
        ref: `doctor-graph:${project.name}:${graphFinding.issueId}`,
        claim: `Canonical graph diagnosis retained ${graphFinding.proofPaths.length} bounded proof path(s), ${graphFinding.affectedEntities.length} affected candidate(s), and ${graphFinding.verificationTargets.length} verification target(s); structural reachability is not runtime causality.`,
      },
    ];
    const existing = new Set(
      finding.proofs.map((proof) => `${proof.kind}:${proof.role}:${proof.ref}`)
    );
    for (const proof of graphProofs) {
      const identity = `${proof.kind}:${proof.role}:${proof.ref}`;
      if (!existing.has(identity)) finding.proofs.push(proof);
    }
  }
}

function buildEvidenceFreshnessSummary(
  projects: ProjectHealth[],
  generatedAt: string
): EvidenceFreshnessSummary {
  const probeFreshness = projects.flatMap((project) =>
    Array.isArray(project.probes)
      ? project.probes
          .map((probe) => probe.freshness)
          .filter((freshness): freshness is DoctorFreshnessContract => Boolean(freshness))
      : []
  );
  const staleProbeCount = probeFreshness.filter((freshness) => freshness.status === 'stale').length;
  const unknownProbeCount = probeFreshness.filter(
    (freshness) => freshness.status === 'unknown'
  ).length;
  const liveStateProbeCount = probeFreshness.filter(
    (freshness) => freshness.category === 'state'
  ).length;
  const verifyBeforeUseProbeCount = probeFreshness.filter(
    (freshness) => freshness.verifyBeforeUse
  ).length;
  const oldestProbeGeneratedAt = probeFreshness
    .map((freshness) => freshness.generatedAt)
    .filter(Boolean)
    .sort()[0];

  return {
    generatedAt,
    status: staleProbeCount > 0 ? 'stale' : unknownProbeCount > 0 ? 'unknown' : 'fresh',
    staleProbeCount,
    unknownProbeCount,
    liveStateProbeCount,
    verifyBeforeUseProbeCount,
    ...(oldestProbeGeneratedAt ? { oldestProbeGeneratedAt } : {}),
  };
}

function getIssueCountFromEvidenceValue(value: number | string[] | undefined): number {
  if (typeof value === 'number') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.length;
  }
  return 0;
}

async function readDoctorEvidenceIfPresent(
  filePath: string,
  expectedType?: 'workspace' | 'project'
): Promise<DoctorEvidenceLike | null> {
  try {
    if (!(await fsExtra.pathExists(filePath))) {
      return null;
    }
    const payload = await fsExtra.readJSON(filePath);
    if (!isDoctorEvidencePayloadCompatible(payload, expectedType)) {
      return null;
    }

    return payload as DoctorEvidenceLike;
  } catch {
    return null;
  }
}

function collectSystemStatusChanges(
  previous: DoctorEvidenceLike | null,
  current: {
    python: HealthCheckResult;
    poetry: HealthCheckResult;
    pipx: HealthCheckResult;
    go: HealthCheckResult;
    rapidkitCore: HealthCheckResult;
    cliResolution: CliResolutionDiagnostic;
  }
): DoctorDriftDelta['systemStatusChanges'] {
  if (!previous?.system) {
    return [];
  }

  const pairs: Array<{
    id: DoctorDriftDelta['systemStatusChanges'][number]['id'];
    current: HealthCheckResult;
  }> = [
    { id: 'python', current: current.python },
    { id: 'poetry', current: current.poetry },
    { id: 'pipx', current: current.pipx },
    { id: 'go', current: current.go },
    { id: 'rapidkitCore', current: current.rapidkitCore },
    { id: 'cliResolution', current: current.cliResolution },
  ];

  const changes: DoctorDriftDelta['systemStatusChanges'] = [];
  for (const pair of pairs) {
    const previousStatus = previous.system?.[pair.id]?.status;
    if (!previousStatus || previousStatus === pair.current.status) {
      continue;
    }
    changes.push({
      id: pair.id,
      from: previousStatus,
      to: pair.current.status,
    });
  }

  return changes;
}

function buildWorkspaceDriftDelta(
  previous: DoctorEvidenceLike | null,
  health: WorkspaceHealth
): DoctorDriftDelta {
  const currentIssuesByProject = new Map<string, number>();
  for (const project of health.projects) {
    currentIssuesByProject.set(project.path || project.name, project.issues.length);
  }

  if (!previous) {
    return {
      baselineAvailable: false,
      newIssueCount: 0,
      resolvedIssueCount: 0,
      netIssueDelta: 0,
      scoreDeltaPercent: null,
      systemStatusChanges: [],
      regressedProjects: [],
      improvedProjects: [],
    };
  }

  const previousProjects = Array.isArray(previous.projects) ? previous.projects : [];
  const previousIssuesByProject = new Map<string, number>();
  for (const project of previousProjects) {
    const projectKey = project.path || project.name;
    if (!projectKey) {
      continue;
    }
    previousIssuesByProject.set(projectKey, getIssueCountFromEvidenceValue(project.issues));
  }

  let newIssueCount = 0;
  let resolvedIssueCount = 0;
  const regressedProjects = new Set<string>();
  const improvedProjects = new Set<string>();
  const allProjectKeys = new Set<string>([
    ...Array.from(previousIssuesByProject.keys()),
    ...Array.from(currentIssuesByProject.keys()),
  ]);

  for (const projectKey of allProjectKeys) {
    const prevIssues = previousIssuesByProject.get(projectKey) ?? 0;
    const currIssues = currentIssuesByProject.get(projectKey) ?? 0;
    if (currIssues > prevIssues) {
      newIssueCount += currIssues - prevIssues;
      regressedProjects.add(projectKey);
    } else if (currIssues < prevIssues) {
      resolvedIssueCount += prevIssues - currIssues;
      improvedProjects.add(projectKey);
    }
  }

  const previousPercent = toHealthPercent(previous.healthScore);
  const currentPercent = toHealthPercent(health.healthScore);

  return {
    baselineAvailable: true,
    previousGeneratedAt: previous.generatedAt,
    newIssueCount,
    resolvedIssueCount,
    netIssueDelta: newIssueCount - resolvedIssueCount,
    scoreDeltaPercent:
      previousPercent === null || currentPercent === null ? null : currentPercent - previousPercent,
    systemStatusChanges: collectSystemStatusChanges(previous, {
      python: health.python,
      poetry: health.poetry,
      pipx: health.pipx,
      go: health.go,
      rapidkitCore: health.rapidkitCore,
      cliResolution: health.cliResolution,
    }),
    regressedProjects: Array.from(regressedProjects).sort(),
    improvedProjects: Array.from(improvedProjects).sort(),
  };
}

function buildProjectDriftDelta(
  previous: DoctorEvidenceLike | null,
  envelope: ProjectHealthEnvelope
): DoctorDriftDelta {
  if (!previous) {
    return {
      baselineAvailable: false,
      newIssueCount: 0,
      resolvedIssueCount: 0,
      netIssueDelta: 0,
      scoreDeltaPercent: null,
      systemStatusChanges: [],
      regressedProjects: [],
      improvedProjects: [],
    };
  }

  const previousProjectIssueCount = getIssueCountFromEvidenceValue(previous.project?.issues);
  const currentProjectIssueCount = envelope.project.issues.length;
  const newIssueCount = Math.max(currentProjectIssueCount - previousProjectIssueCount, 0);
  const resolvedIssueCount = Math.max(previousProjectIssueCount - currentProjectIssueCount, 0);

  const previousPercent = toHealthPercent(previous.healthScore);
  const currentPercent = toHealthPercent(envelope.healthScore);
  const projectKey = envelope.project.path || envelope.project.name;

  return {
    baselineAvailable: true,
    previousGeneratedAt: previous.generatedAt,
    newIssueCount,
    resolvedIssueCount,
    netIssueDelta: newIssueCount - resolvedIssueCount,
    scoreDeltaPercent:
      previousPercent === null || currentPercent === null ? null : currentPercent - previousPercent,
    systemStatusChanges: collectSystemStatusChanges(previous, {
      python: envelope.python,
      poetry: envelope.poetry,
      pipx: envelope.pipx,
      go: envelope.go,
      rapidkitCore: envelope.rapidkitCore,
      cliResolution: envelope.cliResolution,
    }),
    regressedProjects: newIssueCount > 0 ? [projectKey] : [],
    improvedProjects: resolvedIssueCount > 0 ? [projectKey] : [],
  };
}

function buildScopeProvenanceSummary(
  scoreBreakdown: ScoreBreakdownItem[] | undefined
): ScopeProvenanceSummary {
  const breakdown = scoreBreakdown ?? [];
  let scopedCount = 0;
  let aggregatedCount = 0;

  for (const item of breakdown) {
    if (item.scope === 'project-scoped') {
      scopedCount += 1;
      continue;
    }
    if (item.scope === 'workspace-aggregate' || item.scope === 'host-system') {
      aggregatedCount += 1;
    }
  }

  const mixedCount = scopedCount > 0 && aggregatedCount > 0 ? 1 : 0;
  const dominantScope =
    mixedCount > 0
      ? 'mixed'
      : scopedCount > 0
        ? 'scoped'
        : aggregatedCount > 0
          ? 'aggregated'
          : 'unknown';

  return {
    scopedCount,
    aggregatedCount,
    mixedCount,
    dominantScope,
  };
}

function buildProjectFixCommand(projectPath: string, command: string): string {
  if (isWindowsPlatform()) {
    return `Set-Location -LiteralPath "${projectPath.replace(/"/g, '`"')}"; ${command}`;
  }
  return `cd '${projectPath.replace(/'/g, `'"'"'`)}' && ${command}`;
}

function buildPythonDependencyInstallFixCommand(input: {
  projectPath: string;
  manager: 'project-script' | 'poetry' | 'uv' | 'venv';
  projectScript?: string;
  uvProject?: string;
}): string {
  if (input.manager === 'project-script' && input.projectScript) {
    return buildProjectFixCommand(input.projectPath, input.projectScript);
  }
  if (input.manager === 'poetry') {
    return buildProjectFixCommand(input.projectPath, 'poetry install --no-root');
  }
  if (input.manager === 'uv') {
    return buildProjectFixCommand(
      input.projectPath,
      input.uvProject ? `uv sync --project ${input.uvProject}` : 'uv sync'
    );
  }
  return buildProjectFixCommand(
    input.projectPath,
    isWindowsPlatform() ? 'py -3 -m venv .venv' : 'python3 -m venv .venv'
  );
}

async function findPythonProjectSetupScript(projectPath: string): Promise<string | undefined> {
  const candidates = isWindowsPlatform()
    ? [
        'script/setup.cmd',
        'script/setup.ps1',
        'scripts/setup.cmd',
        'scripts/setup.ps1',
        'script/setup',
        'scripts/setup',
        'bin/setup',
      ]
    : ['script/setup', 'scripts/setup', 'bin/setup'];
  for (const candidate of candidates) {
    if (await fsExtra.pathExists(path.join(projectPath, candidate))) return candidate;
  }
  return undefined;
}

async function detectPythonInterpreterVersion(interpreter?: string): Promise<string | undefined> {
  const candidates = interpreter ? [interpreter] : getPythonCommandCandidates();
  for (const executable of candidates) {
    try {
      const args = executable === 'py' ? ['-3', '--version'] : ['--version'];
      const result = await execa(executable, args, { timeout: 3000, reject: false });
      if (result.exitCode !== 0) continue;
      const match = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.match(
        /Python\s+(\d+\.\d+(?:\.\d+)?)/i
      );
      if (match) return match[1];
    } catch {
      // Continue through the project and platform interpreter candidates.
    }
  }
  return undefined;
}

function supportTierForFramework(framework: DetectedFramework): FrameworkSupportTier {
  if (framework === 'FastAPI' || framework === 'NestJS') {
    return 'first-class';
  }

  if (
    framework === 'Django' ||
    framework === 'Flask' ||
    framework === 'Express' ||
    framework === 'Fastify' ||
    framework === 'Koa' ||
    framework === 'Go/Fiber' ||
    framework === 'Go/Gin' ||
    framework === 'Spring Boot' ||
    framework === 'Rust' ||
    framework === 'Phoenix' ||
    framework === 'Elixir' ||
    framework === 'Clojure' ||
    framework === 'Scala' ||
    framework === 'Kotlin' ||
    framework === 'C' ||
    framework === 'C++' ||
    framework === 'Deno' ||
    framework === 'Bun' ||
    framework === 'PHP' ||
    framework === 'Laravel' ||
    framework === 'Ruby' ||
    framework === 'Ruby on Rails' ||
    framework === 'ASP.NET'
  ) {
    return 'extended';
  }

  return 'observed';
}

function kindForFramework(framework: DetectedFramework): ProjectKind {
  if (
    framework === 'Microsoft Agent Framework' ||
    framework === 'OpenAI Agents SDK' ||
    framework === 'Google Agent Development Kit'
  ) {
    return 'agent';
  }

  if (framework === 'OpenRouter') {
    return 'gateway';
  }

  if (framework === 'Tauri' || framework === 'Electron') {
    return 'desktop';
  }

  if (framework === 'VS Code Extension') {
    return 'extension';
  }

  if (
    framework === 'Next.js' ||
    framework === 'Remix' ||
    framework === 'Nuxt' ||
    framework === 'React' ||
    framework === 'Vue' ||
    framework === 'Angular' ||
    framework === 'SvelteKit' ||
    framework === 'Svelte' ||
    framework === 'Vite' ||
    framework === 'Astro' ||
    framework === 'Solid'
  ) {
    return 'frontend';
  }

  if (
    framework === 'Unknown' ||
    framework === 'Node.js' ||
    framework === 'Python' ||
    framework === 'Go' ||
    framework === 'Java' ||
    framework === 'Scala' ||
    framework === 'Kotlin' ||
    framework === 'C' ||
    framework === 'C++'
  ) {
    return 'generic';
  }

  return 'backend';
}

function runtimeForFramework(framework: DetectedFramework): ProjectRuntimeFamily {
  if (
    framework === 'NestJS' ||
    framework === 'Next.js' ||
    framework === 'Remix' ||
    framework === 'Nuxt' ||
    framework === 'React' ||
    framework === 'Vue' ||
    framework === 'Angular' ||
    framework === 'SvelteKit' ||
    framework === 'Svelte' ||
    framework === 'Vite' ||
    framework === 'Astro' ||
    framework === 'Solid' ||
    framework === 'Express' ||
    framework === 'Fastify' ||
    framework === 'Koa' ||
    framework === 'Tauri' ||
    framework === 'Electron' ||
    framework === 'VS Code Extension' ||
    framework === 'Node.js'
  ) {
    return 'node';
  }

  if (framework === 'Bun') {
    return 'bun';
  }

  if (
    framework === 'FastAPI' ||
    framework === 'Django' ||
    framework === 'Flask' ||
    framework === 'Python'
  ) {
    return 'python';
  }

  if (
    framework === 'Go/Fiber' ||
    framework === 'Go/Gin' ||
    framework === 'Go' ||
    framework === 'Echo'
  ) {
    return 'go';
  }

  if (framework === 'Spring Boot' || framework === 'Java') {
    return 'java';
  }

  if (framework === 'Rust') {
    return 'rust';
  }

  if (framework === 'Elixir' || framework === 'Phoenix') {
    return 'elixir';
  }

  if (framework === 'Clojure') {
    return 'clojure';
  }

  if (framework === 'Deno') {
    return 'deno';
  }

  if (framework === 'Laravel' || framework === 'PHP') {
    return 'php';
  }

  if (framework === 'Ruby on Rails' || framework === 'Ruby') {
    return 'ruby';
  }

  if (framework === 'ASP.NET') {
    return 'dotnet';
  }

  if (framework === 'Scala') {
    return 'scala';
  }

  if (framework === 'Kotlin') {
    return 'kotlin';
  }

  if (framework === 'C') {
    return 'c';
  }

  if (framework === 'C++') {
    return 'cpp';
  }

  return 'unknown';
}

function applyCommandCapabilities(projectHealth: ProjectHealth, projectPath: string): void {
  const capabilities = resolveProjectCommandCapabilities(projectPath);
  projectHealth.commandCapabilities = capabilities;
  projectHealth.supportTier = capabilities.frameworkSupportTier;
}

function applyFrameworkMetadata(
  health: ProjectHealth,
  framework: DetectedFramework,
  confidence: FrameworkConfidence,
  frameworkKey?: BackendPlatformKey
): void {
  health.framework = framework;
  health.frameworkConfidence = confidence;
  health.supportTier = frameworkKey
    ? getFrameworkSupportTier(frameworkKey)
    : supportTierForFramework(framework);
  health.projectKind = kindForFramework(framework);
  health.runtimeFamily = runtimeForFramework(framework);
}

function toDoctorRuntimeFamily(runtime: BackendRuntimeFamily): ProjectRuntimeFamily {
  if (runtime === 'python') return 'python';
  if (runtime === 'node') return 'node';
  if (runtime === 'bun') return 'bun';
  if (runtime === 'go') return 'go';
  if (runtime === 'java') return 'java';
  if (runtime === 'rust') return 'rust';
  if (runtime === 'elixir') return 'elixir';
  if (runtime === 'clojure') return 'clojure';
  if (runtime === 'deno') return 'deno';
  if (runtime === 'php') return 'php';
  if (runtime === 'ruby') return 'ruby';
  if (runtime === 'dotnet') return 'dotnet';
  if (runtime === 'scala') return 'scala';
  if (runtime === 'kotlin') return 'kotlin';
  if (runtime === 'c') return 'c';
  if (runtime === 'cpp') return 'cpp';
  return 'unknown';
}

function toDoctorFramework(detection: BackendFrameworkDetection): DetectedFramework {
  switch (detection.key) {
    case 'microsoft-agent-framework':
      return 'Microsoft Agent Framework';
    case 'openai-agents':
      return 'OpenAI Agents SDK';
    case 'google-adk':
      return 'Google Agent Development Kit';
    case 'openrouter':
      return 'OpenRouter';
    case 'fastapi':
      return 'FastAPI';
    case 'django':
      return 'Django';
    case 'flask':
      return 'Flask';
    case 'python':
      return 'Python';
    case 'nestjs':
      return 'NestJS';
    case 'nextjs':
      return 'Next.js';
    case 'remix':
      return 'Remix';
    case 'nuxt':
      return 'Nuxt';
    case 'react':
      return 'React';
    case 'vite':
      return 'Vite';
    case 'vue':
      return 'Vue';
    case 'sveltekit':
      return 'SvelteKit';
    case 'svelte':
      return 'Svelte';
    case 'angular':
      return 'Angular';
    case 'astro':
      return 'Astro';
    case 'solid':
      return 'Solid';
    case 'express':
      return 'Express';
    case 'fastify':
      return 'Fastify';
    case 'koa':
      return 'Koa';
    case 'tauri':
      return 'Tauri';
    case 'electron':
      return 'Electron';
    case 'vscode-extension':
      return 'VS Code Extension';
    case 'node':
      return 'Node.js';
    case 'gofiber':
      return 'Go/Fiber';
    case 'gogin':
      return 'Go/Gin';
    case 'echo':
      return 'Echo';
    case 'go':
      return 'Go';
    case 'springboot':
      return 'Spring Boot';
    case 'java':
      return 'Java';
    case 'laravel':
      return 'Laravel';
    case 'php':
      return 'PHP';
    case 'rails':
      return 'Ruby on Rails';
    case 'ruby':
      return 'Ruby';
    case 'dotnet':
      return 'ASP.NET';
    case 'phoenix':
      return 'Phoenix';
    case 'elixir':
      return 'Elixir';
    case 'clojure':
      return 'Clojure';
    case 'scala':
      return 'Scala';
    case 'kotlin':
      return 'Kotlin';
    case 'deno':
      return 'Deno';
    case 'bun':
      return 'Bun';
    case 'actix':
    case 'axum':
    case 'rocket':
    case 'rust':
      return 'Rust';
    case 'sinatra':
    case 'symfony':
      return detection.key === 'sinatra' ? 'Ruby' : 'PHP';
    case 'c':
      return 'C';
    case 'cpp':
      return 'C++';
    case 'unknown':
      return 'Unknown';
    default:
      return 'Unknown';
  }
}

function isGenericBackendDetection(detection: BackendFrameworkDetection): boolean {
  return (
    detection.key === 'python' ||
    detection.key === 'node' ||
    detection.key === 'go' ||
    detection.key === 'java' ||
    detection.key === 'php' ||
    detection.key === 'ruby' ||
    detection.key === 'dotnet' ||
    detection.key === 'rust' ||
    detection.key === 'elixir' ||
    detection.key === 'clojure' ||
    detection.key === 'scala' ||
    detection.key === 'kotlin' ||
    detection.key === 'deno' ||
    detection.key === 'bun' ||
    detection.key === 'unknown'
  );
}

function applyFrontendFrameworkDetection(
  health: ProjectHealth,
  detection: BackendFrameworkDetection
): void {
  health.framework = toDoctorFramework(detection);
  health.frameworkKey = detection.key;
  health.importStack = detection.importStack;
  health.frameworkConfidence = detection.confidence;
  health.supportTier = detection.supportTier;
  health.projectKind = 'frontend';
  health.runtimeFamily = toDoctorRuntimeFamily(detection.runtime);
}

function applyBackendFrameworkDetection(
  health: ProjectHealth,
  detection: BackendFrameworkDetection
): void {
  health.framework = toDoctorFramework(detection);
  health.frameworkKey = detection.key;
  health.importStack = detection.importStack;
  health.frameworkConfidence = detection.confidence;
  health.supportTier = detection.supportTier;
  health.projectKind =
    detection.key === 'microsoft-agent-framework' ||
    detection.key === 'openai-agents' ||
    detection.key === 'google-adk'
      ? 'agent'
      : detection.key === 'openrouter'
        ? 'gateway'
        : detection.key === 'tauri' || detection.key === 'electron'
          ? 'desktop'
          : detection.key === 'vscode-extension'
            ? 'extension'
            : isGenericBackendDetection(detection)
              ? 'generic'
              : 'backend';
  health.runtimeFamily = toDoctorRuntimeFamily(detection.runtime);
}

function detectNodeFrameworkFromManifest(input: {
  dependencies: Record<string, unknown>;
  scripts?: Record<string, unknown>;
  kitName?: string;
}): { framework: DetectedFramework; confidence: FrameworkConfidence } {
  const deps = input.dependencies;
  const scripts = input.scripts ?? {};
  const kitName = (input.kitName ?? '').toLowerCase();

  const hasDep = (name: string) => Boolean(deps[name]);
  const scriptText = Object.values(scripts)
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase();

  if (hasDep('next') || scriptText.includes('next ')) {
    return { framework: 'Next.js', confidence: 'high' };
  }
  if (hasDep('nuxt') || scriptText.includes('nuxt ')) {
    return { framework: 'Nuxt', confidence: 'high' };
  }
  if (hasDep('@nestjs/core') || kitName.startsWith('nestjs.')) {
    return { framework: 'NestJS', confidence: 'high' };
  }
  if (hasDep('@openai/agents') || kitName.startsWith('agent.openai.')) {
    return { framework: 'OpenAI Agents SDK', confidence: 'high' };
  }
  if (
    hasDep('@google/adk') ||
    kitName.startsWith('agent.google-adk.') ||
    kitName.startsWith('agent.google.')
  ) {
    return { framework: 'Google Agent Development Kit', confidence: 'high' };
  }
  if (hasDep('express')) {
    return { framework: 'Express', confidence: 'high' };
  }
  if (hasDep('fastify')) {
    return { framework: 'Fastify', confidence: 'high' };
  }
  if (hasDep('koa')) {
    return { framework: 'Koa', confidence: 'high' };
  }
  if (hasDep('@angular/core')) {
    return { framework: 'Angular', confidence: 'high' };
  }
  if (hasDep('@sveltejs/kit') || scriptText.includes('svelte-kit')) {
    return { framework: 'SvelteKit', confidence: 'high' };
  }
  if (hasDep('vue')) {
    return { framework: 'Vue', confidence: 'medium' };
  }
  if (hasDep('react') && hasDep('react-dom')) {
    return { framework: 'React', confidence: 'medium' };
  }

  return { framework: 'Node.js', confidence: 'low' };
}

async function detectPythonFramework(
  projectPath: string,
  projectJsonData?: Record<string, unknown> | null
): Promise<{
  framework: DetectedFramework;
  confidence: FrameworkConfidence;
}> {
  const detection = detectBackendFrameworkFromProject(projectPath, projectJsonData ?? null);
  if (detection.runtime !== 'python') {
    return { framework: 'Python', confidence: 'low' };
  }

  return {
    framework: toDoctorFramework(detection),
    confidence: detection.confidence,
  };
}

async function statSignature(candidatePath: string): Promise<string> {
  try {
    const stat = await fsExtra.stat(candidatePath);
    if (stat.isFile() && stat.size <= 1_048_576) {
      const content = await fsExtra.readFile(candidatePath);
      return `${path.basename(candidatePath)}:f:${stat.size}:${createHash('sha256').update(content).digest('hex')}`;
    }
    if (stat.isDirectory()) {
      if (['node_modules', '.venv'].includes(path.basename(candidatePath))) {
        const entries = await fsExtra.readdir(candidatePath).catch(() => [] as string[]);
        return `${path.basename(candidatePath)}:materialized:${entries.length}:${stat.mtimeMs}`;
      }
      const digest = createHash('sha256');
      const queue = [candidatePath];
      const ignored = new Set([
        '.git',
        '.workspai',
        '.rapidkit',
        '.venv',
        'node_modules',
        'dist',
        'build',
        'coverage',
        'target',
        'bin',
        'obj',
        '__pycache__',
      ]);
      let visitedFiles = 0;
      let hashedBytes = 0;
      const maxFiles = 20_000;
      const maxContentBytes = 32 * 1024 * 1024;
      while (queue.length > 0 && visitedFiles < maxFiles) {
        const current = queue.shift();
        if (!current) break;
        const entries = await fsExtra.readdir(current, { withFileTypes: true }).catch(() => []);
        entries.sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of entries) {
          if (ignored.has(entry.name)) continue;
          const absolutePath = path.join(current, entry.name);
          const relativePath = path.relative(candidatePath, absolutePath).split(path.sep).join('/');
          if (entry.isDirectory()) {
            digest.update(`d:${relativePath}\0`);
            queue.push(absolutePath);
            continue;
          }
          if (!entry.isFile()) continue;
          const fileStat = await fsExtra.stat(absolutePath).catch(() => null);
          if (!fileStat) continue;
          visitedFiles += 1;
          digest.update(`f:${relativePath}:${fileStat.size}:${fileStat.mtimeMs}\0`);
          if (fileStat.size <= 262_144 && hashedBytes + fileStat.size <= maxContentBytes) {
            const content = await fsExtra.readFile(absolutePath).catch(() => null);
            if (content) {
              hashedBytes += content.length;
              digest.update(content);
            }
          }
          if (visitedFiles >= maxFiles) break;
        }
      }
      digest.update(`files:${visitedFiles}:bytes:${hashedBytes}:remaining:${queue.length}`);
      return `${path.basename(candidatePath)}:d:${digest.digest('hex')}`;
    }
    return `${path.basename(candidatePath)}:other:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return `${path.basename(candidatePath)}:missing`;
  }
}

async function collectWorkspaceProjectPaths(workspacePath: string): Promise<string[]> {
  try {
    const ignoredDirs = new Set([
      '.git',
      '.venv',
      'node_modules',
      '.workspai',
      '.rapidkit',
      'dist',
      'build',
      'coverage',
      '__pycache__',
    ]);
    const projectPaths = new Set<string>();
    const governedProjectRoots = new Set<string>();

    const hasDoctorProjectSurface = async (dirPath: string): Promise<boolean> => {
      if (await hasRapidkitProjectMarkers(dirPath)) {
        return true;
      }
      const manifestCandidates = [
        'package.json',
        'pyproject.toml',
        'requirements.txt',
        'go.mod',
        'pom.xml',
        'build.gradle',
        'build.gradle.kts',
        '*.csproj',
        'Cargo.toml',
        'composer.json',
        'Gemfile',
        'mix.exs',
        'deps.edn',
        'project.clj',
        'build.sbt',
        'deno.json',
        'deno.jsonc',
        'CMakeLists.txt',
        'meson.build',
      ];
      for (const candidate of manifestCandidates) {
        if (candidate === '*.csproj') {
          const entries = await fsExtra.readdir(dirPath).catch(() => []);
          if (entries.some((entry) => entry.endsWith('.csproj'))) {
            return true;
          }
          continue;
        }
        if (await fsExtra.pathExists(path.join(dirPath, candidate))) {
          return true;
        }
      }
      return false;
    };

    if (await hasRapidkitProjectMarkers(workspacePath)) {
      projectPaths.add(workspacePath);
    }

    const registeredProjects = await resolveWorkspaceRegisteredProjects(workspacePath);
    for (const registeredProject of registeredProjects.summary.projects) {
      const projectPath = resolveWorkspaceProjectFilesystemPath(
        workspacePath,
        registeredProject.relativePath
      );
      if (await hasDoctorProjectSurface(projectPath)) {
        projectPaths.add(projectPath);
        governedProjectRoots.add(projectPath);
      }
    }

    const importedProjects = await readImportedProjectsRegistry(workspacePath);
    for (const importedProject of importedProjects) {
      const projectPath = resolveWorkspaceProjectFilesystemPath(
        workspacePath,
        importedProject.relativePath || importedProject.name,
        importedProject.path ? { absolutePath: importedProject.path } : {}
      );
      if (await hasDoctorProjectSurface(projectPath)) {
        const resolvedProjectPath = path.resolve(projectPath);
        projectPaths.add(resolvedProjectPath);
        governedProjectRoots.add(resolvedProjectPath);
      }
    }

    const discoveredProjects = await discoverWorkspaceProjects(workspacePath, {
      skipDirs: ignoredDirs,
      // Composite repositories can contain independently governed nested
      // runtimes. Doctor must not stop at the first manifest-bearing parent.
      descendIntoMatchedProjects: true,
      isProjectDir: async (dirPath, rootPath) => {
        if (path.resolve(dirPath) === path.resolve(rootPath)) {
          return hasRapidkitProjectMarkers(dirPath);
        }
        return hasDoctorProjectSurface(dirPath);
      },
    });
    discoveredProjects.forEach((projectPath) => {
      const resolvedProjectPath = path.resolve(projectPath);
      const nestedInsideGovernedProject = [...governedProjectRoots].some(
        (governedRoot) =>
          resolvedProjectPath !== governedRoot &&
          resolvedProjectPath.startsWith(`${governedRoot}${path.sep}`)
      );
      // The workspace registry/contract owns project boundaries. Nested
      // manifests inside a governed project (for example src/*.csproj and
      // tests/*.csproj) are runtime surfaces, not additional workspace
      // projects, unless they are explicitly registered themselves.
      if (!nestedInsideGovernedProject || governedProjectRoots.has(resolvedProjectPath)) {
        projectPaths.add(resolvedProjectPath);
      }
    });

    if (projectPaths.size === 0) {
      const fallbackProjects = await findRapidkitProjectsDeep(workspacePath, 3, ignoredDirs);
      fallbackProjects.forEach((projectPath) => projectPaths.add(projectPath));
    }

    if (
      projectPaths.size === 0 &&
      !(await isWorkspaceShellDirectory(workspacePath)) &&
      (await hasDoctorProjectSurface(workspacePath))
    ) {
      projectPaths.add(workspacePath);
    }

    return Array.from(projectPaths).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

async function buildWorkspaceProjectSignature(
  workspacePath: string,
  projectPaths: string[],
  hostGo: HealthCheckResult
): Promise<string> {
  const workspacePaths = [
    path.join(workspacePath, '.workspai-workspace'),
    path.join(workspacePath, '.workspai', 'workspace.json'),
    path.join(workspacePath, '.workspai', 'imported-projects.json'),
    path.join(workspacePath, '.workspai', 'policies.yml'),
    path.join(workspacePath, '.workspai', 'toolchain.lock'),
    path.join(workspacePath, '.workspai', 'cache-config.yml'),
    path.join(workspacePath, '.rapidkit-workspace'),
    path.join(workspacePath, '.rapidkit', 'workspace.json'),
    path.join(workspacePath, '.rapidkit', 'imported-projects.json'),
    path.join(workspacePath, '.rapidkit', 'policies.yml'),
    path.join(workspacePath, '.rapidkit', 'toolchain.lock'),
    path.join(workspacePath, '.rapidkit', 'cache-config.yml'),
  ];

  const projectKeyPaths = [
    // The bounded recursive fingerprint closes cache holes for runtime-specific
    // manifests and source layouts without traversing dependency/build trees.
    '.',
    '.workspai/project.json',
    '.workspai/context.json',
    '.workspai/file-hashes.json',
    '.rapidkit/project.json',
    '.rapidkit/context.json',
    '.rapidkit/file-hashes.json',
    'package.json',
    'pyproject.toml',
    'composer.json',
    'Gemfile',
    'Gemfile.lock',
    'go.mod',
    'go.sum',
    'pom.xml',
    'requirements.txt',
    'Dockerfile',
    'Makefile',
    '.env',
    '.env.example',
    'src',
    'modules',
    'tests',
    'test',
    '.venv',
    'node_modules',
  ];

  const workspaceSignature = await Promise.all(workspacePaths.map(statSignature));
  const projectSignatures = await Promise.all(
    projectPaths.map(async (projectPath) => {
      const details = await Promise.all(
        projectKeyPaths.map((relativePath) => statSignature(path.join(projectPath, relativePath)))
      );
      return `${projectPath}::${details.join('|')}`;
    })
  );

  return [
    DOCTOR_PROJECT_SCAN_SCHEMA,
    DOCTOR_PROJECT_SCAN_POLICY_VERSION,
    JSON.stringify([hostGo.status, hostGo.message, process.env.GOTOOLCHAIN]),
    ...workspaceSignature,
    ...projectSignatures,
  ].join('||');
}

async function loadWorkspaceProjectCache(
  cachePath: string,
  signature: string
): Promise<DoctorWorkspaceCacheEntry | null> {
  try {
    if (!(await fsExtra.pathExists(cachePath))) return null;
    const cachedPayload: unknown = await fsExtra.readJSON(cachePath);
    assertJsonSchemaContract(
      cachedPayload,
      'contracts/doctor-workspace-cache.v2.json',
      `Doctor workspace cache ${cachePath}`
    );
    const cached = cachedPayload as DoctorWorkspaceCacheEntry;
    if (!cached || cached.signature !== signature || !Array.isArray(cached.projects)) {
      return null;
    }
    if (
      typeof (cached as { schemaVersion?: unknown }).schemaVersion === 'string' &&
      cached.schemaVersion !== DOCTOR_WORKSPACE_CACHE_SCHEMA
    ) {
      return null;
    }
    const generatedAt = Date.parse(cached.generatedAt);
    const configuredMaxAge = Number(process.env.WORKSPAI_DOCTOR_CACHE_MAX_AGE_SECONDS);
    const maxAgeSeconds =
      Number.isFinite(configuredMaxAge) && configuredMaxAge >= 0 ? configuredMaxAge : 5 * 60;
    if (!Number.isFinite(generatedAt) || Date.now() - generatedAt > maxAgeSeconds * 1000) {
      return null;
    }
    return cached;
  } catch {
    return null;
  }
}

async function saveWorkspaceProjectCache(
  workspacePath: string,
  entry: DoctorWorkspaceCacheEntry
): Promise<void> {
  try {
    assertJsonSchemaContract(
      entry,
      'contracts/doctor-workspace-cache.v2.json',
      `Doctor workspace cache ${workspacePath}`
    );
    await writeWorkspaceArtifactJson(
      workspacePath,
      WORKSPACE_SUPPLEMENTAL_ARTIFACTS.doctorWorkspaceCache,
      entry
    );
  } catch {
    // Non-fatal cache write failure.
  }
}

async function mapDoctorProjectsWithConcurrency<T>(
  projectPaths: string[],
  operation: (projectPath: string) => Promise<T>
): Promise<T[]> {
  const requested = Number.parseInt(process.env.RAPIDKIT_DOCTOR_SCAN_CONCURRENCY ?? '4', 10);
  const concurrency = Number.isFinite(requested) ? Math.min(32, Math.max(1, requested)) : 4;
  const results = new Array<T>(projectPaths.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, projectPaths.length) }, async () => {
    while (cursor < projectPaths.length) {
      const index = cursor;
      cursor += 1;
      const projectPath = projectPaths[index];
      if (projectPath === undefined) break;
      results[index] = await operation(projectPath);
    }
  });
  await Promise.all(workers);
  return results;
}

async function writeDoctorEvidence(
  workspacePath: string,
  health: WorkspaceHealth,
  cachePath: string | null
): Promise<string | undefined> {
  const evidencePath = path.join(workspacePath, DOCTOR_WORKSPACE_REPORT_PATH);
  try {
    const blockers: string[] = [];
    for (const project of health.projects) {
      if (project.diagnosis) {
        for (const finding of project.diagnosis.findings) {
          if (finding.status === 'blocking' && finding.symptom.trim()) {
            blockers.push(`${project.name}: ${finding.symptom.trim()}`);
          }
        }
      } else {
        for (const issue of project.issues ?? []) {
          if (typeof issue === 'string' && issue.trim()) {
            blockers.push(`${project.name}: ${issue.trim()}`);
          }
        }
        for (const probe of project.probes ?? []) {
          if (probe.status === 'fail' && probe.reason.trim()) {
            blockers.push(`${project.name}: ${probe.reason.trim()}`);
          }
        }
      }
    }
    for (const [label, check] of [
      ['python', health.python],
      ['rapidkitCore', health.rapidkitCore],
    ] as const) {
      if (check?.status === 'error') {
        const message = typeof check.message === 'string' ? check.message : `${label} check failed`;
        blockers.push(`${label}: ${message}`);
      }
    }
    const projectSummaries = health.projects.map(buildDoctorProbeSummary);
    const blockingFindings = projectSummaries.reduce(
      (sum, summary) => sum + summary.blockingFindings,
      0
    );
    const advisoryFindings = projectSummaries.reduce(
      (sum, summary) => sum + summary.advisoryFindings,
      0
    );
    const counts = buildDoctorCountSummary(health.projects, [
      health.python,
      health.poetry,
      health.pipx,
      health.go,
      health.rapidkitCore,
      health.cliResolution,
    ]);
    const payload = withGovernanceRunMetadata(
      {
        schemaVersion: DOCTOR_WORKSPACE_EVIDENCE_SCHEMA,
        evidenceType: 'workspace',
        contract: getDoctorContractMetadata(),
        policyProfile: health.policyProfile,
        workspacePath,
        workspaceName: health.workspaceName,
        projectScanCached: health.projectScanCached ?? false,
        projectScanSignature: health.projectScanSignature,
        cachePath,
        healthScore: health.healthScore,
        evidenceFreshness: health.evidenceFreshness,
        system: {
          python: health.python,
          poetry: health.poetry,
          pipx: health.pipx,
          go: health.go,
          rapidkitCore: health.rapidkitCore,
          cliResolution: health.cliResolution,
          versions: {
            core: health.coreVersion,
            npm: health.npmVersion,
          },
        },
        projects: health.projects,
        summary: {
          counts,
          totalProjects: health.projects.length,
          totalIssues: health.projects.reduce((sum, p) => sum + p.issues.length, 0),
          verdict: health.healthScore?.verdict ?? 'passed',
          blockingFindings,
          advisoryFindings,
          projectAdvisoryWarningProjects: projectSummaries.filter(
            (summary) => summary.advisoryFindings > 0
          ).length,
          projectAdvisoryWarnings: advisoryFindings,
          hasSystemErrors: [health.python, health.rapidkitCore].some((c) => c.status === 'error'),
          scopeProvenance: health.scopeProvenance,
        },
        driftDelta: health.driftDelta,
        scoreBreakdown: health.scoreBreakdown ?? [],
      },
      {
        commandId: 'checkWorkspaceHealth',
        exitCode: computeDoctorGateExitCode(health.healthScore, {
          profile: health.policyProfile?.name,
        }),
        generatedAt: new Date().toISOString(),
        blockers: blockers.slice(0, 12),
        runId: resolveGovernanceRunId(),
      }
    );
    assertDoctorEvidenceSemanticInvariants(payload);
    await writeWorkspaceArtifactJson(workspacePath, DOCTOR_WORKSPACE_REPORT_PATH, payload);
    return evidencePath;
  } catch (error) {
    // Doctor evidence is a governed source of truth, not best-effort logging.
    // A semantic, schema, or filesystem failure must be visible to the caller
    // rather than silently continuing without the artifact consumers require.
    throw error;
  }
}

async function collectSystemChecks(workspacePath: string = process.cwd()): Promise<{
  python: HealthCheckResult;
  poetry: HealthCheckResult;
  pipx: HealthCheckResult;
  go: HealthCheckResult;
  rapidkitCore: HealthCheckResult;
  cliResolution: CliResolutionDiagnostic;
}> {
  const [python, poetry, pipx, go, rapidkitCore, cliResolution] = await Promise.all([
    checkPython(),
    checkPoetry(),
    checkPipx(),
    checkGo(),
    checkRapidKitCore(workspacePath),
    checkCliResolution(),
  ]);

  return { python, poetry, pipx, go, rapidkitCore, cliResolution };
}

async function checkPython(): Promise<HealthCheckResult> {
  const pythonCommands = getPythonCommandCandidates();
  let unsupportedVersion: { version: string; command: string } | undefined;

  for (const cmd of pythonCommands) {
    try {
      const args = cmd === 'py' ? ['-3', '--version'] : ['--version'];
      const { stdout, stderr } = await execa(cmd, args, { timeout: 3000, reject: false });
      const output = `${stdout ?? ''}\n${stderr ?? ''}`;
      const match = output.match(/Python\s+(\d+\.\d+(?:\.\d+)?)/i);
      if (match) {
        const version = match[1];
        const [major, minor] = version.split('.').map(Number);

        if (major < 3 || (major === 3 && minor < 10)) {
          unsupportedVersion ??= { version, command: [cmd, ...args.slice(0, -1)].join(' ') };
          continue;
        }

        return {
          status: 'ok',
          message: `Python ${version}`,
          details: `Using ${[cmd, ...args.slice(0, -1)].join(' ')}`,
        };
      }
    } catch {
      continue;
    }
  }

  if (unsupportedVersion) {
    return {
      status: 'warn',
      message: `Python ${unsupportedVersion.version} (requires 3.10+)`,
      details: `${unsupportedVersion.command} found but version is below minimum requirement`,
    };
  }

  return {
    status: 'error',
    message: 'Python not found',
    details: "Install Python 3.10+ and ensure it's in PATH",
  };
}

async function checkPoetry(): Promise<HealthCheckResult> {
  try {
    const { stdout } = await execa('poetry', ['--version'], { timeout: 3000 });
    const match = stdout.match(/Poetry .*version ([\d.]+)/);
    if (match) {
      return {
        status: 'ok',
        message: `Poetry ${match[1]}`,
        details: 'Available for dependency management',
      };
    }
    return { status: 'warn', message: 'Poetry version unknown' };
  } catch {
    const candidates = getPythonCommandCandidates().map((cmd) => ({
      cmd,
      args: cmd === 'py' ? ['-3', '-m', 'poetry', '--version'] : ['-m', 'poetry', '--version'],
    }));

    for (const candidate of candidates) {
      try {
        const { stdout } = await execa(candidate.cmd, candidate.args, {
          timeout: 3000,
          shell: shouldUseShellExecution(),
        });
        const match = stdout.match(/Poetry .*version ([\d.]+)/) || stdout.match(/([\d.]+)/);
        return {
          status: 'ok',
          message: match?.[1] ? `Poetry ${match[1]}` : 'Poetry detected',
          details: `Available via ${candidate.cmd} ${candidate.args.join(' ')}`,
        };
      } catch {
        continue;
      }
    }

    for (const poetryPath of getPoetryPathCandidates()) {
      try {
        if (!(await fsExtra.pathExists(poetryPath))) {
          continue;
        }
        const { stdout } = await execa(poetryPath, ['--version'], {
          timeout: 3000,
          shell: shouldUseShellExecution(),
        });
        const match = stdout.match(/Poetry .*version ([\d.]+)/) || stdout.match(/([\d.]+)/);
        return {
          status: 'ok',
          message: match?.[1] ? `Poetry ${match[1]}` : 'Poetry detected',
          details: `Available at ${poetryPath}`,
        };
      } catch {
        continue;
      }
    }

    return {
      status: 'warn',
      message: 'Poetry not installed',
      details: 'Optional: Install for better dependency management',
    };
  }
}

async function checkPipx(): Promise<HealthCheckResult> {
  try {
    const { stdout } = await execa('pipx', ['--version'], { timeout: 3000 });
    const version = stdout.trim();
    return {
      status: 'ok',
      message: `pipx ${version}`,
      details: 'Available for global tool installation',
    };
  } catch {
    const pythonCandidates = getPythonCommandCandidates();
    for (const cmd of pythonCandidates) {
      try {
        const args = cmd === 'py' ? ['-3', '-m', 'pipx', '--version'] : ['-m', 'pipx', '--version'];
        const { stdout } = await execa(cmd, args, {
          timeout: 3000,
          shell: shouldUseShellExecution(),
        });
        const version = stdout.trim();
        return {
          status: 'ok',
          message: `pipx ${version}`,
          details: `Available via ${cmd} ${args.join(' ')}`,
        };
      } catch {
        continue;
      }
    }

    return {
      status: 'warn',
      message: 'pipx not installed',
      details: 'Optional: Install for isolated Python tools',
    };
  }
}

const goVersionPattern = /^(\d+)\.(\d+)(?:\.(\d+)|(beta|rc)(\d+))?$/u;

function goVersionParts(version: string): number[] | undefined {
  const match = goVersionPattern.exec(version);
  if (!match) return undefined;
  const [, major, minor, patch, prerelease, sequence] = match;
  const stage =
    patch !== undefined || (!prerelease && major === '1' && Number(minor) < 21)
      ? 3
      : prerelease === 'rc'
        ? 2
        : prerelease === 'beta'
          ? 1
          : 0;
  return [Number(major), Number(minor), stage, Number(patch ?? sequence ?? 0)];
}

function isOlderGoVersion(installed: string, required: string): boolean {
  const current = goVersionParts(installed);
  const minimum = goVersionParts(required);
  if (!current || !minimum) return false;
  const index = current.findIndex((part, position) => part !== minimum[position]);
  return index >= 0 && current[index] < minimum[index];
}

async function probeLocalGo(
  cwd?: string
): Promise<{ status: 'available'; version?: string } | { status: 'missing' | 'unverified' }> {
  try {
    const { stdout } = await execa('go', ['version'], {
      cwd,
      env: { GOTOOLCHAIN: 'local', GOWORK: 'off' },
      timeout: 3000,
    });
    const version = /^go version go([^\s-]+)/u.exec(stdout)?.[1];
    return version && goVersionParts(version)
      ? { status: 'available', version }
      : { status: 'available' };
  } catch (error) {
    return {
      status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unverified',
    };
  }
}

async function checkGo(): Promise<HealthCheckResult> {
  const go = await probeLocalGo();
  if (go.status === 'available') {
    return {
      status: 'ok',
      message: go.version ? `Go ${go.version}` : 'Go (version unknown)',
      details: 'Local Go toolchain found in PATH',
    };
  }
  return {
    status: 'warn',
    message: go.status === 'missing' ? 'Go not installed' : 'Go version probe did not complete',
  };
}

async function appendGoToolchainProbe(projectPath: string, health: ProjectHealth): Promise<void> {
  const go = await probeLocalGo(projectPath);
  const probe = {
    id: 'adapter-go-toolchain',
    label: 'Local Go toolchain',
    scope: 'project-scoped',
    issueClass: 'runtime',
  } as const;
  if (go.status === 'missing') {
    pushProjectProbe(health, {
      ...probe,
      status: 'fail',
      severity: 'error',
      reason: 'Go is missing from PATH.',
      recommendation: 'Install a Go toolchain that meets the project minimum in go.mod.',
    });
    return;
  }
  const version = go.status === 'available' ? go.version : undefined;
  const contents = await fsExtra
    .readFile(path.join(projectPath, 'go.mod'), 'utf8')
    .catch(() => null);
  const minimum = contents && /^[\t ]*go[\t ]+(\S+)/mu.exec(contents)?.[1];
  if (!version || contents === null || (minimum && !goVersionParts(minimum))) {
    pushProjectProbe(health, {
      ...probe,
      status: 'warn',
      severity: 'warn',
      applicability: 'unknown',
      reason: 'Could not verify the local Go version against go.mod.',
      recommendation: 'Check the project go.mod and run GOTOOLCHAIN=local go version in a shell.',
    });
    return;
  }
  if (minimum && isOlderGoVersion(version, minimum)) {
    const localOnly = process.env.GOTOOLCHAIN === 'local';
    pushProjectProbe(health, {
      ...probe,
      status: localOnly ? 'fail' : 'warn',
      severity: localOnly ? 'error' : 'warn',
      reason: `Local Go ${version} is below go.mod minimum ${minimum}.${
        localOnly ? '' : ' Automatic toolchain selection was not evaluated.'
      }`,
      recommendation: `Use Go ${minimum} or newer in the project environment before running checks.`,
    });
    return;
  }
  pushProjectProbe(health, {
    ...probe,
    status: 'pass',
    severity: 'info',
    reason: minimum
      ? `Local Go ${version} meets go.mod minimum ${minimum}.`
      : `Local Go ${version} detected; go.mod does not declare a minimum.`,
  });
}

async function checkRapidKitCore(
  workspacePath: string = process.cwd()
): Promise<HealthCheckResult> {
  const homeDir = process.env.HOME || process.env.USERPROFILE || '';
  const foundPaths: { location: string; path: string; version: string }[] = [];
  const unusablePaths: { location: string; path: string; version?: string; reason: string }[] = [];

  const candidates = getRapidkitBinaryCandidates(homeDir, workspacePath);

  // Check all paths
  for (const { location, path: rapidkitPath } of candidates) {
    try {
      if (await fsExtra.pathExists(rapidkitPath)) {
        const { stdout, exitCode } = await execa(rapidkitPath, ['--version'], {
          timeout: 3000,
          reject: false,
        });

        if (
          exitCode === 0 &&
          (stdout.includes('RapidKit Version') || stdout.includes('RapidKit'))
        ) {
          const versionMatch = stdout.match(/v?([\d.]+(?:rc\d+)?(?:a\d+)?(?:b\d+)?)/);
          if (versionMatch) {
            const readiness = await execa(rapidkitPath, ['list', '--json'], {
              timeout: 5000,
              reject: false,
            });
            if (readiness.exitCode === 0) {
              foundPaths.push({ location, path: rapidkitPath, version: versionMatch[1] });
            } else {
              unusablePaths.push({
                location,
                path: rapidkitPath,
                version: versionMatch[1],
                reason: summarizeCoreProbeFailure(readiness.stderr || readiness.stdout),
              });
            }
          }
        }
      }
    } catch (error) {
      if (await fsExtra.pathExists(rapidkitPath)) {
        unusablePaths.push({
          location,
          path: rapidkitPath,
          reason: summarizeCoreProbeFailure(error instanceof Error ? error.message : String(error)),
        });
      }
      continue;
    }
  }

  // If found installations, return them
  if (foundPaths.length > 0) {
    const installedPackagePaths = foundPaths.filter((f) => f.location !== 'Workspace (launcher)');

    if (installedPackagePaths.length > 0) {
      const sortedInstalledPaths = sortRapidkitInstalledPaths(installedPackagePaths);
      const primaryVersion = sortedInstalledPaths[0].version;
      const hasWorkspaceVenvInstall = sortedInstalledPaths.some(
        (entry) => entry.location === 'Workspace (.venv)'
      );
      const hasGlobalInstall = sortedInstalledPaths.some((entry) =>
        entry.location.startsWith('Global (')
      );

      const workspaceVenvAdvisory =
        !hasWorkspaceVenvInstall && hasGlobalInstall
          ? 'Workspace (.venv): not installed (optional). For RapidKit Core module-enabled projects, run npx workspai workspace run init inside this workspace to install the local Python engine.'
          : undefined;

      return {
        status: 'ok',
        message: `RapidKit Core ${primaryVersion}`,
        details: workspaceVenvAdvisory,
        paths: sortedInstalledPaths.map((f) => ({
          location: f.location,
          path: f.path,
          version: f.version,
        })),
      };
    }

    const launcherVersion = foundPaths[0].version;
    return {
      status: 'ok',
      message: `RapidKit Core ${launcherVersion}`,
      details: 'Detected via workspace launcher',
    };
  }

  // Try checking via PATH
  try {
    const { stdout, exitCode } = await execa('rapidkit', ['--version'], {
      timeout: 3000,
      reject: false,
    });

    if (exitCode === 0 && (stdout.includes('RapidKit Version') || stdout.includes('RapidKit'))) {
      const versionMatch = stdout.match(/v?([\d.]+(?:rc\d+)?(?:a\d+)?(?:b\d+)?)/);
      if (versionMatch) {
        const readiness = await execa('rapidkit', ['list', '--json'], {
          timeout: 5000,
          reject: false,
        });
        if (readiness.exitCode === 0) {
          return {
            status: 'ok',
            message: `RapidKit Core ${versionMatch[1]}`,
            details: 'Available via PATH',
          };
        }
        unusablePaths.push({
          location: 'PATH',
          path: 'rapidkit',
          version: versionMatch[1],
          reason: summarizeCoreProbeFailure(readiness.stderr || readiness.stdout),
        });
      }
    }
  } catch {
    // Not in PATH
  }

  // Try Poetry environment
  try {
    const { stdout, exitCode } = await execa('poetry', ['run', 'rapidkit', '--version'], {
      timeout: 3000,
      reject: false,
    });

    if (exitCode === 0 && (stdout.includes('RapidKit Version') || stdout.includes('RapidKit'))) {
      const versionMatch = stdout.match(/v?([\d.]+(?:rc\d+)?(?:a\d+)?(?:b\d+)?)/);
      if (versionMatch) {
        const readiness = await execa('poetry', ['run', 'rapidkit', 'list', '--json'], {
          timeout: 5000,
          reject: false,
        });
        if (readiness.exitCode === 0) {
          return {
            status: 'ok',
            message: `RapidKit Core ${versionMatch[1]}`,
            details: 'Available via Poetry',
          };
        }
        unusablePaths.push({
          location: 'Poetry',
          path: 'poetry run rapidkit',
          version: versionMatch[1],
          reason: summarizeCoreProbeFailure(readiness.stderr || readiness.stdout),
        });
      }
    }
  } catch {
    // Poetry not available
  }

  // Try Python module import (last resort)
  const pythonCommands = getPythonCommandCandidates();
  for (const cmd of pythonCommands) {
    try {
      const args =
        cmd === 'py'
          ? ['-3', '-c', 'import rapidkit_core; print(rapidkit_core.__version__)']
          : ['-c', 'import rapidkit_core; print(rapidkit_core.__version__)'];
      const { stdout, exitCode } = await execa(cmd, args, { timeout: 3000, reject: false });

      if (
        exitCode === 0 &&
        stdout &&
        !stdout.includes('Traceback') &&
        !stdout.includes('ModuleNotFoundError')
      ) {
        const version = stdout.trim();
        if (version) {
          const moduleArgs =
            cmd === 'py'
              ? ['-3', '-m', 'rapidkit', 'list', '--json']
              : ['-m', 'rapidkit', 'list', '--json'];
          const readiness = await execa(cmd, moduleArgs, { timeout: 5000, reject: false });
          if (readiness.exitCode === 0) {
            return {
              status: 'ok',
              message: `RapidKit Core ${version}`,
              details: `Available in ${cmd} environment`,
            };
          }
          unusablePaths.push({
            location: `${cmd} environment`,
            path: `${cmd} -m rapidkit`,
            version,
            reason: summarizeCoreProbeFailure(readiness.stderr || readiness.stdout),
          });
        }
      }
    } catch {
      continue;
    }
  }

  if (unusablePaths.length > 0) {
    const primary = unusablePaths[0];
    return {
      status: 'error',
      message: primary.version
        ? `RapidKit Core ${primary.version} installed but unusable`
        : 'RapidKit Core installed but unusable',
      details: `${primary.reason} Reinstall or repair this Python environment before running Core-backed commands.`,
      paths: unusablePaths.map(({ location, path: corePath, version }) => ({
        location,
        path: corePath,
        ...(version ? { version } : {}),
      })),
    };
  }

  return {
    status: 'error',
    message: 'RapidKit Core not installed',
    details: 'Install with: pipx install rapidkit-core',
  };
}

function summarizeCoreProbeFailure(output: string): string {
  const normalized = output
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return 'A real Core catalog command failed without diagnostics.';
  return normalized.length > 240 ? `${normalized.slice(0, 237)}...` : normalized;
}

async function performCommonChecks(
  projectPath: string,
  health: ProjectHealth,
  packageJsonData?: Record<string, unknown> | null
): Promise<void> {
  // Docker check
  const containerSurface = await detectProjectContainerSurface(projectPath);
  health.hasDocker =
    containerSurface.rootDockerfile ||
    containerSurface.nestedDockerfile ||
    containerSurface.compose;

  // Tests check
  const testsPath = path.join(projectPath, 'tests');
  const testPath = path.join(projectPath, 'test');
  const srcTestPath = path.join(projectPath, 'src', 'test');
  const hasTestDir =
    (await fsExtra.pathExists(testsPath)) ||
    (await fsExtra.pathExists(testPath)) ||
    (await fsExtra.pathExists(srcTestPath));

  // Go: tests are *_test.go files anywhere in the project tree
  let hasGoTests = false;
  if (health.framework === 'Go/Fiber' || health.framework === 'Go/Gin') {
    try {
      const queue: Array<{ dir: string; depth: number }> = [{ dir: projectPath, depth: 0 }];
      const maxDepth = 4;
      const ignoredDirs = new Set(['.git', '.venv', 'node_modules', 'dist', 'build', 'vendor']);

      while (queue.length > 0 && !hasGoTests) {
        const current = queue.shift();
        if (!current) break;

        let entries: string[] = [];
        try {
          entries = await fsExtra.readdir(current.dir);
        } catch {
          continue;
        }

        for (const entry of entries) {
          const fullPath = path.join(current.dir, entry);
          let stat;
          try {
            stat = await fsExtra.stat(fullPath);
          } catch {
            continue;
          }

          if (stat.isFile() && entry.endsWith('_test.go')) {
            hasGoTests = true;
            break;
          }

          if (
            stat.isDirectory() &&
            current.depth < maxDepth &&
            !ignoredDirs.has(entry) &&
            !entry.startsWith('.')
          ) {
            queue.push({ dir: fullPath, depth: current.depth + 1 });
          }
        }
      }
    } catch {
      /* ignore */
    }
  }

  const portableTestSurface = await detectProjectTestSurface(projectPath);
  health.hasTests = hasTestDir || hasGoTests || portableTestSurface.detected;
  if ((health.runtimeFamily === 'node' || health.runtimeFamily === 'bun') && !health.hasTests) {
    health.hasTests = await detectNodeTestSurface(projectPath, packageJsonData);
  }
  if (health.runtimeFamily === 'python' && !health.hasTests) {
    health.hasTests = await detectPythonTestSurface(projectPath);
  }

  // Code Quality checks
  if (health.runtimeFamily === 'node' || health.runtimeFamily === 'bun') {
    health.hasCodeQuality = await detectNodeEslintConfigured(projectPath, packageJsonData);
  } else if (health.framework === 'Go/Fiber' || health.framework === 'Go/Gin') {
    // golangci-lint config or Makefile with lint target
    const golangciPath = path.join(projectPath, '.golangci.yml');
    const golangciYaml = path.join(projectPath, '.golangci.yaml');
    const makefilePath = path.join(projectPath, 'Makefile');
    const hasMakefileLint =
      (await fsExtra.pathExists(makefilePath)) &&
      (await fsExtra.readFile(makefilePath, 'utf8')).includes('golangci-lint');
    health.hasCodeQuality =
      (await fsExtra.pathExists(golangciPath)) ||
      (await fsExtra.pathExists(golangciYaml)) ||
      hasMakefileLint;
  } else if (health.runtimeFamily === 'python') {
    // Ruff for Python runtimes
    const ruffPath = path.join(projectPath, 'ruff.toml');
    const pyprojectPath = path.join(projectPath, 'pyproject.toml');

    if (await fsExtra.pathExists(pyprojectPath)) {
      try {
        const content = await fsExtra.readFile(pyprojectPath, 'utf8');
        health.hasCodeQuality =
          content.includes('[tool.ruff]') || (await fsExtra.pathExists(ruffPath));
      } catch {
        health.hasCodeQuality = await fsExtra.pathExists(ruffPath);
      }
    }
  } else if (health.framework === 'Spring Boot') {
    const pomXmlPath = path.join(projectPath, 'pom.xml');
    if (await fsExtra.pathExists(pomXmlPath)) {
      try {
        const content = await fsExtra.readFile(pomXmlPath, 'utf8');
        health.hasCodeQuality =
          content.includes('spotless') ||
          content.includes('checkstyle') ||
          content.includes('pmd') ||
          content.includes('maven-enforcer-plugin');
      } catch {
        health.hasCodeQuality = false;
      }
    }
  }

  health.dependencyAudit = await collectDoctorDependencyAudit({
    projectPath,
    runtime: health.runtimeFamily ?? 'unknown',
    fresh: health._freshDependencyAudit === true,
  });
  health.vulnerabilities =
    health.dependencyAudit.status === 'vulnerable'
      ? (health.dependencyAudit.blockingFindingCount ?? health.dependencyAudit.findingCount ?? 0)
      : undefined;
}

function pythonEnvironmentInterpreterCandidates(environmentPath: string): string[] {
  return uniquePaths([
    getVenvPythonPath(environmentPath),
    path.join(environmentPath, 'Scripts', 'python.exe'),
    path.join(environmentPath, 'Scripts', 'python'),
    path.join(environmentPath, 'bin', 'python'),
    path.join(environmentPath, 'bin', 'python3'),
  ]);
}

function parsePipPackageList(output: string): Array<{ name?: string }> | null {
  const start = output.indexOf('[');
  const end = output.lastIndexOf(']');
  if (start < 0 || end < start) return null;
  try {
    const parsed: unknown = JSON.parse(output.slice(start, end + 1));
    return Array.isArray(parsed) ? (parsed as Array<{ name?: string }>) : null;
  } catch {
    return null;
  }
}

function recordDependencyFreeManifest(health: ProjectHealth, manifest: string): void {
  // Keep the compatibility boolean while distinguishing "no install required"
  // from an observed installation in machine-readable evidence.
  health.depsInstalled = true;
  pushProjectProbe(health, {
    id: 'runtime-dependency-materialization',
    label: 'Runtime dependency materialization',
    status: 'pass',
    severity: 'info',
    scope: 'project-scoped',
    applicability: 'not-applicable',
    reason: `The selected ${manifest} declares no packages requiring a local installation.`,
    issueClass: 'dependency',
    operationalImpact: 'none',
  });
}

/** A plain PEP 621 project can run on a working interpreter without pip. */
function declaresNoPythonDependencies(manifest: string, rootEntries: string[]): boolean {
  if (
    !rootEntries.includes('pyproject.toml') ||
    Buffer.byteLength(manifest, 'utf8') > 512 * 1024 ||
    rootEntries.some((name) =>
      /(?:^|[-_.])(?:requirements|constraints|pipfile|pylock|setup\.py|setup\.cfg|environment\.ya?ml)(?:$|[-_.])|\.lock$/iu.test(
        name
      )
    )
  )
    return false;
  try {
    const document = parseToml(manifest);
    // Unknown build tools, groups and workspace owners may declare dependencies
    // outside [project]. Only accept unambiguous standalone manifests.
    if (Object.keys(document).some((key) => key !== 'project')) return false;
    const project = document.project;
    if (!project || typeof project !== 'object' || Array.isArray(project) || !('name' in project)) {
      return false;
    }
    return (
      typeof project.name === 'string' &&
      !!project.name.trim() &&
      typeof project.version === 'string' &&
      !!project.version.trim() &&
      project.dynamic === undefined &&
      project['optional-dependencies'] === undefined &&
      (project.dependencies === undefined ||
        (Array.isArray(project.dependencies) && project.dependencies.length === 0))
    );
  } catch {
    return false;
  }
}

export function pythonPackageListProvesDependencies(
  packages: Array<{ name?: string }> | null,
  frameworkImport: string
): boolean {
  const ignored = new Set(['pip', 'setuptools', 'wheel']);
  const requiredDistribution = frameworkImport.split('.')[0].replaceAll('_', '-').toLowerCase();
  return (
    packages?.some((pkg) => {
      if (typeof pkg.name !== 'string') return false;
      const packageName = pkg.name.replaceAll('_', '-').toLowerCase();
      return requiredDistribution
        ? packageName === requiredDistribution
        : !ignored.has(packageName);
    }) ?? false
  );
}

async function inspectPythonEnvironment(input: {
  environmentPath: string;
  frameworkImport: string;
}): Promise<{
  interpreter?: string;
  coreVersion?: string;
  dependenciesInstalled: boolean;
}> {
  for (const interpreter of pythonEnvironmentInterpreterCandidates(input.environmentPath)) {
    if (!(await fsExtra.pathExists(interpreter))) continue;

    let coreVersion: string | undefined;
    try {
      const result = await execa(
        interpreter,
        ['-c', 'import rapidkit_core; print(rapidkit_core.__version__)'],
        { timeout: 2000, reject: false }
      );
      if (result.exitCode === 0 && result.stdout.trim()) coreVersion = result.stdout.trim();
    } catch {
      // Core is optional in project environments.
    }

    if (input.frameworkImport) {
      try {
        const result = await execa(interpreter, ['-c', `import ${input.frameworkImport}`], {
          timeout: 2000,
          reject: false,
        });
        if (result.exitCode === 0) {
          return { interpreter, coreVersion, dependenciesInstalled: true };
        }
      } catch {
        // Fall through to pip metadata, which is portable across venv layouts.
      }
    }

    try {
      const result = await execa(interpreter, ['-m', 'pip', 'list', '--format=json'], {
        timeout: 5000,
        reject: false,
      });
      const packages = parsePipPackageList(`${result.stdout ?? ''}\n${result.stderr ?? ''}`);
      // A partially-created environment often contains transitive packaging
      // libraries even though the application's framework was never
      // installed. Those packages do not prove dependency materialization.
      // When a framework import is known, require its distribution metadata as
      // the portable fallback after the import probe fails.
      const dependenciesInstalled = pythonPackageListProvesDependencies(
        packages,
        input.frameworkImport
      );
      return { interpreter, coreVersion, dependenciesInstalled };
    } catch {
      return { interpreter, coreVersion, dependenciesInstalled: false };
    }
  }

  return { dependenciesInstalled: false };
}

async function resolvePoetryEnvironmentPath(projectPath: string): Promise<string | undefined> {
  const environmentArgs = ['env', 'info', '--path'];
  const candidates: Array<{ executable: string; args: string[] }> = [
    { executable: 'poetry', args: environmentArgs },
    ...getPythonCommandCandidates().map((executable) => ({
      executable,
      args:
        executable === 'py'
          ? ['-3', '-m', 'poetry', ...environmentArgs]
          : ['-m', 'poetry', ...environmentArgs],
    })),
    ...getPoetryPathCandidates().map((executable) => ({ executable, args: environmentArgs })),
  ];
  const attempted = new Set<string>();

  for (const candidate of candidates) {
    const identity = `${candidate.executable}\u0000${candidate.args.join('\u0000')}`;
    if (attempted.has(identity)) continue;
    attempted.add(identity);
    if (
      path.isAbsolute(candidate.executable) &&
      !(await fsExtra.pathExists(candidate.executable))
    ) {
      continue;
    }
    try {
      const result = await execa(candidate.executable, candidate.args, {
        cwd: projectPath,
        // Poetry may initialize its environment registry on first access. A
        // version-probe timeout is too short and creates a false blocker after
        // a successful install/build transaction.
        timeout: Math.max(getProbeTimeoutMs(), 15_000),
        reject: false,
        shell: shouldUseShellExecution(),
      });
      const environmentPath = result.stdout.trim();
      if (result.exitCode === 0 && environmentPath && (await fsExtra.pathExists(environmentPath))) {
        return environmentPath;
      }
    } catch {
      // Continue through Python-module and well-known user-local fallbacks.
    }
  }

  return undefined;
}

async function resolvePythonProjectEnvironment(
  projectPath: string,
  frameworkImport: string,
  usesPoetry: boolean,
  runtimeRoot?: string
): Promise<{
  environmentPath?: string;
  interpreter?: string;
  coreVersion?: string;
  dependenciesInstalled: boolean;
}> {
  const localEnvironmentPath = path.join(projectPath, '.venv');
  if (await fsExtra.pathExists(localEnvironmentPath)) {
    return {
      environmentPath: localEnvironmentPath,
      ...(await inspectPythonEnvironment({
        environmentPath: localEnvironmentPath,
        frameworkImport,
      })),
    };
  }

  if (runtimeRoot) {
    const runtimeEnvironmentPath = path.join(projectPath, runtimeRoot, '.venv');
    if (await fsExtra.pathExists(runtimeEnvironmentPath)) {
      return {
        environmentPath: runtimeEnvironmentPath,
        ...(await inspectPythonEnvironment({
          environmentPath: runtimeEnvironmentPath,
          frameworkImport,
        })),
      };
    }
  }

  if (usesPoetry) {
    const environmentPath = await resolvePoetryEnvironmentPath(projectPath);
    if (environmentPath) {
      return {
        environmentPath,
        ...(await inspectPythonEnvironment({ environmentPath, frameworkImport })),
      };
    }
  }

  return { dependenciesInstalled: false };
}

function pushProjectProbe(health: ProjectHealth, probe: ProjectProbeResult): void {
  if (!health.probes) {
    health.probes = [];
  }
  const normalizedProbe = normalizeDoctorProbe(probe, new Date().toISOString());
  const effectiveProbe: ProjectProbeResult =
    normalizedProbe.status === 'pass' && normalizedProbe.repairCapability
      ? { ...normalizedProbe, repairCapability: undefined }
      : normalizedProbe;
  health.probes.push(effectiveProbe);

  if (effectiveProbe.repairCapability) {
    if (!health.repairCapabilities) {
      health.repairCapabilities = [];
    }
    health.repairCapabilities.push(effectiveProbe.repairCapability);

    if (
      effectiveProbe.status !== 'pass' &&
      effectiveProbe.repairCapability.status === 'available' &&
      effectiveProbe.repairCapability.canAutoFix &&
      effectiveProbe.repairCapability.command
    ) {
      health.fixCommands = health.fixCommands ?? [];
      if (!health.fixCommands.includes(effectiveProbe.repairCapability.command)) {
        health.fixCommands.push(effectiveProbe.repairCapability.command);
      }
    }
  }
}

async function anyRelativePathExists(rootPath: string, relativePaths: string[]): Promise<boolean> {
  return (
    await Promise.all(
      relativePaths.map((relativePath) => fsExtra.pathExists(path.join(rootPath, relativePath)))
    )
  ).some(Boolean);
}

async function readProjectIntentText(projectPath: string): Promise<string> {
  const candidates = [
    'pyproject.toml',
    'requirements.txt',
    'package.json',
    'go.mod',
    'Cargo.toml',
    'pom.xml',
    'build.gradle',
    'build.gradle.kts',
    'composer.json',
    'Gemfile',
  ];
  const contents: string[] = [];
  for (const candidate of candidates) {
    try {
      const content = await fsExtra.readFile(path.join(projectPath, candidate), 'utf8');
      contents.push(content.slice(0, 256_000));
    } catch {
      // Missing and unreadable manifests are expected across polyglot projects.
    }
  }
  return contents.join('\n');
}

async function detectPythonTestSurface(projectPath: string): Promise<boolean> {
  if (
    await anyRelativePathExists(projectPath, [
      'pytest.ini',
      'tox.ini',
      'noxfile.py',
      'conftest.py',
      'tests',
      'test',
    ])
  ) {
    return true;
  }

  const manifestText = await readProjectIntentText(projectPath);
  return /\[tool\.pytest(?:\.|\])|\bpytest\b|\bunittest\b|\btox\b|\bnox\b/i.test(manifestText);
}

async function findFileByName(
  rootPath: string,
  options: { name?: string; suffix?: string; under?: string[]; ignoreDirs?: string[] }
): Promise<boolean> {
  const ignoreDirs = new Set(options.ignoreDirs ?? ['node_modules', '.git', 'bin', 'obj', 'dist']);
  const roots = options.under && options.under.length > 0 ? options.under : ['.'];
  const queue = roots.map((relativeRoot) => path.join(rootPath, relativeRoot));

  while (queue.length > 0) {
    const current = queue.shift() as string;
    let entries: Dirent[];
    try {
      entries = await fsExtra.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (
        entry.isFile() &&
        ((options.name && entry.name === options.name) ||
          (options.suffix && entry.name.endsWith(options.suffix)))
      ) {
        return true;
      }
      if (entry.isDirectory() && !ignoreDirs.has(entry.name)) {
        queue.push(path.join(current, entry.name));
      }
    }
  }

  return false;
}

async function appendRuntimeAdapterProbes(
  projectPath: string,
  health: ProjectHealth
): Promise<void> {
  const runtime = health.runtimeFamily || 'unknown';
  const supportsRuntimeAdapterProbe =
    health.projectKind === 'backend' ||
    health.projectKind === 'generic' ||
    health.projectKind === 'gateway' ||
    health.projectKind === 'desktop' ||
    health.projectKind === 'extension';
  if (!supportsRuntimeAdapterProbe) {
    return;
  }

  if (runtime === 'node') {
    const lockExists =
      (await fsExtra.pathExists(path.join(projectPath, 'package-lock.json'))) ||
      (await fsExtra.pathExists(path.join(projectPath, 'pnpm-lock.yaml'))) ||
      (await fsExtra.pathExists(path.join(projectPath, 'yarn.lock')));
    pushProjectProbe(health, {
      id: 'adapter-node-lockfile-integrity',
      label: 'Node adapter lockfile integrity',
      status: lockExists ? 'pass' : 'warn',
      severity: 'warn',
      scope: 'project-scoped',
      reason: lockExists
        ? 'Node lockfile detected for deterministic dependency restore.'
        : 'No Node lockfile detected (package-lock/yarn.lock/pnpm-lock.yaml).',
      recommendation: lockExists
        ? undefined
        : 'Commit a lockfile for deterministic installs and CI parity.',
    });

    const bootEntryMarkers =
      health.projectKind === 'extension'
        ? ['src/extension.ts', 'src/extension.js', 'extension.ts', 'extension.js']
        : health.projectKind === 'desktop'
          ? ['src/main.ts', 'src/main.js', 'src/index.ts', 'src/index.js', 'src-tauri/src/main.rs']
          : [
              'src/main.ts',
              'src/main.js',
              'src/server.ts',
              'src/server.js',
              'server.ts',
              'server.js',
              'index.ts',
              'index.js',
            ];
    const bootEntryExists = await anyRelativePathExists(projectPath, bootEntryMarkers);
    pushProjectProbe(health, {
      id: 'adapter-node-boot-entrypoint',
      label:
        health.projectKind === 'extension'
          ? 'Extension activation entrypoint'
          : health.projectKind === 'desktop'
            ? 'Desktop application entrypoint'
            : 'Node adapter boot entrypoint',
      status: bootEntryExists ? 'pass' : 'warn',
      severity: 'warn',
      scope: 'project-scoped',
      reason: bootEntryExists
        ? `${health.projectKind === 'extension' ? 'Extension' : health.projectKind === 'desktop' ? 'Desktop application' : 'Service'} entrypoint markers detected.`
        : `No canonical ${health.projectKind === 'extension' ? 'extension activation' : health.projectKind === 'desktop' ? 'desktop application' : 'Node boot'} entrypoint markers detected.`,
      recommendation: bootEntryExists
        ? undefined
        : health.projectKind === 'extension'
          ? 'Expose the extension activation module declared by package.json.'
          : health.projectKind === 'desktop'
            ? 'Expose and document the desktop main-process or Tauri entrypoint.'
            : 'Define and document service bootstrap entrypoint (main/server).',
    });
    return;
  }

  if (runtime === 'python') {
    const lockExists =
      (await fsExtra.pathExists(path.join(projectPath, 'poetry.lock'))) ||
      (await fsExtra.pathExists(path.join(projectPath, 'requirements.txt'))) ||
      (await fsExtra.pathExists(path.join(projectPath, 'uv.lock')));
    pushProjectProbe(health, {
      id: 'adapter-python-lockfile-integrity',
      label: 'Python adapter dependency integrity',
      status: lockExists ? 'pass' : 'warn',
      severity: 'warn',
      scope: 'project-scoped',
      reason: lockExists
        ? 'Python dependency contract file detected.'
        : 'No Python dependency contract file detected (poetry.lock/requirements/uv.lock).',
      recommendation: lockExists
        ? undefined
        : 'Pin dependency contract for deterministic setup and reproducible CI.',
    });

    const pythonBootEntrypointMarkers = [
      'src/main.py',
      'src/app/main.py',
      'app/main.py',
      'main.py',
      'manage.py',
      'asgi.py',
      'wsgi.py',
    ];
    const pyprojectText = await fsExtra
      .readFile(path.join(projectPath, 'pyproject.toml'), 'utf8')
      .catch(() => '');
    const manifestEntrypointExists = /\[(?:project\.scripts|tool\.poetry\.scripts)\]/i.test(
      pyprojectText
    );
    const bootEntryExists =
      manifestEntrypointExists ||
      (await anyRelativePathExists(projectPath, pythonBootEntrypointMarkers));
    pushProjectProbe(health, {
      id: 'adapter-python-boot-entrypoint',
      label: 'Python adapter boot entrypoint',
      status: bootEntryExists ? 'pass' : 'warn',
      severity: 'warn',
      scope: 'project-scoped',
      reason: bootEntryExists
        ? 'Python application or command entrypoint markers detected.'
        : 'No Python application or command entrypoint markers detected.',
      recommendation: bootEntryExists
        ? undefined
        : 'Expose an explicit app/main module or package script for deterministic launch probes.',
    });
    return;
  }

  if (runtime === 'java') {
    const buildWrapperExists =
      (await fsExtra.pathExists(path.join(projectPath, 'mvnw'))) ||
      (await fsExtra.pathExists(path.join(projectPath, 'gradlew')));
    pushProjectProbe(health, {
      id: 'adapter-java-build-wrapper',
      label: 'Java adapter build wrapper',
      status: buildWrapperExists ? 'pass' : 'warn',
      severity: 'warn',
      scope: 'project-scoped',
      reason: buildWrapperExists
        ? 'Build wrapper detected (mvnw/gradlew).'
        : 'No Java build wrapper detected.',
      recommendation: buildWrapperExists
        ? undefined
        : 'Commit mvnw or gradlew for reproducible enterprise pipelines.',
    });

    const bootEntryExists =
      (await anyRelativePathExists(projectPath, [
        'src/main/java/Application.java',
        'src/main/kotlin/Application.kt',
      ])) ||
      (await findFileByName(projectPath, {
        suffix: 'Application.java',
        under: ['src/main/java'],
      })) ||
      (await findFileByName(projectPath, {
        suffix: 'Application.kt',
        under: ['src/main/kotlin'],
      }));
    pushProjectProbe(health, {
      id: 'adapter-java-boot-entrypoint',
      label: 'Java adapter boot entrypoint',
      status: bootEntryExists ? 'pass' : 'warn',
      severity: 'warn',
      scope: 'project-scoped',
      reason: bootEntryExists
        ? 'Java application entrypoint markers detected.'
        : 'No Java application entrypoint markers detected.',
      recommendation: bootEntryExists
        ? undefined
        : 'Expose a Spring Boot Application class under src/main/java or src/main/kotlin.',
    });
    return;
  }

  if (runtime === 'go') {
    const goSumExists = await fsExtra.pathExists(path.join(projectPath, 'go.sum'));
    pushProjectProbe(health, {
      id: 'adapter-go-module-integrity',
      label: 'Go adapter module integrity',
      status: goSumExists ? 'pass' : 'warn',
      severity: 'warn',
      scope: 'project-scoped',
      reason: goSumExists
        ? 'go.sum detected for deterministic module verification.'
        : 'go.sum missing; module integrity baseline is incomplete.',
      recommendation: goSumExists
        ? undefined
        : 'Generate and commit go.sum in the repository baseline.',
    });
    const bootEntryExists = await anyRelativePathExists(projectPath, [
      'cmd/server/main.go',
      'cmd/api/main.go',
      'main.go',
    ]);
    pushProjectProbe(health, {
      id: 'adapter-go-boot-entrypoint',
      label: 'Go adapter boot entrypoint',
      status: bootEntryExists ? 'pass' : 'warn',
      severity: 'warn',
      scope: 'project-scoped',
      reason: bootEntryExists
        ? 'Go application entrypoint markers detected.'
        : 'No Go application entrypoint markers detected.',
      recommendation: bootEntryExists
        ? undefined
        : 'Expose a Go main package entrypoint such as cmd/server/main.go.',
    });
    return;
  }

  if (runtime === 'dotnet') {
    const bootEntryExists =
      (await anyRelativePathExists(projectPath, ['Program.cs', 'src/Program.cs'])) ||
      (await findFileByName(projectPath, { name: 'Program.cs' }));
    pushProjectProbe(health, {
      id: 'adapter-dotnet-boot-entrypoint',
      label: '.NET adapter boot entrypoint',
      status: bootEntryExists ? 'pass' : 'warn',
      severity: 'warn',
      scope: 'project-scoped',
      reason: bootEntryExists
        ? '.NET application entrypoint markers detected.'
        : 'No .NET application entrypoint markers detected.',
      recommendation: bootEntryExists
        ? undefined
        : 'Expose Program.cs at the project root or under src for deterministic boot probes.',
    });
    return;
  }

  const portableAdapters: Partial<
    Record<
      ProjectRuntimeFamily,
      {
        dependencyMarkers: string[];
        entrypointMarkers: string[];
        dependencyLabel: string;
        entrypointLabel: string;
      }
    >
  > = {
    rust: {
      dependencyMarkers: ['Cargo.lock'],
      entrypointMarkers: ['src/main.rs', 'src/lib.rs'],
      dependencyLabel: 'Rust lockfile integrity',
      entrypointLabel: 'Rust crate entrypoint',
    },
    php: {
      dependencyMarkers: ['composer.lock'],
      entrypointMarkers: ['public/index.php', 'artisan', 'index.php'],
      dependencyLabel: 'Composer lockfile integrity',
      entrypointLabel: 'PHP application entrypoint',
    },
    ruby: {
      dependencyMarkers: ['Gemfile.lock'],
      entrypointMarkers: ['config.ru', 'app.rb', 'config/application.rb'],
      dependencyLabel: 'Bundler lockfile integrity',
      entrypointLabel: 'Ruby application entrypoint',
    },
    elixir: {
      dependencyMarkers: ['mix.lock'],
      entrypointMarkers: ['lib/application.ex', 'lib/*/application.ex'],
      dependencyLabel: 'Mix lockfile integrity',
      entrypointLabel: 'Elixir application entrypoint',
    },
    clojure: {
      dependencyMarkers: ['deps.edn', 'project.clj'],
      entrypointMarkers: ['src/core.clj', 'src/main.clj'],
      dependencyLabel: 'Clojure dependency contract',
      entrypointLabel: 'Clojure application entrypoint',
    },
    deno: {
      dependencyMarkers: ['deno.lock', 'deno.json', 'deno.jsonc'],
      entrypointMarkers: ['main.ts', 'mod.ts', 'src/main.ts', 'src/mod.ts'],
      dependencyLabel: 'Deno dependency contract',
      entrypointLabel: 'Deno application entrypoint',
    },
    bun: {
      dependencyMarkers: ['bun.lock', 'bun.lockb'],
      entrypointMarkers: ['src/index.ts', 'src/main.ts', 'index.ts'],
      dependencyLabel: 'Bun lockfile integrity',
      entrypointLabel: 'Bun application entrypoint',
    },
    scala: {
      dependencyMarkers: ['build.sbt', 'project/build.properties'],
      entrypointMarkers: ['src/main/scala/Main.scala', 'src/main/scala/Application.scala'],
      dependencyLabel: 'Scala build contract',
      entrypointLabel: 'Scala application entrypoint',
    },
    kotlin: {
      dependencyMarkers: ['build.gradle.kts', 'gradle.lockfile'],
      entrypointMarkers: ['src/main/kotlin/Application.kt', 'src/main/kotlin/Main.kt'],
      dependencyLabel: 'Kotlin build contract',
      entrypointLabel: 'Kotlin application entrypoint',
    },
    c: {
      dependencyMarkers: ['CMakeLists.txt', 'meson.build', 'Makefile'],
      entrypointMarkers: ['src/main.c', 'main.c'],
      dependencyLabel: 'C build contract',
      entrypointLabel: 'C application entrypoint',
    },
    cpp: {
      dependencyMarkers: ['CMakeLists.txt', 'meson.build', 'Makefile'],
      entrypointMarkers: ['src/main.cpp', 'main.cpp', 'src/main.cc', 'main.cc'],
      dependencyLabel: 'C++ build contract',
      entrypointLabel: 'C++ application entrypoint',
    },
  };
  const adapter = portableAdapters[runtime];
  if (!adapter) return;

  const nativeWorkspaceContract =
    (runtime === 'c' || runtime === 'cpp') && hasNativeWorkspaceTopology(projectPath);
  const dependencyContractExists =
    nativeWorkspaceContract ||
    (await anyRelativePathExists(projectPath, adapter.dependencyMarkers));
  pushProjectProbe(health, {
    id: `adapter-${runtime}-dependency-contract`,
    label: adapter.dependencyLabel,
    status: dependencyContractExists ? 'pass' : 'warn',
    severity: 'warn',
    scope: 'project-scoped',
    reason: dependencyContractExists
      ? nativeWorkspaceContract
        ? `${adapter.dependencyLabel} detected across multiple native workspace components.`
        : `${adapter.dependencyLabel} detected.`
      : `${adapter.dependencyLabel} is missing.`,
    recommendation: dependencyContractExists
      ? undefined
      : `Add a runtime-native dependency/build contract: ${adapter.dependencyMarkers.join(', ')}.`,
    issueClass: 'dependency',
    operationalImpact: 'ci-risk',
  });

  let entrypointExists = await anyRelativePathExists(projectPath, adapter.entrypointMarkers);
  // JVM and BEAM applications normally nest their entrypoint below a package
  // or application-name directory. Literal wildcard markers are not portable
  // filesystem evidence, so resolve those conventions with a bounded walk.
  if (!entrypointExists && runtime === 'elixir') {
    entrypointExists = await findFileByName(projectPath, {
      name: 'application.ex',
      under: ['lib'],
    });
  }
  if (!entrypointExists && runtime === 'scala') {
    entrypointExists =
      (await findFileByName(projectPath, { name: 'Main.scala', under: ['src/main/scala'] })) ||
      (await findFileByName(projectPath, {
        name: 'Application.scala',
        under: ['src/main/scala'],
      }));
  }
  if (!entrypointExists && runtime === 'kotlin') {
    entrypointExists =
      (await findFileByName(projectPath, {
        name: 'Application.kt',
        under: ['src/main/kotlin'],
      })) || (await findFileByName(projectPath, { name: 'Main.kt', under: ['src/main/kotlin'] }));
  }
  pushProjectProbe(health, {
    id: `adapter-${runtime}-boot-entrypoint`,
    label: adapter.entrypointLabel,
    status: entrypointExists ? 'pass' : 'warn',
    severity: 'warn',
    scope: 'project-scoped',
    reason: entrypointExists
      ? `${adapter.entrypointLabel} detected.`
      : `${adapter.entrypointLabel} is not explicitly declared.`,
    recommendation: entrypointExists
      ? undefined
      : `Expose a conventional entrypoint or declare a custom Doctor adapter for this ${runtime} project.`,
    issueClass: 'runtime',
    operationalImpact: 'runtime-risk',
  });
}

type CustomDoctorAdapterCheck = {
  id?: string;
  label?: string;
  severity?: 'info' | 'warn' | 'error';
  runtimes?: ProjectRuntimeFamily[];
  anyOfPaths?: string[];
  allOfPaths?: string[];
  recommendation?: string;
  passReason?: string;
  failReason?: string;
};

async function appendCustomAdapterChecks(
  projectPath: string,
  health: ProjectHealth
): Promise<void> {
  const candidates = [
    path.join(projectPath, '.workspai', 'doctor.adapters.json'),
    path.join(projectPath, '.rapidkit', 'doctor.adapters.json'),
    path.join(projectPath, 'doctor.adapters.json'),
  ];

  for (const candidatePath of candidates) {
    if (!(await fsExtra.pathExists(candidatePath))) {
      continue;
    }

    try {
      const raw = (await fsExtra.readJSON(candidatePath)) as {
        checks?: CustomDoctorAdapterCheck[];
      };
      const checks = Array.isArray(raw?.checks) ? raw.checks : [];

      for (let index = 0; index < checks.length; index += 1) {
        const check = checks[index] || {};
        const configuredRuntimes = Array.isArray(check.runtimes) ? check.runtimes : [];
        if (
          configuredRuntimes.length > 0 &&
          !configuredRuntimes.includes(health.runtimeFamily || 'unknown')
        ) {
          continue;
        }

        const id =
          typeof check.id === 'string' && check.id.trim().length > 0
            ? check.id.trim()
            : `adapter-check-${index + 1}`;
        const label =
          typeof check.label === 'string' && check.label.trim().length > 0
            ? check.label.trim()
            : id;
        const severity = check.severity || 'warn';
        const anyOfPaths = Array.isArray(check.anyOfPaths) ? check.anyOfPaths.filter(Boolean) : [];
        const allOfPaths = Array.isArray(check.allOfPaths) ? check.allOfPaths.filter(Boolean) : [];

        let passAny = anyOfPaths.length === 0;
        for (const p of anyOfPaths) {
          if (await fsExtra.pathExists(path.join(projectPath, p))) {
            passAny = true;
            break;
          }
        }

        let passAll = true;
        for (const p of allOfPaths) {
          if (!(await fsExtra.pathExists(path.join(projectPath, p)))) {
            passAll = false;
            break;
          }
        }

        const passed = passAny && passAll;
        pushProjectProbe(health, {
          id,
          label,
          status: passed ? 'pass' : severity === 'error' ? 'fail' : 'warn',
          severity,
          scope: 'project-scoped',
          reason: passed
            ? check.passReason || 'Custom adapter contract satisfied.'
            : check.failReason ||
              `Custom adapter check failed from ${path.basename(candidatePath)}.`,
          recommendation: check.recommendation,
        });
      }
    } catch {
      pushProjectProbe(health, {
        id: 'custom-adapter-config',
        label: 'Custom doctor adapter configuration',
        status: 'warn',
        severity: 'warn',
        scope: 'project-scoped',
        reason: `Failed to parse ${path.basename(candidatePath)}.`,
        recommendation: 'Fix JSON syntax in doctor.adapters.json to re-enable adapter checks.',
      });
    }
  }
}

async function appendBuiltInBackendProbes(
  projectPath: string,
  health: ProjectHealth
): Promise<void> {
  const isBackend =
    health.projectKind === 'backend' ||
    health.projectKind === 'generic' ||
    health.projectKind === 'gateway';
  if (!isBackend) {
    return;
  }

  const hasConfigSurface = await anyRelativePathExists(projectPath, [
    '.env',
    '.env.example',
    '.env.sample',
    '.env.template',
    '.env.public',
    'config',
    'docs/env.md',
    'ENVIRONMENT.md',
  ]);
  pushProjectProbe(health, {
    id: 'config-surface',
    label: 'Configuration contract surface',
    status: hasConfigSurface ? 'pass' : 'warn',
    severity: 'warn',
    scope: 'project-scoped',
    reason: hasConfigSurface
      ? 'Configuration contract artifacts or documentation detected.'
      : 'No explicit configuration contract artifacts detected.',
    recommendation: hasConfigSurface
      ? undefined
      : 'Add a secret-free environment example or explicit config contract documentation for deterministic setup.',
  });

  const migrationMarkersByRuntime: Record<ProjectRuntimeFamily, string[]> = {
    python: ['alembic.ini', 'migrations', 'versions'],
    node: ['prisma/schema.prisma', 'migrations', 'typeorm.config.ts', 'typeorm.config.js'],
    bun: ['prisma/schema.prisma', 'migrations', 'typeorm.config.ts', 'typeorm.config.js'],
    go: ['migrations', 'db/migrations'],
    java: ['src/main/resources/db/migration', 'src/main/resources/liquibase'],
    rust: ['migrations', 'sqlx-data.json'],
    elixir: ['priv/repo/migrations'],
    clojure: ['resources/migrations', 'migrations'],
    deno: ['migrations'],
    php: ['database/migrations', 'migrations'],
    ruby: ['db/migrate'],
    dotnet: ['Migrations', 'Data/Migrations'],
    scala: ['src/main/resources/db/migration', 'conf/evolutions'],
    kotlin: ['src/main/resources/db/migration', 'src/main/resources/liquibase'],
    c: ['migrations', 'db/migrations'],
    cpp: ['migrations', 'db/migrations'],
    unknown: ['migrations'],
  };

  const runtime = health.runtimeFamily || 'unknown';
  const migrationMarkers = migrationMarkersByRuntime[runtime] || migrationMarkersByRuntime.unknown;
  let hasMigrationSurface = false;
  for (const marker of migrationMarkers) {
    if (await fsExtra.pathExists(path.join(projectPath, marker))) {
      hasMigrationSurface = true;
      break;
    }
  }

  const projectIntentText = await readProjectIntentText(projectPath);
  const migrationIntent =
    hasMigrationSurface ||
    /\b(alembic|sqlalchemy|prisma|typeorm|sequelize|django|drizzle|flyway|liquibase|gorm|diesel|sqlx|entity\s*framework|postgres(?:ql)?|mysql|mariadb|sqlite)\b/i.test(
      projectIntentText
    );

  pushProjectProbe(health, {
    id: 'migration-surface',
    label: 'Migration/readiness surface',
    status: hasMigrationSurface || !migrationIntent ? 'pass' : 'warn',
    severity: 'warn',
    scope: 'project-scoped',
    applicability: migrationIntent ? 'applicable' : 'not-applicable',
    reason: hasMigrationSurface
      ? 'Migration or schema evolution markers detected.'
      : !migrationIntent
        ? 'No relational persistence or schema-migration intent was detected; a migration surface is not currently applicable.'
        : 'No migration markers detected for this backend runtime.',
    recommendation:
      hasMigrationSurface || !migrationIntent
        ? undefined
        : 'Add migration tooling baseline (migrations dir or runtime-native migration config).',
  });

  const hasHealthSurface = await detectProjectHealthSurface(projectPath);

  const healthIntent =
    hasHealthSurface ||
    /\b(fastapi|flask|django|express|nestjs|spring[ -]?boot|axum|actix(?:-web)?|gin-gonic|gofiber|asp\.net|laravel|rails)\b/i.test(
      `${health.framework ?? ''}\n${projectIntentText}`
    );

  pushProjectProbe(health, {
    id: 'runtime-health-surface',
    label: 'Runtime health probe surface',
    status: hasHealthSurface || !healthIntent ? 'pass' : 'warn',
    severity: 'warn',
    scope: 'project-scoped',
    applicability: healthIntent ? 'applicable' : 'not-applicable',
    reason: hasHealthSurface
      ? 'Health endpoint/config markers detected.'
      : !healthIntent
        ? 'No HTTP service runtime intent was detected; an endpoint health surface is not currently applicable.'
        : 'No explicit runtime health endpoint markers detected.',
    recommendation:
      hasHealthSurface || !healthIntent
        ? undefined
        : 'Expose a deterministic health endpoint and keep it covered in verify pack.',
  });

  await appendRuntimeAdapterProbes(projectPath, health);
}

async function appendBuiltInFrontendProbes(
  projectPath: string,
  health: ProjectHealth,
  packageJsonData: Record<string, unknown> | null,
  detection: BackendFrameworkDetection
): Promise<void> {
  const probes = await buildFrontendDoctorProbes({
    projectPath,
    detection,
    packageJsonData,
  });

  for (const probe of probes) {
    pushProjectProbe(health, probe);
  }
}

async function appendEnterpriseSurfaceProbes(
  projectPath: string,
  health: ProjectHealth,
  packageJsonData?: Record<string, unknown> | null
): Promise<void> {
  const probes = await buildEnterpriseSurfaceProbes({
    projectPath,
    runtimeFamily: health.runtimeFamily,
    projectKind: health.projectKind,
    framework: health.framework,
    packageJsonData,
    hasTests: health.hasTests,
    hasDocker: health.hasDocker,
    vulnerabilities: health.vulnerabilities,
    dependencyAudit: health.dependencyAudit,
  });

  for (const probe of probes) {
    pushProjectProbe(health, probe);
  }
}

type CustomDoctorProbeConfig = {
  id?: string;
  label?: string;
  severity?: 'info' | 'warn' | 'error';
  anyOfPaths?: string[];
  allOfPaths?: string[];
  recommendation?: string;
};

async function appendCustomConfiguredProbes(
  projectPath: string,
  health: ProjectHealth
): Promise<void> {
  const candidates = [
    path.join(projectPath, '.workspai', 'doctor.probes.json'),
    path.join(projectPath, '.rapidkit', 'doctor.probes.json'),
    path.join(projectPath, 'doctor.probes.json'),
  ];

  for (const candidatePath of candidates) {
    if (!(await fsExtra.pathExists(candidatePath))) {
      continue;
    }

    try {
      const raw = (await fsExtra.readJSON(candidatePath)) as {
        probes?: CustomDoctorProbeConfig[];
      };
      const probes = Array.isArray(raw?.probes) ? raw.probes : [];

      for (let index = 0; index < probes.length; index += 1) {
        const probe = probes[index] || {};
        const id =
          typeof probe.id === 'string' && probe.id.trim().length > 0
            ? probe.id.trim()
            : `custom-probe-${index + 1}`;
        const label =
          typeof probe.label === 'string' && probe.label.trim().length > 0
            ? probe.label.trim()
            : id;
        const severity = probe.severity || 'warn';

        const anyOfPaths = Array.isArray(probe.anyOfPaths) ? probe.anyOfPaths.filter(Boolean) : [];
        const allOfPaths = Array.isArray(probe.allOfPaths) ? probe.allOfPaths.filter(Boolean) : [];

        let passAny = anyOfPaths.length === 0;
        for (const p of anyOfPaths) {
          if (await fsExtra.pathExists(path.join(projectPath, p))) {
            passAny = true;
            break;
          }
        }

        let passAll = true;
        for (const p of allOfPaths) {
          if (!(await fsExtra.pathExists(path.join(projectPath, p)))) {
            passAll = false;
            break;
          }
        }

        const passed = passAny && passAll;
        pushProjectProbe(health, {
          id,
          label,
          status: passed ? 'pass' : severity === 'error' ? 'fail' : 'warn',
          severity,
          scope: 'project-scoped',
          reason: passed
            ? 'Custom probe contract satisfied.'
            : `Custom probe failed from ${path.basename(candidatePath)}.`,
          recommendation: probe.recommendation,
        });
      }
    } catch {
      pushProjectProbe(health, {
        id: 'custom-probe-config',
        label: 'Custom doctor probe configuration',
        status: 'warn',
        severity: 'warn',
        scope: 'project-scoped',
        reason: `Failed to parse ${path.basename(candidatePath)}.`,
        recommendation: 'Fix JSON syntax in doctor.probes.json to re-enable custom probes.',
      });
    }
  }

  await appendCustomAdapterChecks(projectPath, health);
}

async function checkProjectUnnormalized(
  projectPath: string,
  options: { allowNonRapidkit?: boolean; freshAudit?: boolean } = {}
): Promise<ProjectHealth> {
  const projectName = path.basename(projectPath);
  const health: ProjectHealth = {
    name: projectName,
    path: projectPath,
    venvActive: false,
    depsInstalled: false,
    coreInstalled: false,
    issues: [],
    fixCommands: [],
    _freshDependencyAudit: options.freshAudit === true,
  };

  const allowNonRapidkit = options.allowNonRapidkit === true;
  const hasWorkspaiMetadata =
    (await fsExtra.pathExists(path.join(projectPath, '.workspai'))) ||
    (await fsExtra.pathExists(path.join(projectPath, '.rapidkit')));
  if (!hasWorkspaiMetadata) {
    if (!allowNonRapidkit) {
      health.issues.push('Not a valid Workspai project (missing .workspai metadata)');
      return health;
    }
    health.issues.push('Not a Workspai-managed project (running generic backend diagnostics)');
  }

  // Try to read kit info and stats from registry.json
  try {
    const registryPath = path.join(projectPath, 'registry.json');
    if (await fsExtra.pathExists(registryPath)) {
      const registry = await fsExtra.readJson(registryPath);
      if (registry.installed_modules) {
        health.stats = {
          modules: registry.installed_modules.length,
        };
      }
    }
  } catch {
    // Ignore if can't read registry
  }

  try {
    const { auditProjectModulePaths } = await import('./utils/module-layout.js');
    const moduleAudit = await auditProjectModulePaths(projectPath);
    if (moduleAudit.issues.length > 0) {
      for (const issue of moduleAudit.issues) {
        health.issues.push(`${issue.message} (${issue.slug})`);
      }
      health.fixCommands = health.fixCommands ?? [];
      health.fixCommands.push('npx workspai workspace contract verify --strict --json');
      health.fixCommands.push(
        'npx workspai add module <slug>  # reinstall via Core-backed module install'
      );
    }
  } catch {
    // Non-fatal module layout audit
  }

  // Try to read kit info from canonical Workspai metadata, then legacy RapidKit metadata.
  let projectJsonData: Record<string, unknown> | null = null;
  try {
    for (const projectJsonPath of projectMetadataCandidates(projectPath, 'project.json')) {
      if (!(await fsExtra.pathExists(projectJsonPath))) {
        continue;
      }
      projectJsonData = await fsExtra.readJson(projectJsonPath);
      const canonicalProjectName =
        typeof projectJsonData?.name === 'string'
          ? projectJsonData.name
          : typeof projectJsonData?.slug === 'string'
            ? projectJsonData.slug
            : undefined;
      if (canonicalProjectName?.trim()) {
        health.name = canonicalProjectName.trim();
      }
      // Support both 'kit' (legacy) and 'kit_name' (new generator) fields
      const kitValue = isWorkspaiManagedLinkedProjectMetadata(projectJsonData)
        ? undefined
        : ((projectJsonData?.kit_name || projectJsonData?.kit) as string | undefined);
      if (kitValue) {
        health.kit = kitValue;
      }
      break;
    }
  } catch {
    // Ignore if can't read kit info
  }

  // Last Modified check
  try {
    const gitPath = path.join(projectPath, '.git');
    if (await fsExtra.pathExists(gitPath)) {
      const { stdout } = await execa('git', ['log', '-1', '--format=%cr'], {
        cwd: projectPath,
        reject: false,
        env: buildCleanGitEnv(),
      });
      if (stdout) {
        health.lastModified = stdout.trim();
      }
    } else {
      // Fallback to directory modification time
      const stat = await fsExtra.stat(projectPath);
      const now = Date.now();
      const diff = now - stat.mtime.getTime();
      const days = Math.floor(diff / (1000 * 60 * 60 * 24));
      health.lastModified = days === 0 ? 'today' : `${days} day${days > 1 ? 's' : ''} ago`;
    }
  } catch {
    // Ignore if can't determine last modified
  }

  // Detect project type using runtime/framework signals
  const packageJsonPath = path.join(projectPath, 'package.json');
  const pyprojectTomlPath = path.join(projectPath, 'pyproject.toml');
  const requirementsTxtPath = path.join(projectPath, 'requirements.txt');
  const goModPath = path.join(projectPath, 'go.mod');
  const pomXmlPath = path.join(projectPath, 'pom.xml');
  const buildSbtPath = path.join(projectPath, 'build.sbt');
  const cargoTomlPath = path.join(projectPath, 'Cargo.toml');
  const mixExsPath = path.join(projectPath, 'mix.exs');
  const depsEdnPath = path.join(projectPath, 'deps.edn');
  const projectCljPath = path.join(projectPath, 'project.clj');
  const denoJsonPath = path.join(projectPath, 'deno.json');
  const denoJsoncPath = path.join(projectPath, 'deno.jsonc');
  const composerJsonPath = path.join(projectPath, 'composer.json');
  const gemfilePath = path.join(projectPath, 'Gemfile');

  const isNodeProject = await fsExtra.pathExists(packageJsonPath);
  const isPythonProject =
    (await fsExtra.pathExists(pyprojectTomlPath)) ||
    (await fsExtra.pathExists(requirementsTxtPath));
  const isPhpProject = await fsExtra.pathExists(composerJsonPath);
  const isRubyProject = await fsExtra.pathExists(gemfilePath);
  const isRustProject = await fsExtra.pathExists(cargoTomlPath);
  const isElixirProject = await fsExtra.pathExists(mixExsPath);
  const isClojureProject =
    (await fsExtra.pathExists(depsEdnPath)) || (await fsExtra.pathExists(projectCljPath));
  const isScalaProject = await fsExtra.pathExists(buildSbtPath);
  const isDenoProject =
    (await fsExtra.pathExists(denoJsonPath)) || (await fsExtra.pathExists(denoJsoncPath));

  const isBunProject = isNodeProject && detectNodeRuntime(projectPath) === 'bun';

  const rootEntries = await fsExtra.readdir(projectPath).catch(() => [] as string[]);
  const hasRootDotnetManifest = rootEntries.some(
    (entry) => entry.endsWith('.csproj') || entry.endsWith('.sln')
  );
  const hasRootRuntimeManifest =
    isNodeProject ||
    isPythonProject ||
    isPhpProject ||
    isRubyProject ||
    isRustProject ||
    isElixirProject ||
    isClojureProject ||
    isScalaProject ||
    isDenoProject ||
    (await fsExtra.pathExists(goModPath)) ||
    (await fsExtra.pathExists(pomXmlPath)) ||
    (await fsExtra.pathExists(path.join(projectPath, 'build.gradle'))) ||
    (await fsExtra.pathExists(path.join(projectPath, 'build.gradle.kts'))) ||
    hasRootDotnetManifest ||
    (await fsExtra.pathExists(path.join(projectPath, 'CMakeLists.txt'))) ||
    (await fsExtra.pathExists(path.join(projectPath, 'meson.build')));
  const nestedRuntimeCandidates = hasRootRuntimeManifest
    ? []
    : detectNestedRuntimeCandidatesFromProject(projectPath);
  const isCompositeContainerBoundary =
    !hasRootRuntimeManifest && nestedRuntimeCandidates.length >= 2;

  const primaryBackendDetection = detectBackendFrameworkFromProject(
    projectPath,
    projectJsonData ?? null
  );
  const primaryRuntime = primaryBackendDetection.runtime;

  if (isCompositeContainerBoundary) {
    applyBackendFrameworkDetection(health, primaryBackendDetection);
    health.venvActive = true;
    health.depsInstalled = true;
    health.coreInstalled = false;
    pushProjectProbe(health, {
      id: 'composite-project-boundary',
      label: 'Composite project boundary',
      status: 'warn',
      severity: 'warn',
      scope: 'project-scoped',
      reason: `This adopted root contains ${nestedRuntimeCandidates.length} nested runtime families but no root-owned runtime manifest. Doctor did not apply one nested runtime's dependency lifecycle to the aggregate boundary.`,
      recommendation:
        'Register independently operated nested projects as explicit workspace project boundaries, or add doctor.adapters.json checks for the aggregate contract.',
      issueClass: 'runtime',
      operationalImpact: 'ci-risk',
    });
    await appendCustomConfiguredProbes(projectPath, health);
    return health;
  }

  const isNativeProject =
    primaryBackendDetection.runtime === 'c' || primaryBackendDetection.runtime === 'cpp';

  // Native polyglot repositories commonly carry Python/Ruby/PHP binding
  // manifests at the root. Honor the primary C/C++ detection before those
  // secondary markers so Doctor does not demand a Python virtualenv or
  // __init__.py files from a CMake-owned project.
  if (isNativeProject) {
    applyBackendFrameworkDetection(health, primaryBackendDetection);
    health.venvActive = true;
    health.coreInstalled = false;
    health.depsInstalled = true;
    health.modulesHealthy = true;
    health.missingModules = [];

    await performCommonChecks(projectPath, health);
    await appendEnterpriseSurfaceProbes(projectPath, health);
    await appendBuiltInBackendProbes(projectPath, health);
    await appendCustomConfiguredProbes(projectPath, health);
    return health;
  }

  // Go project checks (Fiber or Gin)
  if (primaryRuntime === 'go') {
    applyBackendFrameworkDetection(
      health,
      detectBackendFrameworkFromProject(projectPath, projectJsonData ?? null)
    );
    health.isGoProject = true;
    health.venvActive = true; // N/A for Go
    health.coreInstalled = false; // N/A for Go

    await appendGoToolchainProbe(projectPath, health);

    // Check deps via go.sum
    const goSumPath = path.join(projectPath, 'go.sum');
    if (await fsExtra.pathExists(goSumPath)) {
      health.depsInstalled = true;
    } else {
      health.depsInstalled = false;
      health.issues.push('Go dependencies not downloaded (go.sum missing)');
      health.fixCommands?.push(buildProjectFixCommand(projectPath, 'go mod tidy'));
    }

    // .env check — Go reads env vars from OS directly; .env is optional (no dotenv loaded by default)
    // Leave hasEnvFile undefined so the Environment row is hidden in the output.

    await performCommonChecks(projectPath, health);
    await appendEnterpriseSurfaceProbes(projectPath, health);
    await appendBuiltInBackendProbes(projectPath, health);
    await appendCustomConfiguredProbes(projectPath, health);
    return health;
  }

  if (primaryRuntime === 'kotlin') {
    applyBackendFrameworkDetection(
      health,
      detectBackendFrameworkFromProject(projectPath, projectJsonData ?? null)
    );
    health.venvActive = true;
    health.coreInstalled = false;

    const hasGradleWrapper =
      (await fsExtra.pathExists(path.join(projectPath, 'gradlew'))) ||
      (await fsExtra.pathExists(path.join(projectPath, 'gradlew.bat')));
    health.depsInstalled =
      (await fsExtra.pathExists(path.join(projectPath, 'build'))) ||
      (await fsExtra.pathExists(path.join(projectPath, '.gradle')));
    if (!health.depsInstalled) {
      health.issues.push('Kotlin dependencies/build artifacts are not initialized');
      const command = hasGradleWrapper
        ? isWindowsPlatform()
          ? '.\\gradlew.bat dependencies'
          : './gradlew dependencies'
        : 'gradle dependencies';
      health.fixCommands?.push(buildProjectFixCommand(projectPath, command));
    }

    const envPath = path.join(projectPath, '.env');
    health.hasEnvFile = await fsExtra.pathExists(envPath);
    await performCommonChecks(projectPath, health);
    await appendEnterpriseSurfaceProbes(projectPath, health);
    await appendBuiltInBackendProbes(projectPath, health);
    await appendCustomConfiguredProbes(projectPath, health);
    return health;
  }

  if (primaryRuntime === 'java') {
    applyBackendFrameworkDetection(
      health,
      detectBackendFrameworkFromProject(projectPath, projectJsonData ?? null)
    );
    health.venvActive = true;
    health.coreInstalled = false;

    const hasPomXml = await fsExtra.pathExists(pomXmlPath);
    const hasGradleBuild =
      (await fsExtra.pathExists(path.join(projectPath, 'build.gradle'))) ||
      (await fsExtra.pathExists(path.join(projectPath, 'build.gradle.kts')));
    const hasMavenWrapper =
      (await fsExtra.pathExists(path.join(projectPath, 'mvnw'))) ||
      (await fsExtra.pathExists(path.join(projectPath, 'mvnw.cmd')));
    const hasGradleWrapper =
      (await fsExtra.pathExists(path.join(projectPath, 'gradlew'))) ||
      (await fsExtra.pathExists(path.join(projectPath, 'gradlew.bat')));

    try {
      await execa('java', ['-version'], { timeout: 3000, reject: false });
    } catch {
      health.issues.push('Java runtime not found — install JDK 21+ and ensure java is on PATH');
    }

    if (hasPomXml) {
      if (!hasMavenWrapper) {
        try {
          await execa('mvn', ['-version'], { timeout: 3000, reject: false });
        } catch {
          health.issues.push('Maven not found — install Maven 3.9+ or add Maven Wrapper');
        }
      }
    } else if (hasGradleBuild) {
      if (!hasGradleWrapper) {
        try {
          await execa('gradle', ['--version'], { timeout: 3000, reject: false });
        } catch {
          health.issues.push('Gradle not found — install Gradle 8+ or add Gradle Wrapper');
        }
      }
    }

    const targetPath = path.join(projectPath, 'target');
    const gradleLibsPath = path.join(projectPath, 'build', 'libs');
    const localMavenCachePath = path.join(projectPath, '.workspai', 'cache', 'java', 'm2');
    const localGradleCachePath = path.join(projectPath, '.workspai', 'cache', 'java', 'gradle');
    health.depsInstalled =
      (await fsExtra.pathExists(targetPath)) ||
      (await fsExtra.pathExists(gradleLibsPath)) ||
      (await fsExtra.pathExists(localMavenCachePath)) ||
      (await fsExtra.pathExists(localGradleCachePath));

    if (!health.depsInstalled) {
      health.issues.push('Java dependencies are not warmed or built yet');
      const dependencyCommand = hasPomXml
        ? hasMavenWrapper
          ? isWindowsPlatform()
            ? '.\\mvnw.cmd -B -DskipTests -Dmaven.repo.local=.workspai/cache/java/m2 dependency:go-offline'
            : './mvnw -B -DskipTests -Dmaven.repo.local=.workspai/cache/java/m2 dependency:go-offline'
          : 'mvn -B -DskipTests -Dmaven.repo.local=.workspai/cache/java/m2 dependency:go-offline'
        : hasGradleWrapper
          ? isWindowsPlatform()
            ? '.\\gradlew.bat --project-cache-dir .workspai/cache/java/gradle dependencies'
            : './gradlew --project-cache-dir .workspai/cache/java/gradle dependencies'
          : 'gradle --project-cache-dir .workspai/cache/java/gradle dependencies';
      health.fixCommands?.push(buildProjectFixCommand(projectPath, dependencyCommand));
    }

    const envPath = path.join(projectPath, '.env');
    health.hasEnvFile = await fsExtra.pathExists(envPath);

    const applicationYamlPath = path.join(
      projectPath,
      'src',
      'main',
      'resources',
      'application.yml'
    );
    if (await fsExtra.pathExists(applicationYamlPath)) {
      try {
        const applicationYamlRaw = await fsExtra.readFile(applicationYamlPath, 'utf-8');
        const hasHealthExposure =
          /include:\s*[^\n]*health/i.test(applicationYamlRaw) ||
          /management:\s*[\s\S]*endpoint:\s*[\s\S]*health:/i.test(applicationYamlRaw);

        if (!hasHealthExposure) {
          health.issues.push(
            'Actuator health endpoint exposure is not clearly configured in application.yml'
          );
          health.fixCommands?.push(
            buildProjectFixCommand(
              projectPath,
              'Ensure management.endpoints.web.exposure.include contains health in src/main/resources/application.yml'
            )
          );
        }
      } catch {
        health.issues.push('Unable to read application.yml for Spring Actuator health checks');
      }
    }

    await performCommonChecks(projectPath, health);
    await appendEnterpriseSurfaceProbes(projectPath, health);
    await appendBuiltInBackendProbes(projectPath, health);
    await appendCustomConfiguredProbes(projectPath, health);
    return health;
  }

  if (primaryRuntime === 'rust') {
    applyBackendFrameworkDetection(
      health,
      detectBackendFrameworkFromProject(projectPath, projectJsonData ?? null)
    );
    health.venvActive = true;
    health.coreInstalled = false;

    const cargoLockPath = path.join(projectPath, 'Cargo.lock');
    const rustTargetPath = path.join(projectPath, 'target');
    health.depsInstalled =
      (await fsExtra.pathExists(cargoLockPath)) || (await fsExtra.pathExists(rustTargetPath));

    if (!health.depsInstalled) {
      health.issues.push('Rust dependencies are not resolved yet (Cargo.lock/target missing)');
      health.fixCommands?.push(buildProjectFixCommand(projectPath, 'cargo fetch'));
    }

    const envPath = path.join(projectPath, '.env');
    health.hasEnvFile = await fsExtra.pathExists(envPath);

    await performCommonChecks(projectPath, health);
    await appendEnterpriseSurfaceProbes(projectPath, health);
    await appendBuiltInBackendProbes(projectPath, health);
    await appendCustomConfiguredProbes(projectPath, health);
    return health;
  }

  if (primaryRuntime === 'elixir') {
    applyBackendFrameworkDetection(
      health,
      detectBackendFrameworkFromProject(projectPath, projectJsonData ?? null)
    );
    health.venvActive = true;
    health.coreInstalled = false;

    const mixLockPath = path.join(projectPath, 'mix.lock');
    const depsPath = path.join(projectPath, 'deps');
    health.depsInstalled =
      (await fsExtra.pathExists(mixLockPath)) || (await fsExtra.pathExists(depsPath));

    if (!health.depsInstalled) {
      health.issues.push('Elixir dependencies not installed (mix.lock/deps missing)');
      health.fixCommands?.push(buildProjectFixCommand(projectPath, 'mix deps.get'));
    }

    const envPath = path.join(projectPath, '.env');
    health.hasEnvFile = await fsExtra.pathExists(envPath);

    await performCommonChecks(projectPath, health);
    await appendEnterpriseSurfaceProbes(projectPath, health);
    await appendBuiltInBackendProbes(projectPath, health);
    await appendCustomConfiguredProbes(projectPath, health);
    return health;
  }

  if (primaryRuntime === 'clojure') {
    applyBackendFrameworkDetection(
      health,
      detectBackendFrameworkFromProject(projectPath, projectJsonData ?? null)
    );
    health.venvActive = true;
    health.coreInstalled = false;

    const cpcachePath = path.join(projectPath, '.cpcache');
    const targetPath = path.join(projectPath, 'target');
    const hasDepsManifest =
      (await fsExtra.pathExists(depsEdnPath)) || (await fsExtra.pathExists(projectCljPath));
    health.depsInstalled =
      (await fsExtra.pathExists(cpcachePath)) ||
      (await fsExtra.pathExists(targetPath)) ||
      hasDepsManifest;

    if (!health.depsInstalled) {
      health.issues.push('Clojure dependency cache not initialized');
      health.fixCommands?.push(
        buildProjectFixCommand(
          projectPath,
          (await fsExtra.pathExists(depsEdnPath)) ? 'clojure -P' : 'lein deps'
        )
      );
    }

    await performCommonChecks(projectPath, health);
    await appendEnterpriseSurfaceProbes(projectPath, health);
    await appendBuiltInBackendProbes(projectPath, health);
    await appendCustomConfiguredProbes(projectPath, health);
    return health;
  }

  if (primaryRuntime === 'scala') {
    applyBackendFrameworkDetection(
      health,
      detectBackendFrameworkFromProject(projectPath, projectJsonData ?? null)
    );
    health.venvActive = true;
    health.coreInstalled = false;

    const targetPath = path.join(projectPath, 'target');
    health.depsInstalled = await fsExtra.pathExists(targetPath);

    if (!health.depsInstalled) {
      health.issues.push('Scala build artifacts missing (run dependency/build warmup)');
      health.fixCommands?.push(buildProjectFixCommand(projectPath, 'sbt compile'));
    }

    const envPath = path.join(projectPath, '.env');
    health.hasEnvFile = await fsExtra.pathExists(envPath);

    await performCommonChecks(projectPath, health);
    await appendEnterpriseSurfaceProbes(projectPath, health);
    await appendBuiltInBackendProbes(projectPath, health);
    await appendCustomConfiguredProbes(projectPath, health);
    return health;
  }

  if (primaryRuntime === 'deno') {
    applyBackendFrameworkDetection(
      health,
      detectBackendFrameworkFromProject(projectPath, projectJsonData ?? null)
    );
    health.venvActive = true;
    health.coreInstalled = false;
    health.depsInstalled = true;

    const envPath = path.join(projectPath, '.env');
    health.hasEnvFile = await fsExtra.pathExists(envPath);

    await performCommonChecks(projectPath, health);
    await appendEnterpriseSurfaceProbes(projectPath, health);
    await appendBuiltInBackendProbes(projectPath, health);
    await appendCustomConfiguredProbes(projectPath, health);
    return health;
  }

  // Node.js project checks
  if (primaryRuntime === 'node' || primaryRuntime === 'bun') {
    let packageJsonData: Record<string, unknown> | null = null;
    try {
      packageJsonData = await fsExtra.readJson(packageJsonPath);
    } catch {
      packageJsonData = null;
    }

    const dependencies = {
      ...((packageJsonData?.dependencies as Record<string, unknown> | undefined) ?? {}),
      ...((packageJsonData?.devDependencies as Record<string, unknown> | undefined) ?? {}),
    };

    const scripts =
      (packageJsonData?.scripts as Record<string, unknown> | undefined) ??
      ({} as Record<string, unknown>);

    const kitName =
      typeof projectJsonData?.kit_name === 'string'
        ? (projectJsonData.kit_name as string).toLowerCase()
        : typeof projectJsonData?.kit === 'string'
          ? (projectJsonData.kit as string).toLowerCase()
          : '';

    const frontendDetection = detectFrontendFrameworkFromProject(projectPath, projectJsonData);
    const nodeDetection = detectNodeFrameworkFromManifest({
      dependencies,
      scripts,
      kitName,
    });
    if (isBunProject) {
      applyFrameworkMetadata(health, 'Bun', 'high');
    } else {
      const backendDetection = detectBackendFrameworkFromProject(
        projectPath,
        projectJsonData ?? null
      );
      const explicitNonFrontendNodeFramework =
        backendDetection.key === 'nestjs' ||
        backendDetection.key === 'express' ||
        backendDetection.key === 'fastify' ||
        backendDetection.key === 'koa' ||
        backendDetection.key === 'tauri' ||
        backendDetection.key === 'electron' ||
        backendDetection.key === 'vscode-extension';

      if (explicitNonFrontendNodeFramework) {
        applyBackendFrameworkDetection(health, backendDetection);
      } else if (frontendDetection.key !== 'unknown') {
        applyFrontendFrameworkDetection(health, frontendDetection);
      } else if (backendDetection.key !== 'unknown' && backendDetection.key !== 'node') {
        applyBackendFrameworkDetection(health, backendDetection);
      } else {
        applyFrameworkMetadata(health, nodeDetection.framework, nodeDetection.confidence);
      }
    }
    health.venvActive = true; // N/A for Node.js projects

    const agentRuntimeRoot = health.projectKind === 'agent' ? 'agents/primary' : undefined;
    const nodeModulesPath = path.join(projectPath, agentRuntimeRoot ?? '', 'node_modules');
    // A standalone, dependency-free Node manifest needs no node_modules tree.
    // Workspace roots and agent shells cannot prove their member requirements
    // from the root manifest, so inspect the selected owner conservatively.
    const dependencyRoot = path.join(projectPath, agentRuntimeRoot ?? '');
    const dependencyManifest = agentRuntimeRoot
      ? await fsExtra.readJson(path.join(dependencyRoot, 'package.json')).catch(() => null)
      : packageJsonData;
    const noDependencyGroups =
      dependencyManifest &&
      ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].every(
        (key) => {
          const group = dependencyManifest[key];
          return (
            group === undefined ||
            (group !== null &&
              typeof group === 'object' &&
              !Array.isArray(group) &&
              Object.keys(group).length === 0)
          );
        }
      );
    const noBundles =
      dependencyManifest &&
      ['bundledDependencies', 'bundleDependencies'].every(
        (key) =>
          dependencyManifest[key] === undefined ||
          (Array.isArray(dependencyManifest[key]) && dependencyManifest[key].length === 0)
      );
    if (
      noDependencyGroups &&
      noBundles &&
      dependencyManifest.workspaces === undefined &&
      !(await fsExtra.pathExists(path.join(dependencyRoot, 'pnpm-workspace.yaml')))
    ) {
      recordDependencyFreeManifest(health, 'package.json');
    }
    if (!health.depsInstalled && (await fsExtra.pathExists(nodeModulesPath))) {
      try {
        const modules = await fsExtra.readdir(nodeModulesPath);
        // Check if there are actual packages (more than just .bin, .cache, etc.)
        const realPackages = modules.filter((m) => !m.startsWith('.') && !m.startsWith('_'));
        health.depsInstalled = realPackages.length > 0;
      } catch {
        health.depsInstalled = false;
      }
    }

    if (!health.depsInstalled) {
      health.issues.push('Dependencies not installed (node_modules empty or missing)');
      const declaredPackageManager =
        typeof packageJsonData?.packageManager === 'string'
          ? packageJsonData.packageManager.split('@')[0]
          : undefined;
      const nodeInstallCommand = isBunProject
        ? 'bun install'
        : declaredPackageManager === 'pnpm' ||
            (await fsExtra.pathExists(path.join(projectPath, 'pnpm-lock.yaml')))
          ? 'pnpm install'
          : declaredPackageManager === 'yarn' ||
              (await fsExtra.pathExists(path.join(projectPath, 'yarn.lock')))
            ? 'yarn install'
            : agentRuntimeRoot
              ? `npm install --prefix ${agentRuntimeRoot}`
              : 'npm install';
      health.fixCommands?.push(buildProjectFixCommand(projectPath, nodeInstallCommand));
    }

    // Node.js projects don't need Python venv
    health.coreInstalled = false; // N/A for Node.js

    // Check environment files.
    // For frontend frameworks, .env.* files are optional; show warning only when .env.example exists.
    if (health.projectKind === 'frontend') {
      const envCandidates = [
        '.env',
        '.env.local',
        '.env.development',
        '.env.development.local',
        '.env.production',
        '.env.production.local',
      ];
      const hasAnyEnvFile = (
        await Promise.all(
          envCandidates.map((name) => fsExtra.pathExists(path.join(projectPath, name)))
        )
      ).some(Boolean);

      if (hasAnyEnvFile) {
        health.hasEnvFile = true;
      } else {
        const envExamplePath = path.join(projectPath, '.env.example');
        if (await fsExtra.pathExists(envExamplePath)) {
          health.hasEnvFile = false;
        }
      }
    } else {
      const envPath = path.join(projectPath, '.env');
      health.hasEnvFile = await fsExtra.pathExists(envPath);
    }

    if (health.projectKind === 'frontend') {
      health.modulesHealthy = await assessFrontendSourceTree(projectPath);
      health.missingModules = [];
    } else {
      const srcPath = path.join(projectPath, 'src');
      health.modulesHealthy = true;
      health.missingModules = [];

      if (await fsExtra.pathExists(srcPath)) {
        try {
          const modules = await fsExtra.readdir(srcPath);
          health.modulesHealthy = modules.length > 0;
        } catch {
          health.modulesHealthy = false;
        }
      }
    }

    // Common checks for both Node.js and Python
    await performCommonChecks(projectPath, health, packageJsonData);
    await appendEnterpriseSurfaceProbes(projectPath, health, packageJsonData);
    if (health.projectKind === 'frontend') {
      await appendBuiltInFrontendProbes(
        projectPath,
        health,
        packageJsonData,
        frontendDetection.key !== 'unknown'
          ? frontendDetection
          : detectFrontendFrameworkFromProject(projectPath, projectJsonData)
      );
    } else {
      await appendBuiltInBackendProbes(projectPath, health);
    }
    await appendCustomConfiguredProbes(projectPath, health);

    return health;
  }

  // Python/FastAPI project checks
  if (primaryRuntime === 'python') {
    if (
      primaryBackendDetection.key === 'microsoft-agent-framework' ||
      primaryBackendDetection.key === 'openai-agents' ||
      primaryBackendDetection.key === 'google-adk' ||
      primaryBackendDetection.key === 'openrouter'
    ) {
      applyBackendFrameworkDetection(health, primaryBackendDetection);
    } else {
      const pythonDetection = await detectPythonFramework(projectPath, projectJsonData);
      applyFrameworkMetadata(health, pythonDetection.framework, pythonDetection.confidence);
    }

    let frameworkImport = 'fastapi';
    if (health.framework === 'Django') frameworkImport = 'django';
    else if (health.framework === 'Flask') frameworkImport = 'flask';
    else if (health.framework === 'Python') frameworkImport = '';
    else if (health.framework === 'Microsoft Agent Framework') {
      frameworkImport = 'agent-framework-core';
    } else if (health.framework === 'OpenAI Agents SDK') {
      frameworkImport = 'openai-agents';
    } else if (health.framework === 'Google Agent Development Kit') {
      frameworkImport = 'google-adk';
    } else if (health.framework === 'OpenRouter') {
      frameworkImport = '';
    }

    const agentRuntimeRoot = health.projectKind === 'agent' ? 'agents/primary' : undefined;
    const pythonManifestPath = agentRuntimeRoot
      ? path.join(projectPath, agentRuntimeRoot, 'pyproject.toml')
      : pyprojectTomlPath;
    const pyprojectText = await readFileIfExists(pythonManifestPath);
    const usesPoetry = /\[tool\.poetry\]/.test(pyprojectText);
    const projectSetupScript = await findPythonProjectSetupScript(projectPath);
    const pythonEnvironmentManager: 'project-script' | 'poetry' | 'uv' | 'venv' = projectSetupScript
      ? 'project-script'
      : agentRuntimeRoot
        ? 'uv'
        : usesPoetry
          ? 'poetry'
          : (await fsExtra.pathExists(path.join(projectPath, 'uv.lock')))
            ? 'uv'
            : 'venv';
    const pythonDependencyFixCommand = buildPythonDependencyInstallFixCommand({
      projectPath,
      manager: pythonEnvironmentManager,
      ...(projectSetupScript ? { projectScript: projectSetupScript } : {}),
      ...(agentRuntimeRoot ? { uvProject: agentRuntimeRoot } : {}),
    });
    const environment = await resolvePythonProjectEnvironment(
      projectPath,
      frameworkImport,
      usesPoetry,
      agentRuntimeRoot
    );
    health.venvActive = Boolean(environment.environmentPath);
    health.depsInstalled = environment.dependenciesInstalled;
    health.coreInstalled = Boolean(environment.coreVersion);
    health.coreVersion = environment.coreVersion;

    const independentLayout =
      isWorkspaiManagedLinkedProjectMetadata(projectJsonData) &&
      projectJsonData?.module_support !== true &&
      !health.stats?.modules;
    const noDeclaredPackages =
      independentLayout &&
      health.framework === 'Python' &&
      pythonEnvironmentManager === 'venv' &&
      !!environment.interpreter &&
      declaresNoPythonDependencies(pyprojectText, rootEntries);
    const requiresPython = pyprojectText.match(/^\s*requires-python\s*=\s*["']([^"']+)["']/m)?.[1];
    const detectedPythonVersion =
      requiresPython || noDeclaredPackages
        ? await detectPythonInterpreterVersion(environment.interpreter)
        : undefined;
    if (noDeclaredPackages && detectedPythonVersion) {
      recordDependencyFreeManifest(health, 'pyproject.toml');
    }
    if (requiresPython) {
      const compatibility = detectedPythonVersion
        ? evaluatePythonVersionConstraint(detectedPythonVersion, requiresPython)
        : {
            version: 'unknown',
            specifier: requiresPython,
            satisfied: null,
            unsupportedSpecifiers: [] as string[],
          };
      health.pythonRequirement = {
        specifier: requiresPython,
        ...(detectedPythonVersion ? { detectedVersion: detectedPythonVersion } : {}),
        satisfied: compatibility.satisfied,
      };
      if (compatibility.satisfied === false) {
        const reason = `Python ${compatibility.version} does not satisfy requires-python ${requiresPython}`;
        health.issues.push(reason);
        pushProjectProbe(health, {
          id: 'runtime-python-version',
          label: 'Python project version compatibility',
          status: 'fail',
          severity: 'error',
          scope: 'project-scoped',
          reason,
          recommendation: projectSetupScript
            ? `Install a compatible Python interpreter, then run the repository-authored ${projectSetupScript} setup command.`
            : 'Install a Python interpreter satisfying requires-python, then materialize the project environment.',
          issueClass: 'runtime',
          operationalImpact: 'release-risk',
        });
      } else if (compatibility.satisfied === null) {
        pushProjectProbe(health, {
          id: 'runtime-python-version',
          label: 'Python project version compatibility',
          status: 'warn',
          severity: 'warn',
          scope: 'project-scoped',
          reason: detectedPythonVersion
            ? `Python ${detectedPythonVersion} could not be evaluated against requires-python ${requiresPython}.`
            : `No executable Python version could be verified against requires-python ${requiresPython}.`,
          recommendation:
            'Verify the selected project interpreter against the complete requires-python constraint before setup or release.',
          issueClass: 'runtime',
          operationalImpact: 'ci-risk',
        });
      } else {
        pushProjectProbe(health, {
          id: 'runtime-python-version',
          label: 'Python project version compatibility',
          status: 'pass',
          severity: 'info',
          scope: 'project-scoped',
          reason: `Python ${compatibility.version} satisfies requires-python ${requiresPython}.`,
          issueClass: 'runtime',
          operationalImpact: 'none',
        });
      }
    }

    if (!environment.environmentPath) {
      health.issues.push('Virtual environment not created');
      health.fixCommands?.push(pythonDependencyFixCommand);
    } else if (!environment.interpreter) {
      health.issues.push('Virtual environment exists but Python executable not found');
    } else if (!health.depsInstalled) {
      health.issues.push('Dependencies not installed');
      health.fixCommands?.push(pythonDependencyFixCommand);
    }

    // Check for .env file
    const envPath = path.join(projectPath, '.env');
    health.hasEnvFile = await fsExtra.pathExists(envPath);

    // Adopted namespace packages and single-file modules have no kit layout
    // obligation. The module registry audit above still checks installed modules.
    if (!independentLayout) {
      const srcPath = path.join(projectPath, 'src');
      const modulesPath = path.join(projectPath, 'modules');

      health.modulesHealthy = true;
      health.missingModules = [];

      if (await fsExtra.pathExists(srcPath)) {
        const srcInit = path.join(srcPath, '__init__.py');
        const hasPackageRoot = await fsExtra.pathExists(srcInit);
        const hasNestedPackage = hasPackageRoot ? false : await srcContainsPackage(srcPath);
        if (!hasPackageRoot && !hasNestedPackage) {
          health.modulesHealthy = false;
          health.missingModules.push('src/__init__.py');
        }
      }

      if (await fsExtra.pathExists(modulesPath)) {
        try {
          const modules = await listDirectories(modulesPath);
          for (const module of modules) {
            if (module === '__pycache__') continue;
            const moduleInit = path.join(modulesPath, module, '__init__.py');
            if (!(await fsExtra.pathExists(moduleInit))) {
              health.modulesHealthy = false;
              health.missingModules.push(`modules/${module}/__init__.py`);
            }
          }
        } catch {
          // Ignore directory read errors
        }
      }

      if (!health.modulesHealthy && health.missingModules.length > 0) {
        health.issues.push(`Missing module init files: ${health.missingModules.join(', ')}`);
      }
    }

    // Common checks for both Node.js and Python
    await performCommonChecks(projectPath, health);
    await appendEnterpriseSurfaceProbes(projectPath, health);
    await appendBuiltInBackendProbes(projectPath, health);
    await appendCustomConfiguredProbes(projectPath, health);

    return health;
  }

  if (primaryRuntime === 'php') {
    applyBackendFrameworkDetection(
      health,
      detectBackendFrameworkFromProject(projectPath, projectJsonData ?? null)
    );
    health.venvActive = true;
    health.coreInstalled = false;

    const vendorPath = path.join(projectPath, 'vendor');
    health.depsInstalled = await fsExtra.pathExists(vendorPath);
    if (!health.depsInstalled) {
      health.issues.push('PHP dependencies not installed (vendor missing)');
      health.fixCommands?.push(buildProjectFixCommand(projectPath, 'composer install'));
    }

    const envPath = path.join(projectPath, '.env');
    health.hasEnvFile = await fsExtra.pathExists(envPath);

    await performCommonChecks(projectPath, health);
    await appendEnterpriseSurfaceProbes(projectPath, health);
    await appendBuiltInBackendProbes(projectPath, health);
    await appendCustomConfiguredProbes(projectPath, health);
    return health;
  }

  if (primaryRuntime === 'ruby') {
    applyBackendFrameworkDetection(
      health,
      detectBackendFrameworkFromProject(projectPath, projectJsonData ?? null)
    );
    health.venvActive = true;
    health.coreInstalled = false;

    const hasLockFile = await fsExtra.pathExists(path.join(projectPath, 'Gemfile.lock'));
    const hasVendorBundle = await fsExtra.pathExists(path.join(projectPath, 'vendor', 'bundle'));
    health.depsInstalled = hasLockFile || hasVendorBundle;
    if (!health.depsInstalled) {
      health.issues.push('Ruby dependencies not installed (Gemfile.lock/vendor missing)');
      health.fixCommands?.push(buildProjectFixCommand(projectPath, 'bundle install'));
    }

    const envPath = path.join(projectPath, '.env');
    health.hasEnvFile = await fsExtra.pathExists(envPath);

    await performCommonChecks(projectPath, health);
    await appendEnterpriseSurfaceProbes(projectPath, health);
    await appendBuiltInBackendProbes(projectPath, health);
    await appendCustomConfiguredProbes(projectPath, health);
    return health;
  }

  if (primaryRuntime === 'dotnet') {
    applyBackendFrameworkDetection(
      health,
      detectBackendFrameworkFromProject(projectPath, projectJsonData ?? null)
    );
    health.venvActive = true;
    health.coreInstalled = false;

    const objPath = path.join(projectPath, 'obj');
    const srcObjPath = path.join(projectPath, 'src', 'obj');
    const agentObjPath = path.join(projectPath, 'agents', 'primary', 'obj');
    const agentTestObjPath = path.join(projectPath, 'agents', 'primary', 'tests', 'obj');
    const packagesLockPath = path.join(projectPath, 'packages.lock.json');
    health.depsInstalled =
      (await fsExtra.pathExists(objPath)) ||
      (await fsExtra.pathExists(srcObjPath)) ||
      (await fsExtra.pathExists(agentObjPath)) ||
      (await fsExtra.pathExists(agentTestObjPath)) ||
      (await fsExtra.pathExists(packagesLockPath));
    if (!health.depsInstalled) {
      health.issues.push('.NET restore/build artifacts not found');
      health.fixCommands?.push(
        buildProjectFixCommand(
          projectPath,
          health.framework === 'Microsoft Agent Framework'
            ? 'dotnet restore agents/primary/tests/Primary.Tests.csproj'
            : 'dotnet restore'
        )
      );
    }

    const envPath = path.join(projectPath, '.env');
    health.hasEnvFile = await fsExtra.pathExists(envPath);

    await performCommonChecks(projectPath, health);
    await appendEnterpriseSurfaceProbes(projectPath, health);
    await appendBuiltInBackendProbes(projectPath, health);
    await appendCustomConfiguredProbes(projectPath, health);
    return health;
  }

  const hasNativeBuildContract =
    (await fsExtra.pathExists(path.join(projectPath, 'CMakeLists.txt'))) ||
    (await fsExtra.pathExists(path.join(projectPath, 'meson.build')));
  if (hasNativeBuildContract) {
    const hasCppSource = await findFileByName(projectPath, {
      suffix: '.cpp',
      under: ['src', '.'],
    });
    applyFrameworkMetadata(health, hasCppSource ? 'C++' : 'C', 'medium');
    health.venvActive = true;
    health.coreInstalled = false;
    health.depsInstalled = true;
    await performCommonChecks(projectPath, health);
    await appendEnterpriseSurfaceProbes(projectPath, health);
    await appendBuiltInBackendProbes(projectPath, health);
    await appendCustomConfiguredProbes(projectPath, health);
    return health;
  }

  // Absence of a recognized runtime marker is uncertainty, not proof that the
  // repository is broken. Documentation, agent-plugin, infrastructure, policy,
  // and other runtime-neutral repositories are valid adopted projects. Keep
  // the framework/runtime explicitly unknown and surface an advisory so strict
  // consumers cannot claim runtime coverage, while avoiding a false blocking
  // legacy issue with no causal repair.
  applyFrameworkMetadata(health, 'Unknown', 'low');
  pushProjectProbe(health, {
    id: 'runtime-classification',
    label: 'Runtime classification',
    status: 'warn',
    severity: 'warn',
    scope: 'project-scoped',
    applicability: 'unknown',
    issueClass: 'runtime',
    operationalImpact: 'developer-friction',
    reason:
      'No recognized runtime marker files were found. Doctor is applying runtime-neutral checks without claiming runtime-specific coverage.',
    recommendation:
      'If this repository executes code, add or configure its canonical runtime/build manifest; otherwise retain it as an observed runtime-neutral project.',
  });

  await performCommonChecks(projectPath, health);
  await appendEnterpriseSurfaceProbes(projectPath, health);
  await appendBuiltInBackendProbes(projectPath, health);
  await appendCustomConfiguredProbes(projectPath, health);
  return health;
}

function normalizeProjectFixCommands(health: ProjectHealth): ProjectHealth {
  if (!health.fixCommands) return health;

  const seen = new Set<string>();
  health.fixCommands = health.fixCommands.filter((command) => {
    const normalized = command.trim();
    // Documentation links are guidance, never executable remediation. Keep the
    // link in the issue/recommendation while refusing to expose it as a command
    // to Studio, CI, or an automated repair transaction.
    if (/^https?:\/\/\S+$/i.test(normalized) || !normalized || seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
  return health;
}

async function detectProjectRuntimeFamilies(projectPath: string): Promise<ProjectRuntimeFamily[]> {
  // Keep Doctor's composite-runtime truth aligned with the canonical workspace
  // model. Linked/adopted repositories are authorized project boundaries, so
  // manifests below that boundary are evidence about the project composition,
  // not independently discovered workspace projects.
  const nestedCandidates = detectNestedRuntimeCandidatesFromProject(projectPath);
  if (nestedCandidates.length > 0) {
    return nestedCandidates as ProjectRuntimeFamily[];
  }

  const exists = async (name: string): Promise<boolean> =>
    fsExtra.pathExists(path.join(projectPath, name));
  const entries = await fsExtra.readdir(projectPath).catch(() => [] as string[]);
  const families: ProjectRuntimeFamily[] = [];
  const add = (family: ProjectRuntimeFamily, present: boolean): void => {
    if (present && !families.includes(family)) families.push(family);
  };

  const packageJson = await exists('package.json');
  add('bun', packageJson && detectNodeRuntime(projectPath) === 'bun');
  add('deno', (await exists('deno.json')) || (await exists('deno.jsonc')));
  add('node', packageJson && !families.includes('bun'));
  add('python', (await exists('pyproject.toml')) || (await exists('requirements.txt')));
  add('go', await exists('go.mod'));
  add(
    'kotlin',
    (await exists('build.gradle.kts')) &&
      (await findFileByName(projectPath, { suffix: '.kt', under: ['src'] }))
  );
  add(
    'java',
    (await exists('pom.xml')) ||
      (await exists('build.gradle')) ||
      ((await exists('build.gradle.kts')) && !families.includes('kotlin'))
  );
  add('rust', await exists('Cargo.toml'));
  add('elixir', await exists('mix.exs'));
  add('clojure', (await exists('deps.edn')) || (await exists('project.clj')));
  add('scala', await exists('build.sbt'));
  add('php', await exists('composer.json'));
  add('ruby', await exists('Gemfile'));
  add(
    'dotnet',
    entries.some((entry) => entry.endsWith('.csproj')) || (await exists('global.json'))
  );

  const hasNativeBuild = (await exists('CMakeLists.txt')) || (await exists('meson.build'));
  if (hasNativeBuild) {
    add('cpp', await findFileByName(projectPath, { suffix: '.cpp', under: ['src', '.'] }));
    add('c', await findFileByName(projectPath, { suffix: '.c', under: ['src', '.'] }));
    if (!families.includes('c') && !families.includes('cpp')) add('cpp', true);
  }

  return families.length > 0 ? families : ['unknown'];
}

async function detectProjectArchetype(
  projectPath: string,
  health: ProjectHealth
): Promise<ProjectArchetype> {
  if (health.projectKind === 'extension') return 'plugin';
  if (health.projectKind === 'agent') return 'application';
  if (health.projectKind === 'gateway') return 'service';
  if (health.projectKind === 'platform') {
    const packageJson = await fsExtra
      .readJson(path.join(projectPath, 'package.json'))
      .catch(() => null);
    return packageJson?.workspaces ? 'monorepo' : 'platform';
  }
  if (health.projectKind === 'library') return 'library';
  if (
    health.projectKind === 'frontend' ||
    health.projectKind === 'desktop' ||
    health.projectKind === 'fullstack'
  ) {
    return 'application';
  }

  const packageJson = await fsExtra
    .readJson(path.join(projectPath, 'package.json'))
    .catch(() => null);
  const hasWorkspaceDeclaration = Boolean(
    packageJson &&
    (Array.isArray(packageJson.workspaces) ||
      (packageJson.workspaces && typeof packageJson.workspaces === 'object'))
  );
  const hasNativeBuild =
    (await fsExtra.pathExists(path.join(projectPath, 'CMakeLists.txt'))) ||
    (await fsExtra.pathExists(path.join(projectPath, 'meson.build')));
  const hasPublicHeaders = await fsExtra.pathExists(path.join(projectPath, 'include'));
  const hasBindingSurface = (
    await Promise.all(
      ['bindings', 'src/proto', 'proto', 'python', 'ruby', 'php', 'csharp', 'objective-c'].map(
        (relativePath) => fsExtra.pathExists(path.join(projectPath, relativePath))
      )
    )
  ).some(Boolean);

  if (
    (health.runtimeFamilies?.length ?? 0) >= 3 ||
    ((health.runtimeFamilies?.length ?? 0) >= 2 && hasNativeBuild && hasBindingSurface)
  ) {
    return 'platform';
  }
  if (hasWorkspaceDeclaration) return 'monorepo';

  const packageScripts =
    packageJson?.scripts && typeof packageJson.scripts === 'object' ? packageJson.scripts : {};
  const exposesPackageApi = Boolean(
    packageJson?.exports || packageJson?.types || packageJson?.main
  );
  const hasApplicationLifecycle = Boolean(
    packageScripts.start || packageScripts.dev || packageScripts.serve
  );
  if (exposesPackageApi && !hasApplicationLifecycle) {
    return /sdk|client/i.test(String(packageJson?.name ?? health.name)) ? 'sdk' : 'library';
  }
  if (hasNativeBuild && hasPublicHeaders) return 'library';
  if (health.projectKind === 'backend') return 'service';
  return 'unknown';
}

function applyArchetypeApplicability(project: ProjectHealth): void {
  const probes = project.probes ?? [];
  const duplicateConfigIndexes = probes
    .map((probe, index) => (probe.id === 'config-surface' ? index : -1))
    .filter((index) => index >= 0);
  if (probes.some((probe) => probe.id === 'surface-env-contract')) {
    project.probes = probes.filter((_, index) => !duplicateConfigIndexes.includes(index));
  }

  const nonDeployable = new Set<ProjectArchetype>([
    'library',
    'sdk',
    'platform',
    'plugin',
    'monorepo',
  ]);
  if (!project.projectArchetype || !nonDeployable.has(project.projectArchetype)) return;

  const suppressedCommands = new Set<string>();
  project.probes = (project.probes ?? []).map((probe) => {
    const isFrontendApplicationOnly =
      probe.id === 'frontend-framework-config' ||
      probe.id === 'frontend-source-tree' ||
      probe.id.startsWith('frontend-script-');
    const isDeployableOnly =
      probe.id === 'migration-surface' ||
      probe.id === 'runtime-health-surface' ||
      probe.id === 'surface-kubernetes-readiness' ||
      isFrontendApplicationOnly ||
      probe.id.endsWith('-boot-entrypoint') ||
      (probe.id === 'runtime-security-tooling' &&
        project.probes?.some((candidate) => candidate.id === 'surface-security-hygiene')) ||
      (probe.id === 'surface-env-contract' && probe.status !== 'pass');
    if (!isDeployableOnly) return probe;
    if (probe.repairCapability?.command) suppressedCommands.add(probe.repairCapability.command);
    return {
      ...probe,
      status: 'pass',
      severity: 'info',
      applicability: 'not-applicable',
      reason: `${probe.label} is not required for the detected ${project.projectArchetype} archetype.`,
      recommendation: undefined,
      repairCapability: undefined,
      repairIntent: undefined,
    };
  });

  const activeCapabilityIds = new Set(
    (project.probes ?? [])
      .map((probe) => probe.repairCapability?.id)
      .filter((id): id is string => Boolean(id))
  );
  project.repairCapabilities = (project.repairCapabilities ?? []).filter((capability) =>
    activeCapabilityIds.has(capability.id)
  );
  project.fixCommands = (project.fixCommands ?? []).filter(
    (command) => !suppressedCommands.has(command)
  );
}

async function checkProject(
  projectPath: string,
  options: { allowNonRapidkit?: boolean; freshAudit?: boolean } = {}
): Promise<ProjectHealth> {
  const health = normalizeProjectFixCommands(await checkProjectUnnormalized(projectPath, options));
  delete health._freshDependencyAudit;
  attachDependencyMaterializationCapabilities(health);
  health.runtimeFamilies = await detectProjectRuntimeFamilies(projectPath);
  if (
    health.runtimeFamily &&
    health.runtimeFamily !== 'unknown' &&
    !health.runtimeFamilies.includes(health.runtimeFamily)
  ) {
    health.runtimeFamilies.unshift(health.runtimeFamily);
  }
  if (health.runtimeFamily && health.runtimeFamily !== 'unknown') {
    health.runtimeFamilies = health.runtimeFamilies.filter((family) => family !== 'unknown');
  }
  if (health.runtimeFamilies.length > 1) {
    pushProjectProbe(health, {
      id: 'runtime-composition',
      label: 'Composite runtime coverage',
      status: 'warn',
      severity: 'warn',
      scope: 'project-scoped',
      reason: `Multiple runtime families share one project boundary: ${health.runtimeFamilies.join(', ')}. Primary adapters evaluated ${health.runtimeFamily ?? 'unknown'} only.`,
      recommendation:
        'Declare nested project boundaries or add doctor.adapters.json checks for every secondary runtime.',
      issueClass: 'runtime',
      operationalImpact: 'ci-risk',
    });
  }
  const canonicalKind = await inferWorkspaceProjectKind(projectPath);
  if (canonicalKind === 'gateway') {
    health.projectKind = 'gateway';
  } else if (canonicalKind === 'agent') {
    health.projectKind = 'agent';
  } else if (
    canonicalKind === 'backend' ||
    canonicalKind === 'service' ||
    canonicalKind === 'worker'
  ) {
    health.projectKind = 'backend';
  } else if (
    canonicalKind === 'frontend' ||
    canonicalKind === 'desktop' ||
    canonicalKind === 'extension'
  ) {
    health.projectKind = canonicalKind;
  } else if (canonicalKind === 'platform' || canonicalKind === 'library') {
    health.projectKind = canonicalKind;
  } else if (!health.projectKind) {
    health.projectKind = 'generic';
  }
  health.projectArchetype = await detectProjectArchetype(projectPath, health);
  if (health.projectArchetype === 'platform') {
    const compositionProbe = health.probes?.find((probe) => probe.id === 'runtime-composition');
    if (compositionProbe) {
      compositionProbe.reason = `Cross-language platform boundary detected: ${health.runtimeFamilies.join(', ')}. The primary ${health.runtimeFamily ?? 'unknown'} adapter is combined with portable cross-runtime evidence.`;
      compositionProbe.recommendation =
        'Add explicit adapters only for runtime-specific checks that are not represented by the portable evidence contract.';
    }
  }
  applyArchetypeApplicability(health);
  finalizeUniversalDoctorDiagnosis(health);
  return health;
}

async function srcContainsPackage(srcPath: string): Promise<boolean> {
  for (const name of await listDirectories(srcPath)) {
    if (name === '__pycache__' || name.startsWith('.')) continue;
    if (await fsExtra.pathExists(path.join(srcPath, name, '__init__.py'))) return true;
  }
  return false;
}

async function listDirectories(basePath: string): Promise<string[]> {
  try {
    const entries = await fsExtra.readdir(basePath, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    try {
      const entries = await fsExtra.readdir(basePath);
      const dirs: string[] = [];
      for (const name of entries) {
        try {
          const stat = await fsExtra.stat(path.join(basePath, name));
          if (stat.isDirectory()) {
            dirs.push(name);
          }
        } catch {
          continue;
        }
      }
      return dirs;
    } catch {
      return [];
    }
  }
}

async function hasRapidkitProjectMarkers(projectPath: string): Promise<boolean> {
  const markerFiles = ['project.json', 'context.json', 'file-hashes.json'];
  for (const metadataDir of ['.workspai', '.rapidkit']) {
    for (const markerFile of markerFiles) {
      if (await fsExtra.pathExists(path.join(projectPath, metadataDir, markerFile))) {
        return true;
      }
    }
  }

  return false;
}

function shouldIgnoreWorkspaceDir(dirName: string, ignoredDirs: Set<string>): boolean {
  if (ignoredDirs.has(dirName) || isPythonVirtualEnvironmentDirectory(dirName)) {
    return true;
  }

  const lowerName = dirName.toLowerCase();
  if (lowerName === 'dist' || lowerName.startsWith('dist-') || lowerName.startsWith('dist_')) {
    return true;
  }

  if (lowerName === 'build' || lowerName.startsWith('build-') || lowerName.startsWith('build_')) {
    return true;
  }

  return false;
}

async function findRapidkitProjectsDeep(
  workspacePath: string,
  maxDepth: number,
  ignoredDirs: Set<string>
): Promise<string[]> {
  const results = new Set<string>();
  const queue: Array<{ dir: string; depth: number }> = [{ dir: workspacePath, depth: 0 }];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) break;

    try {
      const entries = await fsExtra.readdir(current.dir);
      for (const name of entries) {
        if (shouldIgnoreWorkspaceDir(name, ignoredDirs)) continue;

        const fullPath = path.join(current.dir, name);
        let stat;
        try {
          stat = await fsExtra.stat(fullPath);
        } catch {
          continue;
        }

        if (!stat.isDirectory()) continue;

        if (await hasRapidkitProjectMarkers(fullPath)) {
          results.add(fullPath);
          continue;
        }

        if (current.depth < maxDepth) {
          queue.push({ dir: fullPath, depth: current.depth + 1 });
        }
      }
    } catch {
      continue;
    }
  }

  return Array.from(results);
}

async function findWorkspace(startPath: string): Promise<string | null> {
  // Use the canonical resolver so Doctor behaves like every other workspace
  // intelligence command when launched from an adopted/linked project.
  const canonical = findWorkspaceRootUp(startPath);
  if (canonical) return canonical;

  // Preserve read compatibility with pre-contract RapidKit workspace markers
  // that are intentionally outside the canonical project-link resolver.
  let currentPath = path.resolve(startPath);
  const root = path.parse(currentPath).root;
  while (true) {
    if (await hasWorkspaceRootMarkers(currentPath)) return currentPath;
    if (currentPath === root) return null;
    currentPath = path.dirname(currentPath);
  }
}

async function findProjectRoot(startPath: string): Promise<string | null> {
  let currentPath = path.resolve(startPath);
  const workspaceRoot = await findWorkspace(currentPath);
  const root = workspaceRoot ?? path.parse(currentPath).root;

  while (true) {
    if (await hasRapidkitProjectMarkers(currentPath)) {
      return currentPath;
    }

    if (await hasBackendProjectMarkers(currentPath)) {
      // Inside a workspace, backend markers at workspace root are usually
      // toolchain/workspace metadata and should not be treated as project scope.
      if (!workspaceRoot || currentPath !== workspaceRoot) {
        return currentPath;
      }
    }

    if (currentPath === root) {
      break;
    }

    currentPath = path.dirname(currentPath);
  }

  return null;
}

function normalizeReportedPath(targetPath: string): string {
  const resolvedPath = path.resolve(targetPath);
  if (process.platform === 'darwin') {
    return resolvedPath.replace(/^\/private(?=\/var\/)/, '');
  }
  return resolvedPath;
}

async function hasBackendProjectMarkers(projectPath: string): Promise<boolean> {
  const markerPaths = [
    'package.json',
    'pyproject.toml',
    'requirements.txt',
    'go.mod',
    'pom.xml',
    'build.gradle',
    'build.gradle.kts',
    'build.sbt',
    'Cargo.toml',
    'mix.exs',
    'deps.edn',
    'project.clj',
    'deno.json',
    'deno.jsonc',
    'composer.json',
    'Gemfile',
    'global.json',
    'CMakeLists.txt',
    'meson.build',
  ];

  for (const marker of markerPaths) {
    if (await fsExtra.pathExists(path.join(projectPath, marker))) {
      return true;
    }
  }

  const entries = await fsExtra.readdir(projectPath).catch(() => [] as string[]);
  if (entries.some((entry) => entry.endsWith('.csproj') || entry.endsWith('.sln'))) {
    return true;
  }

  return false;
}

async function hasWorkspaceRootMarkers(candidatePath: string): Promise<boolean> {
  if (hasKnownWorkspaceRootMarkers(candidatePath)) {
    return true;
  }

  const markerFiles = [
    path.join(candidatePath, '.rapidkit', 'workspace-marker.json'),
    path.join(candidatePath, '.rapidkit', 'config.json'),
  ];

  return Promise.all(markerFiles.map((marker) => fsExtra.pathExists(marker))).then((results) =>
    results.some(Boolean)
  );
}

function calculateHealthScore(
  systemChecks: HealthCheckResult[],
  projects: ProjectHealth[]
): HealthScore {
  const host = { total: 0, passed: 0, warnings: 0, errors: 0 };
  const projectScore = { total: 0, passed: 0, warnings: 0, errors: 0 };

  systemChecks.forEach((check) => {
    if (check.applicability === 'not-applicable') return;
    host.total += 1;
    if (check.status === 'ok') host.passed += 1;
    else if (check.status === 'warn') host.warnings += 1;
    else if (check.status === 'error') host.errors += 1;
  });

  projects.forEach((project) => {
    const diagnosis = project.diagnosis;
    if (diagnosis) {
      // Diagnosis is the canonical project accounting surface. Raw issues and
      // probes may describe the same causal finding and must never inflate the
      // health score simply because more than one provider observed it.
      const passed = diagnosis.coverage.passingObservations;
      const errors = diagnosis.coverage.blockingFindings;
      const warnings =
        diagnosis.coverage.advisoryFindings +
        diagnosis.coverage.unknownFindings +
        diagnosis.coverage.contradictionCount;
      projectScore.passed += passed;
      projectScore.warnings += warnings;
      projectScore.errors += errors;
      projectScore.total += passed + warnings + errors;
      return;
    }

    const probes = project.probes ?? [];
    if (probes.length > 0) {
      for (const probe of probes) {
        projectScore.total += 1;
        if (probe.status === 'pass') projectScore.passed += 1;
        else if (probe.status === 'warn') projectScore.warnings += 1;
        else projectScore.errors += 1;
      }

      // Legacy runtime checks predate probe contracts. Preserve their blocking
      // meaning until each one has a typed probe, without allowing a passing
      // surface probe to hide an unresolved runtime issue.
      if (project.issues.length > 0) {
        projectScore.total += project.issues.length;
        projectScore.errors += project.issues.length;
      }
      return;
    }

    projectScore.total += 1;
    const advisoryWarnings = getProjectAdvisoryWarningCount(project);
    const isHealthy = project.isGoProject
      ? project.issues.length === 0 && project.depsInstalled
      : project.issues.length === 0 && project.venvActive && project.depsInstalled;
    if (project.issues.length > 0 || !isHealthy) projectScore.errors += 1;
    else if (advisoryWarnings > 0) projectScore.warnings += 1;
    else projectScore.passed += 1;
  });

  const passed = host.passed + projectScore.passed;
  const warnings = host.warnings + projectScore.warnings;
  const errors = host.errors + projectScore.errors;
  const counts = buildDoctorCountSummary(projects, systemChecks);
  const total = host.total + projectScore.total;
  return {
    total,
    passed,
    warnings,
    errors,
    verdict: errors > 0 ? 'blocked' : warnings > 0 ? 'attention' : 'passed',
    presentation: {
      policy: 'doctor-multi-axis-v1',
      diagnosticPassRatePercent: total > 0 ? Math.round((passed / total) * 100) : null,
      blockingFindings: counts.blockingCauses + counts.systemErrors,
      advisoryFindings: counts.advisoryFindings,
      unknownFindings: counts.unknownFindings,
      contradictionFindings: counts.contradictionFindings,
      notApplicableChecks: counts.notApplicableChecks,
      label: 'diagnostic-pass-rate',
    },
    components: { host, projects: projectScore },
  };
}

function buildDoctorProbeSummary(project: ProjectHealth): DoctorProbeSummary {
  const probes = (project.probes ?? []).filter((probe) => probe.applicability !== 'not-applicable');
  const passed = probes.filter((probe) => probe.status === 'pass').length;
  const warnings = probes.filter((probe) => probe.status === 'warn').length;
  const failed = probes.filter((probe) => probe.status === 'fail').length;
  const blockingFindings =
    project.diagnosis?.coverage.blockingFindings ?? failed + project.issues.length;
  const advisoryFindings = project.diagnosis
    ? project.diagnosis.coverage.advisoryFindings
    : warnings;
  const unknownFindings = project.diagnosis?.coverage.unknownFindings ?? 0;
  const contradictionFindings = project.diagnosis?.coverage.contradictionCount ?? 0;
  return {
    total: probes.length,
    passed,
    warnings,
    failed,
    blockingFindings,
    advisoryFindings,
    unknownFindings,
    contradictionFindings,
    verdict:
      blockingFindings > 0
        ? 'blocked'
        : advisoryFindings + unknownFindings + contradictionFindings > 0
          ? 'attention'
          : 'passed',
  };
}

function buildDoctorCountSummary(
  projects: ProjectHealth[],
  systemChecks: HealthCheckResult[] = []
): DoctorCountSummary {
  const diagnoses = projects.map((project) => project.diagnosis).filter(Boolean);
  const summaries = projects.map(buildDoctorProbeSummary);
  return {
    projectsScanned: projects.length,
    affectedProjects: summaries.filter((summary) => summary.verdict !== 'passed').length,
    projectsBlocked: summaries.filter((summary) => summary.blockingFindings > 0).length,
    projectsNeedingAttention: summaries.filter(
      (summary) => summary.blockingFindings === 0 && summary.verdict === 'attention'
    ).length,
    blockingCauses: diagnoses.reduce(
      (sum, diagnosis) => sum + (diagnosis?.coverage.blockingFindings ?? 0),
      0
    ),
    advisoryFindings: diagnoses.reduce(
      (sum, diagnosis) => sum + (diagnosis?.coverage.advisoryFindings ?? 0),
      0
    ),
    unknownFindings: diagnoses.reduce(
      (sum, diagnosis) => sum + (diagnosis?.coverage.unknownFindings ?? 0),
      0
    ),
    contradictionFindings: diagnoses.reduce(
      (sum, diagnosis) => sum + (diagnosis?.coverage.contradictionCount ?? 0),
      0
    ),
    repairableFindings: diagnoses.reduce(
      (sum, diagnosis) => sum + (diagnosis?.coverage.repairableFindings ?? 0),
      0
    ),
    manualFindings: diagnoses.reduce(
      (sum, diagnosis) => sum + (diagnosis?.coverage.manualFindings ?? 0),
      0
    ),
    unsupportedFindings: diagnoses.reduce(
      (sum, diagnosis) => sum + (diagnosis?.coverage.unsupportedFindings ?? 0),
      0
    ),
    dependencyAdvisorySubjects: projects.reduce(
      (sum, project) => sum + (project.dependencyAudit?.subjects.length ?? 0),
      0
    ),
    dependencyVulnerabilityFindings: projects.reduce(
      (sum, project) => sum + (project.dependencyAudit?.findingCount ?? 0),
      0
    ),
    notApplicableChecks:
      projects.reduce(
        (sum, project) =>
          sum +
          (project.probes ?? []).filter((probe) => probe.applicability === 'not-applicable').length,
        0
      ) + systemChecks.filter((check) => check.applicability === 'not-applicable').length,
    systemErrors: systemChecks.filter((check) => check.status === 'error').length,
  };
}

function applyProjectVerdict(project: ProjectHealth): void {
  const summary = buildDoctorProbeSummary(project);
  project.probeSummary = summary;
  project.verdict = summary.verdict;
}

function buildScoreBreakdown(
  systemChecks: Array<{ id: string; label: string; result: HealthCheckResult }>,
  projects: ProjectHealth[],
  options: { includeWorkspaceAggregateRules?: boolean } = {}
): ScoreBreakdownItem[] {
  const breakdown: ScoreBreakdownItem[] = [];

  for (const check of systemChecks) {
    breakdown.push({
      id: check.id,
      label: check.label,
      status: check.result.status,
      scope: 'host-system',
      policyRuleId: 'system-status-derived',
      reason: check.result.details || check.result.message,
    });
  }

  const sortedProjects = [...projects].sort((a, b) => {
    const left = `${a.path || ''}|${a.name || ''}`.toLowerCase();
    const right = `${b.path || ''}|${b.name || ''}`.toLowerCase();
    return left.localeCompare(right);
  });

  for (const project of sortedProjects) {
    applyProjectVerdict(project);
    if (project.diagnosis) {
      for (const probe of (project.probes ?? []).filter((entry) => entry.status === 'pass')) {
        breakdown.push({
          id: `project:${project.name}:probe:${probe.id}`,
          label: `${project.name} · ${probe.label}`,
          status: 'ok',
          scope: 'project-scoped',
          policyRuleId: `project-probe-${probe.id}`,
          reason: probe.reason,
        });
      }
      for (const finding of project.diagnosis.findings) {
        breakdown.push({
          id: `project:${project.name}:diagnosis:${finding.id}`,
          label: `${project.name} · ${finding.label}`,
          status: finding.status === 'blocking' ? 'error' : 'warn',
          scope: 'project-scoped',
          policyRuleId: `project-diagnosis-${finding.issueClass}`,
          reason: finding.symptom,
        });
      }
    } else {
      for (const probe of project.probes ?? []) {
        breakdown.push({
          id: `project:${project.name}:probe:${probe.id}`,
          label: `${project.name} · ${probe.label}`,
          status: probe.status === 'pass' ? 'ok' : probe.status === 'warn' ? 'warn' : 'error',
          scope: 'project-scoped',
          policyRuleId: `project-probe-${probe.id}`,
          reason: probe.reason,
        });
      }
      for (const [index, issue] of project.issues.entries()) {
        breakdown.push({
          id: `project:${project.name}:legacy:${index + 1}`,
          label: `${project.name} · Runtime issue`,
          status: 'error',
          scope: 'project-scoped',
          policyRuleId: 'project-runtime-issue',
          reason: issue,
        });
      }
    }
    if ((project.probes?.length ?? 0) === 0 && project.issues.length === 0) {
      breakdown.push({
        id: `project:${project.name}`,
        label: `Project ${project.name}`,
        status: 'ok',
        scope: 'project-scoped',
        policyRuleId: 'project-checks-passed',
        reason: 'Project checks passed',
      });
    }
  }

  if (options.includeWorkspaceAggregateRules) {
    const totalProjectIssues = projects.reduce(
      (sum, project) => sum + buildDoctorProbeSummary(project).blockingFindings,
      0
    );
    const advisoryWarnings = projects.reduce(
      (sum, project) => sum + buildDoctorProbeSummary(project).advisoryFindings,
      0
    );
    const systemErrors = systemChecks.filter((check) => check.result.status === 'error').length;

    breakdown.push({
      id: 'workspace:projects-discovered',
      label: 'Workspace projects discovered',
      status: projects.length > 0 ? 'ok' : 'warn',
      scope: 'workspace-aggregate',
      policyRuleId: 'workspace-project-discovery',
      reason:
        projects.length > 0
          ? `${projects.length} project(s) discovered for workspace analysis.`
          : 'No projects discovered for workspace analysis.',
    });

    breakdown.push({
      id: 'workspace:system-error-gate',
      label: 'Workspace system error gate',
      status: systemErrors > 0 ? 'error' : 'ok',
      scope: 'workspace-aggregate',
      policyRuleId: 'workspace-system-error-gate',
      reason:
        systemErrors > 0
          ? `${systemErrors} system requirement gate(s) failed.`
          : 'All system requirement gates passed.',
    });

    breakdown.push({
      id: 'workspace:blocking-issues-gate',
      label: 'Workspace blocking issues gate',
      status: totalProjectIssues > 0 ? 'error' : 'ok',
      scope: 'workspace-aggregate',
      policyRuleId: 'workspace-blocking-issues-gate',
      reason:
        totalProjectIssues > 0
          ? `${totalProjectIssues} blocking project issue(s) detected.`
          : 'No blocking project issues detected.',
    });

    breakdown.push({
      id: 'workspace:advisory-warnings-gate',
      label: 'Workspace advisory warnings gate',
      status: advisoryWarnings > 0 ? 'warn' : 'ok',
      scope: 'workspace-aggregate',
      policyRuleId: 'workspace-advisory-warning-gate',
      reason:
        advisoryWarnings > 0
          ? `${advisoryWarnings} advisory warning(s) detected.`
          : 'No advisory warnings detected.',
    });
  }

  return breakdown;
}

async function getWorkspaceHealth(
  workspacePath: string,
  allowProjectCache: boolean = true,
  policyProfile: DoctorPolicyProfile = resolveDoctorPolicyProfile({}),
  fresh: boolean = false
): Promise<WorkspaceHealth> {
  let workspaceName = path.basename(workspacePath);

  const marker = await readWorkspaceMarker(workspacePath);
  if (typeof marker?.name === 'string' && marker.name.trim().length > 0) {
    workspaceName = marker.name;
  } else {
    try {
      for (const manifestPath of workspaceMetadataCandidates(workspacePath, 'workspace.json')) {
        if (!(await fsExtra.pathExists(manifestPath))) continue;
        const manifest = await fsExtra.readJSON(manifestPath);
        workspaceName = manifest.workspace_name || manifest.name || workspaceName;
        break;
      }
    } catch {
      // Use directory name as fallback
    }
  }

  const [systemHealth, projectPaths] = await Promise.all([
    collectSystemChecks(workspacePath),
    collectWorkspaceProjectPaths(workspacePath),
  ]);

  const health: WorkspaceHealth = {
    workspacePath,
    workspaceName,
    python: systemHealth.python,
    poetry: systemHealth.poetry,
    pipx: systemHealth.pipx,
    go: systemHealth.go,
    rapidkitCore: systemHealth.rapidkitCore,
    cliResolution: systemHealth.cliResolution,
    projects: [],
    policyProfile,
  };

  logger.debug(`Workspace scan found ${projectPaths.length} project(s)`);

  const projectSignature = await buildWorkspaceProjectSignature(
    workspacePath,
    projectPaths,
    health.go
  );
  const cachePath = path.join(workspacePath, WORKSPACE_SUPPLEMENTAL_ARTIFACTS.doctorWorkspaceCache);
  const cached =
    allowProjectCache && !fresh
      ? await loadWorkspaceProjectCache(cachePath, projectSignature)
      : null;

  if (cached) {
    health.projects = cached.projects;
    for (const projectHealth of health.projects) {
      // Cached scans are untrusted input at the executable-command boundary.
      // Reapply current sanitization even when the source signature is valid.
      normalizeProjectFixCommands(projectHealth);
      finalizeUniversalDoctorDiagnosis(projectHealth, cached.generatedAt);
    }
    health.projectScanCached = true;
    logger.debug(`Workspace project health cache hit: ${cachePath}`);
  } else {
    try {
      const scanGeneratedAt = new Date().toISOString();
      const projectHealthResults = await mapDoctorProjectsWithConcurrency(
        projectPaths,
        (projectPath) =>
          checkProject(projectPath, {
            allowNonRapidkit: true,
            freshAudit: fresh,
          })
      );
      for (const projectHealth of projectHealthResults) {
        finalizeUniversalDoctorDiagnosis(projectHealth, scanGeneratedAt);
      }
      health.projects = projectHealthResults;
      health.projectScanCached = false;
      await saveWorkspaceProjectCache(workspacePath, {
        schemaVersion: DOCTOR_WORKSPACE_CACHE_SCHEMA,
        signature: projectSignature,
        generatedAt: scanGeneratedAt,
        projects: projectHealthResults,
      });
      logger.debug(`Workspace project health cache refreshed: ${cachePath}`);
    } catch (err) {
      logger.debug(`Failed to scan workspace projects: ${err}`);
    }
  }

  health.projectScanSignature = projectSignature;
  health.projectScanCachePath = cachePath;

  const contextualSystemHealth = contextualizeDoctorSystemChecks(
    {
      python: health.python,
      poetry: health.poetry,
      pipx: health.pipx,
      go: health.go,
      rapidkitCore: health.rapidkitCore,
      cliResolution: health.cliResolution,
    },
    health.projects
  );
  health.python = contextualSystemHealth.python;
  health.poetry = contextualSystemHealth.poetry;
  health.pipx = contextualSystemHealth.pipx;
  health.go = contextualSystemHealth.go;
  health.rapidkitCore = contextualSystemHealth.rapidkitCore;
  health.cliResolution = contextualSystemHealth.cliResolution;

  const diagnoses = await buildWorkspaceDoctorGraphDiagnoses(
    workspacePath,
    health.projects.map((project) => ({
      projectPath: project.path,
      projectName: project.name,
      probes: doctorGraphDiagnosisProbes(project),
      issues: project.issues,
    }))
  );
  for (const [index, project] of health.projects.entries()) {
    project.graphDiagnosis = diagnoses[index];
    enrichDoctorDiagnosisWithGraph(project);
  }

  // Calculate health score
  const healthChecks = [
    health.python,
    health.poetry,
    health.pipx,
    health.go,
    health.rapidkitCore,
    health.cliResolution,
  ];
  health.healthScore = calculateHealthScore(healthChecks, health.projects);
  health.scoreBreakdown = buildScoreBreakdown(
    [
      { id: 'system-python', label: 'Python', result: health.python },
      { id: 'system-poetry', label: 'Poetry', result: health.poetry },
      { id: 'system-pipx', label: 'pipx', result: health.pipx },
      { id: 'system-go', label: 'Go', result: health.go },
      { id: 'system-rapidkit-core', label: 'RapidKit Core', result: health.rapidkitCore },
      { id: 'system-cli-resolution', label: 'CLI resolution', result: health.cliResolution },
    ],
    health.projects,
    { includeWorkspaceAggregateRules: true }
  );
  health.scopeProvenance = buildScopeProvenanceSummary(health.scoreBreakdown);
  health.evidenceFreshness = buildEvidenceFreshnessSummary(
    health.projects,
    new Date().toISOString()
  );

  // Extract version info
  if (health.rapidkitCore.status === 'ok') {
    const versionMatch = health.rapidkitCore.message.match(/([\d.]+(?:rc\d+)?(?:a\d+)?(?:b\d+)?)/);
    if (versionMatch) {
      health.coreVersion = versionMatch[1];
    }
  }

  const previousEvidencePath = await firstExistingWorkspaceArtifactPath(
    workspacePath,
    DOCTOR_WORKSPACE_REPORT_PATH
  );
  const previousEvidence = previousEvidencePath
    ? await readDoctorEvidenceIfPresent(previousEvidencePath, 'workspace')
    : null;
  health.driftDelta = buildWorkspaceDriftDelta(previousEvidence, health);

  health.evidencePath = await writeDoctorEvidence(workspacePath, health, cached ? cachePath : null);
  health.receiptPath = await writeDoctorReceipt(
    workspacePath,
    buildDoctorReceiptPayload({
      scopeKind: 'workspace',
      scopeRoot: workspacePath,
      scopeName: health.workspaceName,
      workspacePath,
      projects: health.projects,
      healthScore: health.healthScore,
      freshness: health.evidenceFreshness,
      evidencePath: health.evidencePath,
      systemChecks: [
        health.python,
        health.poetry,
        health.pipx,
        health.go,
        health.rapidkitCore,
        health.cliResolution,
      ],
    })
  );

  return health;
}

function serializeDoctorProjectForOutput(project: ProjectHealth): Record<string, unknown> {
  return {
    name: project.name,
    path: project.path,
    framework: project.framework,
    frameworkKey: project.frameworkKey,
    importStack: project.importStack,
    runtimeFamily: project.runtimeFamily,
    runtimeFamilies: project.runtimeFamilies,
    projectKind: project.projectKind,
    projectArchetype: project.projectArchetype,
    supportTier: project.supportTier,
    frameworkConfidence: project.frameworkConfidence,
    kit: project.kit,
    venvActive: project.venvActive,
    depsInstalled: project.depsInstalled,
    hasEnvFile: project.hasEnvFile,
    modulesHealthy: project.modulesHealthy,
    missingModules: project.missingModules,
    hasTests: project.hasTests,
    hasDocker: project.hasDocker,
    hasCodeQuality: project.hasCodeQuality,
    vulnerabilities: project.vulnerabilities,
    dependencyAudit: project.dependencyAudit,
    coreInstalled: project.coreInstalled,
    coreVersion: project.coreVersion,
    lastModified: project.lastModified,
    stats: project.stats,
    issues: project.issues,
    fixCommands: project.fixCommands,
    probes: project.probes,
    verdict: project.verdict ?? buildDoctorProbeSummary(project).verdict,
    probeSummary: project.probeSummary ?? buildDoctorProbeSummary(project),
    repairCapabilities: project.repairCapabilities,
    commandCapabilities: project.commandCapabilities,
    graphDiagnosis: project.graphDiagnosis,
    diagnosis: project.diagnosis,
  };
}

function projectDoctorEvidenceRelativePath(
  workspacePath: string | undefined,
  projectPath: string
): string {
  const identity = workspacePath
    ? path.relative(workspacePath, projectPath).split(path.sep).join('/')
    : path.resolve(projectPath);
  const readable =
    path
      .basename(projectPath)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'project';
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 12);
  return `.workspai/reports/projects/${readable}--${digest}/doctor-project-last-run.json`;
}

async function writeProjectDoctorEvidence(
  workspacePath: string | undefined,
  envelope: ProjectHealthEnvelope
): Promise<string | undefined> {
  const evidenceRoot = workspacePath || envelope.projectPath;
  const latestRelativePath = WORKSPACE_SUPPLEMENTAL_ARTIFACTS.doctorProject;
  const namespacedRelativePath = projectDoctorEvidenceRelativePath(
    workspacePath,
    envelope.projectPath
  );
  const evidencePath = path.join(evidenceRoot, latestRelativePath);

  try {
    const blockers = [
      ...envelope.project.issues,
      ...(envelope.project.probes ?? [])
        .filter((probe) => probe.status === 'fail')
        .map((probe) => probe.reason),
    ]
      .filter((issue): issue is string => typeof issue === 'string' && issue.trim().length > 0)
      .slice(0, 12);
    const probeSummary = buildDoctorProbeSummary(envelope.project);
    const counts = buildDoctorCountSummary(
      [envelope.project],
      [
        envelope.python,
        envelope.poetry,
        envelope.pipx,
        envelope.go,
        envelope.rapidkitCore,
        envelope.cliResolution,
      ]
    );
    const payload = withGovernanceRunMetadata(
      {
        schemaVersion: DOCTOR_PROJECT_EVIDENCE_SCHEMA,
        evidenceType: 'project',
        contract: getDoctorContractMetadata(),
        policyProfile: envelope.policyProfile,
        workspacePath: workspacePath || null,
        projectPath: envelope.projectPath,
        projectName: envelope.projectName,
        healthScore: envelope.healthScore,
        evidenceFreshness: envelope.evidenceFreshness,
        system: {
          python: envelope.python,
          poetry: envelope.poetry,
          pipx: envelope.pipx,
          go: envelope.go,
          rapidkitCore: envelope.rapidkitCore,
          cliResolution: envelope.cliResolution,
        },
        project: envelope.project,
        driftDelta: envelope.driftDelta,
        summary: {
          counts,
          scopeProvenance: envelope.scopeProvenance,
          verdict: probeSummary.verdict,
          probeSummary,
          blockingFindings: probeSummary.blockingFindings,
          advisoryFindings: probeSummary.advisoryFindings,
        },
        scoreBreakdown: envelope.scoreBreakdown ?? [],
      },
      {
        commandId: 'projectDoctor',
        exitCode: computeDoctorGateExitCode(envelope.healthScore, {
          profile: envelope.policyProfile?.name,
        }),
        generatedAt: new Date().toISOString(),
        blockers,
        runId: resolveGovernanceRunId(),
      }
    );
    assertDoctorEvidenceSemanticInvariants(payload);
    if (workspacePath) {
      await writeWorkspaceArtifactJsonSet(workspacePath, latestRelativePath, [
        { relativePath: latestRelativePath, payload },
        { relativePath: namespacedRelativePath, payload },
      ]);
    } else {
      await writeWorkspaceArtifactJson(evidenceRoot, latestRelativePath, payload);
    }
    if (workspacePath && path.resolve(workspacePath) !== path.resolve(envelope.projectPath)) {
      await writeWorkspaceArtifactJson(envelope.projectPath, latestRelativePath, payload);
    }
    return evidencePath;
  } catch (error) {
    throw error;
  }
}

function buildDoctorReceiptPayload(input: {
  scopeKind: 'workspace' | 'project';
  scopeRoot: string;
  scopeName: string;
  workspacePath?: string | null;
  projectPath?: string | null;
  projects: ProjectHealth[];
  healthScore?: HealthScore;
  freshness?: EvidenceFreshnessSummary;
  evidencePath?: string | null;
  systemChecks?: HealthCheckResult[];
}): Record<string, unknown> {
  const generatedAt = new Date().toISOString();
  const freshness = input.freshness ?? buildEvidenceFreshnessSummary(input.projects, generatedAt);
  const counts = buildDoctorCountSummary(input.projects, input.systemChecks);
  const affectedProjects = input.projects
    .map((project) => {
      const summary = buildDoctorProbeSummary(project);
      return {
        name: project.name,
        path: project.path,
        runtimeFamily: project.runtimeFamily ?? 'unknown',
        framework: project.framework ?? 'Unknown',
        verdict: summary.verdict,
        blockingCauses: project.diagnosis?.coverage.blockingFindings ?? summary.blockingFindings,
        advisoryFindings: project.diagnosis?.coverage.advisoryFindings ?? summary.advisoryFindings,
        unknownFindings: project.diagnosis?.coverage.unknownFindings ?? 0,
      };
    })
    .filter(
      (project) =>
        project.blockingCauses > 0 || project.advisoryFindings > 0 || project.unknownFindings > 0
    );
  const blockers = input.projects.flatMap((project) =>
    (project.diagnosis?.findings ?? [])
      .filter((finding) => finding.status === 'blocking')
      .map((finding) => ({
        id: finding.id,
        projectName: project.name,
        projectPath: project.path,
        issueClass: finding.issueClass,
        symptom: finding.symptom,
        repairDisposition: finding.repair.disposition,
        ...(finding.repair.capabilityId ? { capabilityId: finding.repair.capabilityId } : {}),
      }))
  );
  const repairableBlockingFindings = input.projects.reduce(
    (count, project) =>
      count +
      (project.diagnosis?.findings ?? []).filter(
        (finding) =>
          finding.status === 'blocking' &&
          (finding.repair.disposition === 'automatic' ||
            finding.repair.disposition === 'approval-required')
      ).length,
    0
  );
  const verdict =
    input.healthScore?.verdict ??
    (counts.blockingCauses > 0
      ? 'blocked'
      : counts.advisoryFindings + counts.unknownFindings > 0
        ? 'attention'
        : 'passed');
  const next =
    freshness.status !== 'fresh'
      ? {
          action: 'refresh',
          reason: 'Doctor evidence is stale or has unknown freshness.',
          commands: [`npx workspai doctor ${input.scopeKind} --fresh --json=summary`],
        }
      : counts.blockingCauses > 0 && repairableBlockingFindings > 0
        ? {
            action: 'repair',
            reason: 'At least one blocking cause has a typed repair capability.',
            commands: [`npx workspai doctor ${input.scopeKind} --plan --json=summary`],
          }
        : counts.blockingCauses > 0
          ? {
              action: 'review',
              reason: 'Blocking causes remain, but no automatic typed repair covers every cause.',
              commands: [`npx workspai doctor ${input.scopeKind} --json`],
            }
          : verdict === 'attention'
            ? {
                action: 'review',
                reason: 'No blocker remains; advisory or unknown findings need policy review.',
                commands: [`npx workspai doctor ${input.scopeKind} --json=summary`],
              }
            : {
                action: 'verify',
                reason: 'Doctor is healthy; canonical Workspace Intelligence verification is next.',
                commands: ['npx workspai workspace intelligence run --strict --json'],
              };
  return {
    schemaVersion: WORKSPACE_SUPPLEMENTAL_ARTIFACT_CONTRACTS.doctorReceipt.schemaVersion,
    generatedAt,
    scope: {
      kind: input.scopeKind,
      root: input.scopeRoot,
      name: input.scopeName,
      workspacePath: input.workspacePath ?? null,
      projectPath: input.projectPath ?? null,
    },
    verdict,
    counts,
    freshness,
    affectedProjects,
    blockers,
    next,
    artifacts: {
      evidence: input.evidencePath ?? null,
      receipt: path.join(input.scopeRoot, WORKSPACE_SUPPLEMENTAL_ARTIFACTS.doctorReceipt),
    },
  };
}

async function writeDoctorReceipt(
  scopeRoot: string,
  payload: Record<string, unknown>,
  mirrorRoots: string[] = []
): Promise<string> {
  assertJsonSchemaContract(
    payload,
    'contracts/workspace-intelligence/doctor-receipt.v1.json',
    `Doctor receipt ${scopeRoot}`
  );
  await writeWorkspaceArtifactJson(
    scopeRoot,
    WORKSPACE_SUPPLEMENTAL_ARTIFACTS.doctorReceipt,
    payload
  );
  for (const mirrorRoot of mirrorRoots) {
    if (path.resolve(mirrorRoot) === path.resolve(scopeRoot)) continue;
    await writeWorkspaceArtifactJson(
      mirrorRoot,
      WORKSPACE_SUPPLEMENTAL_ARTIFACTS.doctorReceipt,
      payload
    );
  }
  return path.join(scopeRoot, WORKSPACE_SUPPLEMENTAL_ARTIFACTS.doctorReceipt);
}

async function writeDoctorRemediationPlanArtifact(
  scopeRoot: string,
  remediationPlan: RemediationPlan,
  mirrorRoots: string[] = []
): Promise<string | undefined> {
  const artifactPath = path.join(scopeRoot, WORKSPACE_SUPPLEMENTAL_ARTIFACTS.doctorRemediationPlan);
  try {
    await writeWorkspaceArtifactJson(
      scopeRoot,
      WORKSPACE_SUPPLEMENTAL_ARTIFACTS.doctorRemediationPlan,
      remediationPlan
    );
    for (const mirrorRoot of mirrorRoots) {
      if (path.resolve(mirrorRoot) === path.resolve(scopeRoot)) {
        continue;
      }
      await writeWorkspaceArtifactJson(
        mirrorRoot,
        WORKSPACE_SUPPLEMENTAL_ARTIFACTS.doctorRemediationPlan,
        remediationPlan
      );
    }
    return artifactPath;
  } catch (error) {
    if (error instanceof Error && error.message.includes('violates contracts/')) {
      throw error;
    }
    return undefined;
  }
}

async function writeDoctorFixResultArtifact(
  scopeRoot: string,
  fixResult: DoctorFixExecutionResult,
  mirrorRoots: string[] = []
): Promise<string | undefined> {
  const artifactPath = path.join(scopeRoot, WORKSPACE_SUPPLEMENTAL_ARTIFACTS.doctorFixResult);
  try {
    await writeWorkspaceArtifactJson(
      scopeRoot,
      WORKSPACE_SUPPLEMENTAL_ARTIFACTS.doctorFixResult,
      fixResult
    );
    for (const mirrorRoot of mirrorRoots) {
      if (path.resolve(mirrorRoot) === path.resolve(scopeRoot)) {
        continue;
      }
      await writeWorkspaceArtifactJson(
        mirrorRoot,
        WORKSPACE_SUPPLEMENTAL_ARTIFACTS.doctorFixResult,
        fixResult
      );
    }
    return artifactPath;
  } catch {
    return undefined;
  }
}

async function recordDoctorFixHistory(
  scopeRoot: string,
  fixResult: DoctorFixExecutionResult,
  scope: 'workspace' | 'project'
): Promise<void> {
  try {
    await recordWorkspaceHistory(scopeRoot, historyEntryFromDoctorFixResult(fixResult, scope));
  } catch {
    // Non-fatal: Doctor evidence and fix result artifacts remain the source of truth.
  }
}

async function getProjectHealthEnvelope(
  projectPath: string,
  policyProfile: DoctorPolicyProfile = resolveDoctorPolicyProfile({}),
  fresh: boolean = false
): Promise<ProjectHealthEnvelope> {
  const workspacePath = await findWorkspace(projectPath);
  const systemHealth = await collectSystemChecks(workspacePath || projectPath);
  const projectHealth = await checkProject(projectPath, {
    allowNonRapidkit: true,
    freshAudit: fresh,
  });
  const contextualSystemHealth = contextualizeDoctorSystemChecks(systemHealth, [projectHealth]);
  finalizeUniversalDoctorDiagnosis(projectHealth);
  projectHealth.graphDiagnosis = await buildDoctorGraphDiagnosis({
    workspacePath: workspacePath || undefined,
    projectPath,
    projectName: projectHealth.name,
    probes: doctorGraphDiagnosisProbes(projectHealth),
    issues: projectHealth.issues,
  });
  enrichDoctorDiagnosisWithGraph(projectHealth);
  const healthScore = calculateHealthScore(
    [
      contextualSystemHealth.python,
      contextualSystemHealth.poetry,
      contextualSystemHealth.pipx,
      contextualSystemHealth.go,
      contextualSystemHealth.rapidkitCore,
      contextualSystemHealth.cliResolution,
    ],
    [projectHealth]
  );

  const envelope: ProjectHealthEnvelope = {
    workspacePath: workspacePath || undefined,
    projectPath,
    projectName: path.basename(projectPath),
    python: contextualSystemHealth.python,
    poetry: contextualSystemHealth.poetry,
    pipx: contextualSystemHealth.pipx,
    go: contextualSystemHealth.go,
    rapidkitCore: contextualSystemHealth.rapidkitCore,
    cliResolution: contextualSystemHealth.cliResolution,
    project: projectHealth,
    healthScore,
    policyProfile,
  };

  envelope.scoreBreakdown = buildScoreBreakdown(
    [
      { id: 'system-python', label: 'Python', result: envelope.python },
      { id: 'system-poetry', label: 'Poetry', result: envelope.poetry },
      { id: 'system-pipx', label: 'pipx', result: envelope.pipx },
      { id: 'system-go', label: 'Go', result: envelope.go },
      { id: 'system-rapidkit-core', label: 'RapidKit Core', result: envelope.rapidkitCore },
      { id: 'system-cli-resolution', label: 'CLI resolution', result: envelope.cliResolution },
    ],
    [envelope.project]
  );
  envelope.scopeProvenance = buildScopeProvenanceSummary(envelope.scoreBreakdown);
  envelope.evidenceFreshness = buildEvidenceFreshnessSummary(
    [envelope.project],
    new Date().toISOString()
  );

  const projectLocalEvidencePath = await firstExistingWorkspaceArtifactPath(
    projectPath,
    WORKSPACE_SUPPLEMENTAL_ARTIFACTS.doctorProject
  );
  const workspaceProjectEvidencePath = workspacePath
    ? await firstExistingWorkspaceArtifactPath(
        workspacePath,
        projectDoctorEvidenceRelativePath(workspacePath, projectPath)
      )
    : null;
  const previousEvidencePath = projectLocalEvidencePath ?? workspaceProjectEvidencePath;
  const previousEvidence = previousEvidencePath
    ? await readDoctorEvidenceIfPresent(previousEvidencePath, 'project')
    : null;
  envelope.driftDelta = buildProjectDriftDelta(previousEvidence, envelope);

  envelope.evidencePath = await writeProjectDoctorEvidence(workspacePath || undefined, envelope);
  const receiptRoot = workspacePath || projectPath;
  envelope.receiptPath = await writeDoctorReceipt(
    receiptRoot,
    buildDoctorReceiptPayload({
      scopeKind: 'project',
      scopeRoot: receiptRoot,
      scopeName: envelope.projectName,
      workspacePath: workspacePath || null,
      projectPath,
      projects: [envelope.project],
      healthScore: envelope.healthScore,
      freshness: envelope.evidenceFreshness,
      evidencePath: envelope.evidencePath,
      systemChecks: [
        envelope.python,
        envelope.poetry,
        envelope.pipx,
        envelope.go,
        envelope.rapidkitCore,
        envelope.cliResolution,
      ],
    }),
    workspacePath && path.resolve(workspacePath) !== path.resolve(projectPath) ? [projectPath] : []
  );
  return envelope;
}

function renderHealthCheck(check: HealthCheckResult, label: string): void {
  const icon = check.status === 'ok' ? '✅' : check.status === 'warn' ? '⚠️' : '❌';
  const color =
    check.status === 'ok' ? chalk.green : check.status === 'warn' ? chalk.yellow : chalk.red;

  console.log(`${icon} ${chalk.bold(label)}: ${color(check.message)}`);

  // Show multiple paths if available
  if (check.paths && check.paths.length > 0) {
    check.paths.forEach((p) => {
      const versionSuffix = p.version ? chalk.cyan(` -> ${p.version}`) : '';
      console.log(
        `   ${chalk.cyan('•')} ${chalk.gray(p.location)}: ${chalk.dim(p.path)}${versionSuffix}`
      );
    });
  }

  if (check.details) {
    console.log(`   ${chalk.gray(check.details)}`);
  }
}

function humanFixDescription(project: ProjectHealth, command: string): string {
  const capability = findRepairCapabilityForCommand(project, command);
  if (/^(?:workspai|rapidkit):doctor:repair\s/.test(command)) {
    return capability?.title ?? 'Apply Doctor-managed project repair';
  }
  if (/^https?:\/\//i.test(command.trim())) return `Open: ${command.trim()}`;

  const separator = command.match(/\s+(?:&&|;)\s+/);
  const runnable = separator
    ? command.slice((separator.index ?? 0) + separator[0].length)
    : command;
  return `Run in project: ${runnable.replace(/^npx\s+(?:--no-install\s+)?workspai\b/, 'workspai')}`;
}

function portableDoctorPath(projectPath: string, workspacePath?: string): string {
  if (!workspacePath) return '$PROJECT';
  const relative = path.relative(workspacePath, projectPath).split(path.sep).join('/');
  if (relative && !relative.startsWith('../') && relative !== '..') {
    return relative === '' ? '$WORKSPACE' : `$WORKSPACE/${relative}`;
  }
  return `external/${path.basename(projectPath)}`;
}

function renderProjectHealth(
  project: ProjectHealth,
  hostCore?: HealthCheckResult,
  options: { verbose?: boolean; workspacePath?: string; scope?: 'workspace' | 'project' } = {}
): void {
  const summary = buildDoctorProbeSummary(project);
  const icon = summary.verdict === 'blocked' ? '❌' : summary.verdict === 'attention' ? '⚠️' : '✅';
  const nameColor =
    summary.verdict === 'blocked'
      ? chalk.red
      : summary.verdict === 'attention'
        ? chalk.yellow
        : chalk.green;

  console.log(`\n${icon} ${chalk.bold('Project')}: ${nameColor(project.name)}`);

  // Show framework
  if (project.framework) {
    const frameworkIcon =
      project.framework === 'FastAPI' ||
      project.framework === 'Django' ||
      project.framework === 'Flask'
        ? '🐍'
        : project.framework === 'NestJS'
          ? '🦅'
          : project.framework === 'Next.js' ||
              project.framework === 'Nuxt' ||
              project.framework === 'Remix'
            ? '▲'
            : project.framework === 'React' || project.framework === 'Vite'
              ? '⚛️'
              : project.framework === 'Vue'
                ? '🟢'
                : project.framework === 'Angular'
                  ? '🅰️'
                  : project.framework === 'SvelteKit'
                    ? '🧡'
                    : project.framework === 'Spring Boot'
                      ? '☕'
                      : project.framework === 'Rust'
                        ? '🦀'
                        : project.framework === 'Elixir' || project.framework === 'Phoenix'
                          ? '🧪'
                          : project.framework === 'Clojure'
                            ? '⚙️'
                            : project.framework === 'Scala'
                              ? '🔺'
                              : project.framework === 'Kotlin'
                                ? '🟣'
                                : project.framework === 'Deno'
                                  ? '🦕'
                                  : project.framework === 'Bun'
                                    ? '🥖'
                                    : project.framework === 'Go/Fiber'
                                      ? '🐹'
                                      : project.framework === 'Go/Gin'
                                        ? '🐹'
                                        : project.framework === 'Laravel' ||
                                            project.framework === 'PHP'
                                          ? '🐘'
                                          : project.framework === 'Ruby on Rails' ||
                                              project.framework === 'Ruby'
                                            ? '💎'
                                            : project.framework === 'ASP.NET'
                                              ? '🔷'
                                              : '📦';
    const frameworkLabel = ['C', 'C++', 'Python', 'Unknown'].includes(project.framework)
      ? 'Detected stack'
      : 'Framework';
    console.log(
      `   ${frameworkIcon} ${frameworkLabel}: ${chalk.cyan(project.framework)}${project.kit ? chalk.gray(` (${project.kit})`) : ''}`
    );

    const profileParts: string[] = [];
    if (project.runtimeFamily) {
      profileParts.push(`runtime: ${project.runtimeFamily}`);
    }
    if (project.projectKind) {
      profileParts.push(`kind: ${project.projectKind}`);
    }
    if (project.projectArchetype) {
      profileParts.push(`archetype: ${project.projectArchetype}`);
    }
    if (project.supportTier) {
      profileParts.push(`lifecycle support: ${project.supportTier}`);
    }
    if (project.diagnosis?.capability.tier) {
      profileParts.push(`diagnostic adapter: ${project.diagnosis.capability.tier}`);
    }
    if (project.frameworkConfidence) {
      profileParts.push(`confidence: ${project.frameworkConfidence}`);
    }
    if (profileParts.length > 0) {
      console.log(`   ${chalk.dim('↳')} ${chalk.gray(profileParts.join(' • '))}`);
    }
  }

  console.log(
    `   ${chalk.gray(`Boundary: ${portableDoctorPath(project.path, options.workspacePath)}`)}`
  );

  if (!options.verbose) {
    if (project.runtimeFamily === 'python' && !project.coreInstalled && hostCore?.status !== 'ok') {
      console.log(
        `   ${chalk.dim('ℹ')} RapidKit Core: ${chalk.gray('Not detected locally or globally')}`
      );
    }
    console.log(
      `   ${chalk.green(`${summary.passed} passed`)} ${chalk.gray('·')} ${chalk.yellow(`${summary.advisoryFindings} advisory`)} ${chalk.gray('·')} ${chalk.red(`${summary.blockingFindings} blocking`)}${project.diagnosis?.coverage.unknownFindings ? ` ${chalk.gray('·')} ${project.diagnosis.coverage.unknownFindings} unknown` : ''}`
    );
    const findings = (project.diagnosis?.findings ?? []).filter(
      (finding) =>
        finding.status === 'blocking' ||
        finding.status === 'unknown' ||
        finding.status === 'advisory'
    );
    for (const finding of findings.slice(0, 4)) {
      const findingIcon =
        finding.status === 'blocking' ? '✖' : finding.status === 'unknown' ? '?' : '!';
      const color = finding.status === 'blocking' ? chalk.red : chalk.yellow;
      console.log(`     ${color(findingIcon)} ${finding.label}: ${chalk.gray(finding.symptom)}`);
    }
    if (findings.length > 4) {
      const verboseScope = options.scope ?? 'workspace';
      console.log(
        `     ${chalk.dim(`… ${findings.length - 4} more finding(s); run workspai doctor ${verboseScope} --verbose`)}`
      );
    }
    return;
  }

  const isPythonProject = project.runtimeFamily === 'python';

  if (isPythonProject) {
    // Python project display
    if (project.venvActive) {
      console.log(`   ✅ Virtual environment: ${chalk.green('Active')}`);
    } else {
      console.log(`   ❌ Virtual environment: ${chalk.red('Not found')}`);
    }

    if (project.coreInstalled) {
      console.log(
        `   ${chalk.dim('ℹ')}  RapidKit Core: ${chalk.gray(project.coreVersion || 'In venv')} ${chalk.dim('(optional)')}`
      );
    } else if (hostCore?.status === 'ok') {
      console.log(
        `   ${chalk.dim('ℹ')}  RapidKit Core: ${chalk.gray('Using global installation')} ${chalk.dim('(recommended)')}`
      );
    } else {
      console.log(`   ❌ RapidKit Core: ${chalk.red('Not detected locally or globally')}`);
    }
  }

  // Dependencies (both Python and Node.js)
  if (project.depsInstalled) {
    console.log(`   ✅ Dependencies: ${chalk.green('Installed')}`);
  } else {
    console.log(`   ⚠️  Dependencies: ${chalk.yellow('Not installed')}`);
  }

  // Environment file check
  if (project.hasEnvFile !== undefined) {
    if (project.hasEnvFile) {
      console.log(`   ✅ Environment: ${chalk.green('.env configured')}`);
    } else {
      console.log(`   ⚠️  Environment: ${chalk.yellow('.env missing')}`);
    }
  }

  // Module / source tree health check
  if (project.modulesHealthy !== undefined) {
    const healthLabel =
      project.projectKind === 'frontend'
        ? 'Source tree'
        : project.projectKind === 'desktop'
          ? 'Application source'
          : project.projectKind === 'extension'
            ? 'Extension source'
            : 'Modules';
    if (project.modulesHealthy) {
      console.log(`   ✅ ${healthLabel}: ${chalk.green('Healthy')}`);
    } else if (project.missingModules && project.missingModules.length > 0) {
      console.log(
        `   ⚠️  ${healthLabel}: ${chalk.yellow(`Missing ${project.missingModules.length} init file(s)`)}`
      );
    } else if (
      project.projectKind === 'frontend' ||
      project.projectKind === 'desktop' ||
      project.projectKind === 'extension'
    ) {
      console.log(`   ⚠️  ${healthLabel}: ${chalk.yellow('No application directories detected')}`);
    }
  }

  // Project Stats
  if (project.stats) {
    const statsLine = [];
    if (project.stats.modules !== undefined) {
      statsLine.push(`${project.stats.modules} module${project.stats.modules !== 1 ? 's' : ''}`);
    }
    if (statsLine.length > 0) {
      console.log(`   📊 Stats: ${chalk.cyan(statsLine.join(' • '))}`);
    }
  }

  // Last Modified
  if (project.lastModified) {
    console.log(`   🕒 Last Modified: ${chalk.gray(project.lastModified)}`);
  }

  // Additional checks
  const additionalChecks = [];
  if (project.hasTests !== undefined) {
    additionalChecks.push(project.hasTests ? '✅ Tests' : chalk.dim('⊘ No tests'));
  }
  if (project.hasDocker !== undefined) {
    additionalChecks.push(project.hasDocker ? '✅ Docker' : chalk.dim('⊘ No Docker'));
  }
  if (project.hasCodeQuality !== undefined) {
    const qualityTool =
      project.runtimeFamily === 'node' || project.runtimeFamily === 'bun'
        ? 'ESLint'
        : project.runtimeFamily === 'rust'
          ? 'clippy'
          : project.runtimeFamily === 'elixir'
            ? 'Credo'
            : project.runtimeFamily === 'clojure'
              ? 'clj-kondo'
              : project.runtimeFamily === 'deno'
                ? 'deno lint'
                : project.framework === 'Spring Boot'
                  ? 'Static analysis'
                  : project.framework === 'Go/Fiber' || project.framework === 'Go/Gin'
                    ? 'golangci-lint'
                    : project.runtimeFamily === 'python'
                      ? 'Ruff'
                      : 'Lint';
    additionalChecks.push(
      project.hasCodeQuality ? `✅ ${qualityTool}` : chalk.dim(`⊘ No ${qualityTool}`)
    );
  }

  if (additionalChecks.length > 0) {
    console.log(`   ${additionalChecks.join(' • ')}`);
  }

  // Security vulnerabilities
  if (project.vulnerabilities !== undefined && project.vulnerabilities > 0) {
    console.log(
      `   ⚠️  Security: ${chalk.yellow(`${project.vulnerabilities} vulnerability(ies) found`)}`
    );
  }

  if (project.issues.length > 0) {
    console.log(`   ${chalk.bold('Issues:')}`);
    project.issues.forEach((issue) => {
      console.log(`     • ${chalk.yellow(issue)}`);
    });

    // Show fix commands
    if (project.fixCommands && project.fixCommands.length > 0) {
      console.log(`\n   ${chalk.bold.cyan('🔧 Quick Fix:')}`);
      project.fixCommands.forEach((cmd) => {
        console.log(`   ${chalk.white(humanFixDescription(project, cmd))}`);
      });
    }
  }

  if (project.probes && project.probes.length > 0) {
    console.log(`   ${chalk.bold('Probe checks:')}`);
    for (const probe of project.probes) {
      const icon = probe.status === 'pass' ? '✅' : probe.status === 'warn' ? '⚠️' : '❌';
      console.log(`     ${icon} ${probe.label}: ${chalk.gray(probe.reason)}`);
      if (probe.recommendation) {
        console.log(`       ${chalk.dim('↳')} ${chalk.gray(probe.recommendation)}`);
      }
    }
  }

  if (project.graphDiagnosis?.status === 'available') {
    const summary = project.graphDiagnosis.summary;
    console.log(`   ${chalk.bold('Graph-aware diagnosis:')}`);
    console.log(
      `     ${summary.findingCount} finding(s) • ${summary.affectedEntityCount} affected candidate(s) • ${summary.verificationTargetCount} verification target(s) • ${summary.proofPathCount} proof path(s)`
    );
    if (summary.unknownCount > 0) {
      console.log(
        `     ${chalk.dim('↳')} ${chalk.gray(`${summary.unknownCount} explicit unknown(s); inspect JSON evidence before expanding impact claims.`)}`
      );
    }
  } else if (
    project.graphDiagnosis &&
    ['stale', 'invalid', 'project-unresolved'].includes(project.graphDiagnosis.status)
  ) {
    console.log(
      `   ⚠️  Graph-aware diagnosis: ${chalk.yellow(project.graphDiagnosis.status)} ${chalk.dim('(refresh workspace model evidence)')}`
    );
  }

  if (project.commandCapabilities) {
    const caps = project.commandCapabilities;
    console.log(`   ${chalk.bold('Command support:')}`);
    console.log(
      `     ${chalk.green('supported')} ${caps.supportedCommands.length} • ${chalk.yellow('unsupported')} ${caps.unsupportedCommands.length} • ${chalk.gray('global')} ${caps.globalCommands.length}`
    );
    if (caps.unsupportedCommands.length > 0) {
      const preview = caps.unsupportedCommands.slice(0, 8).join(', ');
      const suffix = caps.unsupportedCommands.length > 8 ? ', ...' : '';
      console.log(`     ${chalk.dim('↳')} ${chalk.gray(`Unsupported here: ${preview}${suffix}`)}`);
    }
  }
}

async function canRunGoModTidy(): Promise<boolean> {
  return (await probeLocalGo()).status === 'available';
}

type FixRiskLevel = 'safe' | 'guarded' | 'invasive';

type FixStepKind =
  | 'manual-url'
  | 'env-copy'
  | 'package-json-script'
  | 'file-create'
  | 'file-append'
  | 'json-edit'
  | 'env-key-add'
  | 'makefile-target'
  | 'rapidkit-init'
  | 'go-mod-tidy'
  | 'dependency-sync'
  | 'shell';

interface FixPlanStep {
  projectName: string;
  projectPath: string;
  originalCommand: string;
  kind: FixStepKind;
  risk: FixRiskLevel;
  executable: boolean;
  reason?: string;
}

type RemediationPlanStudioState = 'ready' | 'blocked' | 'review-required' | 'guidance-only';
type RemediationPlanPhase =
  | 'dependency-baseline'
  | 'local-environment'
  | 'source-hygiene'
  | 'command-contract'
  | 'runtime-governance'
  | 'manual-review'
  | 'generic-execution';

interface ProjectSnapshotEntry {
  snapshotRoot: string;
  files: Map<string, string>;
  missingFiles: Set<string>;
}

interface PlannedFixStep extends FixPlanStep {
  id: string;
  phase: RemediationPlanPhase;
  order: number;
  dependsOn: string[];
  diagnosisFindingId?: string;
  causalKey?: string;
  issueId?: string;
  findingStatus: 'blocking' | 'advisory' | 'informational' | 'unknown';
  issueClass?: DoctorIssueClass;
  operationalImpact?: DoctorOperationalImpact;
  repairIntent?: DoctorRepairIntent;
  files: string[];
  operation?: DoctorRepairOperation;
  invocation?: {
    cwd: string;
    executable: string;
    args: string[];
  };
  strategy?: DoctorRepairStrategyStage[];
  transaction?: DoctorDependencyRepairTransaction;
  preview: {
    title: string;
    summary: string;
    changes: string[];
  };
  diffPreview: {
    available: boolean;
    format: 'unified' | 'summary' | 'none';
    summary: string;
    hunks: string[];
    limitations?: string[];
  };
  verifyCommand?: string;
  refreshCommands: string[];
  rollback: {
    available: boolean;
    strategy: 'snapshot' | 'idempotent' | 'manual' | 'none';
  };
  studioStatus: {
    state: RemediationPlanStudioState;
    reason: string;
  };
  executableInCurrentEnvironment: boolean;
  blockedReason?: string;
}

interface RemediationPlan {
  schemaVersion: (typeof WORKSPACE_SUPPLEMENTAL_ARTIFACT_CONTRACTS)['doctorRemediationPlan']['schemaVersion'];
  generatedAt: string;
  policyProfile: DoctorPolicyProfileName;
  fixableProjects: number;
  totalSteps: number;
  executableSteps: number;
  risk: {
    safe: number;
    guarded: number;
    invasive: number;
  };
  steps: PlannedFixStep[];
}

function parseProjectCommandFix(
  cmd: string,
  expectedTailPattern: string
): { projectPath: string } | null {
  const patterns = [
    new RegExp(
      `^Set-Location\\s+-LiteralPath\\s+"([^"]+)"\\s*;\\s*${expectedTailPattern}\\s*$`,
      'i'
    ),
    new RegExp(`^cd\\s+"([^"]+)"\\s*(?:&&|;)\\s*${expectedTailPattern}\\s*$`, 'i'),
    new RegExp(`^cd\\s+'([^']+)'\\s*(?:&&|;)\\s*${expectedTailPattern}\\s*$`, 'i'),
    new RegExp(`^cd\\s+(.+?)\\s*(?:&&|;)\\s*${expectedTailPattern}\\s*$`, 'i'),
  ];

  for (const pattern of patterns) {
    const match = cmd.match(pattern);
    if (match?.[1]) {
      return { projectPath: match[1].trim() };
    }
  }

  return null;
}

function parseEnvCopyFix(cmd: string): { projectPath: string } | null {
  return (
    parseProjectCommandFix(cmd, 'cp\\s+\\.env\\.example\\s+\\.env') ||
    parseProjectCommandFix(cmd, 'copy-item\\s+\\.env\\.example\\s+\\.env')
  );
}

function parseDependencySyncFix(
  cmd: string
): { projectPath: string; command: string; args: string[] } | null {
  const knownPatterns: Array<{ pattern: string; command: string; args: string[] }> = [
    { pattern: 'npm\\s+install', command: 'npm', args: ['install'] },
    { pattern: 'npm\\s+ci', command: 'npm', args: ['ci'] },
    { pattern: 'pnpm\\s+install', command: 'pnpm', args: ['install'] },
    { pattern: 'yarn\\s+install', command: 'yarn', args: ['install'] },
    { pattern: 'bun\\s+install', command: 'bun', args: ['install'] },
    { pattern: 'poetry\\s+install', command: 'poetry', args: ['install'] },
    {
      pattern: 'poetry\\s+install\\s+--no-root',
      command: 'poetry',
      args: ['install', '--no-root'],
    },
    { pattern: 'poetry\\s+lock', command: 'poetry', args: ['lock'] },
    {
      pattern: 'uv\\s+lock\\s+--project\\s+agents/primary',
      command: 'uv',
      args: ['lock', '--project', 'agents/primary'],
    },
    {
      pattern: 'uv\\s+sync\\s+--project\\s+agents/primary',
      command: 'uv',
      args: ['sync', '--project', 'agents/primary'],
    },
    { pattern: 'uv\\s+lock', command: 'uv', args: ['lock'] },
    { pattern: 'uv\\s+sync', command: 'uv', args: ['sync'] },
    { pattern: '(?:\\.\\/)?script\\/setup', command: 'script/setup', args: [] },
    { pattern: '(?:\\.\\/)?scripts\\/setup', command: 'scripts/setup', args: [] },
    { pattern: '(?:\\.\\/)?bin\\/setup', command: 'bin/setup', args: [] },
    { pattern: 'script[\\\\/]setup\\.cmd', command: 'script/setup.cmd', args: [] },
    { pattern: 'scripts[\\\\/]setup\\.cmd', command: 'scripts/setup.cmd', args: [] },
    { pattern: 'script[\\\\/]setup\\.ps1', command: 'script/setup.ps1', args: [] },
    { pattern: 'scripts[\\\\/]setup\\.ps1', command: 'scripts/setup.ps1', args: [] },
    { pattern: 'script\\\\setup\\.cmd', command: 'script\\setup.cmd', args: [] },
    { pattern: 'scripts\\\\setup\\.cmd', command: 'scripts\\setup.cmd', args: [] },
    {
      pattern: 'python3\\s+-m\\s+venv\\s+\\.venv',
      command: 'python3',
      args: ['-m', 'venv', '.venv'],
    },
    {
      pattern: 'python\\s+-m\\s+venv\\s+\\.venv',
      command: 'python',
      args: ['-m', 'venv', '.venv'],
    },
    {
      pattern: 'py\\s+-3\\s+-m\\s+venv\\s+\\.venv',
      command: 'py',
      args: ['-3', '-m', 'venv', '.venv'],
    },
    {
      pattern: 'pip\\s+install\\s+-r\\s+requirements\\.txt',
      command: 'pip',
      args: ['install', '-r', 'requirements.txt'],
    },
    { pattern: 'composer\\s+install', command: 'composer', args: ['install'] },
    { pattern: 'bundle\\s+install', command: 'bundle', args: ['install'] },
    {
      pattern:
        'dotnet\\s+restore\\s+agents/primary/tests/Primary\\.Tests\\.csproj\\s+--use-lock-file',
      command: 'dotnet',
      args: ['restore', 'agents/primary/tests/Primary.Tests.csproj', '--use-lock-file'],
    },
    {
      pattern: 'dotnet\\s+restore\\s+agents/primary/tests/Primary\\.Tests\\.csproj',
      command: 'dotnet',
      args: ['restore', 'agents/primary/tests/Primary.Tests.csproj'],
    },
    { pattern: 'dotnet\\s+restore', command: 'dotnet', args: ['restore'] },
    { pattern: 'cargo\\s+fetch', command: 'cargo', args: ['fetch'] },
    { pattern: 'mix\\s+deps\\.get', command: 'mix', args: ['deps.get'] },
    { pattern: 'clojure\\s+-P', command: 'clojure', args: ['-P'] },
    { pattern: 'lein\\s+deps', command: 'lein', args: ['deps'] },
    { pattern: 'sbt\\s+compile', command: 'sbt', args: ['compile'] },
    { pattern: 'go\\s+mod\\s+tidy', command: 'go', args: ['mod', 'tidy'] },
    {
      pattern:
        'mvn\\s+-B\\s+-DskipTests\\s+-Dmaven\\.repo\\.local=\\.workspai/cache/java/m2\\s+dependency:go-offline',
      command: 'mvn',
      args: [
        '-B',
        '-DskipTests',
        '-Dmaven.repo.local=.workspai/cache/java/m2',
        'dependency:go-offline',
      ],
    },
    {
      pattern:
        '\\.\\/mvnw\\s+-B\\s+-DskipTests\\s+-Dmaven\\.repo\\.local=\\.workspai/cache/java/m2\\s+dependency:go-offline',
      command: './mvnw',
      args: [
        '-B',
        '-DskipTests',
        '-Dmaven.repo.local=.workspai/cache/java/m2',
        'dependency:go-offline',
      ],
    },
    {
      pattern:
        '\\.\\\\mvnw\\.cmd\\s+-B\\s+-DskipTests\\s+-Dmaven\\.repo\\.local=\\.workspai/cache/java/m2\\s+dependency:go-offline',
      command: '.\\mvnw.cmd',
      args: [
        '-B',
        '-DskipTests',
        '-Dmaven.repo.local=.workspai/cache/java/m2',
        'dependency:go-offline',
      ],
    },
    {
      pattern: 'mvn\\s+-B\\s+-DskipTests\\s+dependency:go-offline',
      command: 'mvn',
      args: ['-B', '-DskipTests', 'dependency:go-offline'],
    },
    {
      pattern: '\\.\\/mvnw\\s+-B\\s+-DskipTests\\s+dependency:go-offline',
      command: './mvnw',
      args: ['-B', '-DskipTests', 'dependency:go-offline'],
    },
    {
      pattern: '\\.\\\\mvnw\\.cmd\\s+-B\\s+-DskipTests\\s+dependency:go-offline',
      command: '.\\mvnw.cmd',
      args: ['-B', '-DskipTests', 'dependency:go-offline'],
    },
    { pattern: 'gradle\\s+dependencies', command: 'gradle', args: ['dependencies'] },
    {
      pattern: '\\.\\/gradlew\\s+dependencies',
      command: './gradlew',
      args: ['dependencies'],
    },
    {
      pattern: '\\.\\\\gradlew\\.bat\\s+dependencies',
      command: '.\\gradlew.bat',
      args: ['dependencies'],
    },
    {
      pattern: 'gradle\\s+--project-cache-dir\\s+\\.workspai/cache/java/gradle\\s+dependencies',
      command: 'gradle',
      args: ['--project-cache-dir', '.workspai/cache/java/gradle', 'dependencies'],
    },
    {
      pattern:
        '\\.\\/gradlew\\s+--project-cache-dir\\s+\\.workspai/cache/java/gradle\\s+dependencies',
      command: './gradlew',
      args: ['--project-cache-dir', '.workspai/cache/java/gradle', 'dependencies'],
    },
    {
      pattern:
        '\\.\\\\gradlew\\.bat\\s+--project-cache-dir\\s+\\.workspai/cache/java/gradle\\s+dependencies',
      command: '.\\gradlew.bat',
      args: ['--project-cache-dir', '.workspai/cache/java/gradle', 'dependencies'],
    },
  ];

  for (const candidate of knownPatterns) {
    const parsed = parseProjectCommandFix(cmd, candidate.pattern);
    if (parsed) {
      return {
        projectPath: parsed.projectPath,
        command: candidate.command,
        args: candidate.args,
      };
    }
  }

  return null;
}

function dependencyMaterializationMetadata(
  executableValue: string,
  args: string[] = []
): {
  ecosystem: string;
  files: string[];
} {
  const executable = path.posix
    .basename(executableValue.replaceAll('\\', '/'))
    .toLowerCase()
    .replace(/\.(?:cmd|bat)$/i, '');
  if (
    /(?:^|\/)(?:script\/setup|scripts\/setup|bin\/setup)(?:\.cmd|\.ps1)?$/iu.test(
      executableValue.replaceAll('\\', '/')
    )
  ) {
    return {
      ecosystem: 'python',
      files: [
        'pyproject.toml',
        'poetry.lock',
        'uv.lock',
        'requirements.txt',
        executableValue.replaceAll('\\', '/'),
      ],
    };
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(executable)) {
    return {
      ecosystem: executable,
      files: [
        'package.json',
        'package-lock.json',
        'npm-shrinkwrap.json',
        'pnpm-lock.yaml',
        'yarn.lock',
        'bun.lock',
        'bun.lockb',
      ],
    };
  }
  if (['poetry', 'uv', 'pip', 'pip3', 'python', 'python3', 'py'].includes(executable)) {
    const projectFlag = args.indexOf('--project');
    if (executable === 'uv' && projectFlag >= 0 && args[projectFlag + 1]) {
      const projectRoot = args[projectFlag + 1].replaceAll('\\', '/').replace(/\/$/u, '');
      return {
        ecosystem: 'uv',
        files: [
          `${projectRoot}/pyproject.toml`,
          `${projectRoot}/uv.lock`,
          `${projectRoot}/requirements.txt`,
        ],
      };
    }
    return {
      ecosystem: executable === 'uv' ? 'uv' : executable === 'poetry' ? 'poetry' : 'python',
      files: ['pyproject.toml', 'poetry.lock', 'uv.lock', 'requirements.txt'],
    };
  }
  if (executable === 'go') return { ecosystem: 'go', files: ['go.mod', 'go.sum'] };
  if (executable === 'cargo') return { ecosystem: 'cargo', files: ['Cargo.toml', 'Cargo.lock'] };
  if (executable === 'composer')
    return { ecosystem: 'composer', files: ['composer.json', 'composer.lock'] };
  if (executable === 'bundle') return { ecosystem: 'bundler', files: ['Gemfile', 'Gemfile.lock'] };
  if (executable === 'mix') return { ecosystem: 'mix', files: ['mix.exs', 'mix.lock'] };
  if (executable === 'dotnet') {
    const projectFile = args.find((arg) => /\.(?:cs|fs|vb)proj$/iu.test(arg));
    const projectRoot = projectFile ? path.posix.dirname(projectFile.replaceAll('\\', '/')) : null;
    return {
      ecosystem: 'dotnet',
      files: projectRoot
        ? [
            projectFile as string,
            `${projectRoot}/Directory.Packages.props`,
            `${projectRoot}/packages.lock.json`,
          ]
        : ['Directory.Packages.props', 'packages.lock.json'],
    };
  }
  if (executable === 'clojure' || executable === 'lein')
    return { ecosystem: 'clojure', files: ['deps.edn', 'project.clj'] };
  if (executable === 'sbt') return { ecosystem: 'sbt', files: ['build.sbt'] };
  if (executable === 'mvn' || executable === 'mvnw')
    return {
      ecosystem: 'maven',
      files: ['pom.xml', '.workspai/cache/java/m2'],
    };
  if (executable === 'gradle' || executable === 'gradlew')
    return {
      ecosystem: 'gradle',
      files: ['build.gradle', 'build.gradle.kts', 'gradle.lockfile', '.workspai/cache/java/gradle'],
    };
  return { ecosystem: executable, files: [] };
}

function attachDependencyMaterializationCapabilities(health: ProjectHealth): void {
  const materializationIssue = (health.issues ?? []).find((issue) =>
    /(?:dependencies? (?:are )?(?:not (?:installed|downloaded|resolved)|missing)|dependency cache not initialized|virtual environment (?:not created|exists but)|restore\/build artifacts not found|build artifacts missing|dependencies are not warmed)/i.test(
      issue
    )
  );
  for (const command of health.fixCommands ?? []) {
    const parsed = parseDependencySyncFix(command);
    if (!parsed) continue;
    // Dependency-baseline probes can legitimately recommend a package-manager
    // command even when the installed dependency tree is already present. Do
    // not reinterpret that advisory command as a blocking materialization
    // failure. The ProjectHealth state and the typed diagnosis must describe
    // the same observable runtime state.
    if (health.depsInstalled && !materializationIssue) continue;
    const metadata = dependencyMaterializationMetadata(parsed.command, parsed.args);
    const capability = buildDependencyMaterializationRepairCapability({
      issueId: 'runtime-dependency-materialization',
      title: `Install ${metadata.ecosystem} dependencies`,
      projectPath: parsed.projectPath,
      ecosystem: metadata.ecosystem,
      executable: parsed.command,
      args: parsed.args,
      files: metadata.files,
      command,
      reason:
        'The dependency definition exists, but its local runtime dependency tree is missing or incomplete.',
      limitations: [
        'This transaction may update a lockfile when the package manager determines it is stale.',
        'Source mutation is not required when the existing manifest and lockfile are already consistent.',
      ],
    });
    const existingProbe = health.probes?.find(
      (probe) => probe.id === 'runtime-dependency-materialization'
    );
    if (existingProbe) {
      Object.assign(
        existingProbe,
        normalizeDoctorProbe(
          { ...existingProbe, repairCapability: capability },
          new Date().toISOString()
        )
      );
      continue;
    }
    pushProjectProbe(health, {
      id: 'runtime-dependency-materialization',
      label: 'Runtime dependency materialization',
      status: 'fail',
      severity: 'error',
      scope: 'project-scoped',
      reason:
        materializationIssue ??
        'The dependency definition exists, but its local runtime dependency tree is missing or incomplete.',
      recommendation:
        'Run the typed dependency materialization transaction, then recheck the exact runtime postcondition.',
      repairCapability: capability,
      issueClass: 'dependency',
      operationalImpact: 'release-risk',
    });
  }

  if (
    health.depsInstalled &&
    !(health.probes ?? []).some((probe) => probe.id === 'runtime-dependency-materialization')
  ) {
    const aggregateBoundary = (health.probes ?? []).some(
      (probe) => probe.id === 'composite-project-boundary'
    );
    const nativeBoundary = health.runtimeFamily === 'c' || health.runtimeFamily === 'cpp';
    const runtimeManagedWithoutLocalInstall = health.runtimeFamily === 'deno';
    const materializationNotApplicable =
      aggregateBoundary || nativeBoundary || runtimeManagedWithoutLocalInstall;
    const reason = aggregateBoundary
      ? 'Dependency materialization is evaluated at each registered runtime project boundary, not at this aggregate polyglot container.'
      : nativeBoundary
        ? 'Native dependency materialization is build-system and organization specific; Doctor verified the build contract without claiming a universal local dependency tree.'
        : runtimeManagedWithoutLocalInstall
          ? 'The detected runtime resolves dependencies without a project-local installation tree.'
          : dependencyMaterializationEvidenceReason(health.runtimeFamily);
    pushProjectProbe(health, {
      id: 'runtime-dependency-materialization',
      label: 'Runtime dependency materialization',
      status: 'pass',
      severity: 'info',
      scope: 'project-scoped',
      ...(materializationNotApplicable ? { applicability: 'not-applicable' as const } : {}),
      reason,
      issueClass: 'dependency',
      operationalImpact: 'none',
    });
  }
}

function dependencyMaterializationEvidenceReason(runtimeFamily?: string): string {
  switch (runtimeFamily) {
    case 'rust':
      return 'Cargo dependency resolution evidence is present. Doctor does not infer the state of a shared crate cache from Cargo.lock alone.';
    case 'go':
      return 'Go module resolution evidence is present. Doctor does not infer the state of the shared module cache from go.sum alone.';
    case 'ruby':
      return 'Bundler dependency evidence is present. Doctor does not infer a global gem installation from Gemfile.lock alone.';
    case 'elixir':
      return 'Mix dependency evidence is present. Doctor distinguishes authored lock state from the environment-specific dependency cache.';
    case 'clojure':
      return 'Clojure dependency evidence is present. Doctor does not infer the environment-specific artifact cache from the project manifest alone.';
    default:
      return 'The runtime dependency tree is materialized for the detected project ecosystem.';
  }
}

function getDoctorFixCommandTimeoutMs(): number {
  const raw = process.env.RAPIDKIT_DOCTOR_FIX_COMMAND_TIMEOUT_MS;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return 60_000;
}

export function parsePackageScriptFix(
  cmd: string
): { projectPath: string; scriptName: string; scriptValue: string } | null {
  const patterns = [
    /^cd\s+"([^"]+)"\s*(?:&&|;)\s*npm\s+pkg\s+set\s+"scripts\.([^=]+)=([^"]+)"\s*$/i,
    /^cd\s+'([^']+)'\s*(?:&&|;)\s*npm\s+pkg\s+set\s+'scripts\.([^=]+)=([^']+)'\s*$/i,
    /^cd\s+(.+?)\s*(?:&&|;)\s*npm\s+pkg\s+set\s+scripts\.([^=\s]+)=(.+)\s*$/i,
  ];

  for (const pattern of patterns) {
    const match = cmd.match(pattern);
    if (!match?.[1] || !match?.[2] || !match?.[3]) {
      continue;
    }
    return {
      projectPath: match[1].trim(),
      scriptName: match[2].trim(),
      scriptValue: match[3].trim().replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
    };
  }

  return null;
}

export function parseInternalRepairCommand(cmd: string): DoctorRepairOperation | null {
  const match = cmd.trim().match(/^(?:workspai|rapidkit):doctor:repair\s+([A-Za-z0-9_-]+)$/);
  if (!match?.[1]) return null;

  try {
    const decoded = Buffer.from(match[1], 'base64url').toString('utf8');
    const value = JSON.parse(decoded) as unknown;
    return parseDoctorRepairOperation(value);
  } catch {
    return null;
  }
}

function buildRemediationStepId(input: {
  projectName: string;
  kind: string;
  command: string;
  operation?: DoctorRepairOperation;
  capabilityId?: string;
}): string {
  const identity = input.operation
    ? buildRepairOperationIdentity(input.operation)
    : input.capabilityId
      ? `capability:${input.capabilityId}`
      : `command:${input.command}`;
  const digest = createHash('sha256').update(identity).digest('base64url').slice(0, 16);
  return `${input.projectName}:${input.kind}:${digest}`;
}

export function buildRepairOperationIdentity(operation: DoctorRepairOperation): string {
  switch (operation.type) {
    case 'file-create':
      return `file-create:${operation.path}:${operation.overwrite}:${operation.content}`;
    case 'file-append':
      return `file-append:${operation.path}:${operation.ensureNewline}:${operation.lines.join('\n')}`;
    case 'file-copy':
      return `file-copy:${operation.sourcePath}:${operation.path}:${operation.overwrite}`;
    case 'package-json-script':
      return `package-json-script:${operation.path}:${operation.scriptName}:${operation.scriptValue}`;
    case 'json-edit':
      return `json-edit:${operation.path}:${operation.edits
        .map((edit) => `${edit.pointer}=${JSON.stringify(edit.value)}`)
        .join('|')}`;
    case 'env-key-add':
      return `env-key-add:${operation.path}:${operation.keys
        .map((key) => `${key.name}=${key.value ?? ''}`)
        .join('|')}`;
    case 'makefile-target':
      return `makefile-target:${operation.path}:${operation.target}:${operation.command}:${operation.phony}`;
    default:
      return `operation:${JSON.stringify(operation)}`;
  }
}

export function assertOperationPathInsideProject(projectPath: string, targetPath: string): string {
  const resolvedProjectPath = path.resolve(projectPath);
  const resolvedTargetPath = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(resolvedProjectPath, targetPath);
  const relative = path.relative(resolvedProjectPath, resolvedTargetPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Repair target escapes project boundary: ${targetPath}`);
  }
  return resolvedTargetPath;
}

export async function assertOperationPathInsideProjectResolved(
  projectPath: string,
  targetPath: string
): Promise<string> {
  const projectStat = await fsExtra.stat(projectPath).catch(() => undefined);
  if (!projectStat?.isDirectory()) {
    throw new Error(`Repair project boundary not found: ${projectPath}`);
  }
  const resolvedTargetPath = assertOperationPathInsideProject(projectPath, targetPath);
  const resolvedProjectPath = await fsExtra
    .realpath(projectPath)
    .catch(() => path.resolve(projectPath));
  let existingAncestor = resolvedTargetPath;
  while (!(await fsExtra.pathExists(existingAncestor))) {
    const parent = path.dirname(existingAncestor);
    if (parent === existingAncestor) {
      throw new Error(`Repair target has no resolvable project ancestor: ${targetPath}`);
    }
    existingAncestor = parent;
  }
  const resolvedAncestor = await fsExtra
    .realpath(existingAncestor)
    .catch(() => path.resolve(existingAncestor));
  const relative = path.relative(resolvedProjectPath, resolvedAncestor);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(
      `Repair target escapes project boundary through a symbolic link: ${targetPath}`
    );
  }
  return resolvedTargetPath;
}

export async function applyPackageScriptFix(input: {
  projectPath: string;
  packageJsonPath?: string;
  scriptName: string;
  scriptValue: string;
}): Promise<void> {
  if (!/^[A-Za-z0-9:_-]+$/.test(input.scriptName)) {
    throw new Error(`Unsafe package script name: ${input.scriptName}`);
  }

  const packageJsonPath = await assertOperationPathInsideProjectResolved(
    input.projectPath,
    input.packageJsonPath ?? 'package.json'
  );
  if (!(await fsExtra.pathExists(packageJsonPath))) {
    throw new Error(`package.json not found at ${packageJsonPath}`);
  }

  const packageJson = (await fsExtra.readJSON(packageJsonPath)) as Record<string, unknown>;
  const existingScripts =
    packageJson.scripts &&
    typeof packageJson.scripts === 'object' &&
    !Array.isArray(packageJson.scripts)
      ? (packageJson.scripts as Record<string, unknown>)
      : {};

  const existingValue = existingScripts[input.scriptName];
  if (typeof existingValue === 'string' && existingValue.trim().length > 0) {
    return;
  }

  packageJson.scripts = {
    ...existingScripts,
    [input.scriptName]: input.scriptValue,
  };

  await fsExtra.writeJSON(packageJsonPath, packageJson, { spaces: 2 });
}

export async function applyFileCreateFix(input: {
  projectPath: string;
  operation: Extract<DoctorRepairOperation, { type: 'file-create' }>;
}): Promise<void> {
  const targetPath = await assertOperationPathInsideProjectResolved(
    input.projectPath,
    input.operation.path
  );
  if (await fsExtra.pathExists(targetPath)) {
    return;
  }
  await fsExtra.ensureDir(path.dirname(targetPath));
  await fsExtra.writeFile(targetPath, input.operation.content, 'utf8');
}

export async function applyFileAppendFix(input: {
  projectPath: string;
  operation: Extract<DoctorRepairOperation, { type: 'file-append' }>;
}): Promise<void> {
  const targetPath = await assertOperationPathInsideProjectResolved(
    input.projectPath,
    input.operation.path
  );
  await fsExtra.ensureDir(path.dirname(targetPath));

  const existing = await readFileIfExists(targetPath);
  const existingLines = existing.split(/\r?\n/);
  const missingLines = input.operation.lines.filter((line) => !existingLines.includes(line));
  if (missingLines.length === 0) {
    return;
  }

  const prefix =
    existing.length === 0 || existing.endsWith('\n') || !input.operation.ensureNewline ? '' : '\n';
  await fsExtra.appendFile(targetPath, `${prefix}${missingLines.join('\n')}\n`, 'utf8');
}

export async function applyFileCopyFix(input: {
  projectPath: string;
  operation: Extract<DoctorRepairOperation, { type: 'file-copy' }>;
}): Promise<void> {
  const sourcePath = await assertOperationPathInsideProjectResolved(
    input.projectPath,
    input.operation.sourcePath
  );
  const targetPath = await assertOperationPathInsideProjectResolved(
    input.projectPath,
    input.operation.path
  );

  if (!(await fsExtra.pathExists(sourcePath))) {
    throw new Error(`Repair source file not found at ${sourcePath}`);
  }
  if (await fsExtra.pathExists(targetPath)) {
    return;
  }

  await fsExtra.ensureDir(path.dirname(targetPath));
  await fsExtra.copy(sourcePath, targetPath, {
    overwrite: input.operation.overwrite,
    errorOnExist: false,
  });
}

export function decodeJsonPointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

export async function applyJsonEditFix(input: {
  projectPath: string;
  operation: Extract<DoctorRepairOperation, { type: 'json-edit' }>;
}): Promise<void> {
  const targetPath = await assertOperationPathInsideProjectResolved(
    input.projectPath,
    input.operation.path
  );
  if (!(await fsExtra.pathExists(targetPath))) {
    throw new Error(`JSON repair target not found at ${targetPath}`);
  }

  const document = (await fsExtra.readJSON(targetPath)) as Record<string, unknown>;
  for (const edit of input.operation.edits) {
    const segments = edit.pointer.split('/').slice(1).map(decodeJsonPointerSegment);
    if (
      segments.length === 0 ||
      segments.some(
        (segment) =>
          segment.length === 0 ||
          segment === '__proto__' ||
          segment === 'prototype' ||
          segment === 'constructor'
      )
    ) {
      throw new Error(`Unsupported JSON pointer: ${edit.pointer}`);
    }
    let cursor: Record<string, unknown> = document;
    for (const segment of segments.slice(0, -1)) {
      const existing = cursor[segment];
      if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
        cursor[segment] = {};
      }
      cursor = cursor[segment] as Record<string, unknown>;
    }
    cursor[segments[segments.length - 1]] = edit.value;
  }

  await fsExtra.writeJSON(targetPath, document, { spaces: 2 });
}

export async function applyEnvKeyAddFix(input: {
  projectPath: string;
  operation: Extract<DoctorRepairOperation, { type: 'env-key-add' }>;
}): Promise<void> {
  const targetPath = await assertOperationPathInsideProjectResolved(
    input.projectPath,
    input.operation.path
  );
  await fsExtra.ensureDir(path.dirname(targetPath));
  const existing = await readFileIfExists(targetPath);
  const existingKeys = new Set(
    existing
      .split(/\r?\n/)
      .map((line) => line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)=/)?.[1])
      .filter((key): key is string => Boolean(key))
  );
  const additions: string[] = [];
  for (const key of input.operation.keys) {
    if (existingKeys.has(key.name)) continue;
    if (key.comment) additions.push(`# ${key.comment}`);
    additions.push(`${key.name}=${key.value}`);
  }
  if (additions.length === 0) return;
  const prefix = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
  await fsExtra.appendFile(targetPath, `${prefix}${additions.join('\n')}\n`, 'utf8');
}

export async function applyMakefileTargetFix(input: {
  projectPath: string;
  operation: Extract<DoctorRepairOperation, { type: 'makefile-target' }>;
}): Promise<void> {
  const targetPath = await assertOperationPathInsideProjectResolved(
    input.projectPath,
    input.operation.path
  );
  await fsExtra.ensureDir(path.dirname(targetPath));
  const existing = await readFileIfExists(targetPath);
  const targetPattern = new RegExp(
    `(^|\\n)${input.operation.target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`,
    'm'
  );
  if (targetPattern.test(existing)) {
    return;
  }
  const lines = [
    ...(input.operation.phony ? [`.PHONY: ${input.operation.target}`] : []),
    `${input.operation.target}:`,
    `\t${input.operation.command}`,
  ];
  const prefix = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
  await fsExtra.appendFile(targetPath, `${prefix}${lines.join('\n')}\n`, 'utf8');
}

async function readFileIfExists(filePath: string): Promise<string> {
  try {
    if (!(await fsExtra.pathExists(filePath))) return '';
    return await fsExtra.readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

function classifyFixStep(project: ProjectHealth, cmd: string): FixPlanStep {
  if (/^https?:\/\//i.test(cmd.trim())) {
    return {
      projectName: project.name,
      projectPath: project.path,
      originalCommand: cmd,
      kind: 'manual-url',
      risk: 'safe',
      executable: false,
      reason: 'Manual guidance URL',
    };
  }

  if (parseEnvCopyFix(cmd)) {
    return {
      projectName: project.name,
      projectPath: project.path,
      originalCommand: cmd,
      kind: 'env-copy',
      risk: 'safe',
      executable: true,
      reason: 'Environment seed copy',
    };
  }

  if (parsePackageScriptFix(cmd)) {
    return {
      projectName: project.name,
      projectPath: project.path,
      originalCommand: cmd,
      kind: 'package-json-script',
      risk: 'guarded',
      executable: true,
      reason: 'package.json lifecycle script repair',
    };
  }

  const internalRepair = parseInternalRepairCommand(cmd);
  if (internalRepair?.type === 'file-create') {
    return {
      projectName: project.name,
      projectPath: project.path,
      originalCommand: cmd,
      kind: 'file-create',
      risk: 'safe',
      executable: true,
      reason: 'Project-scoped file create repair',
    };
  }

  if (internalRepair?.type === 'file-append') {
    return {
      projectName: project.name,
      projectPath: project.path,
      originalCommand: cmd,
      kind: 'file-append',
      risk: 'safe',
      executable: true,
      reason: 'Project-scoped file append repair',
    };
  }

  if (internalRepair?.type === 'file-copy') {
    return {
      projectName: project.name,
      projectPath: project.path,
      originalCommand: cmd,
      kind: 'env-copy',
      risk: 'safe',
      executable: true,
      reason: 'Project-scoped file copy repair',
    };
  }

  if (internalRepair?.type === 'json-edit') {
    return {
      projectName: project.name,
      projectPath: project.path,
      originalCommand: cmd,
      kind: 'json-edit',
      risk: 'guarded',
      executable: true,
      reason: 'Project-scoped JSON document repair',
    };
  }

  if (internalRepair?.type === 'env-key-add') {
    return {
      projectName: project.name,
      projectPath: project.path,
      originalCommand: cmd,
      kind: 'env-key-add',
      risk: 'guarded',
      executable: true,
      reason: 'Project-scoped environment key repair',
    };
  }

  if (internalRepair?.type === 'makefile-target') {
    return {
      projectName: project.name,
      projectPath: project.path,
      originalCommand: cmd,
      kind: 'makefile-target',
      risk: 'guarded',
      executable: true,
      reason: 'Project-scoped Makefile target repair',
    };
  }

  if (parseProjectCommandFix(cmd, 'rapidkit\\s+init')) {
    return {
      projectName: project.name,
      projectPath: project.path,
      originalCommand: cmd,
      kind: 'rapidkit-init',
      risk: 'guarded',
      executable: true,
      reason: 'RapidKit initializer may mutate dependencies and configs',
    };
  }

  if (parseProjectCommandFix(cmd, 'go\\s+mod\\s+tidy')) {
    return {
      projectName: project.name,
      projectPath: project.path,
      originalCommand: cmd,
      kind: 'go-mod-tidy',
      risk: 'guarded',
      executable: true,
      reason: 'Go module graph reconciliation',
    };
  }

  if (parseDependencySyncFix(cmd)) {
    return {
      projectName: project.name,
      projectPath: project.path,
      originalCommand: cmd,
      kind: 'dependency-sync',
      risk: 'guarded',
      executable: true,
      reason: 'Dependency synchronization command',
    };
  }

  return {
    projectName: project.name,
    projectPath: project.path,
    originalCommand: cmd,
    kind: 'shell',
    risk: 'invasive',
    executable: false,
    reason:
      'Untyped command retained as review guidance only; Doctor never executes generic shell remediation.',
  };
}

function findRepairCapabilityForCommand(
  project: ProjectHealth,
  command: string
): DoctorRepairCapability | undefined {
  return project.repairCapabilities?.find((capability) => capability.command === command);
}

function findProbeForRepairCapability(
  project: ProjectHealth,
  capability: DoctorRepairCapability | undefined
): ProjectProbeResult | undefined {
  if (!capability) return undefined;
  return project.probes?.find((probe) => probe.repairCapability?.id === capability.id);
}

function buildRemediationPreview(input: {
  step: FixPlanStep;
  capability?: DoctorRepairCapability;
  operation?: DoctorRepairOperation;
}): PlannedFixStep['preview'] {
  const { step, capability, operation } = input;
  if (operation?.type === 'file-create') {
    return {
      title: capability?.title ?? 'Create file',
      summary: `Create ${path.basename(operation.path)} if it does not already exist.`,
      changes: [`create ${operation.path}`, 'do not overwrite an existing file'],
    };
  }
  if (operation?.type === 'file-append') {
    return {
      title: capability?.title ?? 'Append file rules',
      summary: `Append ${operation.lines.length} missing line(s) to ${path.basename(operation.path)}.`,
      changes: [
        `append to ${operation.path}`,
        ...operation.lines.map((line) => `ensure line: ${line}`),
      ],
    };
  }
  if (operation?.type === 'file-copy') {
    return {
      title: capability?.title ?? 'Copy file',
      summary: `Copy ${path.basename(operation.sourcePath)} to ${path.basename(operation.path)} if the target is missing.`,
      changes: [
        `copy ${operation.sourcePath} -> ${operation.path}`,
        'do not overwrite an existing target file',
      ],
    };
  }
  if (operation?.type === 'package-json-script') {
    return {
      title: capability?.title ?? 'Update package.json script',
      summary: `Ensure package.json script "${operation.scriptName}" exists.`,
      changes: [`set scripts.${operation.scriptName}=${operation.scriptValue}`],
    };
  }
  if (operation?.type === 'json-edit') {
    return {
      title: capability?.title ?? 'Update JSON document',
      summary: `Apply ${operation.edits.length} JSON pointer edit(s) to ${path.basename(operation.path)}.`,
      changes: operation.edits.map((edit) => `set ${edit.pointer}=${JSON.stringify(edit.value)}`),
    };
  }
  if (operation?.type === 'env-key-add') {
    return {
      title: capability?.title ?? 'Add environment keys',
      summary: `Ensure ${operation.keys.length} environment key(s) exist in ${path.basename(operation.path)}.`,
      changes: operation.keys.map((key) => `ensure ${key.name}`),
    };
  }
  if (operation?.type === 'makefile-target') {
    return {
      title: capability?.title ?? 'Add Makefile target',
      summary: `Ensure Makefile target "${operation.target}" exists.`,
      changes: [
        `target ${operation.target}`,
        `command ${operation.command}`,
        ...(operation.phony ? ['mark target as .PHONY'] : []),
      ],
    };
  }
  if (step.kind === 'env-copy') {
    return {
      title: 'Create .env from example',
      summary: 'Copy .env.example to .env when the local env file is missing.',
      changes: ['copy .env.example -> .env', 'do not overwrite existing .env'],
    };
  }
  if (step.kind === 'manual-url') {
    return {
      title: 'Open manual guidance',
      summary: 'Manual remediation is required outside Doctor.',
      changes: [step.originalCommand],
    };
  }
  if (capability?.status === 'manual' || capability?.requiresReview) {
    const dependencyDecision = capability.transaction?.kind === 'dependency-security';
    return {
      title: capability.title,
      summary: capability.reason,
      changes: dependencyDecision
        ? [
            'review the dependency remediation candidates',
            'approve a breaking change, replacement, exception, or upstream wait explicitly',
          ]
        : [
            'review the project-specific requirements and proposed guidance',
            'approve the intended source or configuration change explicitly',
          ],
    };
  }
  return {
    title: capability?.title ?? 'Run remediation command',
    summary: step.reason ?? 'Run the planned remediation command.',
    changes: [step.originalCommand],
  };
}

function buildUnifiedCreateDiff(filePath: string, content: string): string[] {
  const lines = content.endsWith('\n') ? content.slice(0, -1).split('\n') : content.split('\n');
  return [`--- /dev/null`, `+++ ${filePath}`, '@@', ...lines.map((line) => `+${line}`)];
}

function buildRemediationDiffPreview(input: {
  step: FixPlanStep;
  operation?: DoctorRepairOperation;
}): PlannedFixStep['diffPreview'] {
  const { step, operation } = input;
  if (!operation) {
    return {
      available: false,
      format: 'none',
      summary: step.executable
        ? 'Command execution has no deterministic file diff preview.'
        : 'Guidance-only remediation has no file diff preview.',
      hunks: [],
    };
  }

  if (operation.type === 'file-create') {
    return {
      available: true,
      format: 'unified',
      summary: `Create ${operation.path} without overwriting an existing file.`,
      hunks: buildUnifiedCreateDiff(operation.path, operation.content),
    };
  }

  if (operation.type === 'file-append') {
    return {
      available: true,
      format: 'unified',
      summary: `Append ${operation.lines.length} line(s) to ${operation.path} when missing.`,
      hunks: [
        `--- ${operation.path}`,
        `+++ ${operation.path}`,
        '@@',
        ...operation.lines.map((line) => `+${line}`),
      ],
    };
  }

  if (operation.type === 'file-copy') {
    return {
      available: true,
      format: 'summary',
      summary: `Copy ${operation.sourcePath} to ${operation.path} when target is missing.`,
      hunks: [`copy ${operation.sourcePath} -> ${operation.path}`],
      limitations: ['Source content is read during apply to avoid stale preview data.'],
    };
  }

  if (operation.type === 'package-json-script') {
    return {
      available: true,
      format: 'unified',
      summary: `Add scripts.${operation.scriptName} to package.json when missing.`,
      hunks: [
        `--- ${operation.path}`,
        `+++ ${operation.path}`,
        '@@ scripts',
        `+  "${operation.scriptName}": "${operation.scriptValue}"`,
      ],
    };
  }

  if (operation.type === 'json-edit') {
    return {
      available: true,
      format: 'summary',
      summary: `Apply ${operation.edits.length} JSON pointer edit(s) to ${operation.path}.`,
      hunks: operation.edits.map((edit) => `set ${edit.pointer}=${JSON.stringify(edit.value)}`),
    };
  }

  if (operation.type === 'env-key-add') {
    return {
      available: true,
      format: 'unified',
      summary: `Add ${operation.keys.length} env key(s) to ${operation.path} when missing.`,
      hunks: [
        `--- ${operation.path}`,
        `+++ ${operation.path}`,
        '@@',
        ...operation.keys.flatMap((key) => [
          ...(key.comment ? [`+# ${key.comment}`] : []),
          `+${key.name}=${key.value}`,
        ]),
      ],
    };
  }

  if (operation.type === 'makefile-target') {
    const lines = [
      ...(operation.phony ? [`.PHONY: ${operation.target}`] : []),
      `${operation.target}:`,
      `\t${operation.command}`,
    ];
    return {
      available: true,
      format: 'unified',
      summary: `Add Makefile target "${operation.target}" when missing.`,
      hunks: [
        `--- ${operation.path}`,
        `+++ ${operation.path}`,
        '@@',
        ...lines.map((line) => `+${line}`),
      ],
    };
  }

  return {
    available: false,
    format: 'none',
    summary: 'No deterministic file diff preview is available for this remediation.',
    hunks: [],
  };
}

function buildRollbackContract(step: FixPlanStep): PlannedFixStep['rollback'] {
  if (step.kind === 'manual-url') {
    return { available: false, strategy: 'none' };
  }
  if (step.kind === 'env-copy' || step.kind === 'file-create' || step.kind === 'file-append') {
    return { available: true, strategy: 'snapshot' };
  }
  if (step.risk === 'guarded' || step.risk === 'invasive') {
    return { available: true, strategy: 'snapshot' };
  }
  return { available: true, strategy: 'idempotent' };
}

function buildStudioStatus(input: {
  step: FixPlanStep;
  capability?: DoctorRepairCapability;
  executableInCurrentEnvironment: boolean;
  blockedReason?: string;
  policyProfile: DoctorPolicyProfileName;
}): PlannedFixStep['studioStatus'] {
  if (!input.step.executable) {
    if (input.capability?.status === 'manual' || input.capability?.requiresReview) {
      return {
        state: 'review-required',
        reason: input.capability.reason,
      };
    }
    return {
      state: 'guidance-only',
      reason: input.step.reason ?? 'This remediation is guidance-only.',
    };
  }
  if (!input.executableInCurrentEnvironment) {
    return {
      state: 'blocked',
      reason: input.blockedReason ?? 'Required tool or environment is not available.',
    };
  }
  if (input.policyProfile === 'enterprise-strict' && input.step.risk !== 'safe') {
    return {
      state: 'review-required',
      reason: 'Enterprise-strict policy requires review before guarded or invasive remediation.',
    };
  }
  if (input.capability?.requiresReview) {
    return {
      state: 'review-required',
      reason: 'Repair capability requires human review before applying.',
    };
  }
  return {
    state: 'ready',
    reason: 'Remediation step is ready for approved execution.',
  };
}

function getRemediationPhase(input: {
  step: FixPlanStep;
  issueClass?: DoctorIssueClass;
  repairIntent?: DoctorRepairIntent;
  operation?: DoctorRepairOperation;
}): RemediationPlanPhase {
  const { step, issueClass, repairIntent, operation } = input;

  if (
    step.kind === 'dependency-sync' ||
    step.kind === 'go-mod-tidy' ||
    issueClass === 'dependency'
  ) {
    return 'dependency-baseline';
  }
  if (!step.executable || step.kind === 'manual-url' || repairIntent?.mode === 'manual-guidance') {
    return 'manual-review';
  }
  if (step.kind === 'env-copy' || issueClass === 'environment') {
    return 'local-environment';
  }
  if (
    step.kind === 'package-json-script' ||
    step.kind === 'json-edit' ||
    step.kind === 'makefile-target' ||
    (operation?.type === 'file-append' &&
      (issueClass === 'test' || issueClass === 'quality' || issueClass === 'security'))
  ) {
    return 'command-contract';
  }
  if (step.kind === 'env-key-add') {
    return 'local-environment';
  }
  if (step.kind === 'rapidkit-init' || issueClass === 'workspace-contract') {
    return 'runtime-governance';
  }
  if (operation?.type === 'file-create' || operation?.type === 'file-append') {
    return 'source-hygiene';
  }
  return 'generic-execution';
}

function getRemediationPhaseOrder(phase: RemediationPlanPhase): number {
  const phaseOrder: Record<RemediationPlanPhase, number> = {
    'dependency-baseline': 10,
    'local-environment': 20,
    'source-hygiene': 30,
    'command-contract': 40,
    'runtime-governance': 50,
    'manual-review': 80,
    'generic-execution': 90,
  };
  return phaseOrder[phase];
}

function sortRemediationSteps(steps: PlannedFixStep[]): PlannedFixStep[] {
  const sorted = [...steps].sort((a, b) => {
    const phaseDelta = getRemediationPhaseOrder(a.phase) - getRemediationPhaseOrder(b.phase);
    if (phaseDelta !== 0) return phaseDelta;
    const projectDelta = a.projectName.localeCompare(b.projectName);
    if (projectDelta !== 0) return projectDelta;
    return a.id.localeCompare(b.id);
  });

  return sorted.map((step, index) => ({
    ...step,
    order: index + 1,
  }));
}

function applyRemediationDependencies(steps: PlannedFixStep[]): PlannedFixStep[] {
  const projectDependencyStepIds = new Map<string, string[]>();

  for (const step of steps) {
    if (step.phase !== 'dependency-baseline') continue;
    const existing = projectDependencyStepIds.get(step.projectPath) ?? [];
    existing.push(step.id);
    projectDependencyStepIds.set(step.projectPath, existing);
  }

  return steps.map((step) => {
    if (step.phase === 'dependency-baseline') return step;
    const dependencyStepIds = projectDependencyStepIds.get(step.projectPath) ?? [];
    if (dependencyStepIds.length === 0) return step;
    return {
      ...step,
      dependsOn: [...new Set([...step.dependsOn, ...dependencyStepIds])],
    };
  });
}

function remediationDedupeKey(
  project: ProjectHealth,
  command: string,
  step: FixPlanStep
): string | null {
  if (step.kind === 'dependency-sync' || step.kind === 'go-mod-tidy') {
    return `${project.path}:dependency-baseline`;
  }

  const internalRepair = parseInternalRepairCommand(command);
  if (internalRepair?.type === 'file-copy') {
    return `${project.path}:file-copy:${internalRepair.path}`;
  }
  if (internalRepair?.type === 'file-create') {
    return `${project.path}:file-create:${internalRepair.path}`;
  }
  if (internalRepair?.type === 'file-append') {
    return `${project.path}:file-append:${internalRepair.path}`;
  }
  if (internalRepair?.type === 'package-json-script') {
    return `${project.path}:package-json-script:${internalRepair.path}:${internalRepair.scriptName}`;
  }
  if (internalRepair?.type === 'json-edit') {
    return `${project.path}:json-edit:${internalRepair.path}:${internalRepair.edits
      .map((edit) => edit.pointer)
      .join(',')}`;
  }
  if (internalRepair?.type === 'env-key-add') {
    return `${project.path}:env-key-add:${internalRepair.path}:${internalRepair.keys
      .map((key) => key.name)
      .join(',')}`;
  }
  if (internalRepair?.type === 'makefile-target') {
    return `${project.path}:makefile-target:${internalRepair.path}:${internalRepair.target}`;
  }

  const envCopyFix = parseEnvCopyFix(command);
  if (envCopyFix) {
    return `${project.path}:file-copy:${path.join(envCopyFix.projectPath, '.env')}`;
  }

  const packageScriptFix = parsePackageScriptFix(command);
  if (packageScriptFix) {
    return `${project.path}:package-json-script:${path.join(
      packageScriptFix.projectPath,
      'package.json'
    )}:${packageScriptFix.scriptName}`;
  }

  return null;
}

function remediationCommandPriority(project: ProjectHealth, command: string): number {
  if (findRepairCapabilityForCommand(project, command)) {
    return 4;
  }
  if (parseInternalRepairCommand(command)) {
    return 3;
  }
  if (parsePackageScriptFix(command)) {
    return 2;
  }
  if (parseEnvCopyFix(command)) {
    return 1;
  }
  return 0;
}

async function buildRemediationPlan(
  projects: ProjectHealth[],
  policyProfile: DoctorPolicyProfileName = 'local'
): Promise<RemediationPlan> {
  type RawRemediationStep = {
    project: ProjectHealth;
    step: FixPlanStep;
    command: string;
    capability?: DoctorRepairCapability;
    probe?: ProjectProbeResult;
  };

  const planProjects = projects.filter(
    (project) =>
      (project.fixCommands?.length ?? 0) > 0 ||
      (project.repairCapabilities ?? []).some((capability) => capability.status === 'manual')
  );
  const rawBaseSteps: RawRemediationStep[] = planProjects.flatMap((project) => {
    const executableSteps = (project.fixCommands ?? []).map((command) => {
      const capability = findRepairCapabilityForCommand(project, command);
      return {
        project,
        step: classifyFixStep(project, command),
        command,
        capability,
        probe: findProbeForRepairCapability(project, capability),
      };
    });
    const manualSteps = (project.repairCapabilities ?? [])
      .filter((capability) => capability.status === 'manual')
      .map((capability) => ({
        project,
        step: {
          projectName: project.name,
          projectPath: project.path,
          originalCommand: capability.command ?? '',
          kind: 'shell' as const,
          risk: capability.risk,
          executable: false,
          reason: capability.reason,
        },
        command: capability.command ?? '',
        capability,
        probe: findProbeForRepairCapability(project, capability),
      }));
    return [...executableSteps, ...manualSteps];
  });
  const dedupedSteps: RawRemediationStep[] = [];
  const keyedSteps = new Map<string, { index: number; priority: number }>();

  for (const item of rawBaseSteps) {
    const key = remediationDedupeKey(item.project, item.command, item.step);
    if (!key) {
      dedupedSteps.push(item);
      continue;
    }

    const priority = remediationCommandPriority(item.project, item.command);
    const existing = keyedSteps.get(key);
    if (!existing) {
      keyedSteps.set(key, { index: dedupedSteps.length, priority });
      dedupedSteps.push(item);
      continue;
    }

    if (priority > existing.priority) {
      dedupedSteps[existing.index] = item;
      keyedSteps.set(key, { index: existing.index, priority });
    }
  }
  const baseSteps = dedupedSteps;

  let goToolchainAvailable: boolean | null = null;
  const executableAvailability = new Map<string, boolean>();
  const steps: PlannedFixStep[] = [];
  let executableSteps = 0;
  let safe = 0;
  let guarded = 0;
  let invasive = 0;

  for (const item of baseSteps) {
    const { project, step, command } = item;
    let executableInCurrentEnvironment = step.executable;
    let blockedReason: string | undefined;
    const capability = item.capability ?? findRepairCapabilityForCommand(project, command);

    if (executableInCurrentEnvironment && capability?.invocation) {
      const cwd = capability.invocation.cwd;
      const executable = capability.invocation.executable;
      const key = `${cwd}\0${executable}`;
      let available = executableAvailability.get(key);
      if (available === undefined) {
        available = await executableAvailable({ executable, cwd });
        executableAvailability.set(key, available);
      }
      if (!available) {
        executableInCurrentEnvironment = false;
        blockedReason = `Required executable is unavailable: ${executable}`;
      }
    } else if (step.kind === 'go-mod-tidy') {
      if (goToolchainAvailable === null) {
        goToolchainAvailable = await canRunGoModTidy();
      }
      if (!goToolchainAvailable) {
        executableInCurrentEnvironment = false;
        blockedReason = 'Go toolchain not available';
      }
    }

    const probe = item.probe ?? findProbeForRepairCapability(project, capability);
    const diagnosisFinding = probe
      ? project.diagnosis?.findings.find((finding) => finding.probeId === probe.id)
      : undefined;
    const operation = capability?.operation ?? parseInternalRepairCommand(command) ?? undefined;
    if (executableInCurrentEnvironment && !operation && !capability?.invocation?.executable) {
      executableInCurrentEnvironment = false;
      blockedReason = 'Executable remediation requires a typed operation or structured invocation.';
    }
    if (executableInCurrentEnvironment) {
      executableSteps += 1;
      if (step.risk === 'safe') safe += 1;
      if (step.risk === 'guarded') guarded += 1;
      if (step.risk === 'invasive') invasive += 1;
    }
    const files = capability?.files ?? (operation && 'path' in operation ? [operation.path] : []);
    const repairIntent = probe?.repairIntent;
    const studioStatus = buildStudioStatus({
      step,
      capability,
      executableInCurrentEnvironment,
      blockedReason,
      policyProfile,
    });

    const phase = getRemediationPhase({
      step,
      issueClass: probe?.issueClass,
      repairIntent,
      operation,
    });

    steps.push({
      ...step,
      id: buildRemediationStepId({
        projectName: project.name,
        kind: step.kind,
        command,
        operation,
        capabilityId: capability?.id,
      }),
      phase,
      order: 0,
      dependsOn: [],
      ...(diagnosisFinding
        ? {
            diagnosisFindingId: diagnosisFinding.id,
            causalKey: diagnosisFinding.causalKey,
          }
        : {}),
      issueId: capability?.issueId,
      findingStatus:
        probe?.status === 'fail'
          ? 'blocking'
          : probe?.status === 'warn'
            ? 'advisory'
            : probe?.status === 'pass'
              ? 'informational'
              : 'unknown',
      issueClass: probe?.issueClass,
      operationalImpact: probe?.operationalImpact,
      repairIntent,
      files,
      ...(operation ? { operation } : {}),
      ...(capability?.invocation
        ? {
            invocation: {
              cwd: capability.invocation.cwd,
              executable: capability.invocation.executable,
              args: [...capability.invocation.args],
            },
          }
        : {}),
      ...(capability?.strategy
        ? { strategy: capability.strategy.map((stage) => structuredClone(stage)) }
        : {}),
      ...(capability?.transaction ? { transaction: structuredClone(capability.transaction) } : {}),
      preview: buildRemediationPreview({ step, capability, operation }),
      diffPreview: buildRemediationDiffPreview({ step, operation }),
      verifyCommand: capability?.verifyCommand,
      refreshCommands: capability?.refreshCommands ?? ['npx workspai doctor project --json'],
      rollback: buildRollbackContract(step),
      studioStatus,
      executableInCurrentEnvironment,
      blockedReason,
    });
  }

  const orderedSteps = applyRemediationDependencies(sortRemediationSteps(steps));
  const fixableProjects = new Set(orderedSteps.map((step) => step.projectPath)).size;

  return {
    schemaVersion: WORKSPACE_SUPPLEMENTAL_ARTIFACT_CONTRACTS.doctorRemediationPlan.schemaVersion,
    generatedAt: new Date().toISOString(),
    policyProfile,
    fixableProjects,
    totalSteps: orderedSteps.length,
    executableSteps,
    risk: {
      safe,
      guarded,
      invasive,
    },
    steps: orderedSteps,
  };
}

function looksRetryableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const retryableTokens = [
    'ETIMEDOUT',
    'ECONNRESET',
    'ECONNREFUSED',
    'EAI_AGAIN',
    'ENOTFOUND',
    'network',
    '503',
    '504',
  ];
  const lower = message.toLowerCase();
  return retryableTokens.some((token) => lower.includes(token.toLowerCase()));
}

async function ensureProjectSnapshot(
  snapshotCache: Map<string, ProjectSnapshotEntry>,
  projectPath: string
): Promise<ProjectSnapshotEntry> {
  const existing = snapshotCache.get(projectPath);
  if (existing) {
    return existing;
  }

  const snapshotId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const safeProjectName = path.basename(projectPath).replace(/[^a-zA-Z0-9._-]/g, '_');
  const snapshotRoot = path.join(
    projectPath,
    '.workspai',
    'reports',
    'fix-snapshots',
    `${safeProjectName}-${snapshotId}`
  );
  await fsExtra.ensureDir(snapshotRoot);

  const candidateFiles = [
    '.env',
    'package.json',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'poetry.lock',
    'requirements.txt',
    'go.mod',
    'go.sum',
    'Cargo.lock',
    'composer.lock',
    'Gemfile.lock',
    'pom.xml',
    'build.gradle',
    'build.gradle.kts',
    'gradle.lockfile',
  ];

  const files = new Map<string, string>();
  for (const relativeFile of candidateFiles) {
    const sourcePath = path.join(projectPath, relativeFile);
    if (!(await fsExtra.pathExists(sourcePath))) {
      continue;
    }
    const destinationPath = path.join(snapshotRoot, relativeFile);
    await fsExtra.ensureDir(path.dirname(destinationPath));
    await fsExtra.copy(sourcePath, destinationPath, { overwrite: true });
    files.set(sourcePath, destinationPath);
  }

  const entry: ProjectSnapshotEntry = { snapshotRoot, files, missingFiles: new Set() };
  snapshotCache.set(projectPath, entry);
  return entry;
}

async function ensureSnapshotFile(
  snapshot: ProjectSnapshotEntry,
  targetPath: string
): Promise<void> {
  if (snapshot.files.has(targetPath) || snapshot.missingFiles.has(targetPath)) {
    return;
  }

  if (!(await fsExtra.pathExists(targetPath))) {
    snapshot.missingFiles.add(targetPath);
    return;
  }

  const relativeFile = path.basename(targetPath);
  const destinationPath = path.join(
    snapshot.snapshotRoot,
    'ad-hoc',
    `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${relativeFile}`
  );
  await fsExtra.ensureDir(path.dirname(destinationPath));
  await fsExtra.copy(targetPath, destinationPath, { overwrite: true });
  snapshot.files.set(targetPath, destinationPath);
}

async function rollbackProjectFromSnapshot(snapshot: ProjectSnapshotEntry): Promise<void> {
  for (const [targetPath, snapshotPath] of snapshot.files.entries()) {
    if (!(await fsExtra.pathExists(snapshotPath))) {
      continue;
    }
    await fsExtra.ensureDir(path.dirname(targetPath));
    await fsExtra.copy(snapshotPath, targetPath, { overwrite: true });
  }

  for (const targetPath of snapshot.missingFiles) {
    if (await fsExtra.pathExists(targetPath)) {
      await fsExtra.remove(targetPath);
    }
  }
}

async function verifyProjectPostFix(
  projectPath: string
): Promise<{ issues: number; healthy: boolean }> {
  const recheck = await checkProject(projectPath, { allowNonRapidkit: true });
  const blockingFindings =
    recheck.diagnosis?.findings.filter((finding) => finding.status === 'blocking') ?? [];
  return {
    issues: blockingFindings.length,
    healthy: blockingFindings.length === 0,
  };
}

async function collectDoctorRemainingBlockers(projects: ProjectHealth[]): Promise<string[]> {
  const blockers: string[] = [];
  for (const project of projects) {
    const recheck = await checkProject(project.path, { allowNonRapidkit: true });
    const findings = recheck.diagnosis?.findings.filter((finding) => finding.status === 'blocking');
    for (const finding of findings ?? []) {
      if (finding.symptom.trim()) blockers.push(`${project.name}: ${finding.symptom.trim()}`);
    }
  }
  return blockers.slice(0, 24);
}

function collectDoctorRemainingBlockersFromHealth(projects: ProjectHealth[]): string[] {
  const blockers: string[] = [];
  for (const project of projects) {
    const findings = project.diagnosis?.findings.filter((finding) => finding.status === 'blocking');
    if (findings) {
      for (const finding of findings) {
        if (finding.symptom.trim()) blockers.push(`${project.name}: ${finding.symptom.trim()}`);
      }
      continue;
    }
    for (const issue of project.issues) {
      if (typeof issue === 'string' && issue.trim())
        blockers.push(`${project.name}: ${issue.trim()}`);
    }
  }
  return blockers.slice(0, 24);
}

async function executeFixCommands(
  projects: ProjectHealth[],
  autoFix: boolean = false,
  options: {
    planOnly?: boolean;
    skipConfirmation?: boolean;
    json?: boolean;
    policyProfile?: DoctorPolicyProfileName;
    artifactRoot?: string;
    artifactMirrorRoots?: string[];
    historyScope?: 'workspace' | 'project';
  } = {}
): Promise<DoctorFixExecutionResult | void> {
  const remediationPlan = await buildRemediationPlan(projects, options.policyProfile);
  if (options.artifactRoot && (options.planOnly || autoFix)) {
    await writeDoctorRemediationPlanArtifact(
      options.artifactRoot,
      remediationPlan,
      options.artifactMirrorRoots
    );
  }
  const fixableProjects = projects.filter((p) => p.fixCommands && p.fixCommands.length > 0);
  const appliedFixes: DoctorAppliedFix[] = [];
  const quiet = options.json === true;
  const logFix = (...args: Parameters<typeof console.log>) => {
    if (!quiet) {
      console.log(...args);
    }
  };
  let goToolchainAvailable: boolean | null = null;
  const goFixBlocked = remediationPlan.steps.some(
    (step) => step.kind === 'go-mod-tidy' && !step.executableInCurrentEnvironment
  );
  const snapshotCache = new Map<string, ProjectSnapshotEntry>();

  if (fixableProjects.length === 0) {
    if (!quiet) {
      console.log(chalk.green('\n✅ No fixes needed - all projects are healthy!'));
    }
    if (autoFix) {
      const result = buildDoctorFixExecutionResult({
        appliedFixes: [],
        remainingBlockers: [],
        verifyRecommended: DOCTOR_FIX_VERIFY_RECOMMENDED,
      });
      if (options.artifactRoot) {
        await writeDoctorFixResultArtifact(
          options.artifactRoot,
          result,
          options.artifactMirrorRoots
        );
        await recordDoctorFixHistory(
          options.artifactRoot,
          result,
          options.historyScope ?? 'project'
        );
      }
      return result;
    }
    return;
  }

  if (!quiet) {
    console.log(chalk.bold.cyan('\n🔧 Available Fixes:\n'));

    for (const project of fixableProjects) {
      const fixCommands = project.fixCommands ?? [];
      console.log(chalk.bold(`Project: ${chalk.yellow(project.name)}`));
      fixCommands.forEach((cmd, idx) => {
        console.log(`  ${idx + 1}. ${chalk.cyan(humanFixDescription(project, cmd))}`);
      });
      console.log();
    }
  }

  if (options.planOnly) {
    if (options.json) {
      console.log(JSON.stringify(remediationPlan, null, 2));
      return;
    }

    console.log(chalk.bold('\n🧭 Remediation Plan\n'));
    console.log(
      chalk.gray(
        `Executable steps: ${remediationPlan.executableSteps}/${remediationPlan.totalSteps} | risk: safe=${remediationPlan.risk.safe}, guarded=${remediationPlan.risk.guarded}, invasive=${remediationPlan.risk.invasive}`
      )
    );

    for (const step of remediationPlan.steps) {
      const project = fixableProjects.find((candidate) => candidate.path === step.projectPath);
      const state = step.executableInCurrentEnvironment
        ? chalk.green('ready')
        : chalk.yellow(`blocked${step.blockedReason ? ` (${step.blockedReason})` : ''}`);
      console.log(
        `  - ${chalk.cyan(step.projectName)} [${step.risk}] ${project ? humanFixDescription(project, step.originalCommand) : step.preview.title} ${chalk.gray(`=> ${state}`)}`
      );
    }

    console.log(
      chalk.gray(
        '\nUse --apply to execute this plan non-interactively, or --fix for interactive confirmation.'
      )
    );
    return;
  }

  const executableFixCount = remediationPlan.executableSteps;
  const safeSteps = remediationPlan.risk.safe;
  const guardedSteps = remediationPlan.risk.guarded;
  const invasiveSteps = remediationPlan.risk.invasive;

  if (executableFixCount === 0) {
    if (!quiet) {
      console.log(chalk.gray('💡 No automatic fixes can be applied right now.'));
      if (goFixBlocked) {
        console.log(
          chalk.gray(
            '   Install Go to enable go mod tidy fixes, then rerun `workspai doctor workspace --fix`.'
          )
        );
      }
    }
    if (autoFix) {
      const result = buildDoctorFixExecutionResult({
        appliedFixes: [],
        remainingBlockers: await collectDoctorRemainingBlockers(projects),
        verifyRecommended: DOCTOR_FIX_VERIFY_RECOMMENDED,
      });
      if (options.artifactRoot) {
        await writeDoctorFixResultArtifact(
          options.artifactRoot,
          result,
          options.artifactMirrorRoots
        );
        await recordDoctorFixHistory(
          options.artifactRoot,
          result,
          options.historyScope ?? 'project'
        );
      }
      return result;
    }
    return;
  }

  if (!autoFix) {
    if (!quiet) {
      console.log(
        chalk.gray('💡 Run "npx workspai doctor workspace --fix" to apply fixes automatically')
      );
    }
    return;
  }

  if (!quiet) {
    console.log(
      chalk.gray(
        `Risk policy: safe=${safeSteps}, guarded=${guardedSteps}, invasive=${invasiveSteps}. Guarded/invasive fixes use snapshot + rollback.`
      )
    );
  }

  if (!options.skipConfirmation) {
    // Confirm before proceeding
    const { confirm } = await prompt([
      {
        type: 'confirm',
        name: 'confirm',
        message: `Apply ${fixableProjects.reduce((sum, p) => sum + (p.fixCommands?.length ?? 0), 0)} fix(es)?`,
        default: false,
      },
    ]);

    if (!confirm) {
      if (!quiet) {
        console.log(chalk.yellow('\n⚠️  Fixes cancelled by user'));
      }
      const result = buildDoctorFixExecutionResult({
        appliedFixes: [],
        remainingBlockers: await collectDoctorRemainingBlockers(projects),
        verifyRecommended: DOCTOR_FIX_VERIFY_RECOMMENDED,
      });
      if (options.artifactRoot) {
        await writeDoctorFixResultArtifact(
          options.artifactRoot,
          result,
          options.artifactMirrorRoots
        );
        await recordDoctorFixHistory(
          options.artifactRoot,
          result,
          options.historyScope ?? 'project'
        );
      }
      return result;
    }
  }

  if (!quiet) {
    console.log(chalk.bold.cyan('\n🚀 Applying fixes...\n'));
  }

  const executedSteps = new Set<string>();
  const fixableProjectsByPath = new Map(fixableProjects.map((project) => [project.path, project]));
  const touchedProjectPaths = new Set<string>();
  const fixCommandTimeoutMs = getDoctorFixCommandTimeoutMs();
  const allowGuardedCommandFixes =
    process.env.RAPIDKIT_DOCTOR_FIX_ALLOW_GUARDED_COMMANDS === '1' ||
    process.env.RAPIDKIT_DOCTOR_FIX_ALLOW_DEPENDENCY_SYNC === '1';
  let currentProjectName = '';

  for (const planStep of remediationPlan.steps) {
    const project = fixableProjectsByPath.get(planStep.projectPath);
    if (!project) {
      continue;
    }
    const cmd = planStep.originalCommand;
    if (!quiet) {
      if (currentProjectName !== planStep.projectName) {
        currentProjectName = planStep.projectName;
        console.log(chalk.bold(`Fixing ${chalk.cyan(planStep.projectName)}...`));
      }
    }

    const stepKey = `${planStep.projectPath}::${cmd}`;
    if (executedSteps.has(stepKey)) {
      continue;
    }
    executedSteps.add(stepKey);

    try {
      logFix(chalk.gray(`  ${humanFixDescription(project, cmd)}`));

      if (planStep.kind === 'manual-url') {
        logFix(chalk.yellow(`  ℹ Manual action required: open ${cmd}`));
        logFix(chalk.green('  ✅ Recorded as guidance\n'));
        continue;
      }

      if (!planStep.executable || !planStep.executableInCurrentEnvironment) {
        const reason = planStep.blockedReason ? `: ${planStep.blockedReason}` : '';
        logFix(chalk.yellow(`  ⚠ Step is non-executable by policy${reason}`));
        logFix(chalk.green('  ✅ Recorded as guidance\n'));
        continue;
      }

      const internalRepair = parseInternalRepairCommand(cmd);
      const requiresSnapshot =
        planStep.risk !== 'safe' ||
        internalRepair?.type === 'file-create' ||
        internalRepair?.type === 'file-append' ||
        internalRepair?.type === 'file-copy' ||
        internalRepair?.type === 'json-edit' ||
        internalRepair?.type === 'env-key-add' ||
        internalRepair?.type === 'makefile-target';
      const snapshot = requiresSnapshot
        ? await ensureProjectSnapshot(snapshotCache, planStep.projectPath)
        : null;
      if (snapshot && internalRepair?.type === 'file-create') {
        await ensureSnapshotFile(snapshot, internalRepair.path);
      }
      if (snapshot && internalRepair?.type === 'file-append') {
        await ensureSnapshotFile(snapshot, internalRepair.path);
      }
      if (snapshot && internalRepair?.type === 'file-copy') {
        await ensureSnapshotFile(snapshot, internalRepair.path);
      }
      if (snapshot && internalRepair?.type === 'json-edit') {
        await ensureSnapshotFile(snapshot, internalRepair.path);
      }
      if (snapshot && internalRepair?.type === 'env-key-add') {
        await ensureSnapshotFile(snapshot, internalRepair.path);
      }
      if (snapshot && internalRepair?.type === 'makefile-target') {
        await ensureSnapshotFile(snapshot, internalRepair.path);
      }

      const envCopyFix = parseEnvCopyFix(cmd);
      if (envCopyFix) {
        const sourcePath = path.join(envCopyFix.projectPath, '.env.example');
        const targetPath = path.join(envCopyFix.projectPath, '.env');

        if (!(await fsExtra.pathExists(sourcePath))) {
          throw new Error(`.env.example not found at ${sourcePath}`);
        }

        if (await fsExtra.pathExists(targetPath)) {
          logFix(chalk.green('  ✅ .env already exists\n'));
          continue;
        }

        await fsExtra.copy(sourcePath, targetPath, { overwrite: false, errorOnExist: false });
        touchedProjectPaths.add(planStep.projectPath);
        appliedFixes.push({
          path: targetPath,
          action: planStep.kind,
          outcome: 'applied',
          projectName: planStep.projectName,
          command: cmd,
        });
        logFix(chalk.green('  ✅ Success\n'));
        continue;
      }

      if (internalRepair?.type === 'file-copy') {
        await applyFileCopyFix({
          projectPath: planStep.projectPath,
          operation: internalRepair,
        });
        touchedProjectPaths.add(planStep.projectPath);
        appliedFixes.push({
          path: internalRepair.path,
          action: planStep.kind,
          outcome: 'applied',
          projectName: planStep.projectName,
          command: cmd,
        });
        logFix(chalk.green('  ✅ Success\n'));
        continue;
      }

      const packageScriptFix = parsePackageScriptFix(cmd);
      if (packageScriptFix) {
        await applyPackageScriptFix(packageScriptFix);
        touchedProjectPaths.add(planStep.projectPath);
        appliedFixes.push({
          path: planStep.projectPath,
          action: planStep.kind,
          outcome: 'applied',
          projectName: planStep.projectName,
          command: cmd,
        });
        logFix(chalk.green('  ✅ Success\n'));
        continue;
      }

      if (internalRepair?.type === 'file-create') {
        await applyFileCreateFix({
          projectPath: planStep.projectPath,
          operation: internalRepair,
        });
        touchedProjectPaths.add(planStep.projectPath);
        appliedFixes.push({
          path: internalRepair.path,
          action: planStep.kind,
          outcome: 'applied',
          projectName: planStep.projectName,
          command: cmd,
        });
        logFix(chalk.green('  ✅ Success\n'));
        continue;
      }

      if (internalRepair?.type === 'file-append') {
        await applyFileAppendFix({
          projectPath: planStep.projectPath,
          operation: internalRepair,
        });
        touchedProjectPaths.add(planStep.projectPath);
        appliedFixes.push({
          path: internalRepair.path,
          action: planStep.kind,
          outcome: 'applied',
          projectName: planStep.projectName,
          command: cmd,
        });
        logFix(chalk.green('  ✅ Success\n'));
        continue;
      }

      if (internalRepair?.type === 'json-edit') {
        await applyJsonEditFix({
          projectPath: planStep.projectPath,
          operation: internalRepair,
        });
        touchedProjectPaths.add(planStep.projectPath);
        appliedFixes.push({
          path: internalRepair.path,
          action: planStep.kind,
          outcome: 'applied',
          projectName: planStep.projectName,
          command: cmd,
        });
        logFix(chalk.green('  ✅ Success\n'));
        continue;
      }

      if (internalRepair?.type === 'env-key-add') {
        await applyEnvKeyAddFix({
          projectPath: planStep.projectPath,
          operation: internalRepair,
        });
        touchedProjectPaths.add(planStep.projectPath);
        appliedFixes.push({
          path: internalRepair.path,
          action: planStep.kind,
          outcome: 'applied',
          projectName: planStep.projectName,
          command: cmd,
        });
        logFix(chalk.green('  ✅ Success\n'));
        continue;
      }

      if (internalRepair?.type === 'makefile-target') {
        await applyMakefileTargetFix({
          projectPath: planStep.projectPath,
          operation: internalRepair,
        });
        touchedProjectPaths.add(planStep.projectPath);
        appliedFixes.push({
          path: internalRepair.path,
          action: planStep.kind,
          outcome: 'applied',
          projectName: planStep.projectName,
          command: cmd,
        });
        logFix(chalk.green('  ✅ Success\n'));
        continue;
      }

      const rapidkitInitFix = parseProjectCommandFix(cmd, '(?:npx\\s+workspai|rapidkit)\\s+init');
      if (rapidkitInitFix) {
        if (!allowGuardedCommandFixes) {
          logFix(
            chalk.yellow(
              '  ⚠ workspai init is a guarded dependency/setup action; recording guidance instead of executing. Set RAPIDKIT_DOCTOR_FIX_ALLOW_GUARDED_COMMANDS=1 to opt in.'
            )
          );
          appliedFixes.push({
            path: planStep.projectPath,
            action: planStep.kind,
            outcome: 'guidance',
            projectName: planStep.projectName,
            command: cmd,
            detail:
              'Guarded setup command was not auto-executed by doctor --fix. Run it explicitly after review.',
          });
          continue;
        }
        await execa('rapidkit', ['init'], {
          cwd: rapidkitInitFix.projectPath,
          shell: shouldUseShellExecution(),
          stdio: quiet ? 'pipe' : 'inherit',
          timeout: fixCommandTimeoutMs,
          forceKillAfterDelay: 1000,
        });
        touchedProjectPaths.add(planStep.projectPath);
        appliedFixes.push({
          path: planStep.projectPath,
          action: planStep.kind,
          outcome: 'applied',
          projectName: planStep.projectName,
          command: cmd,
        });
        logFix(chalk.green('  ✅ Success\n'));
        continue;
      }

      const goModTidyFix = parseProjectCommandFix(cmd, 'go\\s+mod\\s+tidy');
      if (goModTidyFix) {
        if (goToolchainAvailable === null) {
          goToolchainAvailable = await canRunGoModTidy();
        }

        if (!goToolchainAvailable) {
          logFix(
            chalk.yellow(
              '  ⚠ Could not verify local Go — skipping go mod tidy; check the project toolchain before retrying.'
            )
          );
          logFix(chalk.green('  ✅ Recorded as guidance\n'));
          continue;
        }

        await execa('go', ['mod', 'tidy'], {
          cwd: goModTidyFix.projectPath,
          shell: shouldUseShellExecution(),
          stdio: quiet ? 'pipe' : 'inherit',
          timeout: fixCommandTimeoutMs,
          forceKillAfterDelay: 1000,
        });
        touchedProjectPaths.add(planStep.projectPath);
        appliedFixes.push({
          path: planStep.projectPath,
          action: planStep.kind,
          outcome: 'applied',
          projectName: planStep.projectName,
          command: cmd,
        });
        logFix(chalk.green('  ✅ Success\n'));
        continue;
      }

      const dependencySync = parseDependencySyncFix(cmd);
      if (dependencySync) {
        const guardedPackageInstallCommands = new Set([
          'npm',
          'pnpm',
          'yarn',
          'bun',
          'poetry',
          'pip',
          'pip3',
          'pipenv',
        ]);
        if (
          !allowGuardedCommandFixes &&
          guardedPackageInstallCommands.has(dependencySync.command)
        ) {
          logFix(
            chalk.yellow(
              '  ⚠ dependency sync is a guarded install action; recording guidance instead of executing. Set RAPIDKIT_DOCTOR_FIX_ALLOW_GUARDED_COMMANDS=1 to opt in.'
            )
          );
          appliedFixes.push({
            path: planStep.projectPath,
            action: planStep.kind,
            outcome: 'guidance',
            projectName: planStep.projectName,
            command: cmd,
            detail:
              'Guarded dependency command was not auto-executed by doctor --fix. Run it explicitly after review.',
          });
          continue;
        }
        const maxAttempts = 2;
        let lastError: unknown;
        const isPoetryInstall =
          dependencySync.command === 'poetry' && dependencySync.args[0] === 'install';
        const dependencySyncEnv = isPoetryInstall
          ? {
              ...process.env,
              POETRY_CACHE_DIR: path.join(
                dependencySync.projectPath,
                '.workspai',
                'cache',
                'python',
                'poetry'
              ),
            }
          : process.env;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          try {
            await execa(dependencySync.command, dependencySync.args, {
              cwd: dependencySync.projectPath,
              env: dependencySyncEnv,
              shell: shouldUseShellExecution(),
              stdio: quiet ? 'pipe' : 'inherit',
              timeout: fixCommandTimeoutMs,
              forceKillAfterDelay: 1000,
            });
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            if (attempt < maxAttempts && looksRetryableError(error)) {
              logFix(
                chalk.yellow(`  ⚠ Retrying dependency sync (${attempt}/${maxAttempts - 1})...`)
              );
              continue;
            }
            throw error;
          }
        }

        if (lastError) {
          throw lastError;
        }

        touchedProjectPaths.add(planStep.projectPath);
        appliedFixes.push({
          path: planStep.projectPath,
          action: planStep.kind,
          outcome: 'applied',
          projectName: planStep.projectName,
          command: cmd,
        });
        logFix(chalk.green('  ✅ Success\n'));
        continue;
      }

      // Execute the full command through shell for proper command resolution
      const maxAttempts = planStep.kind === 'shell' ? 2 : 1;
      let shellError: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          await execa(cmd, {
            shell: true,
            stdio: quiet ? 'pipe' : 'inherit',
            timeout: fixCommandTimeoutMs,
            forceKillAfterDelay: 1000,
          });
          shellError = null;
          break;
        } catch (error) {
          shellError = error;
          if (attempt < maxAttempts && looksRetryableError(error)) {
            logFix(chalk.yellow(`  ⚠ Retrying command (${attempt}/${maxAttempts - 1})...`));
            continue;
          }
          throw error;
        }
      }

      if (shellError) {
        throw shellError;
      }

      if (!quiet) {
        console.log(chalk.green(`  ✅ Success\n`));
      }
      touchedProjectPaths.add(planStep.projectPath);
      appliedFixes.push({
        path: planStep.projectPath,
        action: planStep.kind,
        outcome: 'applied',
        projectName: planStep.projectName,
        command: cmd,
      });
    } catch (error) {
      const failedInternalRepair = parseInternalRepairCommand(cmd);
      if (
        planStep.risk !== 'safe' ||
        failedInternalRepair?.type === 'file-create' ||
        failedInternalRepair?.type === 'file-append' ||
        failedInternalRepair?.type === 'file-copy' ||
        failedInternalRepair?.type === 'json-edit' ||
        failedInternalRepair?.type === 'env-key-add' ||
        failedInternalRepair?.type === 'makefile-target'
      ) {
        const snapshot = snapshotCache.get(planStep.projectPath);
        if (snapshot) {
          try {
            await rollbackProjectFromSnapshot(snapshot);
            if (!quiet) {
              console.log(chalk.yellow('  ↩ Rolled back snapshot after failed fix'));
            }
          } catch (rollbackError) {
            if (!quiet) {
              console.log(
                chalk.red(
                  `  ❌ Rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`
                )
              );
            }
          }
        }
      }
      if (!quiet) {
        console.log(
          chalk.red(`  ❌ Failed: ${error instanceof Error ? error.message : String(error)}\n`)
        );
      }
      appliedFixes.push({
        path: planStep.projectPath,
        action: planStep.kind,
        outcome: 'failed',
        projectName: planStep.projectName,
        command: cmd,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const project of fixableProjects) {
    if (!touchedProjectPaths.has(project.path)) {
      continue;
    }
    try {
      const verification = await verifyProjectPostFix(project.path);
      if (!quiet) {
        console.log(
          verification.healthy
            ? chalk.green(`  ✅ Post-fix verification passed for ${project.name}`)
            : chalk.yellow(
                `  ⚠ Post-fix verification: ${verification.issues} issue(s) remain for ${project.name}`
              )
        );
      }
    } catch (verificationError) {
      if (!quiet) {
        console.log(
          chalk.yellow(
            `  ⚠ Post-fix verification skipped: ${
              verificationError instanceof Error
                ? verificationError.message
                : String(verificationError)
            }`
          )
        );
      }
    }
  }

  if (!quiet) {
    console.log(chalk.bold.green('\n✅ Fix process completed!'));
  }

  if (autoFix) {
    const result = buildDoctorFixExecutionResult({
      appliedFixes,
      remainingBlockers: await collectDoctorRemainingBlockers(projects),
      verifyRecommended: DOCTOR_FIX_VERIFY_RECOMMENDED,
    });
    if (options.artifactRoot) {
      await writeDoctorFixResultArtifact(options.artifactRoot, result, options.artifactMirrorRoots);
      await recordDoctorFixHistory(options.artifactRoot, result, options.historyScope ?? 'project');
    }
    return result;
  }
}

export function computeDoctorGateExitCode(
  healthScore: { errors?: number; warnings?: number } | null | undefined,
  options: { strict?: boolean; ci?: boolean; profile?: string }
): number {
  const profile = resolveDoctorPolicyProfile(options);
  const errors = Number(healthScore?.errors ?? 0);
  const warnings = Number(healthScore?.warnings ?? 0);
  if (profile.exitOnErrors && errors > 0) return 1;
  if (profile.exitOnWarnings && warnings > 0) return profile.warningExitCode;
  return 0;
}

export function computeDoctorFixAwareExitCode(
  healthScore: { errors?: number; warnings?: number } | null | undefined,
  options: { strict?: boolean; ci?: boolean; profile?: string },
  fixResult: DoctorFixExecutionResult | undefined
): number {
  const gateExitCode = computeDoctorGateExitCode(healthScore, options);
  const failedFix = fixResult?.appliedFixes.some((fix) => fix.outcome === 'failed') ?? false;
  return failedFix ? Math.max(gateExitCode, 1) : gateExitCode;
}

export async function runDoctor(
  options: {
    workspace?: boolean | string;
    project?: boolean;
    json?: boolean | 'full' | 'summary';
    fresh?: boolean;
    quiet?: boolean;
    fix?: boolean;
    plan?: boolean;
    apply?: boolean;
    verbose?: boolean;
    strict?: boolean;
    ci?: boolean;
    profile?: string;
  } = {}
): Promise<number> {
  if (options.workspace && options.project) {
    throw new Error(
      'Doctor project and workspace scopes are mutually exclusive. Select one explicit scope.'
    );
  }
  const doctorBlock = (
    blockId: 'doctor.observe' | 'doctor.diagnose' | 'doctor.plan' | 'doctor.verify',
    status: 'running' | 'succeeded' | 'warned' | 'failed',
    message: string
  ): void => {
    emitActivityBlock({ blockId, status, message, component: 'doctor' });
  };
  const completeObservation = (
    scope: string,
    score?: { errors?: number; warnings?: number }
  ): void => {
    doctorBlock('doctor.observe', 'succeeded', `${scope} evidence collected`);
    doctorBlock('doctor.diagnose', 'running', `Diagnosing ${scope.toLowerCase()} health`);
    const hasFindings = Number(score?.errors ?? 0) > 0 || Number(score?.warnings ?? 0) > 0;
    doctorBlock(
      'doctor.diagnose',
      hasFindings ? 'warned' : 'succeeded',
      hasFindings ? `${scope} diagnosis completed with findings` : `${scope} diagnosis completed`
    );
  };
  doctorBlock('doctor.observe', 'running', 'Collecting health evidence');

  const policyProfile = resolveDoctorPolicyProfile({
    profile: options.profile,
    strict: options.strict,
    ci: options.ci,
  });
  const wantsWorkspaceScope = Boolean(options.fix || options.plan || options.apply);
  const explicitWorkspacePath =
    typeof options.workspace === 'string' && options.workspace.trim().length > 0
      ? path.resolve(options.workspace)
      : null;
  const autoWorkspacePath =
    !explicitWorkspacePath && !options.workspace && !options.project && wantsWorkspaceScope
      ? await findWorkspace(process.cwd())
      : null;
  const workspaceMode = Boolean(options.workspace) || Boolean(autoWorkspacePath);
  const projectMode = Boolean(options.project) && !workspaceMode;

  if (!options.json) {
    console.log(chalk.bold.cyan('\n🩺 Workspai Health Check\n'));
  }

  if (workspaceMode) {
    // Workspace mode: check entire workspace
    const workspacePath =
      explicitWorkspacePath ?? autoWorkspacePath ?? (await findWorkspace(process.cwd()));

    if (!workspacePath) {
      logger.error('No Workspai workspace found in current directory or parents');
      logger.info(
        'Run this command from within a workspace, or use "workspai doctor" for system check'
      );
      process.exit(1);
    }

    if (!options.json) {
      if (autoWorkspacePath) {
        console.log(
          chalk.gray('ℹ️  Detected workspace context; enabling workspace checks for --fix')
        );
      }
      console.log(chalk.bold(`Workspace: ${chalk.cyan(path.basename(workspacePath))}`));
      console.log(chalk.gray('Boundary: $WORKSPACE'));
    }

    const allowProjectScanCache = !(options.plan || options.fix || options.apply);
    let health = await getWorkspaceHealth(
      workspacePath,
      allowProjectScanCache,
      policyProfile,
      options.fresh === true
    );
    completeObservation('Workspace', health.healthScore);

    if (!options.json) {
      if (health.projectScanCached) {
        console.log(
          chalk.gray(
            `ℹ️  Reused cached project scan${health.projectScanCachePath ? ` (${path.basename(health.projectScanCachePath)})` : ''}`
          )
        );
      }
      if (health.evidencePath) {
        console.log(
          chalk.gray(
            `ℹ️  Evidence saved: ${path.relative(workspacePath, health.evidencePath).split(path.sep).join('/')}`
          )
        );
      }
    }

    // JSON output mode
    if (options.json) {
      let fixResult: DoctorFixExecutionResult | undefined;
      if (options.plan || options.fix || options.apply) {
        doctorBlock('doctor.plan', 'running', 'Building governed remediation plan');
      }
      const remediationPlan =
        options.plan || options.fix || options.apply
          ? await buildRemediationPlan(health.projects, policyProfile.name)
          : undefined;
      const remediationPlanPath = remediationPlan
        ? await writeDoctorRemediationPlanArtifact(workspacePath, remediationPlan)
        : undefined;
      if (options.plan || options.fix || options.apply) {
        doctorBlock('doctor.plan', 'succeeded', 'Governed remediation plan ready');
      }
      let fixResultPath: string | undefined;

      if ((options.fix || options.apply) && !options.plan) {
        fixResult =
          (await executeFixCommands(health.projects, true, {
            skipConfirmation: options.apply === true || options.fix === true,
            json: true,
            policyProfile: policyProfile.name,
          })) ??
          buildDoctorFixExecutionResult({
            appliedFixes: [],
            remainingBlockers: [],
            verifyRecommended: DOCTOR_FIX_VERIFY_RECOMMENDED,
          });
        doctorBlock('doctor.verify', 'running', 'Verifying workspace after remediation');
        health = await getWorkspaceHealth(workspacePath, false, policyProfile, true);
        doctorBlock(
          'doctor.verify',
          'succeeded',
          'Post-remediation workspace verification completed'
        );
        fixResult = {
          ...fixResult,
          remainingBlockers: collectDoctorRemainingBlockersFromHealth(health.projects),
        };
        fixResultPath = await writeDoctorFixResultArtifact(workspacePath, fixResult);
        await recordDoctorFixHistory(workspacePath, fixResult, 'workspace');
      }

      const projectSummaries = health.projects.map(buildDoctorProbeSummary);
      const blockingFindings = projectSummaries.reduce(
        (sum, summary) => sum + summary.blockingFindings,
        0
      );
      const advisoryFindings = projectSummaries.reduce(
        (sum, summary) => sum + summary.advisoryFindings,
        0
      );
      const counts = buildDoctorCountSummary(health.projects, [
        health.python,
        health.poetry,
        health.pipx,
        health.go,
        health.rapidkitCore,
        health.cliResolution,
      ]);
      const output = {
        contract: getDoctorContractMetadata(),
        policyProfile,
        workspace: {
          name: health.workspaceName,
          path: workspacePath,
        },
        cache: {
          projectScan: health.projectScanCached ?? false,
          projectScanPath: health.projectScanCachePath,
          evidencePath: health.evidencePath,
          receiptPath: health.receiptPath,
        },
        healthScore: health.healthScore,
        evidenceFreshness: health.evidenceFreshness,
        system: {
          python: health.python,
          poetry: health.poetry,
          pipx: health.pipx,
          go: health.go,
          rapidkitCore: health.rapidkitCore,
          cliResolution: health.cliResolution,
          versions: {
            core: health.coreVersion,
            npm: health.npmVersion,
          },
        },
        projects: health.projects.map((project) => serializeDoctorProjectForOutput(project)),
        summary: {
          counts,
          totalProjects: health.projects.length,
          totalIssues: health.projects.reduce((sum, p) => sum + p.issues.length, 0),
          verdict: health.healthScore?.verdict ?? 'passed',
          blockingFindings,
          advisoryFindings,
          projectAdvisoryWarningProjects: projectSummaries.filter(
            (summary) => summary.advisoryFindings > 0
          ).length,
          projectAdvisoryWarnings: advisoryFindings,
          hasSystemErrors: [health.python, health.rapidkitCore].some((c) => c.status === 'error'),
          scopeProvenance: health.scopeProvenance,
        },
        driftDelta: health.driftDelta,
        scoreBreakdown: health.scoreBreakdown ?? [],
        ...(remediationPlan ? { remediationPlan, remediationPlanPath } : {}),
        ...(fixResult
          ? {
              appliedFixes: fixResult.appliedFixes,
              remainingBlockers: fixResult.remainingBlockers,
              verifyRecommended: fixResult.verifyRecommended,
              fixResult,
              fixResultPath,
            }
          : {}),
      };

      if (!options.quiet) {
        const renderedOutput =
          options.json === 'summary'
            ? {
                schemaVersion: DOCTOR_SUMMARY_SCHEMA_VERSION,
                generatedAt: health.evidenceFreshness?.generatedAt ?? new Date().toISOString(),
                scope: 'workspace',
                workspace: output.workspace,
                verdict: health.healthScore?.verdict ?? 'passed',
                counts,
                freshness: health.evidenceFreshness,
                affectedProjects: health.projects
                  .map((project) => {
                    const summary = buildDoctorProbeSummary(project);
                    return {
                      name: project.name,
                      path: project.path,
                      runtimeFamily: project.runtimeFamily ?? 'unknown',
                      projectArchetype: project.projectArchetype ?? 'unknown',
                      verdict: summary.verdict,
                      blockingCauses:
                        project.diagnosis?.coverage.blockingFindings ?? summary.blockingFindings,
                      advisoryFindings:
                        project.diagnosis?.coverage.advisoryFindings ?? summary.advisoryFindings,
                      unknownFindings: project.diagnosis?.coverage.unknownFindings ?? 0,
                    };
                  })
                  .filter(
                    (project) =>
                      project.blockingCauses > 0 ||
                      project.advisoryFindings > 0 ||
                      project.unknownFindings > 0
                  ),
                artifacts: {
                  evidence: health.evidencePath,
                  receipt: health.receiptPath,
                  ...(remediationPlanPath ? { remediationPlan: remediationPlanPath } : {}),
                  ...(fixResultPath ? { fixResult: fixResultPath } : {}),
                },
              }
            : output;
        console.log(JSON.stringify(renderedOutput, null, 2));
      }
      return computeDoctorFixAwareExitCode(
        health.healthScore,
        { profile: policyProfile.name },
        fixResult
      );
    }

    const headlineCounts = buildDoctorCountSummary(health.projects, [
      health.python,
      health.poetry,
      health.pipx,
      health.go,
      health.rapidkitCore,
      health.cliResolution,
    ]);
    const headlineVerdict = health.healthScore?.verdict ?? 'passed';
    const verdictIcon =
      headlineVerdict === 'blocked' ? '❌' : headlineVerdict === 'attention' ? '⚠️' : '✅';
    const verdictColor =
      headlineVerdict === 'blocked'
        ? chalk.red
        : headlineVerdict === 'attention'
          ? chalk.yellow
          : chalk.green;
    console.log(
      `\n${verdictIcon} ${verdictColor.bold(headlineVerdict.toUpperCase())} ${chalk.gray('·')} ${health.projects.length} project(s) ${chalk.gray('·')} ${headlineCounts.projectsBlocked} blocked ${chalk.gray('·')} ${headlineCounts.projectsNeedingAttention} need attention`
    );
    console.log(
      `   ${headlineCounts.blockingCauses + headlineCounts.systemErrors} blocking ${chalk.gray('·')} ${headlineCounts.advisoryFindings} advisory ${chalk.gray('·')} ${headlineCounts.unknownFindings} unknown ${chalk.gray('·')} ${headlineCounts.notApplicableChecks} not applicable`
    );

    // Diagnostic accounting is deliberately multi-axis. A single percentage
    // must not make a blocked workspace look partially healthy.
    if (health.healthScore) {
      const score = health.healthScore;
      console.log(chalk.bold('\n📊 Diagnostic accounting:'));
      console.log(
        `   ${chalk.green(`${score.passed} passed`)} ${chalk.gray('|')} ${chalk.yellow(`${score.warnings} warnings`)} ${chalk.gray('|')} ${chalk.red(`${score.errors} errors`)} ${chalk.gray('|')} ${score.presentation.notApplicableChecks} N/A`
      );
      console.log(
        chalk.dim(
          `   Diagnostic pass rate: ${score.presentation.diagnosticPassRatePercent ?? 'n/a'}% (accounting only; verdict and blocking findings govern readiness)`
        )
      );
    }

    const workspaceSystemTools: Array<[HealthCheckResult, string]> = [
      [health.python, 'Python'],
      [health.poetry, 'Poetry'],
      [health.pipx, 'pipx'],
      [health.go, 'Go'],
      [health.rapidkitCore, 'RapidKit Core'],
      [health.cliResolution, 'CLI resolution'],
    ];
    const visibleWorkspaceSystemTools = options.verbose
      ? workspaceSystemTools
      : workspaceSystemTools.filter(([check]) => check.applicability !== 'not-applicable');
    console.log(chalk.bold('\n\nSystem Tools:\n'));
    if (visibleWorkspaceSystemTools.length === 0) {
      console.log(chalk.gray('No host prerequisites apply to the detected primary runtimes.'));
    } else {
      visibleWorkspaceSystemTools.forEach(([check, label]) => renderHealthCheck(check, label));
    }

    // Version compatibility warning. Core and npm use independent minor streams;
    // only warn on incompatible major streams to avoid false-positive release noise.
    if (
      shouldWarnAboutDoctorVersionCompatibility({
        coreVersion: health.coreVersion,
        npmVersion: health.npmVersion,
      })
    ) {
      console.log(
        chalk.yellow(
          `\n⚠️  Version mismatch: Core ${health.coreVersion} / CLI ${health.npmVersion}`
        )
      );
      console.log(chalk.gray('   Consider updating to compatible major versions.'));
    }

    if (health.projects.length > 0) {
      console.log(chalk.bold(`\n📦 Projects (${health.projects.length}):`));
      health.projects.forEach((project) =>
        renderProjectHealth(project, health.rapidkitCore, {
          verbose: options.verbose,
          workspacePath,
          scope: 'workspace',
        })
      );
    } else {
      console.log(chalk.bold('\n📦 Projects:'));
      console.log(chalk.gray('   No Workspai projects found in workspace'));
    }

    // Summary
    const projectSummaries = health.projects.map(buildDoctorProbeSummary);
    const totalIssues = projectSummaries.reduce(
      (sum, summary) => sum + summary.blockingFindings,
      0
    );
    const advisoryWarningCount = projectSummaries.reduce(
      (sum, summary) => sum + summary.advisoryFindings,
      0
    );
    const trustGapCount = projectSummaries.reduce(
      (sum, summary) => sum + summary.unknownFindings + summary.contradictionFindings,
      0
    );
    const hasSystemIssues = [health.python, health.rapidkitCore].some((c) => c.status === 'error');

    if (hasSystemIssues || totalIssues > 0 || advisoryWarningCount > 0 || trustGapCount > 0) {
      console.log(
        chalk.bold.yellow(
          `\n⚠️  Doctor verdict: ${health.healthScore?.verdict ?? 'attention'} · ${totalIssues} blocking · ${advisoryWarningCount} advisory · ${trustGapCount} trust gap(s)`
        )
      );
      if (hasSystemIssues) {
        console.log(chalk.bold.red('❌ System requirements not met'));
      }

      // Plan or execute fixes when requested
      if (options.plan) {
        doctorBlock('doctor.plan', 'running', 'Building governed remediation plan');
        await executeFixCommands(health.projects, false, {
          planOnly: true,
          json: options.json,
          policyProfile: policyProfile.name,
          artifactRoot: workspacePath,
          historyScope: 'workspace',
        });
        doctorBlock('doctor.plan', 'succeeded', 'Governed remediation plan ready');
      } else if (options.fix || options.apply) {
        doctorBlock('doctor.plan', 'running', 'Planning governed remediation');
        await executeFixCommands(health.projects, true, {
          skipConfirmation: options.apply === true,
          policyProfile: policyProfile.name,
          artifactRoot: workspacePath,
          historyScope: 'workspace',
        });
        doctorBlock('doctor.plan', 'succeeded', 'Governed remediation executed');

        if (!options.json) {
          doctorBlock('doctor.verify', 'running', 'Verifying workspace after remediation');
          const refreshedHealth = await getWorkspaceHealth(
            workspacePath,
            false,
            policyProfile,
            true
          );
          doctorBlock(
            'doctor.verify',
            'succeeded',
            'Post-remediation workspace verification completed'
          );
          const refreshedTotalIssues = refreshedHealth.projects
            .map(buildDoctorProbeSummary)
            .reduce((sum, summary) => sum + summary.blockingFindings, 0);
          const refreshedHasSystemIssues = [
            refreshedHealth.python,
            refreshedHealth.rapidkitCore,
          ].some((c) => c.status === 'error');

          if (refreshedHasSystemIssues || refreshedTotalIssues > 0) {
            console.log(
              chalk.bold.yellow(
                `\n⚠️  Post-fix verification found ${refreshedTotalIssues} remaining issue(s)`
              )
            );
            if (refreshedHasSystemIssues) {
              console.log(chalk.bold.red('❌ System requirements still not met'));
            }
          } else {
            console.log(
              chalk.bold.green('\n✅ Post-fix verification passed. Workspace is healthy.')
            );
          }

          if (refreshedHealth.projectScanCached) {
            console.log(
              chalk.gray(
                `ℹ️  Reused cached project scan${refreshedHealth.projectScanCachePath ? ` (${path.basename(refreshedHealth.projectScanCachePath)})` : ''}`
              )
            );
          }

          if (refreshedHealth.evidencePath) {
            console.log(chalk.gray(`ℹ️  Evidence refreshed: ${refreshedHealth.evidencePath}`));
          }
        }
      } else if (totalIssues > 0) {
        console.log(chalk.bold.cyan('\nNext action:'));
        console.log('   Review the governed remediation plan:');
        console.log(chalk.white('   workspai doctor workspace --plan'));
        console.log(chalk.dim('   Apply only after review: workspai doctor workspace --apply'));
      }
    } else {
      console.log(chalk.bold.green('\n✅ All checks passed! Workspace is healthy.'));
    }

    return computeDoctorGateExitCode(health.healthScore, { profile: policyProfile.name });
  } else if (projectMode) {
    const projectPath = await findProjectRoot(process.cwd());

    if (!projectPath) {
      const workspacePath = await findWorkspace(process.cwd());
      if (options.json) {
        const output = {
          contract: getDoctorContractMetadata(),
          policyProfile,
          scope: 'project',
          status: 'error',
          generatedAt: new Date().toISOString(),
          workspace: workspacePath
            ? {
                name: path.basename(workspacePath),
                path: workspacePath,
              }
            : null,
          project: null,
          healthScore: {
            total: 1,
            passed: 0,
            warnings: 0,
            errors: 1,
            verdict: 'blocked',
            presentation: {
              policy: 'doctor-multi-axis-v1',
              diagnosticPassRatePercent: 0,
              blockingFindings: 1,
              advisoryFindings: 0,
              unknownFindings: 0,
              contradictionFindings: 0,
              notApplicableChecks: 0,
              label: 'diagnostic-pass-rate',
            },
            components: {
              host: { total: 0, passed: 0, warnings: 0, errors: 0 },
              projects: { total: 1, passed: 0, warnings: 0, errors: 1 },
            },
          },
          summary: {
            totalProjects: 0,
            totalIssues: 1,
            projectAdvisoryWarningProjects: 0,
            projectAdvisoryWarnings: 0,
            hasSystemErrors: false,
          },
          error: {
            code: workspacePath
              ? 'doctor.project.scope.not_found_in_workspace'
              : 'doctor.project.scope.not_found',
            message: workspacePath
              ? 'No project found in the current directory within this workspace.'
              : 'No Workspai project found in the current directory or parents.',
            recommendation: workspacePath
              ? 'Run this command from inside a registered project directory, or use doctor workspace for workspace-wide checks.'
              : 'Run this command from within a project, or use doctor workspace from a Workspai workspace.',
            relatedCommands: workspacePath
              ? ['npx workspai doctor workspace --json', 'npx workspai workspace list --json']
              : ['npx workspai doctor workspace --json', 'npx workspai adopt --json'],
          },
        };
        if (!options.quiet) {
          console.log(JSON.stringify(output, null, 2));
        }
        return 1;
      }
      if (workspacePath) {
        logger.error('No backend project found in current directory within this workspace');
        logger.info('Run this command from inside a project directory in the workspace');
      } else {
        logger.error('No Workspai project found in current directory or parents');
      }
      logger.info(
        'Run this command from within a project, or use "workspai doctor workspace" for workspace checks'
      );
      process.exit(1);
    }

    let envelope = await getProjectHealthEnvelope(
      projectPath,
      policyProfile,
      options.fresh === true
    );
    completeObservation('Project', envelope.healthScore);
    const reportedWorkspacePath = envelope.workspacePath
      ? normalizeReportedPath(envelope.workspacePath)
      : null;

    if (options.json) {
      let fixResult: DoctorFixExecutionResult | undefined;
      if (options.plan || options.fix || options.apply) {
        doctorBlock('doctor.plan', 'running', 'Building governed remediation plan');
      }
      const remediationPlan =
        options.plan || options.fix || options.apply
          ? await buildRemediationPlan([envelope.project], policyProfile.name)
          : undefined;
      const projectArtifactRoot = projectPath;
      const projectArtifactMirrors: string[] = [];
      const remediationPlanPath = remediationPlan
        ? await writeDoctorRemediationPlanArtifact(
            projectArtifactRoot,
            remediationPlan,
            projectArtifactMirrors
          )
        : undefined;
      if (options.plan || options.fix || options.apply) {
        doctorBlock('doctor.plan', 'succeeded', 'Governed remediation plan ready');
      }
      let fixResultPath: string | undefined;

      if ((options.fix || options.apply) && !options.plan) {
        fixResult =
          (await executeFixCommands([envelope.project], true, {
            skipConfirmation: options.apply === true || options.fix === true,
            json: true,
            policyProfile: policyProfile.name,
          })) ??
          buildDoctorFixExecutionResult({
            appliedFixes: [],
            remainingBlockers: [],
            verifyRecommended: DOCTOR_FIX_VERIFY_RECOMMENDED,
          });
        doctorBlock('doctor.verify', 'running', 'Verifying project after remediation');
        envelope = await getProjectHealthEnvelope(projectPath, policyProfile, true);
        doctorBlock(
          'doctor.verify',
          'succeeded',
          'Post-remediation project verification completed'
        );
        fixResult = {
          ...fixResult,
          remainingBlockers: collectDoctorRemainingBlockersFromHealth([envelope.project]),
        };
        fixResultPath = await writeDoctorFixResultArtifact(
          projectArtifactRoot,
          fixResult,
          projectArtifactMirrors
        );
        await recordDoctorFixHistory(projectArtifactRoot, fixResult, 'project');
      }

      const reportedProjectPath = normalizeReportedPath(envelope.project.path);
      const probeSummary = buildDoctorProbeSummary(envelope.project);
      const counts = buildDoctorCountSummary(
        [envelope.project],
        [
          envelope.python,
          envelope.poetry,
          envelope.pipx,
          envelope.go,
          envelope.rapidkitCore,
          envelope.cliResolution,
        ]
      );
      const output = {
        contract: getDoctorContractMetadata(),
        policyProfile,
        scope: 'project',
        workspace: reportedWorkspacePath
          ? {
              name: await resolveWorkspaceRegistrationName(reportedWorkspacePath),
              path: reportedWorkspacePath,
            }
          : null,
        project: {
          ...serializeDoctorProjectForOutput(envelope.project),
          path: reportedProjectPath,
        },
        evidencePath: envelope.evidencePath,
        receiptPath: envelope.receiptPath,
        healthScore: envelope.healthScore,
        evidenceFreshness: envelope.evidenceFreshness,
        system: {
          python: envelope.python,
          poetry: envelope.poetry,
          pipx: envelope.pipx,
          go: envelope.go,
          rapidkitCore: envelope.rapidkitCore,
          cliResolution: envelope.cliResolution,
        },
        summary: {
          counts,
          totalProjects: 1,
          totalIssues: envelope.project.issues.length,
          verdict: probeSummary.verdict,
          probeSummary,
          blockingFindings: probeSummary.blockingFindings,
          advisoryFindings: probeSummary.advisoryFindings,
          projectAdvisoryWarningProjects: probeSummary.advisoryFindings > 0 ? 1 : 0,
          projectAdvisoryWarnings: probeSummary.advisoryFindings,
          hasSystemErrors: [envelope.python, envelope.rapidkitCore].some(
            (c) => c.status === 'error'
          ),
          scopeProvenance: envelope.scopeProvenance,
        },
        driftDelta: envelope.driftDelta,
        scoreBreakdown: envelope.scoreBreakdown ?? [],
        ...(remediationPlan ? { remediationPlan, remediationPlanPath } : {}),
        ...(fixResult
          ? {
              appliedFixes: fixResult.appliedFixes,
              remainingBlockers: fixResult.remainingBlockers,
              verifyRecommended: fixResult.verifyRecommended,
              fixResult,
              fixResultPath,
            }
          : {}),
      };

      if (!options.quiet) {
        const renderedOutput =
          options.json === 'summary'
            ? {
                schemaVersion: DOCTOR_SUMMARY_SCHEMA_VERSION,
                generatedAt: envelope.evidenceFreshness?.generatedAt ?? new Date().toISOString(),
                scope: 'project',
                workspace: output.workspace,
                project: {
                  name: envelope.project.name,
                  path: reportedProjectPath,
                  runtimeFamily: envelope.project.runtimeFamily ?? 'unknown',
                  framework: envelope.project.framework ?? 'Unknown',
                  projectArchetype: envelope.project.projectArchetype ?? 'unknown',
                },
                verdict: probeSummary.verdict,
                counts,
                freshness: envelope.evidenceFreshness,
                blockers: (envelope.project.diagnosis?.findings ?? [])
                  .filter((finding) => finding.status === 'blocking')
                  .map((finding) => ({
                    id: finding.id,
                    issueClass: finding.issueClass,
                    symptom: finding.symptom,
                    repairDisposition: finding.repair.disposition,
                    ...(finding.repair.capabilityId
                      ? { capabilityId: finding.repair.capabilityId }
                      : {}),
                  })),
                artifacts: {
                  evidence: envelope.evidencePath,
                  receipt: envelope.receiptPath,
                  ...(remediationPlanPath ? { remediationPlan: remediationPlanPath } : {}),
                  ...(fixResultPath ? { fixResult: fixResultPath } : {}),
                },
              }
            : output;
        console.log(JSON.stringify(renderedOutput, null, 2));
      }
      return computeDoctorFixAwareExitCode(
        envelope.healthScore,
        { profile: policyProfile.name },
        fixResult
      );
    }

    console.log(chalk.bold(`Project: ${chalk.cyan(path.basename(projectPath))}`));
    console.log(chalk.gray('Boundary: $PROJECT'));
    if (envelope.workspacePath) {
      console.log(chalk.gray(`Workspace: ${path.basename(envelope.workspacePath)}`));
    }
    if (envelope.evidencePath) {
      const evidenceRoot = envelope.workspacePath ?? projectPath;
      console.log(
        chalk.gray(
          `ℹ️  Evidence saved: ${path.relative(evidenceRoot, envelope.evidencePath).split(path.sep).join('/')}`
        )
      );
    }

    const score = envelope.healthScore;
    console.log(chalk.bold('\n📊 Diagnostic accounting:'));
    console.log(
      `   ${chalk.green(`${score.passed} passed`)} ${chalk.gray('|')} ${chalk.yellow(`${score.warnings} warnings`)} ${chalk.gray('|')} ${chalk.red(`${score.errors} errors`)} ${chalk.gray('|')} ${score.presentation.notApplicableChecks} N/A`
    );
    console.log(
      chalk.dim(
        `   Diagnostic pass rate: ${score.presentation.diagnosticPassRatePercent ?? 'n/a'}% (accounting only; verdict and blockers govern readiness)`
      )
    );

    const projectSystemTools: Array<[HealthCheckResult, string]> = [
      [envelope.python, 'Python'],
      [envelope.poetry, 'Poetry'],
      [envelope.pipx, 'pipx'],
      [envelope.go, 'Go'],
      [envelope.rapidkitCore, 'RapidKit Core'],
      [envelope.cliResolution, 'CLI resolution'],
    ];
    const visibleProjectSystemTools = options.verbose
      ? projectSystemTools
      : projectSystemTools.filter(([check]) => check.applicability !== 'not-applicable');
    console.log(chalk.bold('\n\nSystem Tools:\n'));
    if (visibleProjectSystemTools.length === 0) {
      console.log(chalk.gray('No host prerequisites apply to the detected primary runtime.'));
    } else {
      visibleProjectSystemTools.forEach(([check, label]) => renderHealthCheck(check, label));
    }

    console.log(chalk.bold('\n📦 Project (1):'));
    renderProjectHealth(envelope.project, envelope.rapidkitCore, {
      verbose: options.verbose,
      workspacePath: envelope.workspacePath,
      scope: 'project',
    });

    const hasSystemIssues = [envelope.python, envelope.rapidkitCore].some(
      (c) => c.status === 'error'
    );
    const probeSummary = buildDoctorProbeSummary(envelope.project);
    const issueCount = probeSummary.blockingFindings;
    const advisoryWarningCount = probeSummary.advisoryFindings;
    const trustGapCount = probeSummary.unknownFindings + probeSummary.contradictionFindings;

    if (hasSystemIssues || issueCount > 0 || advisoryWarningCount > 0 || trustGapCount > 0) {
      console.log(
        chalk.bold.yellow(
          `\n⚠️  Doctor verdict: ${probeSummary.verdict} · ${issueCount} blocking · ${advisoryWarningCount} advisory · ${trustGapCount} trust gap(s)`
        )
      );
      if (hasSystemIssues) {
        console.log(chalk.bold.red('❌ System requirements not met'));
      }

      if (options.plan) {
        const projectArtifactRoot = envelope.workspacePath ?? projectPath;
        const projectArtifactMirrors =
          envelope.workspacePath &&
          path.resolve(envelope.workspacePath) !== path.resolve(projectPath)
            ? [projectPath]
            : [];
        doctorBlock('doctor.plan', 'running', 'Building governed remediation plan');
        await executeFixCommands([envelope.project], false, {
          planOnly: true,
          json: options.json,
          policyProfile: policyProfile.name,
          artifactRoot: projectArtifactRoot,
          artifactMirrorRoots: projectArtifactMirrors,
          historyScope: 'project',
        });
        doctorBlock('doctor.plan', 'succeeded', 'Governed remediation plan ready');
      } else if (options.fix || options.apply) {
        const projectArtifactRoot = envelope.workspacePath ?? projectPath;
        const projectArtifactMirrors =
          envelope.workspacePath &&
          path.resolve(envelope.workspacePath) !== path.resolve(projectPath)
            ? [projectPath]
            : [];
        doctorBlock('doctor.plan', 'running', 'Planning governed remediation');
        await executeFixCommands([envelope.project], true, {
          skipConfirmation: options.apply === true,
          policyProfile: policyProfile.name,
          artifactRoot: projectArtifactRoot,
          artifactMirrorRoots: projectArtifactMirrors,
          historyScope: 'project',
        });
        doctorBlock('doctor.plan', 'succeeded', 'Governed remediation executed');
        doctorBlock('doctor.verify', 'running', 'Verifying project after remediation');
        doctorBlock(
          'doctor.verify',
          'succeeded',
          'Post-remediation project verification completed'
        );
      } else if (issueCount > 0) {
        console.log(chalk.bold.cyan('\nNext action:'));
        console.log(chalk.white('   workspai doctor project --plan'));
        console.log(chalk.dim('   Apply only after review: workspai doctor project --apply'));
      }
    } else {
      console.log(chalk.bold.green('\n✅ All checks passed! Project is healthy.'));
    }

    return computeDoctorGateExitCode(envelope.healthScore, { profile: policyProfile.name });
  } else {
    // System mode: check system tools only
    const systemChecks = await collectSystemChecks();
    const python = systemChecks.python;
    const poetry = systemChecks.poetry;
    const pipx = systemChecks.pipx;
    const go = systemChecks.go;
    const core = systemChecks.rapidkitCore;
    const cliResolution = systemChecks.cliResolution;
    const checks = [python, poetry, pipx, go, core, cliResolution];
    const healthScore = calculateHealthScore(checks, []);
    completeObservation('System', healthScore);
    const systemErrors = [python, core].filter((c) => c.status === 'error').length;

    if (options.json) {
      const generatedAt = new Date().toISOString();
      const counts = buildDoctorCountSummary([], checks);
      const output = {
        contract: getDoctorContractMetadata(),
        policyProfile,
        scope: 'system',
        status: systemErrors > 0 ? 'error' : 'ok',
        generatedAt,
        healthScore,
        system: {
          python,
          poetry,
          pipx,
          go,
          rapidkitCore: core,
          cliResolution,
        },
        summary: {
          totalChecks: checks.length,
          errors: systemErrors,
          warnings: checks.filter((check) => check.status === 'warn').length,
          recommendedScopes: ['workspace', 'project'],
        },
        nextActions: ['npx workspai doctor workspace --json', 'npx workspai doctor project --json'],
      };
      if (!options.quiet) {
        const renderedOutput =
          options.json === 'summary'
            ? {
                schemaVersion: DOCTOR_SUMMARY_SCHEMA_VERSION,
                generatedAt,
                scope: 'system',
                verdict: healthScore.verdict,
                counts,
                system: Object.fromEntries(
                  Object.entries({
                    python,
                    poetry,
                    pipx,
                    go,
                    rapidkitCore: core,
                    cliResolution,
                  }).map(([id, check]) => [id, { status: check.status, message: check.message }])
                ),
                nextActions: output.nextActions,
              }
            : output;
        console.log(JSON.stringify(renderedOutput, null, 2));
      }
      return options.strict || options.ci ? (systemErrors > 0 ? 1 : 0) : 0;
    }

    console.log(chalk.bold('System Tools:\n'));

    renderHealthCheck(python, 'Python');
    renderHealthCheck(poetry, 'Poetry');
    renderHealthCheck(pipx, 'pipx');
    renderHealthCheck(go, 'Go');
    renderHealthCheck(core, 'RapidKit Core');
    if (cliResolution.applicability !== 'not-applicable') {
      renderHealthCheck(cliResolution, 'CLI resolution');
    }

    const hasErrors = [python, core].some((c) => c.status === 'error');

    if (hasErrors) {
      console.log(chalk.bold.red('\n❌ Some required tools are missing'));
      if (options.fix || options.apply) {
        console.log(
          chalk.gray(
            '\nTip: Project auto-fix runs in workspace mode. Run from a workspace and use "workspai doctor workspace --fix"'
          )
        );
      }
      console.log(
        chalk.gray(
          '\nTip: Run "workspai doctor workspace" for workspace-wide checks, or "workspai doctor project" for the current project'
        )
      );
    } else {
      console.log(chalk.bold.green('\n✅ All required tools are installed!'));
      if (options.fix || options.apply) {
        console.log(
          chalk.gray(
            '\nTip: Project auto-fix runs in workspace mode. Run from a workspace and use "workspai doctor workspace --fix"'
          )
        );
      }
      console.log(
        chalk.gray(
          '\nTip: Run "workspai doctor workspace" for workspace-wide checks, or "workspai doctor project" for the current project'
        )
      );
    }

    console.log('');

    if (options.strict || options.ci) {
      if (systemErrors > 0) return 1;
    }
    return 0;
  }
}
