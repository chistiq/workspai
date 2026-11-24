/** Sequential public-consumer reference qualification with external tree RSS. */
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  sampleProcessTreeRss,
  PROCESS_TREE_RSS_SAMPLER,
} from "../../packages/graph/scripts/process-tree-rss.mjs";
import { attachMeasurementEnd } from "../../packages/graph/scripts/rss-measurement-window.mjs";

const [outputArgument, ...references] = process.argv.slice(2);
if (!outputArgument || references.length === 0)
  throw new Error("Expected OUTPUT_DIRECTORY REFERENCE_ROOT [...].");
const repository = fileURLToPath(new URL("../..", import.meta.url));
const output = path.resolve(outputArgument);
await mkdir(output, { recursive: true });
const rows = [];
const cpuProfile = process.env.WORKSPAI_GRAPH_REFERENCE_CPU_PROFILE === "1";
for (const reference of references) {
  const name = path.basename(reference);
  const reportPath = path.join(output, `${name}.json`);
  const log = createWriteStream(path.join(output, `${name}.log`));
  const started = performance.now();
  const child = spawn(
    process.execPath,
    [
      ...(cpuProfile ? ["--cpu-prof", `--cpu-prof-dir=${output}`] : []),
      "--import",
      "tsx",
      "packages/cli/scripts/graph-native-consumer-reference.ts",
      path.resolve(reference),
      reportPath,
    ],
    {
      cwd: repository,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  const coverage = {};
  let peakBytes = 0;
  const sample = () => {
    const result = sampleProcessTreeRss(child.pid);
    coverage[result.coverage] = (coverage[result.coverage] ?? 0) + 1;
    if (typeof result.bytes === "number")
      peakBytes = Math.max(peakBytes, result.bytes);
  };
  sample();
  const timer = setInterval(sample, 20);
  const finish = () => {
    clearInterval(timer);
    sample();
  };
  const acknowledgedEnd = attachMeasurementEnd(
    child,
    "reference-consumer",
    finish,
  );
  let error;
  child.on("error", (cause) => {
    error = cause.message;
  });
  const exitCode = await new Promise((resolve) => child.once("close", resolve));
  clearInterval(timer);
  await new Promise((resolve) => log.end(resolve));
  let report;
  try {
    report = JSON.parse(await readFile(reportPath, "utf8"));
  } catch (cause) {
    error ??= cause.message;
  }
  const measurement = {
    cpuProfile,
    wallMs: performance.now() - started,
    sampler: PROCESS_TREE_RSS_SAMPLER,
    intervalMs: 20,
    sampledTreePeakBytes: peakBytes,
    coverage,
    acknowledgedEnd: acknowledgedEnd(),
    comparable:
      acknowledgedEnd() &&
      (coverage.complete ?? 0) > 0 &&
      (coverage.partial ?? 0) === 0 &&
      (coverage.error ?? 0) === 0,
    limitation:
      "Sampled process-tree RSS; not an exact allocator high-water mark. Runs are sequential; OS file cache is uncontrolled.",
  };
  if (report) {
    report.measurement = measurement;
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  const row = {
    name,
    pass: exitCode === 0 && report?.pass === true,
    exitCode,
    error: error ?? report?.error,
    measurement,
    buildWallMs: report?.buildWallMs,
    resident: report?.resident,
    quality: report?.quality,
    persistedRoundtrip: report?.persistedRoundtrip,
  };
  rows.push(row);
  console.log(JSON.stringify(row));
}
const summary = {
  schemaVersion: "workspai.graph.native-consumer-reference-matrix.v1",
  pass: rows.every((row) => row.pass),
  performanceSuperiorityClaimed: false,
  rows,
};
await writeFile(
  path.join(output, "summary.json"),
  `${JSON.stringify(summary, null, 2)}\n`,
);
if (!summary.pass) process.exitCode = 1;
