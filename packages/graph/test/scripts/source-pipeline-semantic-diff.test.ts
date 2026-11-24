import { describe, expect, it } from 'vitest';
import {
  addedCallsTargetDeclaredSymbols,
  compareLegacyQualityPreservation,
  semanticMultiplicityDiff,
} from '../../scripts/source-pipeline-semantic-diff.js';

describe('source pipeline semantic multiset diff', () => {
  it('counts duplicate fact rows instead of collapsing them to a set', () => {
    const result = semanticMultiplicityDiff(
      ['decl:a', 'call:x', 'call:x', 'call:y'],
      ['decl:a', 'call:x', 'call:x', 'call:x', 'call:z']
    );

    expect([...result.onlyLeft]).toEqual([['call:y', 1]]);
    expect([...result.onlyRight]).toEqual([
      ['call:x', 1],
      ['call:z', 1],
    ]);
  });

  it('returns empty deltas for equal multisets regardless of row order', () => {
    const result = semanticMultiplicityDiff(['a', 'b', 'b'], ['b', 'a', 'b']);

    expect([...result.onlyLeft]).toEqual([]);
    expect([...result.onlyRight]).toEqual([]);
  });

  it('recognizes only additive calls that target a declared in-repository symbol', () => {
    const declarations = new Set(['symbol:internal']);
    expect(
      addedCallsTargetDeclaredSymbols(
        [{ factType: 'source.call', objectId: 'symbol:internal' }],
        declarations
      )
    ).toBe(true);
    expect(
      addedCallsTargetDeclaredSymbols(
        [{ factType: 'source.call', objectId: 'symbol:external' }],
        declarations
      )
    ).toBe(false);
    expect(
      addedCallsTargetDeclaredSymbols(
        [{ factType: 'source.import', objectId: 'symbol:internal' }],
        declarations
      )
    ).toBe(false);
    expect(addedCallsTargetDeclaredSymbols([], declarations)).toBe(false);
  });

  it('recognizes added coverage and supported proofs without hiding legacy changes', () => {
    const legacy = {
      graph: {
        integrity: 'attention',
        determinism: 'pass',
        coverage: [{ dimension: 'source-declarations', ratio: 1, status: 'pass' }],
        proofStates: { supported: 10, disputed: 0, unresolved: 0 },
        unknownZones: [],
      },
    };
    const compatible = compareLegacyQualityPreservation(legacy, {
      graph: {
        integrity: 'attention',
        determinism: 'pass',
        coverage: [
          { dimension: 'source-declarations', ratio: 1, status: 'pass' },
          { dimension: 'source-native-scan-truncated', status: 'pass' },
        ],
        proofStates: { supported: 12, disputed: 0, unresolved: 0 },
        unknownZones: [],
      },
    });
    expect(compatible).toEqual({
      preserved: true,
      addedCoverageDimensions: ['source-native-scan-truncated'],
      supportedProofDelta: 2,
    });

    const changed = compareLegacyQualityPreservation(legacy, {
      graph: {
        integrity: 'attention',
        determinism: 'pass',
        coverage: [{ dimension: 'source-declarations', ratio: 0.9, status: 'attention' }],
        proofStates: { supported: 12, disputed: 0, unresolved: 0 },
        unknownZones: [],
      },
    });
    expect(changed.preserved).toBe(false);
  });

  it('rejects quality regressions hidden by additive coverage dimensions', () => {
    const result = compareLegacyQualityPreservation(
      {
        graph: {
          integrity: 'pass',
          coverage: [{ dimension: 'source-declarations', ratio: 1, status: 'pass' }],
          proofStates: { supported: 10, disputed: 0, unresolved: 0 },
          unknownZones: [],
        },
      },
      {
        graph: {
          integrity: 'pass',
          coverage: [
            { dimension: 'source-declarations', ratio: 1, status: 'pass' },
            { dimension: 'source-call-binding', status: 'pass' },
          ],
          proofStates: { supported: 10, disputed: 0, unresolved: 1 },
          unknownZones: [],
        },
      }
    );

    expect(result.preserved).toBe(false);
    expect(result.addedCoverageDimensions).toEqual(['source-call-binding']);
  });
});
