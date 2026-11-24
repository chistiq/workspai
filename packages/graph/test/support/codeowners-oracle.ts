// Frozen pre-migration CODEOWNERS projection/parser oracle; test-only.
import {
  GRAPH_FACT_BATCH_CONTRACT,
  GRAPH_IDENTITY_SCHEME,
  GRAPH_PROVIDER_DETECTION_CONTRACT,
  GRAPH_PROVIDER_MANIFEST_CONTRACT,
  type GraphDiagnostic,
  type GraphFactBatch,
  type GraphProviderRuntime,
  type GraphWorkspaceFact,
} from '../../src/contracts/index.js';
import type { GraphProviderCollectionRequest } from '../../src/contracts/provider.js';
import { isHostSuppliedGraphInputLocator } from '../../src/providers/scope-containment.js';
import {
  encodeFactBatchIdentity,
  encodeProviderCountBatchIdentity,
} from '../../src/conformance/portable-identifier-codec.js';
import { BoundedSemanticBuffer } from '../../src/application/partition-producer.js';

export const CODEOWNERS_PROVIDER_ID = 'workspai.graph.provider.codeowners';

const CODEOWNERS_LOCATORS = new Set(['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS']);
const MAX_CODEOWNERS_BYTES = 2 * 1024 * 1024;
const MAX_RULES = 10_000;
const MAX_MATCH_OPERATIONS = 2_000_000;
const MAX_FACTS = 250_000;

interface CodeownersRule {
  readonly sourceLine: number;
  readonly pattern: string;
  readonly expression: RegExp;
  readonly owners: readonly string[];
}

function isCodeowners(locator: string): boolean {
  return CODEOWNERS_LOCATORS.has(locator);
}

function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let escaped = false;
  for (const character of line) {
    if (escaped) {
      current += character;
      escaped = false;
    } else if (character === '\\') {
      escaped = true;
    } else if (/\s/u.test(character)) {
      if (current) tokens.push(current);
      current = '';
    } else if (character === '#' && current.length === 0) {
      break;
    } else {
      current += character;
    }
  }
  if (escaped) current += '\\';
  if (current) tokens.push(current);
  return tokens;
}

function escapeRegExp(character: string): string {
  return /[\\^$.*+?()[\]{}|]/u.test(character) ? `\\${character}` : character;
}

function compilePattern(pattern: string): RegExp | undefined {
  if (!pattern || pattern.startsWith('!') || pattern.includes('..')) return undefined;
  const anchored = pattern.startsWith('/');
  const directory = pattern.endsWith('/');
  const normalized = pattern.replace(/^\/+|\/+$/gu, '');
  if (!normalized) return /^.*$/u;
  const hasSlash = normalized.includes('/');
  let body = '';
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index] ?? '';
    const next = normalized[index + 1] ?? '';
    if (character === '*' && next === '*') {
      body += '.*';
      index += 1;
    } else if (character === '*') body += '[^/]*';
    else if (character === '?') body += '[^/]';
    else body += escapeRegExp(character);
  }
  if (directory) body += '(?:/.*)?';
  const prefix = anchored || hasSlash ? '^' : '(?:^|.*/)';
  return new RegExp(`${prefix}${body}$`, 'u');
}

function parseRules(source: string): {
  readonly rules: readonly CodeownersRule[];
  readonly invalidLines: readonly number[];
} {
  const rules: CodeownersRule[] = [];
  const invalidLines: number[] = [];
  for (const [lineIndex, line] of source.split(/\r?\n/u).entries()) {
    const tokens = tokenize(line.trimStart());
    if (tokens.length === 0) continue;
    const [pattern, ...owners] = tokens;
    const expression = pattern ? compilePattern(pattern) : undefined;
    const validOwners = owners.filter(
      (owner) =>
        /^@[A-Za-z0-9](?:[A-Za-z0-9-]|\/(?!\/))*$/u.test(owner) || /^[^@\s]+@[^@\s]+$/u.test(owner)
    );
    if (
      !pattern ||
      !expression ||
      validOwners.length === 0 ||
      validOwners.length !== owners.length
    ) {
      invalidLines.push(lineIndex + 1);
      continue;
    }
    rules.push({
      sourceLine: lineIndex + 1,
      pattern,
      expression,
      owners: [...new Set(validOwners)].sort((left, right) => left.localeCompare(right)),
    });
    if (rules.length > MAX_RULES) throw new Error('CODEOWNERS rule count exceeds the limit.');
  }
  return { rules, invalidLines };
}

function ownershipKind(owner: string): 'owner' | 'team' {
  return owner.startsWith('@') && owner.includes('/') ? 'team' : 'owner';
}

function factBatch(
  manifest: { readonly id: string; readonly version: string },
  request: GraphProviderCollectionRequest,
  input: GraphFactBatch['inputs'][number],
  processing: GraphFactBatch['processing'][number],
  facts: readonly GraphWorkspaceFact[],
  subpartition: number
): GraphFactBatch {
  return {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: manifest.id, version: manifest.version },
    batchId: encodeFactBatchIdentity(manifest.id, `${input.locator}\0${subpartition}`),
    scope: request.scope,
    inputs: [input],
    facts,
    diagnostics: [],
    coverage: [],
    unknownZones: [],
    unsupportedZones: [],
    redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    status: 'complete',
    processing: [processing],
    semanticSubpartition: subpartition,
  };
}

async function* streamCodeownersBatches(
  manifest: { readonly id: string; readonly version: string },
  request: GraphProviderCollectionRequest
): AsyncGenerator<GraphFactBatch> {
  const inputs = request.inputs.filter((input) => isCodeowners(input.locator));
  const candidateFiles = request.inputs
    .filter(
      (input) => !isCodeowners(input.locator) && !isHostSuppliedGraphInputLocator(input.locator)
    )
    .sort((left, right) => left.locator.localeCompare(right.locator));
  const diagnostics: GraphDiagnostic[] = [];
  const unknownZones: GraphFactBatch['unknownZones'][number][] = [];
  const processing: GraphFactBatch['processing'][number][] = [];
  const parsed: {
    readonly input: (typeof inputs)[number];
    readonly rules: readonly CodeownersRule[];
    readonly outcome: GraphFactBatch['processing'][number]['outcome'];
  }[] = [];

  for (const input of inputs) {
    let outcome: GraphFactBatch['processing'][number]['outcome'] = 'processed';
    const inputDiagnostics: GraphDiagnostic[] = [];
    let rules: readonly CodeownersRule[] = [];
    try {
      const bytes = await request.readInput(input, {
        maxBytes: MAX_CODEOWNERS_BYTES,
        signal: request.signal,
      });
      const decoded = parseRules(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (decoded.rules.length * candidateFiles.length > MAX_MATCH_OPERATIONS) {
        throw new Error('CODEOWNERS matching exceeds the admitted operation limit.');
      }
      rules = decoded.rules;
      for (const line of decoded.invalidLines) {
        unknownZones.push({
          code: 'graph.codeowners-rule-invalid',
          scope: `${input.locator}#L${line}`,
          reason: 'The CODEOWNERS rule could not be represented by the portable matcher.',
        });
        outcome = 'unsupported';
      }
    } catch (error) {
      const item: GraphDiagnostic = {
        code: 'graph.codeowners-document-invalid',
        severity: 'warning',
        path: input.locator,
        message: error instanceof Error ? error.message : 'CODEOWNERS could not be analyzed.',
      };
      diagnostics.push(item);
      inputDiagnostics.push(item);
      unknownZones.push({
        code: 'graph.codeowners-ownership-unknown',
        scope: input.locator,
        reason: 'Repository ownership could not be extracted within the admitted boundary.',
      });
      outcome = 'failed';
      rules = [];
    }
    processing.push({
      input: { locator: input.locator, digest: input.digest },
      provider: { id: manifest.id, version: manifest.version },
      stage: { id: 'codeowners-matching', version: manifest.version },
      outcome,
      ...(outcome === 'processed' ? { outputDigest: input.digest } : {}),
      diagnostics: inputDiagnostics,
    });
    parsed.push({ input, rules, outcome });
  }

  yield {
    contract: GRAPH_FACT_BATCH_CONTRACT,
    provider: { id: manifest.id, version: manifest.version },
    batchId: encodeProviderCountBatchIdentity(manifest.id, inputs.length),
    scope: request.scope,
    inputs: inputs.map((input) => ({ locator: input.locator, digest: input.digest })),
    facts: [],
    diagnostics,
    coverage: [
      {
        dimension: 'codeowners-files',
        observed: processing.filter((entry) => entry.outcome === 'processed').length,
        expected: inputs.length,
      },
    ],
    unknownZones,
    unsupportedZones: [],
    redaction: { policy: 'portable-default', redacted: 0, omitted: 0 },
    status: processing.some((entry) => entry.outcome !== 'processed') ? 'partial' : 'complete',
    processing,
  };

  let produced = 0;
  for (const [inputIndex, entry] of parsed.entries()) {
    if (entry.outcome === 'failed') continue;
    const inputRecord = processing[inputIndex];
    if (!inputRecord) continue;
    const buffer = new BoundedSemanticBuffer({
      providerId: manifest.id,
      sourceLocator: entry.input.locator,
    });
    const input = {
      locator: entry.input.locator,
      digest: entry.input.digest,
    };
    let factIndex = 0;
    const pending: GraphFactBatch[] = [];
    const emit = (fact: GraphWorkspaceFact): void => {
      const flushed = buffer.push(fact);
      if (!flushed || flushed.length === 0) return;
      const batch = factBatch(
        manifest,
        request,
        input,
        inputRecord,
        flushed,
        buffer.nextSubpartition - 1
      );
      pending.push(batch);
    };
    for (const candidate of candidateFiles) {
      if (request.signal?.aborted) throw new Error('CODEOWNERS collection was cancelled.');
      let selected: CodeownersRule | undefined;
      for (const rule of entry.rules) {
        if (rule.expression.test(candidate.locator)) selected = rule;
      }
      if (!selected) continue;
      const fileIdentity = await request.resolveIdentity({
        namespace: 'workspai',
        kind: 'file',
        relativeLocator: candidate.locator,
        caseSensitivity: 'sensitive',
        scope: request.scope,
      });
      if (!fileIdentity.accepted) throw new Error('Owned file identity could not be resolved.');
      for (const owner of selected.owners) {
        if (produced >= MAX_FACTS) throw new Error('CODEOWNERS fact limit exceeded.');
        produced += 1;
        const kind = ownershipKind(owner);
        const ownerIdentity = await request.resolveIdentity({
          namespace: 'codeowners',
          kind,
          relativeLocator: `${kind}s/${encodeURIComponent(owner)}`,
          caseSensitivity: 'insensitive',
          scope: request.scope,
        });
        if (!ownerIdentity.accepted) throw new Error('CODEOWNERS identity could not be resolved.');
        emit({
          factId: `fact:codeowners:${String(inputIndex).padStart(8, '0')}:${String(factIndex++).padStart(8, '0')}:${entry.input.digest.value}`,
          factType: 'ownership.codeowners',
          subject: fileIdentity.value.reference,
          predicate: 'owned-by',
          object: ownerIdentity.value.reference,
          scope: request.scope,
          evidence: [
            {
              id: `evidence:codeowners:${String(inputIndex).padStart(8, '0')}:line:${selected.sourceLine}`,
              sourceKind: 'ownership-declaration',
              relativeLocator: entry.input.locator,
              digest: entry.input.digest,
            },
          ],
          provenance: { id: manifest.id, version: manifest.version },
          derivation: 'extracted',
          authority: 'declared',
          confidence: 1,
          freshness: { status: 'current' },
          truthLifecycle: { invalidatedBy: ['input-change', 'deletion', 'provider-change'] },
          observedAt: request.observedAt,
          partitionOwner: { locator: entry.input.locator, observationOrigin: 'build-clock' },
          inputDigest: entry.input.digest,
          unknownZones: [],
          extensions: {
            'workspai.graph.codeowners.rule': selected.pattern,
            'workspai.graph.codeowners.line': selected.sourceLine,
          },
        });
        for (const batch of pending.splice(0, pending.length)) yield batch;
      }
    }
    const tail = buffer.finish();
    if (tail && tail.length > 0) {
      const batch = factBatch(
        manifest,
        request,
        input,
        inputRecord,
        tail,
        buffer.nextSubpartition - 1
      );
      yield batch;
    }
  }
}

async function joinCodeownersBatches(
  batches: AsyncIterable<GraphFactBatch>
): Promise<GraphFactBatch> {
  let receipt: GraphFactBatch | undefined;
  const facts: GraphWorkspaceFact[] = [];
  for await (const batch of batches) {
    if (batch.facts.length === 0 && batch.coverage.length > 0) {
      receipt = batch;
      continue;
    }
    facts.push(...batch.facts);
  }
  if (!receipt) throw new Error('codeowners stream did not emit a receipt');
  return { ...receipt, facts };
}

export function createCodeownersOracleProvider(): GraphProviderRuntime {
  const manifest = {
    contract: GRAPH_PROVIDER_MANIFEST_CONTRACT,
    id: CODEOWNERS_PROVIDER_ID,
    version: '0.1.0-candidate',
    displayName: 'CODEOWNERS file ownership',
    determinism: 'deterministic' as const,
    capabilities: {
      entityKinds: ['file', 'owner', 'team'],
      relationKinds: ['owned-by', 'reviewed-by'],
      relationSemantics: ['declarative'] as const,
      factFamilies: ['ownership.codeowners'],
      allowedClaims: ['declared'],
    },
    permissions: {
      filesystem: 'read' as const,
      network: 'deny' as const,
      process: 'deny' as const,
      credentials: 'deny' as const,
    },
    limits: { maxDurationMs: 30_000, maxFacts: MAX_FACTS, maxInputBytes: MAX_CODEOWNERS_BYTES },
    contractVersions: [GRAPH_FACT_BATCH_CONTRACT.version],
    supportedInputs: ['github-codeowners'],
    incremental: 'input' as const,
    identitySchemes: [GRAPH_IDENTITY_SCHEME],
  };

  return {
    manifest,
    detect: (request) => ({
      contract: GRAPH_PROVIDER_DETECTION_CONTRACT,
      provider: { id: manifest.id, version: manifest.version },
      status: request.availableInputs.some(isCodeowners) ? 'applicable' : 'not-applicable',
      matchedInputs: request.availableInputs.some(isCodeowners) ? ['github-codeowners'] : [],
      missingPermissions: [],
      diagnostics: [],
    }),
    partitionStream: (request) => streamCodeownersBatches(manifest, request),
    collect: (request) => joinCodeownersBatches(streamCodeownersBatches(manifest, request)),
  };
}
