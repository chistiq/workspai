/** Rust emits the actual admitted identity rendering; no host preimage guessing. */
import type { GraphNativePort } from '../ports/index.js';

const PORT_FIELDS = {
  descriptor: true,
  artifactDigest: true,
  traverseReachable: true,
  hashWorkspaceSnapshot: true,
  extractDeclarations: true,
  analyzeStructuralSource: true,
  analyzeStructuralSourceBatch: true,
  resolveModuleLocatorsBatch: true,
  resolveCallTargetsBatch: true,
  canonicalizeFactBatch: true,
  encodeSourceFileCompact: true,
  encodeObservedEdgeCompact: true,
  admitCompactBatch: true,
  resolveIdentityBatch: true,
  openSourcePipelineSession: true,
  releaseSourcePipelineSession: true,
  releaseAllSourcePipelineSessions: true,
  sourcePipelineCommand: true,
  observeRepositoryRoutesBatch: true,
} satisfies Record<keyof GraphNativePort, true>;

function command(mode: 0 | 1) {
  const bytes = new Uint8Array(20);
  bytes.set([83, 80, 50, 0]);
  const view = new DataView(bytes.buffer);
  view.setUint32(4, 2, true);
  view.setUint32(8, 48, true);
  view.setUint32(16, mode, true);
  return bytes;
}

function decode(bytes: Uint8Array, observe: (id: string, rendered: string) => void) {
  if (
    bytes.byteLength < 8 ||
    bytes.byteLength > 24 * 1024 * 1024 ||
    bytes[0] !== 80 ||
    bytes[1] !== 73 ||
    bytes[2] !== 82 ||
    bytes[3] !== 49
  )
    throw new Error('native-identity-observation-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(4, true);
  if (count > 100_000 || count > (bytes.byteLength - 8) / 8)
    throw new Error('native-identity-observation-count');
  let at = 8;
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const text = () => {
    if (at + 4 > bytes.byteLength) throw new Error('native-identity-observation-truncated');
    const length = view.getUint32(at, true);
    at += 4;
    if (!length || length > 40_000 || length > bytes.byteLength - at)
      throw new Error('native-identity-observation-bounds');
    const result = utf8.decode(bytes.subarray(at, at + length));
    at += length;
    return result;
  };
  const entries: [string, string][] = [];
  const ids = new Set<string>();
  for (let i = 0; i < count; i++) {
    const id = text(),
      rendered = text();
    if (
      !/^entity:[a-z0-9._-]+:[a-z0-9._-]+:sha256:[a-f0-9]{64}$/u.test(id) ||
      !rendered.startsWith(id.slice(0, id.lastIndexOf(':sha256:')) + ':') ||
      ids.has(id)
    )
      throw new Error('native-identity-observation-identity');
    ids.add(id);
    entries.push([id, rendered]);
  }
  if (at !== bytes.byteLength) throw new Error('native-identity-observation-trailing');
  for (const [id, rendered] of entries) observe(id, rendered);
}

/** One native call and its capture are synchronous; no global host collector. */
export function createIdentityObservingNativePort(
  native: GraphNativePort,
  observe: (id: string, rendered: string) => void
): GraphNativePort {
  const execute = native.sourcePipelineCommand;
  if (!execute) throw new Error('native-identity-observation-unavailable');
  let active = false;
  const observed: Record<string, unknown> = {};
  for (const property of Object.keys(PORT_FIELDS)) {
    const value: unknown = Reflect.get(native, property, native);
    if (typeof value !== 'function') {
      if (value !== undefined) observed[property] = value;
      continue;
    }
    observed[property] = (...args: unknown[]) => {
      if (active) throw new Error('native-identity-observation-nested');
      const begun = execute.call(native, command(0));
      if (begun.status !== 'complete' || !begun.bytes)
        throw new Error('native-identity-observation-start');
      active = true;
      try {
        decode(begun.bytes, () => {
          throw new Error('native-identity-observation-start');
        });
        return Reflect.apply(value, native, args);
      } finally {
        active = false;
        const ended = execute.call(native, command(1));
        if (ended.status !== 'complete' || !ended.bytes)
          throw new Error('native-identity-observation-drain');
        decode(ended.bytes, observe);
      }
    };
  }
  return Object.freeze(observed) as unknown as GraphNativePort;
}
