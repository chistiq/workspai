/** Deterministic sampled CPU attribution; never infer wall time from CPU samples. */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error("Expected PROFILE OUTPUT_JSON.");
const bytes = await readFile(input);
const profile = JSON.parse(bytes);
const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
const parents = new Map();
for (const node of nodes.values()) {
  for (const child of node.children ?? []) {
    if (parents.has(child)) throw new Error("Profile is not a call tree.");
    parents.set(child, node.id);
  }
}
const totals = new Map();
const row = (id) => {
  const frame = nodes.get(id)?.callFrame;
  if (!frame) throw new Error(`Missing sampled frame ${id}.`);
  const key = JSON.stringify(frame);
  if (!totals.has(key))
    totals.set(key, { ...frame, selfMicros: 0, inclusiveMicros: 0 });
  return totals.get(key);
};
let totalMicros = 0;
let excludedNegativeIntervals = 0;
let excludedNegativeMicros = 0;
if (profile.samples.length !== profile.timeDeltas.length)
  throw new Error("Unpaired samples.");
for (let index = 0; index < profile.samples.length; index++) {
  const id = profile.samples[index];
  const micros = profile.timeDeltas[index];
  if (!Number.isFinite(micros)) throw new Error("Invalid sampled duration.");
  if (micros < 0) {
    excludedNegativeIntervals++;
    excludedNegativeMicros += micros;
    continue;
  }
  totalMicros += micros;
  row(id).selfMicros += micros;
  const seen = new Set();
  // Aggregated recursive frames receive each sample once, even if an id's
  // ancestors share the same source frame.
  for (
    let current = id;
    current !== undefined;
    current = parents.get(current)
  ) {
    const frame = row(current);
    if (!seen.has(frame)) frame.inclusiveMicros += micros;
    seen.add(frame);
  }
}
const rows = [...totals.values()];
const report = {
  schemaVersion: "workspai.graph.node-cpu-profile-analysis.v1",
  sourceProfileSha256: createHash("sha256").update(bytes).digest("hex"),
  sampleCount: profile.samples.length,
  totalSampledMicros: totalMicros,
  excludedNegativeIntervals,
  excludedNegativeMicros,
  limitation:
    "Positive sampled intervals of one Node process; negative timestamp intervals are counted and excluded. Excludes native child CPU and is not wall-clock phase timing.",
  topSelf: rows.toSorted((a, b) => b.selfMicros - a.selfMicros).slice(0, 50),
  topProductInclusive: rows
    .filter((row) => /\/packages\/(?:cli|graph)\/(?:src|dist)\//u.test(row.url))
    .toSorted((a, b) => b.inclusiveMicros - a.inclusiveMicros)
    .slice(0, 50),
};
await writeFile(output, JSON.stringify(report, null, 2) + "\n");
console.log(
  JSON.stringify({
    sampleCount: report.sampleCount,
    totalSampledMicros: totalMicros,
    topSelf: report.topSelf.slice(0, 8),
    topProductInclusive: report.topProductInclusive.slice(0, 8),
  }),
);
