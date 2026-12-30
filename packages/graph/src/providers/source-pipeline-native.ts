import { SOURCE_DECLARATIONS_PRODUCT_SYMBOL_LIMIT } from './source-file-syntax.js';
/**
 * Host packer / session client for SP1 retained source pipeline.
 * Rust owns analysis, indexes, identity, and compact projection.
 */
import { Buffer } from 'node:buffer';
import { canonicalizeGraphValue } from '../conformance/canonical-value.js';
import type { GraphStructuralLanguage } from '../contracts/index.js';
import type { GraphNativePort, GraphNativeSourceFileCompactResult } from '../ports/index.js';

export const SOURCE_PIPELINE_REQUEST_MAGIC = 'SP2\0';
export const SOURCE_PIPELINE_REQUEST_VERSION = 2;
export const OP_PUT = 1;
export const OP_BIND = 2;
export const OP_FINALIZE = 3;
export const OP_PROJECT = 4;

const MAX_BYTES = 24 * 1024 * 1024;

const LANGUAGE_CODES: Readonly<Record<string, number>> = Object.freeze({
  node: 0,
  python: 1,
  go: 2,
  java: 3,
  dotnet: 4,
  rust: 5,
  'c-cpp': 6,
  'objective-c-matlab': 7,
  php: 8,
  ruby: 9,
  swift: 10,
  elixir: 11,
  kotlin: 12,
});

export type SourcePipelineTelemetry = {
  eligibleInputs: number;
  uniqueInputs: number;
  consumers: number;
  nativeExecution: number;
  explicitFallback: number;
  rejectedInputs: number;
  projectedLocators: number;
  typescriptFactProject: number;
  typescriptCallBind: number;
  typescriptIdentityHash: number;
};

export function createSourcePipelineTelemetry(): SourcePipelineTelemetry {
  return {
    eligibleInputs: 0,
    uniqueInputs: 0,
    consumers: 0,
    nativeExecution: 0,
    explicitFallback: 0,
    rejectedInputs: 0,
    projectedLocators: 0,
    typescriptFactProject: 0,
    typescriptCallBind: 0,
    typescriptIdentityHash: 0,
  };
}

function languageCode(language: GraphStructuralLanguage | null): number {
  if (language === null) return 255;
  const code = LANGUAGE_CODES[language];
  if (code === undefined) throw new Error('source-pipeline-language');
  return code;
}

/** Pack SP1 PUT: retain locator-independent analysis under content digest. */
export function packSourcePipelinePut(
  handle: number,
  contentDigestHex: string,
  language: GraphStructuralLanguage | null,
  source: string,
  includeCompilerAliases = false
): Uint8Array {
  const lang = languageCode(language);
  const digestBytes = Buffer.byteLength(contentDigestHex, 'utf8');
  const sourceBytes = Buffer.byteLength(source, 'utf8');
  const length = 16 + 4 + digestBytes + 4 + 4 + sourceBytes + (includeCompilerAliases ? 4 : 0);
  if (length > MAX_BYTES) throw new Error('source-pipeline-request-budget');
  const out = Buffer.allocUnsafe(length);
  out.write(SOURCE_PIPELINE_REQUEST_MAGIC, 0, 4, 'utf8');
  out.writeUInt32LE(SOURCE_PIPELINE_REQUEST_VERSION, 4);
  out.writeUInt32LE(OP_PUT, 8);
  out.writeUInt32LE(handle >>> 0, 12);
  out.writeUInt32LE(digestBytes, 16);
  out.write(contentDigestHex, 20, digestBytes, 'utf8');
  out.writeUInt32LE(lang, 20 + digestBytes);
  out.writeUInt32LE(sourceBytes, 24 + digestBytes);
  out.write(source, 28 + digestBytes, sourceBytes, 'utf8');
  if (includeCompilerAliases) out.writeUInt32LE(1, 28 + digestBytes + sourceBytes);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function packSourcePipelineBind(
  handle: number,
  locator: string,
  binding: {
    contentDigestHex: string;
    language: GraphStructuralLanguage | null;
    scope: unknown;
    providerId: string;
    providerVersion: string;
    inputIndex: number;
    digestAlgorithm: string;
    digestValue: string;
    inputDigest: unknown;
  }
): Uint8Array {
  const scope = canonicalizeGraphValue(binding.scope);
  if (!scope.accepted) throw new Error('source-pipeline-scope');
  const digestJson = canonicalizeGraphValue(binding.inputDigest);
  if (!digestJson.accepted) throw new Error('source-pipeline-digest');
  const strings = [
    locator,
    binding.contentDigestHex,
    scope.value,
    binding.providerId,
    binding.providerVersion,
    binding.digestAlgorithm,
    binding.digestValue,
    digestJson.value,
  ];
  let length = 16;
  for (const value of strings) length += 4 + Buffer.byteLength(value, 'utf8');
  length += 8; // inputIndex + language
  if (length > MAX_BYTES) throw new Error('source-pipeline-request-budget');
  const out = Buffer.allocUnsafe(length);
  out.write(SOURCE_PIPELINE_REQUEST_MAGIC, 0, 4, 'utf8');
  out.writeUInt32LE(SOURCE_PIPELINE_REQUEST_VERSION, 4);
  out.writeUInt32LE(OP_BIND, 8);
  out.writeUInt32LE(handle >>> 0, 12);
  let at = 16;
  const write = (value: string) => {
    const size = Buffer.byteLength(value, 'utf8');
    out.writeUInt32LE(size, at);
    at += 4;
    out.write(value, at, size, 'utf8');
    at += size;
  };
  write(locator);
  write(binding.contentDigestHex);
  write(scope.value);
  write(binding.providerId);
  write(binding.providerVersion);
  out.writeUInt32LE(binding.inputIndex >>> 0, at);
  at += 4;
  write(binding.digestAlgorithm);
  write(binding.digestValue);
  write(digestJson.value);
  out.writeUInt32LE(languageCode(binding.language), at);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function packSourcePipelineFinalize(
  handle: number,
  configs: readonly (readonly [string, unknown])[] = []
): Uint8Array {
  const payload = configs.length ? Buffer.from(JSON.stringify(configs)) : undefined;
  if (payload && payload.byteLength + 4 > 2 * 1024 * 1024)
    throw new Error('source-pipeline-compiler-config-budget');
  const out = Buffer.allocUnsafe(payload ? 20 + payload.byteLength : 16);
  out.write(SOURCE_PIPELINE_REQUEST_MAGIC, 0, 4, 'utf8');
  out.writeUInt32LE(SOURCE_PIPELINE_REQUEST_VERSION, 4);
  out.writeUInt32LE(OP_FINALIZE, 8);
  out.writeUInt32LE(handle >>> 0, 12);
  if (payload) {
    out.writeUInt32LE(payload.byteLength, 16);
    payload.copy(out, 20);
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function packSourcePipelineProject(handle: number, locator: string): Uint8Array {
  const locatorBytes = Buffer.byteLength(locator, 'utf8');
  const out = Buffer.allocUnsafe(16 + 4 + locatorBytes);
  out.write(SOURCE_PIPELINE_REQUEST_MAGIC, 0, 4, 'utf8');
  out.writeUInt32LE(SOURCE_PIPELINE_REQUEST_VERSION, 4);
  out.writeUInt32LE(OP_PROJECT, 8);
  out.writeUInt32LE(handle >>> 0, 12);
  out.writeUInt32LE(locatorBytes, 16);
  out.write(locator, 20, locatorBytes, 'utf8');
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export type SourcePipelineSession = {
  readonly handle: number;
  put(
    contentDigestHex: string,
    language: GraphStructuralLanguage | null,
    source: string,
    includeCompilerAliases?: boolean
  ): void;
  bind(locator: string, binding: Parameters<typeof packSourcePipelineBind>[2]): void;
  finalize(configs?: readonly (readonly [string, unknown])[]): void;
  project(locator: string): SourcePipelineProjectResult;
  release(): void;
};

function assertOk(result: GraphNativeSourceFileCompactResult, label: string): void {
  if (result.status === 'complete') return;
  throw new Error(`${label}:${result.rejectionCode ?? result.status}`);
}

export type SourcePipelineProjectResult = {
  readonly bytes: Uint8Array;
  readonly factCount: number;
  readonly factIds: readonly string[];
  readonly moduleSpecifiers?: readonly string[];
  readonly computedModuleCall?: boolean;
  readonly quality: {
    readonly ambiguousCalls: number;
    readonly externalCalls?: number;
    readonly excludedCalls?: number;
    readonly generated: boolean;
    readonly analysisTruncated: boolean;
    readonly indexedSymbols: number;
    readonly discoveredSymbols: number;
    readonly emittedSymbols: number;
    readonly emittedCalls: number;
    readonly truncatedCalls: number;
  };
};

export function decodeProjectResponse(payload: Uint8Array): SourcePipelineProjectResult {
  if (payload.byteLength < 44) throw new Error('source-pipeline-project-truncated');
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (
    payload[0] !== 0x53 ||
    payload[1] !== 0x50 ||
    (payload[2] !== 0x34 && payload[2] !== 0x35 && payload[2] !== 0x36 && payload[2] !== 0x37) ||
    payload[3] !== 0x52
  ) {
    throw new Error('source-pipeline-project-magic');
  }
  const version7 = payload[2] === 0x37;
  const version6 = payload[2] === 0x36 || version7;
  const version5 = payload[2] === 0x35 || version6;
  const generated = view.getUint32(24, true);
  if (generated > 1) throw new Error('source-pipeline-quality-flags');
  let quality: SourcePipelineProjectResult['quality'] = Object.freeze({
    ambiguousCalls: view.getUint32(28, true),
    generated: generated === 1,
    analysisTruncated: false,
    indexedSymbols: view.getUint32(20, true),
    discoveredSymbols: view.getUint32(4, true),
    emittedSymbols: view.getUint32(8, true),
    emittedCalls: view.getUint32(12, true),
    truncatedCalls: view.getUint32(16, true),
  });
  if (
    quality.emittedSymbols > quality.indexedSymbols ||
    quality.indexedSymbols > quality.discoveredSymbols ||
    quality.indexedSymbols > SOURCE_DECLARATIONS_PRODUCT_SYMBOL_LIMIT ||
    (!quality.generated && quality.emittedSymbols !== quality.indexedSymbols) ||
    (quality.generated &&
      (quality.emittedCalls > 0 || quality.truncatedCalls > 0 || quality.ambiguousCalls > 0))
  ) {
    throw new Error('source-pipeline-quality-count');
  }
  let at = 32;
  const factCount = view.getUint32(at, true);
  at += 4;
  const factIds: string[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let index = 0; index < factCount; index += 1) {
    if (at + 4 > payload.byteLength) throw new Error('source-pipeline-project-truncated');
    const length = view.getUint32(at, true);
    at += 4;
    if (at + length > payload.byteLength) throw new Error('source-pipeline-project-truncated');
    factIds.push(decoder.decode(payload.subarray(at, at + length)));
    at += length;
  }
  if (at + 4 > payload.byteLength) throw new Error('source-pipeline-project-truncated');
  const compactLen = view.getUint32(at, true);
  at += 4;
  if (at + compactLen + 4 > payload.byteLength) throw new Error('source-pipeline-project-trailing');
  const bytes = payload.subarray(at, at + compactLen);
  at += compactLen;
  const count = view.getUint32(at, true);
  at += 4;
  let moduleSpecifiers: readonly string[] | undefined;
  if (count !== 0xffffffff) {
    if (count > 4096 || count > Math.floor((payload.byteLength - at) / 4)) {
      throw new Error('source-pipeline-specifier-count');
    }
    const values: string[] = [];
    for (let i = 0; i < count; i++) {
      if (at + 4 > payload.byteLength) throw new Error('source-pipeline-specifier-truncated');
      const size = view.getUint32(at, true);
      at += 4;
      if (at + size > payload.byteLength) throw new Error('source-pipeline-specifier-truncated');
      values.push(decoder.decode(payload.subarray(at, at + size)));
      at += size;
    }
    moduleSpecifiers = Object.freeze(values);
  }
  let computedModuleCall: boolean | undefined;
  if (version5) {
    if (at + 4 > payload.byteLength) throw new Error('source-pipeline-project-truncated');
    const flag = view.getUint32(at, true);
    if (flag > 1) throw new Error('source-pipeline-computed-module-flags');
    computedModuleCall = flag === 1;
    at += 4;
  }
  if (version6) {
    if (at + 8 > payload.byteLength) throw new Error('source-pipeline-project-truncated');
    const externalCalls = view.getUint32(at, true),
      excludedCalls = view.getUint32(at + 4, true);
    if (
      externalCalls +
        excludedCalls +
        quality.emittedCalls +
        quality.truncatedCalls +
        quality.ambiguousCalls >
        262_144 ||
      (quality.generated && (externalCalls > 0 || excludedCalls > 0))
    )
      throw new Error('source-pipeline-quality-count');
    quality = Object.freeze({ ...quality, externalCalls, excludedCalls });
    at += 8;
  }
  if (version7) {
    if (at + 4 > payload.byteLength) throw new Error('source-pipeline-project-truncated');
    const flag = view.getUint32(at, true);
    if (flag > 1) throw new Error('source-pipeline-quality-flags');
    quality = Object.freeze({ ...quality, analysisTruncated: flag === 1 });
    at += 4;
  }
  if (at !== payload.byteLength) throw new Error('source-pipeline-project-trailing');
  if (quality.emittedSymbols + quality.emittedCalls > factCount) {
    throw new Error('source-pipeline-quality-count');
  }
  if (factCount > 0 && (bytes.byteLength < 8 || bytes[0] !== 0x57) /* W */) {
    throw new Error('source-pipeline-project-compact');
  }
  return Object.freeze({
    bytes: bytes.slice(),
    factCount,
    factIds: Object.freeze(factIds),
    moduleSpecifiers,
    computedModuleCall,
    quality,
  });
}

export function openSourcePipelineSession(
  native: GraphNativePort,
  notePhase?: (
    phase: 'pack' | 'allocate' | 'execute' | 'copy' | 'decode',
    operation?: 'put' | 'bind' | 'finalize' | 'project'
  ) => void
): SourcePipelineSession {
  if (
    !native.openSourcePipelineSession ||
    !native.sourcePipelineCommand ||
    !native.releaseSourcePipelineSession
  ) {
    throw new Error('source-pipeline-native-unavailable');
  }
  const handle = native.openSourcePipelineSession();
  if (!Number.isInteger(handle) || handle <= 0) {
    throw new Error('source-pipeline-open-failed');
  }
  let released = false;
  let submittedBytes = 0;
  let submittedAnalyses = 0;
  const command = (
    request: Uint8Array,
    expectBytes: boolean,
    operation: 'put' | 'bind' | 'finalize' | 'project'
  ): Uint8Array | undefined => {
    const result = native.sourcePipelineCommand!(
      request,
      notePhase ? (phase) => notePhase(phase, operation) : undefined
    );
    assertOk(
      result,
      `source-pipeline-command:${operation}:request-bytes=${request.byteLength}:submitted-bytes=${submittedBytes}:submitted-analyses=${submittedAnalyses}`
    );
    if (expectBytes) {
      if (!result.bytes || result.bytes.byteLength < 8) {
        throw new Error('source-pipeline-project-empty');
      }
      return result.bytes;
    }
    return undefined;
  };
  return {
    handle,
    put(contentDigestHex, language, source, includeCompilerAliases) {
      notePhase?.('pack');
      const request = packSourcePipelinePut(
        handle,
        contentDigestHex,
        language,
        source,
        includeCompilerAliases
      );
      command(request, false, 'put');
      const wire = new DataView(request.buffer, request.byteOffset, request.byteLength);
      submittedBytes += wire.getUint32(24 + wire.getUint32(16, true), true);
      submittedAnalyses += 1;
    },
    bind(locator, binding) {
      notePhase?.('pack');
      command(packSourcePipelineBind(handle, locator, binding), false, 'bind');
    },
    finalize(configs) {
      notePhase?.('pack');
      command(packSourcePipelineFinalize(handle, configs), false, 'finalize');
    },
    project(locator) {
      notePhase?.('pack');
      const bytes = command(packSourcePipelineProject(handle, locator), true, 'project')!;
      notePhase?.('decode');
      return decodeProjectResponse(bytes);
    },
    release() {
      if (released) return;
      released = true;
      native.releaseSourcePipelineSession!(handle);
    },
  };
}
