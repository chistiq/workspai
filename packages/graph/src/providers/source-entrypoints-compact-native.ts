/** Source entrypoint control transport: Rust owns detection/identity/projection. */
import { Buffer } from 'node:buffer';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import type { GraphProviderInput } from '../contracts/index.js';
import type { GraphNativePort } from '../ports/index.js';
import { noteNativeSourceEdges } from './native-source-edge-telemetry.js';
import {
  decodeEcmascriptImportsCompactResponse,
  executeImportCommand,
  packImportCommand,
} from './ecmascript-imports-compact-native.js';

export function projectSourceEntrypointNative(
  native: GraphNativePort,
  source: string,
  c: {
    input: GraphProviderInput;
    inputIndex: number;
    scope: unknown;
    providerId: string;
    providerVersion: string;
  }
) {
  if (Buffer.byteLength(source, 'utf8') > 4 * 1024 * 1024)
    throw new Error('entrypoint-source-budget');
  const scope = canonicalizeGraphValue(c.scope),
    digest = canonicalizeGraphValue(c.input.digest);
  if (!scope.accepted || !digest.accepted) throw new Error('entrypoint-native-context');
  const result = decodeEcmascriptImportsCompactResponse(
    executeImportCommand(
      native,
      packImportCommand(0, 11, [
        source,
        '',
        c.input.locator,
        scope.value,
        c.providerId,
        c.providerVersion,
        c.input.digest.algorithm,
        c.input.digest.value,
        digest.value,
        c.inputIndex,
        1,
      ])
    )
  );
  if (
    result.factCount > 1 ||
    result.truncated ||
    result.identityFailed ||
    result.unresolved ||
    result.unsupported
  )
    throw new Error('entrypoint-native-response');
  noteNativeSourceEdges('projected', c.providerId, result.factCount);
  return result.chunks[0];
}

export function selectSourceEntrypointsNative(
  native: GraphNativePort,
  locators: readonly string[]
) {
  if (locators.length > 100_000) throw new Error('entrypoint-input-budget');
  const bytes = executeImportCommand(
    native,
    packImportCommand(0, 14, [locators.length, ...locators])
  );
  if (bytes.length < 8 || Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'ECI1')
    throw new Error('entrypoint-candidates-wire');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(4, true);
  if (count > locators.length || bytes.length !== 8 + count * 8)
    throw new Error('entrypoint-candidates-count');
  const selected: { index: number; directArtifact: boolean }[] = [];
  let previous = -1;
  for (let n = 0; n < count; n++) {
    const index = view.getUint32(8 + n * 8, true),
      direct = view.getUint32(12 + n * 8, true);
    if (index <= previous || index >= locators.length || direct > 1)
      throw new Error('entrypoint-candidates-index');
    selected.push({ index, directArtifact: direct === 1 });
    previous = index;
  }
  return selected;
}
