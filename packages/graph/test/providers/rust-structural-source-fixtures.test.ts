import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  STRUCTURAL_SOURCE_FIXTURE_SCHEMA,
  STRUCTURAL_SOURCE_ORACLE_REFERENCE,
  validateStructuralSourceFixtureManifest,
} from '../../fixtures/rust-structural-source/manifest-contract.js';
import {
  buildStructuralSourceOracle,
  sameStructuralSourceOracle,
} from '../../src/providers/rust-structural-source-oracle.js';
import { RUST_STRUCTURAL_SOURCE_ORACLE_CASES } from './fixtures/rust-structural-source-oracle-cases.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixtureRoot = path.join(packageRoot, 'fixtures/rust-structural-source');
const manifestPath = path.join(fixtureRoot, 'manifest.ssa2.json');

function contentDigest(source: string): string {
  return createHash('sha256').update(source, 'utf8').digest('hex');
}

function buildManifestCase(
  caseId: string,
  language: (typeof RUST_STRUCTURAL_SOURCE_ORACLE_CASES)[number]['language'],
  source: string
) {
  const digest = contentDigest(source);
  const oracle = buildStructuralSourceOracle(source, language, digest);
  return {
    id: caseId,
    language,
    source,
    contentDigest: digest,
    expected: {
      truncated: oracle.truncated,
      declarations: oracle.declarations.map((item) => ({ ...item })),
      exportPairs: oracle.exportPairs.map((pair) => [pair[0], pair[1]] as const),
      callSites: oracle.callSites.map((item) => ({ ...item })),
    },
  };
}

function writeFixtures(): void {
  mkdirSync(fixtureRoot, { recursive: true });
  const cases = RUST_STRUCTURAL_SOURCE_ORACLE_CASES.map((item) =>
    buildManifestCase(item.id, item.language, item.source)
  );
  const manifest = {
    schema: STRUCTURAL_SOURCE_FIXTURE_SCHEMA,
    oracle: { module: STRUCTURAL_SOURCE_ORACLE_REFERENCE },
    cases,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

describe('rust structural source SSA2 oracle fixtures', () => {
  it('manifest contract is valid', () => {
    validateStructuralSourceFixtureManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
  });

  it('frozen manifest matches live TypeScript oracle', () => {
    const manifest = validateStructuralSourceFixtureManifest(
      JSON.parse(readFileSync(manifestPath, 'utf8'))
    );
    for (const item of RUST_STRUCTURAL_SOURCE_ORACLE_CASES) {
      const recorded = manifest.cases.find((entry) => entry.id === item.id);
      expect(recorded, item.id).toBeDefined();
      const live = buildStructuralSourceOracle(item.source, item.language, recorded!.contentDigest);
      const frozen = buildStructuralSourceOracle(
        recorded!.source,
        recorded!.language as typeof item.language,
        recorded!.contentDigest
      );
      expect(sameStructuralSourceOracle(live, frozen), item.id).toBe(true);
      expect(recorded!.expected.declarations).toEqual(live.declarations);
      expect(recorded!.expected.exportPairs).toEqual(live.exportPairs);
      expect(recorded!.expected.callSites).toEqual(live.callSites);
    }
  });

  it('write structural source fixtures', () => {
    if (process.env.WRITE_RUST_STRUCTURAL_SOURCE_FIXTURES !== '1') {
      return;
    }
    writeFixtures();
    expect(readFileSync(manifestPath, 'utf8').length).toBeGreaterThan(0);
  });
});
