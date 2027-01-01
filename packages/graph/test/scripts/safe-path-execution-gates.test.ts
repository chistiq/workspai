import { describe, expect, it } from 'vitest';
import {
  safePathShouldAssertRepositoryRoutes,
  safePathShouldAssertSourceEdges,
} from '../../scripts/safe-path-execution-gates.js';

describe('safe-path unit execution gates', () => {
  it('uses SP1 telemetry rather than compact-edge telemetry for source-pipeline arms', () => {
    expect(safePathShouldAssertSourceEdges('source-pipeline', false)).toBe(false);
    expect(safePathShouldAssertSourceEdges('source-pipeline', true)).toBe(false);
    expect(safePathShouldAssertSourceEdges('source-edges', false)).toBe(false);
    expect(safePathShouldAssertSourceEdges('source-edges', true)).toBe(true);
  });

  it('keeps route execution fail-closed when measured or eligible inputs exist', () => {
    expect(safePathShouldAssertRepositoryRoutes('repository-routes', 0)).toBe(true);
    expect(safePathShouldAssertRepositoryRoutes('source-pipeline', 0)).toBe(false);
    expect(safePathShouldAssertRepositoryRoutes('source-pipeline', 1)).toBe(true);
  });
});
