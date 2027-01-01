import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import ts from "typescript";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const sourceRoot = path.join(root, "packages/cli/src");
const capabilitiesPath = process.argv[2];
if (!capabilitiesPath)
  throw new Error("Pass the JSON output of wspai commands --json.");
const capabilities = JSON.parse(fs.readFileSync(capabilitiesPath, "utf8"));
const executionEvidencePath = process.argv[3];
const executionEvidence = executionEvidencePath
  ? JSON.parse(fs.readFileSync(executionEvidencePath, "utf8"))
  : null;
const moduleGraph = new Map();
const sources = new Map();
const relative = (file) =>
  path.relative(sourceRoot, file).split(path.sep).join("/");
function visit(directory) {
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    if (item.name === "__tests__") continue;
    const file = path.join(directory, item.name);
    if (item.isDirectory()) {
      visit(file);
      continue;
    }
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const text = fs.readFileSync(file, "utf8");
    sources.set(relative(file), text);
    const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const imports = new Set();
    function add(specifier) {
      if (!specifier.startsWith(".")) return;
      const base = path.resolve(
        path.dirname(file),
        specifier.replace(/\.js$/u, ".ts"),
      );
      const target = [base, `${base}.ts`, path.join(base, "index.ts")].find(
        (candidate) =>
          fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
      );
      if (
        target &&
        target.startsWith(`${sourceRoot}${path.sep}`) &&
        !target.includes("/__tests__/")
      )
        imports.add(relative(target));
    }
    function walk(node) {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const clause = node.importClause;
        const typeOnly =
          clause &&
          (clause.isTypeOnly ||
            (!clause.name &&
              clause.namedBindings &&
              ts.isNamedImports(clause.namedBindings) &&
              clause.namedBindings.elements.every((item) => item.isTypeOnly)));
        if (!typeOnly) add(node.moduleSpecifier.text);
      } else if (
        ts.isExportDeclaration(node) &&
        !node.isTypeOnly &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        add(node.moduleSpecifier.text);
      else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] &&
        ts.isStringLiteral(node.arguments[0])
      )
        add(node.arguments[0].text);
      ts.forEachChild(node, walk);
    }
    walk(ast);
    moduleGraph.set(relative(file), [...imports].sort());
  }
}
visit(sourceRoot);
const boundaries = {
  independentProducer: "graph-package-primary.ts",
  canonicalSnapshotReader: "workspace-knowledge-graph-snapshot.ts",
  legacyTopologyInference: "workspace-dependency-graph.ts",
  nativeCentralityAdapter: "workspace-graph-centrality.ts",
  nativeTraversalAdapter: "workspace-graph-traversal.ts",
  typescriptCompatibilityQuery: "workspace-knowledge-graph-query.ts",
};
function shortestPath(starts, target) {
  const queue = starts.map((start) => [start]);
  const seen = new Set();
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const route = queue[cursor];
    const file = route.at(-1);
    if (file === target) return route;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const next of moduleGraph.get(file) ?? [])
      if (!seen.has(next)) queue.push([...route, next]);
  }
  return null;
}
const workspaceRoots = {
  intelligence: ["workspace-intelligence-runner.ts"],
  model: ["workspace-model.ts"],
  snapshot: ["workspace-intelligence.ts"],
  diff: ["workspace-intelligence.ts"],
  impact: ["workspace-intelligence.ts"],
  verify: ["workspace-verify.ts"],
  goal: ["goal-lifecycle.ts"],
  graph: [
    "workspace-model.ts",
    "workspace-graph.ts",
    "workspace-knowledge-graph-query.ts",
  ],
  watch: ["workspace-watch.ts"],
  context: ["workspace-context.ts"],
  "agent-sync": ["workspace-agent-sync.ts"],
  "remediation-plan": ["artifact-remediation-plan.ts"],
  repair: ["workspace-repair-engine.ts"],
  explain: ["workspace-explain.ts"],
  why: ["workspace-explain.ts"],
  trace: ["workspace-explain.ts"],
  feedback: ["workspace-feedback.ts"],
  eval: ["workspace-intelligence-evaluation.ts"],
  mcp: ["workspace-mcp-serve.ts"],
  contract: ["utils/workspace-contract.ts"],
  run: ["workspace-run.ts"],
  sync: ["workspace-model.ts", "workspace-agent-sync.ts"],
  import: ["workspace-ingestion.ts"],
  connect: ["workspace-ingestion.ts"],
};
const npmRoots = {
  adopt: ["workspace-ingestion.ts"],
  import: ["workspace-ingestion.ts"],
  agent: ["project-agent-entry.ts", "commands/agent-framework.ts"],
  analyze: ["analyze.ts"],
  readiness: ["readiness.ts"],
  doctor: ["doctor.ts"],
  goal: ["goal-lifecycle.ts"],
  change: ["proof-carrying-change.ts"],
  autopilot: ["autopilot-release.ts"],
  live: ["live-command.ts"],
  project: ["project-intelligence-lens.ts", "project-agent-entry.ts"],
  create: ["create.ts"],
  snapshot: ["workspace-snapshot.ts"],
  bootstrap: ["workspace.ts", "utils/workspace-contract.ts", "create.ts"],
  pipeline: ["pipeline.ts"],
  ai: ["commands/ai.ts"],
  infra: ["commands/infra.ts"],
  product: ["commands/product.ts"],
  config: ["commands/config.ts"],
  cache: ["utils/cache.ts"],
  mirror: ["utils/mirror.ts"],
  setup: ["framework-registry.ts"],
  shell: ["utils/shell-activation-diagnostics.ts"],
};
// Absence of a graph entry root means this surface is dispatch/configuration,
// archive transport or external runtime work. It is not a claim about runtime
// branches reached inside a mapped module.
function classify(command, starts, owner) {
  for (const file of starts)
    if (!sources.has(file))
      throw new Error(`Missing reviewed entry root ${file}`);
  return {
    command,
    owner,
    reviewedEntryRoots: starts,
    classification:
      owner === "python-core" || owner === "project-runtime"
        ? "external-runtime-dispatch-not-the-workspace-graph-producer"
        : starts.length
          ? "graph-or-model-related-entry-module"
          : "control-transport-or-no-direct-graph-entry",
    possibleModulePaths: Object.fromEntries(
      Object.entries(boundaries).map(([name, target]) => [
        name,
        shortestPath(starts, target),
      ]),
    ),
  };
}
const workspaceControl = new Set([
  "list",
  "registry",
  "foundation",
  "policy",
  "share",
  "export",
  "archive",
  "hydrate",
  "init",
]);
const npmControl = new Set(["commands"]);
for (const action of capabilities.workspace.subcommands)
  if (!workspaceRoots[action] && !workspaceControl.has(action))
    throw new Error(`New workspace surface needs review: ${action}`);
for (const name of capabilities.commands.npmOwned)
  if (name !== "workspace" && !npmRoots[name] && !npmControl.has(name))
    throw new Error(`New npm surface needs review: ${name}`);
const workspaceCommands = capabilities.workspace.subcommands.map((action) =>
  classify(`workspace ${action}`, workspaceRoots[action] ?? [], "npm-wrapper"),
);
for (const action of capabilities.workspace.intelligenceSubcommands)
  if (!workspaceRoots[action])
    throw new Error(`Unreviewed intelligence command ${action}`);
const npmCommands = capabilities.commands.npmOwned.map((name) =>
  classify(
    name,
    name === "workspace"
      ? [...new Set(Object.values(workspaceRoots).flat())]
      : (npmRoots[name] ?? []),
    "npm-wrapper",
  ),
);
const registeredCommands = capabilities.runtimeInventory.commands.map(
  (entry) => {
    const [name, action] = entry.path;
    return classify(
      entry.path.join(" "),
      name === "workspace"
        ? (workspaceRoots[action] ?? [])
        : (npmRoots[name] ?? []),
      "npm-wrapper",
    );
  },
);
const directReaders = [...sources]
  .filter(([, text]) =>
    /ARTIFACTS\.knowledgeGraph|workspace-knowledge-graph\.json|WORKSPACE_KNOWLEDGE_GRAPH_REPORT_PATH/u.test(
      text,
    ),
  )
  .map(([file, text]) => ({
    file,
    canonicalSnapshotReader: /readWorkspaceKnowledgeGraphSnapshot/u.test(text),
    explicitSourceBinding: /assertWorkspaceKnowledgeGraphSourceBinding/u.test(
      text,
    ),
    readsOrWritesHistoricalArtifacts:
      /baseline|previousGraph|overlay|archive|snapshot/iu.test(text),
  }));
const sourceHash = createHash("sha256");
for (const [file, text] of [...sources].sort(([a], [b]) => a.localeCompare(b)))
  sourceHash.update(`${file}\0${text}\0`);
const sourceDigest = sourceHash.digest("hex");
if (
  executionEvidence &&
  (executionEvidence.schemaVersion !==
    "workspai.graph.consumer-execution-audit.v1" ||
    executionEvidence.status !== "passed" ||
    executionEvidence.productSourceDigest !== sourceDigest ||
    !Array.isArray(executionEvidence.receipts))
)
  throw new Error(
    "Consumer execution evidence is failed, malformed or stale for this source tree.",
  );
const report = {
  schemaVersion: "workspai.graph.command-consumption-audit.v1",
  asOf: new Date().toISOString().slice(0, 10),
  sourceDigest,
  runtimeEvidence: executionEvidence
    ? {
        sourceBound: true,
        observedConsumers: [
          ...new Set(
            executionEvidence.receipts
              .filter(
                (receipt) => receipt.observed && receipt.events.length > 0,
              )
              .map((receipt) => receipt.consumer),
          ),
        ],
        unobservedRegistrySurfaces:
          executionEvidence.unobservedRegistrySurfaces,
        allConsumerBranchesVerified: false,
      }
    : { sourceBound: false, allConsumerBranchesVerified: false },
  capabilitiesDigest: createHash("sha256")
    .update(fs.readFileSync(capabilitiesPath))
    .digest("hex"),
  method:
    "Reviewed command entry modules plus conservative runtime-import graph, excluding type-only imports. Module reachability does not prove a branch executes or that a command was end-to-end tested.",
  allProcessingMigrated: false,
  knowledgeGraphProductionReplaced: true,
  inspectedBoundaries: boundaries,
  migratedCompute: {
    centrality: "Rust; TS retains index packing and locale ordering",
    dependencyTraversal: "Rust; TS retains adjacency packing",
    shortestPath:
      "Rust resident scoped BFS; TS supplies presentation collation ranks and materializes selected hops",
    queryIndexes:
      "Rust bounded resident alias/adjacency/membership indexes, target resolution and scope predicates; TS binds opaque transport handles",
    search:
      "Rust ranking, scoped selection, incident relation selection, proof allocation and agent projection budgets; TS materializes selected records and slices",
    topologyInference:
      "Rust static/import candidate inference and topology reduction; TS acquires filesystem observations",
    reachability:
      "Rust only; unavailable/failed native rejects; no TS reference BFS in product",
    doctorReachability: "Rust shared traversal",
    snapshotIntegrity:
      "Rust; TS retains semantic admission, freshness probes and materialization",
    mcpSnapshotRead: "Shared reader; no preliminary graph/model JSON read",
  },
  remainingProcessing: {
    compatibilityPresentationCollationAndMaterialization:
      boundaries.typescriptCompatibilityQuery,
    compatibilityRendererAndQualityProjection:
      "graph-package-compatibility-renderer.ts and graph-package-primary.ts",
    workspaceMergeProjection:
      "Rust topology projection + raw-record selection plan; TS still namespaces compatibility records and sorts presentation",
    snapshotAdmissionAndMaterialization: boundaries.canonicalSnapshotReader,
  },
  npmCommands,
  workspaceCommands,
  registeredCommands,
  pythonCommands: capabilities.commands.coreBacked.map((name) =>
    classify(name, [], "python-core"),
  ),
  projectRuntimeCommands: capabilities.commands.projectScoped.map((name) =>
    classify(name, [], "project-runtime"),
  ),
  historicalInventoryComparison: JSON.parse(
    fs.readFileSync(
      path.join(
        root,
        "packages/cli/test-data/graph-shadow/g8-consumer-inventory.v1.json",
      ),
      "utf8",
    ),
  ).consumers.map((entry) => ({
    id: entry.id,
    implementation: entry.implementation,
    historicalAuthority: entry.authority,
    currentScope:
      entry.id === "g8-shadow-bridge"
        ? "development-comparator-not-production"
        : "independent-knowledge-producer-with-legacy-topology-and-compatibility-computation-still-present",
  })),
  directReaders,
};
const output = path.join(
  root,
  "engineering/graph/command-consumption-audit.v1.json",
);
fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
console.log(
  JSON.stringify({
    output: path.relative(root, output),
    npm: npmCommands.length,
    workspace: workspaceCommands.length,
    registered: registeredCommands.length,
    directArtifactModules: directReaders.length,
    allProcessingMigrated: false,
  }),
);
