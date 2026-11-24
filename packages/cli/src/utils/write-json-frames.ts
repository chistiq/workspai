import { open } from 'node:fs/promises';

const TEXT_FRAME_UNITS = 32 * 1024;
const WRITE_FRAME_UNITS = 128 * 1024;

/** JSON transport only: never construct a string for an entire artifact or record array. */
export async function writeJsonFrames(filePath: string, payload: unknown): Promise<void> {
  const ancestors = new Set<object>();
  function* text(value: string): Generator<string> {
    yield '"';
    for (let at = 0; at < value.length; at += TEXT_FRAME_UNITS) {
      // Escaping the two halves of a split surrogate pair separately preserves
      // the same JSON value. Rust canonical hashing rejoins that pair.
      yield JSON.stringify(value.slice(at, at + TEXT_FRAME_UNITS)).slice(1, -1);
    }
    yield '"';
  }
  function prepare(value: unknown, key: string): unknown {
    if ((typeof value === 'object' && value !== null) || typeof value === 'bigint') {
      const toJSON = (value as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === 'function') value = toJSON.call(value, key);
    }
    if (value instanceof Number || value instanceof String || value instanceof Boolean) {
      value = value.valueOf();
    }
    if (value instanceof BigInt) value = BigInt.prototype.valueOf.call(value);
    return value;
  }
  const omitted = (value: unknown) =>
    value === undefined || typeof value === 'function' || typeof value === 'symbol';
  function* encode(value: unknown, depth: number): Generator<string> {
    if (typeof value === 'string') {
      yield* text(value);
    } else if (typeof value !== 'object' || value === null) {
      const encoded = JSON.stringify(value);
      if (encoded === undefined) throw new TypeError('Artifact is not a JSON value');
      yield encoded;
    } else {
      if (ancestors.has(value)) throw new TypeError('Converting circular structure to JSON');
      ancestors.add(value);
      try {
        const array = Array.isArray(value);
        const indent = '  '.repeat(depth + 1);
        yield array ? '[' : '{';
        let count = 0;
        // Capture array length and object keys once, as JSON.stringify does.
        const keys = array ? [] : Object.keys(value);
        const length = array ? value.length : keys.length;
        for (let index = 0; index < length; index++) {
          const key = array ? String(index) : keys[index];
          let entry = prepare((value as Record<string, unknown>)[key], key);
          if (omitted(entry)) {
            if (!array) continue;
            entry = null;
          }
          yield count++ ? ',\n' : '\n';
          yield indent;
          if (!array) {
            yield* text(key);
            yield ': ';
          }
          yield* encode(entry, depth + 1);
        }
        if (count) yield '\n' + '  '.repeat(depth);
        yield array ? ']' : '}';
      } finally {
        ancestors.delete(value);
      }
    }
  }
  const root = prepare(payload, '');
  if (omitted(root)) throw new TypeError('Artifact is not a JSON value');
  const file = await open(filePath, 'w');
  try {
    let fragments: string[] = [];
    let units = 0;
    for (const fragment of encode(root, 0)) {
      fragments.push(fragment);
      units += fragment.length;
      if (units >= WRITE_FRAME_UNITS) {
        await file.writeFile(fragments.join(''), 'utf8');
        fragments = [];
        units = 0;
      }
    }
    fragments.push('\n');
    await file.writeFile(fragments.join(''), 'utf8');
  } finally {
    await file.close();
  }
}
