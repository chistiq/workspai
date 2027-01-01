/** Frozen TypeScript semantic oracle; product code must not import this module. */
interface ProtoService {
  readonly name: string;
  readonly methods: readonly string[];
}
export interface ProtoDocument {
  readonly packageName?: string;
  readonly imports: readonly string[];
  readonly schemas: readonly string[];
  readonly services: readonly ProtoService[];
}
function stripComments(source: string): string {
  let result = '';
  let state: 'code' | 'line-comment' | 'block-comment' | 'string' = 'code';
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index] ?? '';
    const next = source[index + 1] ?? '';
    if (state === 'line-comment') {
      if (character === '\n' || character === '\r') {
        state = 'code';
        result += character;
      }
      continue;
    }
    if (state === 'block-comment') {
      if (character === '*' && next === '/') {
        state = 'code';
        index += 1;
      } else if (character === '\n' || character === '\r') result += character;
      continue;
    }
    if (state === 'string') {
      result += character;
      if (character === '\\' && next) {
        result += next;
        index += 1;
      } else if (character === '"') state = 'code';
      continue;
    }
    if (character === '"') {
      state = 'string';
      result += character;
    } else if (character === '/' && next === '/') {
      state = 'line-comment';
      index += 1;
    } else if (character === '/' && next === '*') {
      state = 'block-comment';
      index += 1;
    } else result += character;
  }
  if (state === 'block-comment' || state === 'string')
    throw new Error('unterminated comment or string');
  return result;
}
export function parseProtobufDocument(source: string): ProtoDocument {
  const syntax = stripComments(source);
  let balance = 0;
  for (const character of syntax.replace(/"(?:\\.|[^"\\])*"/gu, '')) {
    if (character === '{') balance += 1;
    if (character === '}') balance -= 1;
    if (balance < 0) throw new Error('not balanced');
  }
  if (balance !== 0) throw new Error('not balanced');
  const packageName = /^\s*package\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*;/mu.exec(syntax)?.[1];
  const imports = [...syntax.matchAll(/^\s*import\s+(?:(?:public|weak)\s+)?"([^"\r\n]+)"\s*;/gmu)]
    .map((match) => match[1])
    .filter((value): value is string => Boolean(value));
  const schemas = [...syntax.matchAll(/^\s*(?:message|enum)\s+([A-Za-z_]\w*)\s*\{/gmu)]
    .map((match) => match[1])
    .filter((value): value is string => Boolean(value));
  const services: ProtoService[] = [];
  for (const match of syntax.matchAll(/\bservice\s+([A-Za-z_]\w*)\s*\{/gu)) {
    const name = match[1];
    if (!name || match.index === undefined) continue;
    const bodyStart = match.index + match[0].length;
    let depth = 1;
    let cursor = bodyStart;
    for (; cursor < syntax.length && depth > 0; cursor += 1) {
      if (syntax[cursor] === '{') depth += 1;
      else if (syntax[cursor] === '}') depth -= 1;
    }
    if (depth !== 0) throw new Error('not balanced');
    const methods = [
      ...syntax.slice(bodyStart, cursor - 1).matchAll(/\brpc\s+([A-Za-z_]\w*)\s*\(/gu),
    ]
      .map((row) => row[1])
      .filter((value): value is string => Boolean(value));
    services.push({ name, methods: [...new Set(methods)].sort() });
  }
  return {
    ...(packageName ? { packageName } : {}),
    imports: [...new Set(imports)].sort(),
    schemas: [...new Set(schemas)].sort(),
    services: services.sort((left, right) => left.name.localeCompare(right.name)),
  };
}
