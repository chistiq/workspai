import type { GraphProviderCollectionRequest, GraphProviderInput } from './provider.js';
import type { GraphStructuralLanguage } from './structural-extractor-profile.js';
export type SharedMatrixSourceAnalysisStats = Readonly<{
  hits: number;
  misses: number;
  retainedBytes: number;
  avoidedInputReads: number;
  entryCount: number;
  moduleSpecifierPublishCount: number;
  moduleSpecifierLookupHitCount: number;
  moduleSpecifierLookupMissCount: number;
}>;

export type SharedMatrixDecodedSource = Readonly<{
  text: string;
  encodingFallback: boolean;
  language: GraphStructuralLanguage | null;
  inputByteLength: number;
  sourceUtf8ByteLength: number;
}>;
export interface SharedMatrixSourceAnalysisSession {
  statsSnapshot(): SharedMatrixSourceAnalysisStats;
  release(): void;
  readStrictUtf8Text(
    request: GraphProviderCollectionRequest,
    input: GraphProviderInput,
    options: { readonly maxBytes: number }
  ): Promise<string>;
  readMatrixDecoded(
    request: GraphProviderCollectionRequest,
    input: GraphProviderInput,
    options: { readonly maxBytes: number }
  ): Promise<SharedMatrixDecodedSource>;
  matrixStructuralCodeView(
    input: GraphProviderInput,
    decoded: Omit<SharedMatrixDecodedSource, 'sourceUtf8ByteLength'>
  ): string;
  rememberStructuralCodeView(
    input: GraphProviderInput,
    codeView: string,
    sourceUtf16Length: number
  ): void;
  rememberModuleSpecifiers(
    input: GraphProviderInput,
    specifiers: readonly string[],
    computedModuleCall?: boolean
  ): void;
  ecmascriptComputedModuleCall?(input: GraphProviderInput): boolean | undefined;
  ecmascriptModuleSpecifiers(input: GraphProviderInput): readonly string[] | undefined;
  matrixExportPairs(
    input: GraphProviderInput,
    decoded: SharedMatrixDecodedSource
  ): readonly (readonly [string, string])[];
  matrixCallSites(
    input: GraphProviderInput,
    decoded: SharedMatrixDecodedSource
  ): readonly {
    readonly name: string;
    readonly index: number;
    readonly line: number;
    readonly excludeKeyword?: boolean;
    readonly excludeCtor?: boolean;
    readonly isMember?: boolean;
    readonly receiver?: string;
  }[];
}
