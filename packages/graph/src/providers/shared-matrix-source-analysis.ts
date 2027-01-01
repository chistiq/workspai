import type { GraphProviderCollectionRequest, GraphProviderInput } from '../contracts/index.js';
import { matchAllInMatrixCodeView } from './matrix-source-mask.js';
import {
  decodeMatrixSource,
  matrixLanguageFor,
  scanMatrixCallSites,
  type MatrixCallSite,
} from './matrix-source-language.js';
import { maskMatrixSourceLiteralsCached } from './matrix-source-mask.js';

export const SHARED_MATRIX_SOURCE_ANALYSIS_CONTRACT_VERSION =
  'workspai.graph.shared-matrix-source-analysis.v1';

const DEFAULT_MAX_RETAINED_BYTES = 96 * 1024 * 1024;
const textEncoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

function exportPairsByteLength(pairs: readonly (readonly [string, string])[]): number {
  let total = 0;
  for (const [exported, local] of pairs) {
    total += utf8ByteLength(exported) + utf8ByteLength(local);
  }
  return total;
}

function callSitesByteLength(sites: readonly MatrixCallSite[]): number {
  let total = 0;
  for (const site of sites) {
    total += utf8ByteLength(site.name) + 16;
  }
  return total;
}

function parseExportNamePairs(
  source: string,
  codeView: string
): readonly (readonly [string, string])[] {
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
  return Object.freeze([...names.entries()].map(([exported, local]) => [exported, local] as const));
}

export type {
  SharedMatrixSourceAnalysisStats,
  SharedMatrixDecodedSource,
} from '../contracts/shared-source-analysis.js';
import type {
  SharedMatrixSourceAnalysisStats,
  SharedMatrixDecodedSource,
} from '../contracts/shared-source-analysis.js';

type DerivedMatrixAnalysis = {
  structuralCodeView?: string;
  ecmascriptImportCodeView?: string;
  moduleSpecifiers?: readonly string[];
  computedModuleCall?: boolean;
  exportPairs?: readonly (readonly [string, string])[];
  callSites?: readonly MatrixCallSite[];
};

type CacheSlot = {
  rawBytes: Uint8Array;
  inputByteLength: number;
  strictUtf8Failed: boolean;
  strictUtf8Text?: string;
  matrixDecoded?: ReturnType<typeof decodeMatrixSource>;
  derived: DerivedMatrixAnalysis;
  retainedByteFootprint: number;
  cached: boolean;
};

/**
 * Byte-bounded, request-scoped input cache with lazy matrix derivations.
 * Strict UTF-8 consumers never reuse matrix latin1 fallback text.
 */
export class SharedMatrixSourceAnalysisSession {
  private readonly entries = new Map<string, CacheSlot>();
  private readonly maxRetainedBytes: number;
  private hits = 0;
  private misses = 0;
  private retainedBytes = 0;
  private avoidedInputReads = 0;
  private moduleSpecifierPublishCount = 0;
  private moduleSpecifierLookupHitCount = 0;
  private moduleSpecifierLookupMissCount = 0;

  constructor(options?: { readonly maxRetainedBytes?: number }) {
    this.maxRetainedBytes = options?.maxRetainedBytes ?? DEFAULT_MAX_RETAINED_BYTES;
  }

  statsSnapshot(): SharedMatrixSourceAnalysisStats {
    return Object.freeze({
      hits: this.hits,
      misses: this.misses,
      retainedBytes: this.retainedBytes,
      avoidedInputReads: this.avoidedInputReads,
      entryCount: this.entries.size,
      moduleSpecifierPublishCount: this.moduleSpecifierPublishCount,
      moduleSpecifierLookupHitCount: this.moduleSpecifierLookupHitCount,
      moduleSpecifierLookupMissCount: this.moduleSpecifierLookupMissCount,
    });
  }

  release(): void {
    this.entries.clear();
    this.retainedBytes = 0;
  }

  private cacheKey(input: Pick<GraphProviderInput, 'locator' | 'digest'>): string {
    return `${input.locator}\0${input.digest.value}\0${SHARED_MATRIX_SOURCE_ANALYSIS_CONTRACT_VERSION}`;
  }

  private recomputeSlotFootprint(slot: CacheSlot): void {
    let footprint = slot.inputByteLength;
    if (slot.strictUtf8Text) footprint += utf8ByteLength(slot.strictUtf8Text);
    if (slot.matrixDecoded) footprint += utf8ByteLength(slot.matrixDecoded.text);
    if (slot.derived.structuralCodeView) {
      footprint += utf8ByteLength(slot.derived.structuralCodeView);
    }
    if (slot.derived.ecmascriptImportCodeView) {
      footprint += utf8ByteLength(slot.derived.ecmascriptImportCodeView);
    }
    if (slot.derived.moduleSpecifiers) {
      // Account list overhead + UTF-8 payload so eviction sees real retention.
      footprint += 24;
      for (const specifier of slot.derived.moduleSpecifiers) {
        footprint += 8 + utf8ByteLength(specifier);
      }
    }
    if (slot.derived.exportPairs) footprint += exportPairsByteLength(slot.derived.exportPairs);
    if (slot.derived.callSites) footprint += callSitesByteLength(slot.derived.callSites);
    slot.retainedByteFootprint = footprint;
  }

  private adjustRetainedBytes(delta: number): void {
    this.retainedBytes = Math.max(0, this.retainedBytes + delta);
  }

  private touchEntry(key: string, slot: CacheSlot): void {
    if (!slot.cached) return;
    this.entries.delete(key);
    this.entries.set(key, slot);
  }

  private evictUntilRoom(requiredBytes: number, protectKey?: string): void {
    while (this.entries.size > 0 && this.retainedBytes + requiredBytes > this.maxRetainedBytes) {
      let oldestKey = this.entries.keys().next().value;
      while (oldestKey === protectKey) {
        let foundAlternate = false;
        for (const candidate of this.entries.keys()) {
          if (candidate !== protectKey) {
            oldestKey = candidate;
            foundAlternate = true;
            break;
          }
        }
        if (!foundAlternate) return;
      }
      if (!oldestKey) return;
      const oldest = this.entries.get(oldestKey);
      if (oldest?.cached) this.adjustRetainedBytes(-oldest.retainedByteFootprint);
      this.entries.delete(oldestKey);
    }
  }

  private canRetainFootprint(footprint: number, protectKey?: string): boolean {
    if (footprint <= this.maxRetainedBytes) {
      this.evictUntilRoom(footprint, protectKey);
      return this.retainedBytes + footprint <= this.maxRetainedBytes;
    }
    if (this.entries.size === 0) return false;
    this.evictUntilRoom(footprint, protectKey);
    return false;
  }

  private insertCachedSlot(key: string, slot: CacheSlot): CacheSlot {
    this.recomputeSlotFootprint(slot);
    if (!this.canRetainFootprint(slot.retainedByteFootprint)) {
      slot.cached = false;
      return slot;
    }
    slot.cached = true;
    this.entries.set(key, slot);
    this.adjustRetainedBytes(slot.retainedByteFootprint);
    return slot;
  }

  private growSlot(key: string, slot: CacheSlot, mutate: () => void): boolean {
    if (!slot.cached) {
      mutate();
      return true;
    }
    // Snapshot every retained field growSlot may mutate — derived-only rollback
    // left matrixDecoded/strictUtf8Text resident while retainedBytes stayed flat.
    const snapshot = {
      derived: { ...slot.derived },
      matrixDecoded: slot.matrixDecoded,
      strictUtf8Text: slot.strictUtf8Text,
    };
    const before = slot.retainedByteFootprint;
    mutate();
    this.recomputeSlotFootprint(slot);
    const delta = slot.retainedByteFootprint - before;
    if (delta <= 0) {
      this.touchEntry(key, slot);
      return true;
    }
    this.evictUntilRoom(delta, key);
    if (this.retainedBytes + delta > this.maxRetainedBytes) {
      slot.derived = snapshot.derived;
      slot.matrixDecoded = snapshot.matrixDecoded;
      slot.strictUtf8Text = snapshot.strictUtf8Text;
      this.recomputeSlotFootprint(slot);
      return false;
    }
    this.adjustRetainedBytes(delta);
    this.touchEntry(key, slot);
    return true;
  }

  private getSlot(key: string): CacheSlot | undefined {
    const slot = this.entries.get(key);
    if (slot?.cached) this.touchEntry(key, slot);
    return slot;
  }

  private async loadRawBytes(
    request: GraphProviderCollectionRequest,
    input: GraphProviderInput,
    maxBytes: number
  ): Promise<CacheSlot> {
    const key = this.cacheKey(input);
    const existing = this.entries.get(key);
    if (existing?.cached) {
      this.hits += 1;
      this.avoidedInputReads += 1;
      this.touchEntry(key, existing);
      return existing;
    }
    this.misses += 1;
    const rawBytes = await request.readInput(input, { maxBytes, signal: request.signal });
    const slot: CacheSlot = {
      rawBytes,
      inputByteLength: rawBytes.byteLength,
      strictUtf8Failed: false,
      derived: {},
      retainedByteFootprint: rawBytes.byteLength,
      cached: false,
    };
    return this.insertCachedSlot(key, slot);
  }

  /** Fail-closed UTF-8 decode for ecmascript-imports and repository-routes. */
  async readStrictUtf8Text(
    request: GraphProviderCollectionRequest,
    input: GraphProviderInput,
    options: { readonly maxBytes: number }
  ): Promise<string> {
    const key = this.cacheKey(input);
    const slot = await this.loadRawBytes(request, input, options.maxBytes);
    if (slot.strictUtf8Text !== undefined) return slot.strictUtf8Text;
    if (slot.strictUtf8Failed) throw new Error('strict-utf8-rejected');
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(slot.rawBytes);
      if (slot.cached) {
        this.growSlot(key, slot, () => {
          slot.strictUtf8Text = text;
        });
      }
      return text;
    } catch {
      slot.strictUtf8Failed = true;
      throw new Error('strict-utf8-rejected');
    }
  }

  /** Matrix decode for source-declarations (may use encoding fallback). */
  async readMatrixDecoded(
    request: GraphProviderCollectionRequest,
    input: GraphProviderInput,
    options: { readonly maxBytes: number }
  ): Promise<SharedMatrixDecodedSource> {
    const key = this.cacheKey(input);
    const slot = await this.loadRawBytes(request, input, options.maxBytes);
    if (!slot.matrixDecoded) {
      const decoded = decodeMatrixSource(slot.rawBytes);
      const frozen = Object.freeze({
        text: decoded.text,
        encodingFallback: decoded.encodingFallback,
        sourceUtf8ByteLength: decoded.sourceUtf8ByteLength,
      });
      if (slot.cached) {
        const retained = this.growSlot(key, slot, () => {
          slot.matrixDecoded = frozen;
        });
        if (!retained) {
          // Budget rejected retention: return ephemeral decode, leave slot unchanged.
          return Object.freeze({
            text: frozen.text,
            encodingFallback: frozen.encodingFallback,
            language: matrixLanguageFor(input.locator),
            inputByteLength: slot.inputByteLength,
            sourceUtf8ByteLength: frozen.sourceUtf8ByteLength,
          });
        }
      } else {
        slot.matrixDecoded = frozen;
      }
    }
    return Object.freeze({
      text: slot.matrixDecoded!.text,
      encodingFallback: slot.matrixDecoded!.encodingFallback,
      language: matrixLanguageFor(input.locator),
      inputByteLength: slot.inputByteLength,
      sourceUtf8ByteLength: slot.matrixDecoded!.sourceUtf8ByteLength,
    });
  }

  matrixStructuralCodeView(
    input: GraphProviderInput,
    decoded: Omit<SharedMatrixDecodedSource, 'sourceUtf8ByteLength'>
  ): string {
    const key = this.cacheKey(input);
    const slot = this.getSlot(key);
    if (
      slot?.derived.structuralCodeView &&
      slot.derived.structuralCodeView.length === decoded.text.length
    ) {
      return slot.derived.structuralCodeView;
    }
    const codeView = maskMatrixSourceLiteralsCached(
      decoded.text,
      decoded.language,
      input.digest.value
    );
    if (slot?.cached) {
      this.growSlot(key, slot, () => {
        slot.derived.structuralCodeView = codeView;
      });
    }
    return codeView;
  }

  /**
   * Publish a provider-owned matrix code view into the shared slot so later
   * consumers (e.g. ecmascript-imports) skip remasking when UTF-16 length matches.
   */
  rememberStructuralCodeView(
    input: GraphProviderInput,
    codeView: string,
    sourceUtf16Length: number
  ): void {
    if (codeView.length !== sourceUtf16Length) return;
    const key = this.cacheKey(input);
    const slot = this.getSlot(key);
    if (!slot?.cached) return;
    if (slot.derived.structuralCodeView?.length === codeView.length) return;
    this.growSlot(key, slot, () => {
      slot.derived.structuralCodeView = codeView;
    });
  }

  /**
   * Publish unique-sorted module specifiers into the byte-budgeted slot so
   * ecmascript-imports can skip remask+rescan. Eviction drops the list (ESM
   * falls back); never retain outside `retainedBytes`.
   */
  rememberModuleSpecifiers(
    input: GraphProviderInput,
    specifiers: readonly string[],
    computedModuleCall?: boolean
  ): void {
    const key = this.cacheKey(input);
    const slot = this.getSlot(key);
    if (!slot?.cached) return;
    if (slot.derived.moduleSpecifiers) return;
    const frozen = Object.freeze([...specifiers]);
    const retained = this.growSlot(key, slot, () => {
      slot.derived.moduleSpecifiers = frozen;
      slot.derived.computedModuleCall = computedModuleCall;
    });
    if (retained) this.moduleSpecifierPublishCount += 1;
  }

  ecmascriptModuleSpecifiers(input: GraphProviderInput): readonly string[] | undefined {
    const hit = this.getSlot(this.cacheKey(input))?.derived.moduleSpecifiers;
    if (hit) {
      this.moduleSpecifierLookupHitCount += 1;
      return hit;
    }
    this.moduleSpecifierLookupMissCount += 1;
    return undefined;
  }

  ecmascriptComputedModuleCall(input: GraphProviderInput): boolean | undefined {
    return this.getSlot(this.cacheKey(input))?.derived.computedModuleCall;
  }

  matrixExportPairs(
    input: GraphProviderInput,
    decoded: SharedMatrixDecodedSource
  ): readonly (readonly [string, string])[] {
    const key = this.cacheKey(input);
    const slot = this.getSlot(key);
    if (slot?.derived.exportPairs) return slot.derived.exportPairs;
    const codeView = this.matrixStructuralCodeView(input, decoded);
    const pairs = parseExportNamePairs(decoded.text, codeView);
    if (slot?.cached) {
      this.growSlot(key, slot, () => {
        slot.derived.exportPairs = pairs;
      });
    }
    return pairs;
  }

  matrixCallSites(
    input: GraphProviderInput,
    decoded: SharedMatrixDecodedSource
  ): readonly MatrixCallSite[] {
    const key = this.cacheKey(input);
    const slot = this.getSlot(key);
    if (slot?.derived.callSites) return slot.derived.callSites;
    const codeView = this.matrixStructuralCodeView(input, decoded);
    const sites = Object.freeze(scanMatrixCallSites(decoded.text, decoded.language, codeView));
    if (slot?.cached) {
      this.growSlot(key, slot, () => {
        slot.derived.callSites = sites;
      });
    }
    return sites;
  }
}
