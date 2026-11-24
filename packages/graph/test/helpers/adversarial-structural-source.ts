import { createHash } from 'node:crypto';

/** Fixed digest so mask cache is stable across test runs. */
export const ADVERSARIAL_STRUCTURAL_SOURCE_DIGEST = createHash('sha256')
  .update('workspai-adversarial-structural-source-v1')
  .digest('hex');

/**
 * Stresses UTF-16 cursor plumbing: long astral prefix, CRLF, export/code boundaries,
 * template interpolation in masked spans, and thousands of calls including a terminal tail().
 */
export function buildAdversarialStructuralSource(callCount = 3500): string {
  const emoji = '🎉'.repeat(400);
  const calls = Array.from({ length: callCount }, (_, index) => `c${index}()`).join(';');
  return `${emoji}\r\nexport { z };\r\nfunction wrap() {\r\n  const _ = \`\${42}\`;\r\n  ${calls}; tail();\r\n}\r\n`;
}
