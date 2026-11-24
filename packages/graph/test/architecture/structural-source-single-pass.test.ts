import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const structuralSourcePath = path.join(
  repositoryRoot,
  'crates/graph-engine/src/structural_source.rs'
);

const matrixLexPath = path.join(repositoryRoot, 'crates/graph-engine/src/matrix_lex.rs');

describe('structural source single-pass architecture', () => {
  it('does not call legacy matrix mask/extract entrypoints from structural_source.rs', () => {
    const source = fs.readFileSync(structuralSourcePath, 'utf8');
    const production = source.split('#[cfg(test)]')[0] ?? source;
    expect(production).not.toContain('matrix_structural_code_view');
    expect(production).not.toContain('extract_declarations');
    expect(production).not.toContain('mask_for_structural_pass');
    expect(production).not.toContain('build_masked_view_chars');
    expect(production).not.toContain('drive_matrix_lex_scan');
    expect(production).not.toContain('code_view');
    expect(production).not.toContain('set_code_view_char');
    expect(production).not.toContain('match_indices');
    expect(production).not.toContain('scan_exports_in_range');
    expect(production).not.toContain('utf16_index_at_byte');
    expect(production).not.toContain('prefix_at(');
  });

  it('does not use backward prefix scans in matrix_lex.rs production path', () => {
    const source = fs.readFileSync(matrixLexPath, 'utf8');
    const production = source.split('#[cfg(test)]')[0] ?? source;
    expect(production).not.toContain('can_begin_js_regex');
    expect(production).not.toContain('prefix_at(');
    expect(production).not.toContain('utf16_index_at_byte');
  });
});
