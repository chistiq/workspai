import { describe, expect, it } from 'vitest';

const binding = {
  sourceCommit: 'a'.repeat(40),
  testedCommit: 'b'.repeat(40),
  runId: '37',
  sourceTreeDigest: 'c'.repeat(64),
  cliVersion: '1.0.0',
};
function fixture() {
  return ['Linux', 'macOS', 'Windows'].map((system, i) => ({
    ...binding,
    system,
    schemaVersion: 'workspai.packed-graph.v1',
    packageSha256: String(i).repeat(64),
    nativeSha256: String(i + 3).repeat(64),
    wasmSha256: 'a'.repeat(64),
    arch: 'x64',
    producer: 'independent-rust-graph',
    rendererVersion: 'workspai.graph-package-compat-renderer.v5',
    symbolCount: 2,
  }));
}
const source = new URL('../../scripts/graph-packed-evidence.mjs', import.meta.url);
const { verifyPackedGraphMatrix } = await import(source.href);

describe('packed CLI Graph evidence matrix', () => {
  it('accepts different platform builds of the same source and records only verified fields', () => {
    const reports = fixture()
      .reverse()
      .map((report) => ({ ...report, extra: 'ignored' }));
    const result = verifyPackedGraphMatrix(reports, binding);
    expect(result.platforms).toEqual(
      fixture().map(
        ({
          system,
          arch,
          packageSha256,
          nativeSha256,
          wasmSha256,
          rendererVersion,
          symbolCount,
        }) => ({
          system,
          arch,
          packageSha256,
          nativeSha256,
          wasmSha256,
          rendererVersion,
          symbolCount,
        })
      )
    );
  });
  it('requires all three operating systems and distinct native executables', () => {
    const reports = fixture();
    expect(() => verifyPackedGraphMatrix(reports.slice(1), binding)).toThrow();
    expect(() => verifyPackedGraphMatrix([reports[0], reports[0], reports[2]], binding)).toThrow();
    reports[1].nativeSha256 = reports[0].nativeSha256;
    expect(() => verifyPackedGraphMatrix(reports, binding)).toThrow();
  });
  it.each([
    { runId: '99' },
    { testedCommit: 'd'.repeat(40) },
    { sourceCommit: 'e'.repeat(40) },
    { sourceTreeDigest: 'd'.repeat(64) },
    { cliVersion: '0.0.0' },
    { nativeSha256: '' },
    { packageSha256: 'invalid' },
    { producer: 'other' },
    { rendererVersion: 'workspai.graph-package-compat-renderer.v3' },
    { symbolCount: 0 },
    { symbolCount: 3 },
  ])('rejects mismatched evidence %o', (changes) => {
    const reports = fixture();
    Object.assign(reports[1], changes);
    expect(() => verifyPackedGraphMatrix(reports, binding)).toThrow();
  });
});
