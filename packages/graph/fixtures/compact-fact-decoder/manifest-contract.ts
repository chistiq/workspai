export const DECODER_FIXTURE_SCHEMA = 'workspai.graph.compact-fact-decoder-fixtures.v1';
export const DECODER_FIXTURE_ENCODER_MODULE =
  'packages/graph/src/application/compact-fact-ir.ts';
export const DECODER_FIXTURE_CANONICAL_REFERENCE =
  'packages/graph/src/application/compose-graph.ts#semanticFactCanonical';

export const DECODER_NEGATIVE_FIXTURE_SCHEMA =
  'workspai.graph.compact-fact-decoder-negative-fixtures.v1';

export interface DecoderFixtureManifest {
  readonly schema: string;
  readonly encoder: {
    readonly module: string;
    readonly canonical: string;
  };
  readonly cases: readonly unknown[];
}

export interface DecoderNegativeFixtureManifest {
  readonly schema: string;
  readonly parentSchema: string;
  readonly cases: readonly {
    readonly id: string;
    readonly file: string;
    readonly error: 'Invalid' | 'Limit' | 'Truncated';
  }[];
}

export function validateDecoderFixtureManifest(value: unknown): DecoderFixtureManifest {
  if (!value || typeof value !== 'object') {
    throw new Error('decoder-fixture-manifest: not an object');
  }
  const manifest = value as DecoderFixtureManifest;
  if (manifest.schema !== DECODER_FIXTURE_SCHEMA) {
    throw new Error(`decoder-fixture-manifest: schema ${manifest.schema}`);
  }
  if (manifest.encoder?.module !== DECODER_FIXTURE_ENCODER_MODULE) {
    throw new Error(`decoder-fixture-manifest: encoder.module ${manifest.encoder?.module}`);
  }
  if (manifest.encoder?.canonical !== DECODER_FIXTURE_CANONICAL_REFERENCE) {
    throw new Error(
      `decoder-fixture-manifest: encoder.canonical ${manifest.encoder?.canonical}`
    );
  }
  if (!Array.isArray(manifest.cases) || manifest.cases.length === 0) {
    throw new Error('decoder-fixture-manifest: missing cases');
  }
  return manifest;
}

export function validateDecoderNegativeFixtureManifest(
  value: unknown
): DecoderNegativeFixtureManifest {
  if (!value || typeof value !== 'object') {
    throw new Error('decoder-negative-manifest: not an object');
  }
  const manifest = value as DecoderNegativeFixtureManifest;
  if (manifest.schema !== DECODER_NEGATIVE_FIXTURE_SCHEMA) {
    throw new Error(`decoder-negative-manifest: schema ${manifest.schema}`);
  }
  if (manifest.parentSchema !== DECODER_FIXTURE_SCHEMA) {
    throw new Error(`decoder-negative-manifest: parentSchema ${manifest.parentSchema}`);
  }
  if (!Array.isArray(manifest.cases) || manifest.cases.length === 0) {
    throw new Error('decoder-negative-manifest: missing cases');
  }
  return manifest;
}
