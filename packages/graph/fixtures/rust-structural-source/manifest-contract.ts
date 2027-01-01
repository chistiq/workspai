export const STRUCTURAL_SOURCE_FIXTURE_SCHEMA = 'workspai.graph.rust-structural-source-fixtures.ssa2';
export const STRUCTURAL_SOURCE_ORACLE_REFERENCE =
  'packages/graph/src/providers/rust-structural-source-oracle.ts#buildStructuralSourceOracle';

export type StructuralSourceFixtureCase = Readonly<{
  readonly id: string;
  readonly language: string | null;
  readonly source: string;
  readonly contentDigest: string;
  readonly expected: Readonly<{
    readonly truncated: boolean;
    readonly declarations: readonly Readonly<{
      readonly name: string;
      readonly detail: string;
      readonly line: number;
    }>[];
    readonly exportPairs: readonly (readonly [string, string])[];
    readonly callSites: readonly Readonly<{
      readonly name: string;
      readonly index: number;
      readonly line: number;
    }>[];
  }>;
}>;

export interface StructuralSourceFixtureManifest {
  readonly schema: string;
  readonly oracle: { readonly module: string };
  readonly cases: readonly StructuralSourceFixtureCase[];
}

export function validateStructuralSourceFixtureManifest(
  value: unknown
): StructuralSourceFixtureManifest {
  if (!value || typeof value !== 'object') {
    throw new Error('structural-source-fixture-manifest: not an object');
  }
  const manifest = value as StructuralSourceFixtureManifest;
  if (manifest.schema !== STRUCTURAL_SOURCE_FIXTURE_SCHEMA) {
    throw new Error(`structural-source-fixture-manifest: schema ${manifest.schema}`);
  }
  if (manifest.oracle?.module !== STRUCTURAL_SOURCE_ORACLE_REFERENCE) {
    throw new Error(
      `structural-source-fixture-manifest: oracle.module ${manifest.oracle?.module}`
    );
  }
  if (!Array.isArray(manifest.cases) || manifest.cases.length === 0) {
    throw new Error('structural-source-fixture-manifest: missing cases');
  }
  for (const item of manifest.cases) {
    if (!item.id || typeof item.source !== 'string' || !item.contentDigest || !item.expected) {
      throw new Error(`structural-source-fixture-manifest: invalid case ${item?.id ?? '?'}`);
    }
  }
  return manifest;
}
