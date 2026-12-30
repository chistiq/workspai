import { open } from 'node:fs/promises';

const TEXT_FRAME_UNITS = 32 * 1024;
const WRITE_FRAME_UNITS = 128 * 1024;

export class ArtifactByteLimitError extends RangeError {
  constructor(maxBytes: number) {
    super(`Artifact exceeds the reader limit of ${maxBytes} UTF-8 bytes.`);
  }
}

/** JSON transport only: never construct a string for an entire artifact or record array. */
export async function writeJsonFrames(
  filePath: string,
  payload: unknown,
  options: { compact?: boolean; maxBytes?: number } = {}
): Promise<void> {
  const { compact = false, maxBytes } = options;
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1))
    throw new RangeError('Artifact byte limit must be a positive safe integer.');
  const ancestors = new Set<object>();
  function* text(value: string): Generator<string> {
    if (value.length <= TEXT_FRAME_UNITS) {
      yield JSON.stringify(value);
      return;
    }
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
        const indent = compact ? '' : '\n' + '  '.repeat(depth + 1);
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
          if (count++) yield ',';
          if (!compact) yield indent;
          if (!array) {
            yield* text(key);
            yield compact ? ':' : ': ';
          }
          yield* encode(entry, depth + 1);
        }
        if (count && !compact) yield '\n' + '  '.repeat(depth);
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
    let bytes = 0;
    const write = async (frame: string) => {
      if (maxBytes !== undefined) {
        bytes += Buffer.byteLength(frame, 'utf8');
        if (bytes > maxBytes) throw new ArtifactByteLimitError(maxBytes);
      }
      await file.writeFile(frame, 'utf8');
    };
    let fragments: string[] = [];
    let units = 0;
    for (const fragment of encode(root, 0)) {
      fragments.push(fragment);
      units += fragment.length;
      if (units >= WRITE_FRAME_UNITS) {
        await write(fragments.join(''));
        fragments = [];
        units = 0;
      }
    }
    fragments.push('\n');
    await write(fragments.join(''));
  } finally {
    await file.close();
  }
}
