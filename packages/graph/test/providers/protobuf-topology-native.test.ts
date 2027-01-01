import { describe, expect, it, vi } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { createProtobufTopologyProvider } from '../../src/providers/protobuf-topology.js';
import { parseProtobufDocumentNative } from '../../src/providers/protobuf-topology-native.js';
import type { GraphFactBatch } from '../../src/contracts/index.js';
import { parseProtobufDocument } from '../support/protobuf-topology-oracle.js';

describe('Rust-owned Protobuf parser', () => {
  it('accepts keyword field names while retaining nested enum and root service declarations', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('native engine required');
    const source =
      'package grpc.health.v1; message Request { string service = 1; string message = 2; string enum = 3; } message Response { enum State { UNKNOWN = 0; } State status = 1; } service Health { rpc Check(Request) returns(Response); }';
    expect(parseProtobufDocumentNative(native, new TextEncoder().encode(source))).toEqual({
      packageName: 'grpc.health.v1',
      imports: [],
      schemas: ['Request', 'Response', 'State'],
      services: [{ name: 'Health', methods: ['Check'] }],
    });
  });
  it('matches the frozen parser oracle for imports, nested schemas and RPCs', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('bundled Rust graph engine is required');
    const source = [
      '// comment with fake service Nope { rpc Ignore (X); }',
      'syntax = "proto3";',
      'package example.health;',
      'import public "google/protobuf/empty.proto";',
      'message Reply {',
      '  message Nested { string value = 1; }',
      '}',
      'enum State { STATE_UNSPECIFIED = 0; }',
      'service Health {',
      '  rpc Check (google.protobuf.Empty) returns (Reply);',
      '  rpc Watch (stream Reply) returns (stream Reply);',
      '}',
    ].join('\n');
    expect(parseProtobufDocumentNative(native, new TextEncoder().encode(source))).toEqual(
      parseProtobufDocument(source)
    );
  });

  it('fails closed on malformed source and oversized requests', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('bundled Rust graph engine is required');
    expect(() =>
      parseProtobufDocumentNative(native, new TextEncoder().encode('message Broken {'))
    ).toThrow();
    expect(() => parseProtobufDocumentNative(native, new Uint8Array(4 * 1024 * 1024 + 1))).toThrow(
      'protobuf-source-limit'
    );
  });

  it('projects protobuf identities and facts in Rust without invoking the TS identity resolver', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('bundled Rust graph engine is required');
    const source = new TextEncoder().encode(
      'package example.v1; import "common.proto"; message Request {} service Greeter { rpc Hello (Request) returns (Reply) {} }'
    );
    const input = {
      locator: 'api/service.proto',
      mediaType: 'text/plain',
      byteLength: source.byteLength,
      digest: { algorithm: 'sha256' as const, value: 'ab'.repeat(32) },
    };
    const resolveIdentity = vi.fn(() => {
      throw new Error('TypeScript identity path must not run');
    });
    const provider = createProtobufTopologyProvider({ native });
    const collect = provider.collect;
    if (!collect) throw new Error('protobuf collect entry is required');
    const result = (await collect({
      scope: { kind: 'project', projectIds: ['demo'] },
      inputs: [input],
      availableInputs: [input.locator],
      observedAt: '2026-10-18T00:00:00.000Z',
      signal: undefined,
      readInput: async () => source,
      resolveIdentity,
    } as never)) as GraphFactBatch;
    expect(result.facts).toHaveLength(7);
    expect(result.facts.map((fact) => fact.factId)).toEqual(
      Array.from(
        { length: 7 },
        (_, index) =>
          `fact:protobuf:00000000:${String(index).padStart(8, '0')}:${input.digest.value}`
      )
    );
    expect(resolveIdentity).not.toHaveBeenCalled();
    expect(result.status).toBe('complete');
  });
});
