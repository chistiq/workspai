/** Count semantic fact rows as a multiset, preserving duplicate relationships. */
export function semanticMultiplicityDiff(
  left: readonly string[],
  right: readonly string[]
): {
  readonly onlyLeft: ReadonlyMap<string, number>;
  readonly onlyRight: ReadonlyMap<string, number>;
} {
  const leftCounts = countKeys(left);
  const rightCounts = countKeys(right);
  return {
    onlyLeft: positiveCountDifference(leftCounts, rightCounts),
    onlyRight: positiveCountDifference(rightCounts, leftCounts),
  };
}

/** A strict diagnostic for additive call edges; it never treats lost facts as parity. */
export function addedCallsTargetDeclaredSymbols(
  additions: readonly { readonly factType: string; readonly objectId: string }[],
  declaredSymbolIds: ReadonlySet<string>
): boolean {
  return (
    additions.length > 0 &&
    additions.every(
      (fact) => fact.factType === 'source.call' && declaredSymbolIds.has(fact.objectId)
    )
  );
}

/**
 * Compare the legacy quality contract while allowing SP1 to add coverage
 * dimensions and supported proof rows. This is diagnostic only; it does not
 * redefine exact parity or an admission gate.
 */
export function compareLegacyQualityPreservation(
  legacy: unknown,
  candidate: unknown
): {
  readonly preserved: boolean;
  readonly addedCoverageDimensions: readonly string[];
  readonly supportedProofDelta: number | null;
} {
  const legacyRecord = asRecord(legacy);
  const candidateRecord = asRecord(candidate);
  const legacyGraph = asRecord(legacyRecord?.graph);
  const candidateGraph = asRecord(candidateRecord?.graph);
  if (!legacyRecord || !candidateRecord || !legacyGraph || !candidateGraph) {
    return { preserved: false, addedCoverageDimensions: [], supportedProofDelta: null };
  }

  const legacyCoverage = coverageByDimension(legacyGraph.coverage);
  const candidateCoverage = coverageByDimension(candidateGraph.coverage);
  const legacyProof = asRecord(legacyGraph.proofStates);
  const candidateProof = asRecord(candidateGraph.proofStates);
  if (!legacyCoverage || !candidateCoverage || !legacyProof || !candidateProof) {
    return { preserved: false, addedCoverageDimensions: [], supportedProofDelta: null };
  }

  const addedCoverageDimensions = [...candidateCoverage.keys()]
    .filter((dimension) => !legacyCoverage.has(dimension))
    .sort();
  const legacySupported = legacyProof.supported;
  const candidateSupported = candidateProof.supported;
  const supportedProofDelta =
    typeof legacySupported === 'number' &&
    Number.isFinite(legacySupported) &&
    typeof candidateSupported === 'number' &&
    Number.isFinite(candidateSupported)
      ? candidateSupported - legacySupported
      : null;

  const legacyOuter = omitKey(legacyRecord, 'graph');
  const candidateOuter = omitKey(candidateRecord, 'graph');
  const legacyGraphCore = omitKeys(legacyGraph, ['coverage', 'proofStates']);
  const candidateGraphCore = omitKeys(candidateGraph, ['coverage', 'proofStates']);
  const legacyCoveragePreserved = [...legacyCoverage].every(
    ([dimension, row]) => stableJson(row) === stableJson(candidateCoverage.get(dimension))
  );
  const proofKeys = Object.keys(legacyProof).sort();
  const candidateProofKeys = Object.keys(candidateProof).sort();
  const proofPreserved =
    stableJson(proofKeys) === stableJson(candidateProofKeys) &&
    proofKeys
      .filter((key) => key !== 'supported')
      .every((key) => stableJson(legacyProof[key]) === stableJson(candidateProof[key])) &&
    supportedProofDelta !== null &&
    supportedProofDelta >= 0;

  return {
    preserved:
      stableJson(legacyOuter) === stableJson(candidateOuter) &&
      stableJson(legacyGraphCore) === stableJson(candidateGraphCore) &&
      legacyCoveragePreserved &&
      proofPreserved,
    addedCoverageDimensions,
    supportedProofDelta,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function coverageByDimension(value: unknown): Map<string, unknown> | undefined {
  if (!Array.isArray(value)) return undefined;
  const result = new Map<string, unknown>();
  for (const row of value) {
    const record = asRecord(row);
    if (typeof record?.dimension !== 'string' || result.has(record.dimension)) return undefined;
    result.set(record.dimension, row);
  }
  return result;
}

function omitKey(record: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
}

function omitKeys(
  record: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> {
  const omitted = new Set(keys);
  return Object.fromEntries(Object.entries(record).filter(([name]) => !omitted.has(name)));
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = asRecord(value);
  if (record) {
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

function countKeys(keys: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

function positiveCountDifference(
  left: ReadonlyMap<string, number>,
  right: ReadonlyMap<string, number>
): Map<string, number> {
  const difference = new Map<string, number>();
  for (const [key, count] of left) {
    const delta = count - (right.get(key) ?? 0);
    if (delta > 0) difference.set(key, delta);
  }
  return difference;
}
