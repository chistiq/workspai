import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import {
  decodeProjectResponse,
  openSourcePipelineSession,
  packSourcePipelineBind,
  packSourcePipelineFinalize,
  packSourcePipelineProject,
  packSourcePipelinePut,
} from '../../src/providers/source-pipeline-native.js';

function digest(source: string): string {
  return createHash('sha256').update(source).digest('hex');
}

describe('source pipeline SP1 retained session', () => {
  it('analyzes duplicate content once and projects distinct locator facts', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native?.openSourcePipelineSession || !native.sourcePipelineCommand) {
      // Pre-rebuild tree: export not yet present in packaged WASM.
      expect(native?.openSourcePipelineSession).toBeTypeOf('undefined');
      return;
    }
    const session = openSourcePipelineSession(native);
    try {
      const source =
        "import 'external-package';\nexport * from './local.js';\nexport function alpha() { return 1; }\n";
      const dig = digest(source);
      session.put(dig, 'node', source);
      session.put(dig, 'node', source);
      session.bind('src/a.ts', {
        contentDigestHex: dig,
        language: 'node',
        scope: { kind: 'project', projectIds: ['demo'] },
        providerId: 'workspai.graph.provider.source-declarations',
        providerVersion: '0.1.0-candidate',
        inputIndex: 0,
        digestAlgorithm: 'sha256',
        digestValue: dig,
        inputDigest: { algorithm: 'sha256', value: dig },
      });
      session.bind('src/b.ts', {
        contentDigestHex: dig,
        language: 'node',
        scope: { kind: 'project', projectIds: ['demo'] },
        providerId: 'workspai.graph.provider.source-declarations',
        providerVersion: '0.1.0-candidate',
        inputIndex: 1,
        digestAlgorithm: 'sha256',
        digestValue: dig,
        inputDigest: { algorithm: 'sha256', value: dig },
      });
      session.finalize();
      const a = session.project('src/a.ts');
      const b = session.project('src/b.ts');
      expect(a.moduleSpecifiers).toEqual(['./local.js', 'external-package']);
      expect(a.factCount).toBeGreaterThan(0);
      expect(b.factCount).toBeGreaterThan(0);
      expect(a.factIds[0]).not.toBe(b.factIds[0]);
      expect(a.bytes[0]).toBe(0x57); // WGF…
      expect(packSourcePipelinePut(session.handle, dig, 'node', source).byteLength).toBeGreaterThan(
        16
      );
      expect(packSourcePipelineFinalize(session.handle).byteLength).toBe(16);
      expect(packSourcePipelineProject(session.handle, 'src/a.ts').byteLength).toBeGreaterThan(16);
      expect(
        packSourcePipelineBind(session.handle, 'src/c.ts', {
          contentDigestHex: dig,
          language: 'node',
          scope: { kind: 'project', projectIds: ['demo'] },
          providerId: 'p',
          providerVersion: '1',
          inputIndex: 2,
          digestAlgorithm: 'sha256',
          digestValue: dig,
          inputDigest: { algorithm: 'sha256', value: dig },
        }).byteLength
      ).toBeGreaterThan(16);
    } finally {
      session.release();
    }
  });

  it('binds Python calls through an imported module singleton to its declared method', async () => {
    const native = await loadNodeBundledGraphNativePort();
    expect(native?.openSourcePipelineSession).toBeTypeOf('function');
    expect(native?.canonicalizeFactBatch).toBeTypeOf('function');
    if (!native?.canonicalizeFactBatch) throw new Error('missing native canonicalizer');

    const session = openSourcePipelineSession(native);
    try {
      const models = [
        'class ModelInfoManager:',
        '    async def get_model_from_cached_json_db(self, name):',
        '        return name',
        '    def get_model_info(self, name):',
        '        return name',
        '',
        'model_info_manager = ModelInfoManager()',
        '',
      ].join('\n');
      const analytics = [
        'from aider.models import model_info_manager',
        '',
        'def track(name):',
        '    return model_info_manager.get_model_from_cached_json_db(name)',
        '',
        'def lookup_info(name):',
        '    return model_info_manager.get_model_info(name)',
        '',
        'def unrelated(name):',
        '    return another_manager.get_model_from_cached_json_db(name)',
        '',
      ].join('\n');
      const modelsDigest = digest(models);
      const analyticsDigest = digest(analytics);
      session.put(modelsDigest, 'python', models);
      session.put(analyticsDigest, 'python', analytics);
      const binding = (contentDigestHex: string, inputIndex: number) => ({
        contentDigestHex,
        language: 'python' as const,
        scope: { kind: 'project' as const, projectIds: ['aider-fixture'] },
        providerId: 'workspai.graph.provider.source-declarations',
        providerVersion: '0.1.0-candidate',
        inputIndex,
        digestAlgorithm: 'sha256' as const,
        digestValue: contentDigestHex,
        inputDigest: { algorithm: 'sha256' as const, value: contentDigestHex },
      });
      session.bind('aider/models.py', binding(modelsDigest, 0));
      session.bind('aider/analytics.py', binding(analyticsDigest, 1));
      session.finalize();

      const modelBatch = session.project('aider/models.py');
      const analyticsBatch = session.project('aider/analytics.py');
      const modelResult = native.canonicalizeFactBatch(modelBatch.bytes);
      const analyticsResult = native.canonicalizeFactBatch(analyticsBatch.bytes);
      expect(modelResult.status).toBe('complete');
      expect(analyticsResult.status).toBe('complete');
      const modelFacts = modelResult.canonical.map(
        (fact) =>
          JSON.parse(fact) as {
            factType: string;
            extensions?: Record<string, unknown>;
            object?: { id?: string };
          }
      );
      const analyticsFacts = analyticsResult.canonical.map(
        (fact) =>
          JSON.parse(fact) as {
            factType: string;
            extensions?: Record<string, unknown>;
            object?: { id?: string };
          }
      );
      const method = modelFacts.find(
        (fact) =>
          fact.factType === 'source.declaration' &&
          fact.extensions?.symbolName === 'get_model_from_cached_json_db'
      );
      const call = analyticsFacts.find(
        (fact) =>
          fact.factType === 'source.call' &&
          fact.extensions?.calleeName === 'get_model_from_cached_json_db'
      );
      const calls = analyticsFacts.filter((fact) => fact.factType === 'source.call');
      expect(calls).toHaveLength(2);
      expect(method?.object?.id).toBeTruthy();
      const methodNames = modelFacts
        .filter((fact) => fact.factType === 'source.declaration')
        .map((fact) => fact.extensions?.symbolName);
      expect(methodNames).toContain('get_model_info');
      expect(calls.map((fact) => fact.object?.id)).toEqual(
        expect.arrayContaining(
          modelFacts
            .filter(
              (fact) =>
                fact.factType === 'source.declaration' &&
                ['get_model_info', 'get_model_from_cached_json_db'].includes(
                  String(fact.extensions?.symbolName)
                )
            )
            .map((fact) => fact.object?.id)
        )
      );
      expect(call?.object?.id).toBe(method?.object?.id);
    } finally {
      session.release();
    }
  });

  it('binds methods on an imported Python singleton initialized from a local class', async () => {
    const native = await loadNodeBundledGraphNativePort();
    expect(native?.openSourcePipelineSession).toBeTypeOf('function');
    expect(native?.canonicalizeFactBatch).toBeTypeOf('function');
    if (!native?.canonicalizeFactBatch) throw new Error('missing native canonicalizer');

    const session = openSourcePipelineSession(native);
    try {
      const llm = [
        'class LazyLiteLLM:',
        '    def _load_litellm(self):',
        '        return None',
        '',
        'litellm = LazyLiteLLM()',
        '',
      ].join('\n');
      const main = [
        'from aider.llm import litellm',
        '',
        'def configure():',
        '    litellm._load_litellm()',
        '',
      ].join('\n');
      const llmDigest = digest(llm);
      const mainDigest = digest(main);
      session.put(llmDigest, 'python', llm);
      session.put(mainDigest, 'python', main);
      const binding = (contentDigestHex: string, inputIndex: number) => ({
        contentDigestHex,
        language: 'python' as const,
        scope: { kind: 'project' as const, projectIds: ['aider-lazy-singleton'] },
        providerId: 'workspai.graph.provider.source-declarations',
        providerVersion: '0.1.0-candidate',
        inputIndex,
        digestAlgorithm: 'sha256' as const,
        digestValue: contentDigestHex,
        inputDigest: { algorithm: 'sha256' as const, value: contentDigestHex },
      });
      session.bind('aider/llm.py', binding(llmDigest, 0));
      session.bind('aider/main.py', binding(mainDigest, 1));
      session.finalize();

      const llmFacts = native.canonicalizeFactBatch!(session.project('aider/llm.py').bytes);
      const mainFacts = native.canonicalizeFactBatch!(session.project('aider/main.py').bytes);
      expect(llmFacts.status).toBe('complete');
      expect(mainFacts.status).toBe('complete');
      const declaration = llmFacts.canonical
        .map(
          (fact) =>
            JSON.parse(fact) as {
              factType: string;
              extensions?: Record<string, unknown>;
              object?: { id?: string };
            }
        )
        .find(
          (fact) =>
            fact.factType === 'source.declaration' &&
            fact.extensions?.symbolName === '_load_litellm'
        );
      const call = mainFacts.canonical
        .map(
          (fact) =>
            JSON.parse(fact) as {
              factType: string;
              extensions?: Record<string, unknown>;
              object?: { id?: string };
            }
        )
        .find(
          (fact) =>
            fact.factType === 'source.call' && fact.extensions?.calleeName === '_load_litellm'
        );
      expect(call?.object?.id).toBe(declaration?.object?.id);
      expect(declaration?.object?.id).toBeTruthy();
    } finally {
      session.release();
    }
  });

  it('binds aliased imports by their local name without claiming the exported name', async () => {
    const native = await loadNodeBundledGraphNativePort();
    expect(native?.openSourcePipelineSession).toBeTypeOf('function');
    expect(native?.canonicalizeFactBatch).toBeTypeOf('function');
    if (!native?.canonicalizeFactBatch) throw new Error('missing native canonicalizer');

    const session = openSourcePipelineSession(native);
    try {
      const drive = 'export function callTool() { return "drive"; }\n';
      const mcp = 'export function callTool() { return "mcp"; }\n';
      const consumer = [
        "import { callTool } from './google-drive-rest';",
        "import { callTool as mcpCallTool } from './mcp';",
        'callTool();',
        '',
      ].join('\n');
      const sources = [drive, mcp, consumer];
      const digests = sources.map(digest);
      sources.forEach((source, index) => session.put(digests[index]!, 'node', source));
      const binding = (contentDigestHex: string, inputIndex: number) => ({
        contentDigestHex,
        language: 'node' as const,
        scope: { kind: 'project' as const, projectIds: ['import-alias-fixture'] },
        providerId: 'workspai.graph.provider.source-declarations',
        providerVersion: '0.1.0-candidate',
        inputIndex,
        digestAlgorithm: 'sha256' as const,
        digestValue: contentDigestHex,
        inputDigest: { algorithm: 'sha256' as const, value: contentDigestHex },
      });
      session.bind('src/google-drive-rest.ts', binding(digests[0]!, 0));
      session.bind('src/mcp.ts', binding(digests[1]!, 1));
      session.bind('src/consumer.ts', binding(digests[2]!, 2));
      session.finalize();

      const canonicalize = (locator: string) => {
        const result = native.canonicalizeFactBatch!(session.project(locator).bytes);
        expect(result.status).toBe('complete');
        return result.canonical.map(
          (fact) =>
            JSON.parse(fact) as {
              factType: string;
              factId: string;
              object?: { id?: string };
              extensions?: Record<string, unknown>;
            }
        );
      };
      const driveFacts = canonicalize('src/google-drive-rest.ts');
      const mcpFacts = canonicalize('src/mcp.ts');
      const consumerFacts = canonicalize('src/consumer.ts');
      const declarationId = (facts: typeof driveFacts) =>
        facts.find(
          (fact) =>
            fact.factType === 'source.declaration' && fact.extensions?.symbolName === 'callTool'
        )?.object?.id;
      const driveCallToolId = declarationId(driveFacts);
      const mcpCallToolId = declarationId(mcpFacts);
      const calls = consumerFacts.filter((fact) => fact.factType === 'source.call');
      expect(driveCallToolId).toBeTruthy();
      expect(mcpCallToolId).toBeTruthy();
      expect(driveCallToolId).not.toBe(mcpCallToolId);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.object?.id).toBe(driveCallToolId);
    } finally {
      session.release();
    }
  });

  it('scopes Python singleton shadowing to the function that declares the parameter', async () => {
    const native = await loadNodeBundledGraphNativePort();
    expect(native?.openSourcePipelineSession).toBeTypeOf('function');
    if (!native) throw new Error('missing native source pipeline');

    const session = openSourcePipelineSession(native);
    try {
      const models = [
        'class ModelInfoManager:',
        '    async def get_model_info(self, name):',
        '        return name',
        '',
        'model_info_manager = ModelInfoManager()',
        '',
      ].join('\n');
      const consumer = [
        'from .models import model_info_manager',
        '',
        'def lookup(',
        '    model_info_manager,',
        '    name,',
        '):',
        '    return model_info_manager.get_model_info(name)',
        '',
        'def lookup_global(name):',
        '    return model_info_manager.get_model_info(name)',
        '',
      ].join('\n');
      const modelsDigest = digest(models);
      const consumerDigest = digest(consumer);
      session.put(modelsDigest, 'python', models);
      session.put(consumerDigest, 'python', consumer);
      const binding = (contentDigestHex: string, inputIndex: number) => ({
        contentDigestHex,
        language: 'python' as const,
        scope: { kind: 'project' as const, projectIds: ['aider-shadow-fixture'] },
        providerId: 'workspai.graph.provider.source-declarations',
        providerVersion: '0.1.0-candidate',
        inputIndex,
        digestAlgorithm: 'sha256' as const,
        digestValue: contentDigestHex,
        inputDigest: { algorithm: 'sha256' as const, value: contentDigestHex },
      });
      session.bind('aider/models.py', binding(modelsDigest, 0));
      session.bind('aider/consumer.py', binding(consumerDigest, 1));
      session.finalize();

      const result = native.canonicalizeFactBatch!(session.project('aider/consumer.py').bytes);
      expect(result.status).toBe('complete');
      expect(
        result.canonical.filter((fact) => fact.includes('"factType":"source.call"'))
      ).toHaveLength(1);
    } finally {
      session.release();
    }
  });

  it('rejects malformed SP4R lists and preserves overflow as non-authoritative', () => {
    const payload = new Uint8Array(44);
    payload.set([0x53, 0x50, 0x34, 0x52]);
    const view = new DataView(payload.buffer);
    view.setUint32(40, 0xffffffff, true);
    expect(decodeProjectResponse(payload).moduleSpecifiers).toBeUndefined();
    view.setUint32(40, 4097, true);
    expect(() => decodeProjectResponse(payload)).toThrow('source-pipeline-specifier-count');
    view.setUint32(40, 0, true);
    expect(decodeProjectResponse(payload).moduleSpecifiers).toEqual([]);
    expect(() => decodeProjectResponse(new Uint8Array([...payload, 1]))).toThrow(
      'source-pipeline-project-trailing'
    );
    payload[2] = 0x31;
    expect(() => decodeProjectResponse(payload)).toThrow('source-pipeline-project-magic');
  });

  it('requires a complete SP5R computed-module flag and rejects reserved values', () => {
    const payload = new Uint8Array(48);
    payload.set([0x53, 0x50, 0x35, 0x52]);
    const view = new DataView(payload.buffer);
    expect(decodeProjectResponse(payload).computedModuleCall).toBe(false);
    view.setUint32(44, 1, true);
    expect(decodeProjectResponse(payload).computedModuleCall).toBe(true);
    view.setUint32(44, 2, true);
    expect(() => decodeProjectResponse(payload)).toThrow('source-pipeline-computed-module-flags');
    expect(() => decodeProjectResponse(payload.subarray(0, 44))).toThrow(
      'source-pipeline-project-truncated'
    );
  });

  it('requires authoritative SP6R coverage and rejects malformed counters', () => {
    const payload = new Uint8Array(56);
    payload.set([0x53, 0x50, 0x36, 0x52]);
    const view = new DataView(payload.buffer);
    view.setUint32(48, 7, true);
    view.setUint32(52, 9, true);
    expect(decodeProjectResponse(payload).quality).toMatchObject({
      externalCalls: 7,
      excludedCalls: 9,
    });
    expect(() => decodeProjectResponse(payload.subarray(0, 55))).toThrow(
      'source-pipeline-project-truncated'
    );
    view.setUint32(48, 262144, true);
    expect(() => decodeProjectResponse(payload)).toThrow('source-pipeline-quality-count');
    view.setUint32(48, 0, true);
    view.setUint32(24, 1, true);
    expect(() => decodeProjectResponse(payload)).toThrow('source-pipeline-quality-count');
    payload[2] = 0x35;
    expect(decodeProjectResponse(payload.subarray(0, 48)).quality.externalCalls).toBeUndefined();
    expect(decodeProjectResponse(payload.subarray(0, 48)).quality.excludedCalls).toBeUndefined();
  });

  it('requires an explicit SP7R bounded-analysis truncation flag', () => {
    const payload = new Uint8Array(60);
    payload.set([0x53, 0x50, 0x37, 0x52]);
    const view = new DataView(payload.buffer);
    expect(decodeProjectResponse(payload).quality.analysisTruncated).toBe(false);
    view.setUint32(56, 1, true);
    expect(decodeProjectResponse(payload).quality.analysisTruncated).toBe(true);
    view.setUint32(56, 2, true);
    expect(() => decodeProjectResponse(payload)).toThrow('source-pipeline-quality-flags');
    expect(() => decodeProjectResponse(payload.subarray(0, 59))).toThrow(
      'source-pipeline-project-truncated'
    );
  });

  it('rejects impossible quality counters and obsolete responses', () => {
    const payload = new Uint8Array(44);
    payload.set([0x53, 0x50, 0x34, 0x52]);
    const view = new DataView(payload.buffer);
    view.setUint32(8, 1, true);
    expect(() => decodeProjectResponse(payload)).toThrow('source-pipeline-quality-count');
    view.setUint32(4, 1, true);
    view.setUint32(20, 1, true);
    expect(() => decodeProjectResponse(payload)).toThrow('source-pipeline-quality-count');
    view.setUint32(8, 0, true);
    view.setUint32(20, 0, true);
    expect(decodeProjectResponse(payload).quality.discoveredSymbols).toBe(1);
    payload[2] = 0x32;
    expect(() => decodeProjectResponse(payload)).toThrow('source-pipeline-project-magic');
  });

  it('rejects invalid generated flags and generated call counters', () => {
    const payload = new Uint8Array(44);
    payload.set([0x53, 0x50, 0x34, 0x52]);
    const view = new DataView(payload.buffer);
    view.setUint32(24, 2, true);
    expect(() => decodeProjectResponse(payload)).toThrow('source-pipeline-quality-flags');
    view.setUint32(24, 1, true);
    view.setUint32(28, 1, true);
    expect(() => decodeProjectResponse(payload)).toThrow('source-pipeline-quality-count');
    view.setUint32(28, 0, true);
    expect(decodeProjectResponse(payload).quality.generated).toBe(true);
    expect(() => decodeProjectResponse(payload.subarray(0, 43))).toThrow(
      'source-pipeline-project-truncated'
    );
  });

  it('reports native symbol/call truncation without rescanning in the host', async () => {
    const native = await loadNodeBundledGraphNativePort();
    expect(native?.sourcePipelineCommand).toBeTypeOf('function');
    const session = openSourcePipelineSession(native!);
    try {
      const source =
        Array.from({ length: 2_051 }, (_, i) => `export function f${i}() {}`).join('\n') +
        '\n' +
        'f0();\n'.repeat(515);
      const value = digest(source);
      session.put(value, 'node', source);
      session.bind('src/limits.ts', {
        contentDigestHex: value,
        language: 'node',
        scope: { kind: 'workspace' },
        providerId: 'p',
        providerVersion: '1',
        inputIndex: 0,
        digestAlgorithm: 'sha256',
        digestValue: value,
        inputDigest: { algorithm: 'sha256', value },
      });
      session.finalize();
      expect(session.project('src/limits.ts').quality).toEqual({
        generated: false,
        analysisTruncated: false,
        indexedSymbols: 2_048,
        ambiguousCalls: 0,
        discoveredSymbols: 2_051,
        emittedSymbols: 2_048,
        emittedCalls: 512,
        truncatedCalls: 3,
        externalCalls: 0,
        excludedCalls: 2_051,
      });
    } finally {
      session.release();
    }
  });

  it('retains a bounded declaration prefix and reports scanner truncation', async () => {
    const native = await loadNodeBundledGraphNativePort();
    expect(native?.sourcePipelineCommand).toBeTypeOf('function');
    const session = openSourcePipelineSession(native!);
    try {
      const source = Array.from(
        { length: 16_385 },
        (_, index) => `function bounded_${index}() {}`
      ).join('\n');
      const value = digest(source);
      session.put(value, 'node', source);
      session.bind('src/large.ts', {
        contentDigestHex: value,
        language: 'node',
        scope: { kind: 'workspace' },
        providerId: 'p',
        providerVersion: '1',
        inputIndex: 0,
        digestAlgorithm: 'sha256',
        digestValue: value,
        inputDigest: { algorithm: 'sha256', value },
      });
      session.finalize();
      const projected = session.project('src/large.ts');
      expect(projected.quality.analysisTruncated).toBe(true);
      expect(projected.quality.discoveredSymbols).toBe(16_384);
      expect(projected.quality.indexedSymbols).toBe(2_048);
      expect(projected.quality.emittedSymbols).toBe(2_048);
      expect(projected.factCount).toBeGreaterThan(0);
    } finally {
      session.release();
    }
  });

  it('makes over-limit module lists non-authoritative instead of truncating', async () => {
    const native = await loadNodeBundledGraphNativePort();
    expect(native?.sourcePipelineCommand).toBeTypeOf('function');
    const session = openSourcePipelineSession(native!);
    try {
      const source = Array.from({ length: 4100 }, (_, i) => `import 'pkg-${i}';`).join('\n');
      const value = digest(source);
      session.put(value, 'node', source);
      session.bind('src/overflow.ts', {
        contentDigestHex: value,
        language: 'node',
        scope: { kind: 'workspace' },
        providerId: 'p',
        providerVersion: '1',
        inputIndex: 0,
        digestAlgorithm: 'sha256',
        digestValue: value,
        inputDigest: { algorithm: 'sha256', value },
      });
      session.finalize();
      expect(session.project('src/overflow.ts').moduleSpecifiers).toBeUndefined();
    } finally {
      session.release();
    }
  });

  it('rejects stale handles after release', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native?.openSourcePipelineSession || !native.sourcePipelineCommand) return;
    const session = openSourcePipelineSession(native);
    const handle = session.handle;
    session.release();
    const result = native.sourcePipelineCommand!(packSourcePipelineFinalize(handle));
    expect(result.status).not.toBe('complete');
  });

  it('rejects retained-source byte budget without complete status', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native?.openSourcePipelineSession || !native.sourcePipelineCommand) return;
    const session = openSourcePipelineSession(native);
    try {
      // Host request packing rejects above its wire budget before WASM; either
      // layer must fail closed (throw) — never return status complete.
      const oversized = 'x'.repeat(32 * 1024 * 1024 + 1);
      const dig = digest(oversized);
      expect(() => session.put(dig, 'node', oversized)).toThrow(
        /source-pipeline-request-budget|GRAPH_NATIVE_SOURCE_PIPELINE_LIMIT|source-pipeline-command/
      );
    } finally {
      session.release();
    }
  });
});

it('keeps two actual WASM pipeline handles isolated across interleaved work', async () => {
  const native = await loadNodeBundledGraphNativePort();
  expect(native?.sourcePipelineCommand).toBeTypeOf('function');
  if (!native) throw new Error('missing native');
  const a = openSourcePipelineSession(native),
    b = openSourcePipelineSession(native);
  try {
    const sources = ['export function alpha() {}\n', 'export function beta() {}\n'];
    for (const [i, session] of [a, b].entries()) {
      const source = sources[i]!,
        value = digest(source);
      session.put(value, 'node', source);
      session.bind('src/shared.ts', {
        contentDigestHex: value,
        language: 'node',
        scope: { kind: 'project', projectIds: [i === 0 ? 'one' : 'two'] },
        providerId: 'workspai.graph.provider.source-declarations',
        providerVersion: '0.1.1-candidate',
        inputIndex: 0,
        digestAlgorithm: 'sha256',
        digestValue: value,
        inputDigest: { algorithm: 'sha256', value },
      });
    }
    b.finalize();
    a.finalize();
    const pa = a.project('src/shared.ts'),
      pb = b.project('src/shared.ts');
    const ca = native.canonicalizeFactBatch?.(pa.bytes),
      cb = native.canonicalizeFactBatch?.(pb.bytes);
    expect(ca?.status).toBe('complete');
    expect(cb?.status).toBe('complete');
    expect(ca?.canonical[0]).toContain('alpha');
    expect(cb?.canonical[0]).toContain('beta');
    b.release();
    expect(a.project('src/shared.ts').factCount).toBe(pa.factCount);
  } finally {
    a.release();
    b.release();
  }
});
