import { matchAllInMatrixCodeView } from './matrix-source-mask.js';

export function parseExportNameMap(source: string, codeView: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const match of matchAllInMatrixCodeView(
    source,
    codeView,
    /^[^\S\r\n]*export\s+\{([^}]+)\}/gmu
  )) {
    for (const part of (match[1] ?? '').split(',')) {
      const item = part.trim();
      if (!item || item.startsWith('type ')) continue;
      const aliased = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/u.exec(item);
      if (aliased?.[1] && aliased[2]) {
        names.set(aliased[2], aliased[1]);
        continue;
      }
      const name = /^([A-Za-z_$][\w$]*)$/u.exec(item)?.[1];
      if (name) names.set(name, name);
    }
  }
  return names;
}
