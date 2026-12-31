import { describe, expect, it } from 'vitest';
import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import type { GraphNativePort } from '../../src/ports/index.js';
import {
  projectCodeownersNative,
  matchCodeownersNative,
} from '../../src/providers/codeowners-native.js';
import {
  parseProtobufDocumentNative,
  projectProtobufDocumentNative,
} from '../../src/providers/protobuf-topology-native.js';
import { projectComposeRepositoryNative } from '../../src/providers/compose-topology-native.js';
import {
  projectPackageManifestNative,
  parsePackageManifestNative,
} from '../../src/providers/package-manifest-native.js';
import {
  projectEcosystemManifestNative,
  parseEcosystemManifestNative,
} from '../../src/providers/ecosystem-manifest-native.js';
import {
  parseOpenApiContractNative,
  projectOpenApiContractNative,
} from '../../src/providers/openapi-contract-native.js';
import {
  parseGraphqlContractNative,
  projectGraphqlContractNative,
} from '../../src/providers/graphql-contract-native.js';
import { projectPythonScriptsNative } from '../../src/providers/python-scripts-native.js';
import {
  projectBuildTopologyNative,
  selectBuildInputsNative,
} from '../../src/providers/build-topology-native.js';
import {
  projectSourceEntrypointNative,
  selectSourceEntrypointsNative,
} from '../../src/providers/source-entrypoints-compact-native.js';
import {
  detectSourceLanguageNative,
  projectSourceLanguageNative,
} from '../../src/providers/source-language-compact-native.js';
import { scanLanguageImportsNative } from '../../src/providers/language-imports-compact-native.js';
import {
  projectEcmascriptImportsCompactNative,
  scanEcmascriptImportsNative,
  openEcmascriptImportSession,
} from '../../src/providers/ecmascript-imports-compact-native.js';
import {
  scanApiBindingsNative,
  scanApiBindingsBatchNative,
  adjudicateApiBindingsNative,
  projectApiBindingsNative,
} from '../../src/providers/api-implementation-binding-native.js';

const digest = { algorithm: 'sha256' as const, value: 'ab'.repeat(32) };
const scope = { kind: 'project' as const, projectIds: ['app'] as [string] };
function context(locator: string) {
  const input = { locator, digest, mediaType: 'text/plain', byteLength: 123 };
  return {
    locator,
    input,
    digest,
    inputDigest: digest,
    scope,
    providerId: 'test-provider',
    providerVersion: '1',
    inputIndex: 0,
    remaining: 5000,
  };
}
type Read = (p: GraphNativePort) => unknown;

// Capture an actual Rust response, then replay only the decoder. A truncated
// record must never produce a partial set of facts.
function checkFrames(native: GraphNativePort, read: Read, invalidOffsets: number[] = []) {
  const frames: Uint8Array[] = [];
  const expected = read({
    ...native,
    sourcePipelineCommand(request) {
      const response = native.sourcePipelineCommand!(request);
      if (response.bytes) frames.push(response.bytes.slice());
      return response;
    },
  });
  const frame = frames.pop();
  function reply(bytes: Uint8Array) {
    let index = 0;
    return {
      sourcePipelineCommand: () => ({
        status: 'complete',
        bytes: frames[index++] ?? Uint8Array.from(bytes),
      }),
    } as unknown as GraphNativePort;
  }
  if (!frame) throw new Error('missing Rust response');
  const bytes = Buffer.from(frame);
  expect(read(reply(bytes))).toEqual(expected);
  const reject = (data: Buffer, label: string) => expect(() => read(reply(data)), label).toThrow();
  const name = bytes.toString('ascii', 0, 4);
  // Sample the body of large compact batches and cover each control word.
  for (let n = 0; n < bytes.length; n += n < 64 ? 1 : Math.max(1, Math.floor(bytes.length / 16))) {
    reject(bytes.subarray(0, n), name + ' truncated at ' + n);
  }
  reject(bytes.subarray(0, -1), name + ' missing final byte');
  reject(Buffer.concat([bytes, Buffer.alloc(1)]), name + ' trailing byte');
  for (const offset of [0, ...invalidOffsets]) {
    const damaged = Buffer.from(bytes);
    damaged.fill(255, offset, Math.min(bytes.length, offset + 4));
    reject(damaged, name + ' corrupt field at ' + offset);
  }
  return bytes;
}
const proto = Buffer.from(
  'syntax = "proto3";\npackage demo;\nimport "base.proto";\nmessage Item {}\nservice Items { rpc Get(Item) returns (Item); }'
);
const manifest = Buffer.from(
  '{"name":"app","dependencies":{"dep":"1"},"scripts":{"start":"node index.js"}}'
);
const cargo = Buffer.from(
  '[package]\nname = "demo"\nversion = "1.0.0"\n[dependencies]\nserde = "1"\n'
);
const api = Buffer.from(
  '{"openapi":"3.0.3","info":{"title":"Demo","version":"1"},"paths":{"/items":{"get":{"operationId":"listItems","responses":{}}}}}'
);
const schema = Buffer.from('type Query { item: String }');
const files = ['src/main.ts', 'CMakeLists.txt', 'src/lib.ts'];
const codeowners = Buffer.from('*.ts @team\n');
const operation = {
  operationId: 'listItems',
  title: 'Demo',
  route: '/items',
  method: 'GET',
  contractLocator: 'openapi.json',
};
const route = {
  locator: 'src/routes.ts',
  source:
    'import { Router } from "express";\nconst router = Router();\nfunction listItems() {}\nrouter.get("/items", listItems);',
};
const cases: [string, Read, number[]][] = [
  ['owners', (p) => matchCodeownersNative(p, codeowners, files), [4]],
  [
    'ownership projection',
    (p) => projectCodeownersNative(p, codeowners, files, context('CODEOWNERS')),
    [4, 8, 12, 16, 20, 24],
  ],
  ['protobuf', (p) => parseProtobufDocumentNative(p, proto), [4, 5]],
  [
    'protobuf projection',
    (p) => projectProtobufDocumentNative(p, proto, context('items.proto')),
    [4, 8, 12],
  ],
  [
    'compose',
    (p) =>
      projectComposeRepositoryNative(
        p,
        [
          {
            input: context('compose.yaml').input,
            inputIndex: 0,
            source: Buffer.from(
              'services:\n  db:\n    image: postgres\n  app:\n    depends_on: [db]\n    image: app\n'
            ),
          },
        ],
        context('compose.yaml')
      ),
    [4, 8, 12, 16],
  ],
  ['npm', (p) => parsePackageManifestNative(p, manifest), [4, 8]],
  ['cargo', (p) => parseEcosystemManifestNative(p, 'Cargo.toml', cargo), [4, 8]],
  ['OpenAPI', (p) => parseOpenApiContractNative(p, 'openapi.json', api), [4]],
  [
    'python scripts',
    (p) =>
      projectPythonScriptsNative(
        p,
        Buffer.from('[project.scripts]\nhello = "app:main"'),
        context('pyproject.toml')
      ),
    [4, 8],
  ],
  ['build selection', (p) => selectBuildInputsNative(p, files), [4, 8]],
  [
    'build projection',
    (p) => projectBuildTopologyNative(p, 'add_library(core src.cc)', context('CMakeLists.txt')),
    [4, 8],
  ],
  ['entrypoint selection', (p) => selectSourceEntrypointsNative(p, files), [4, 8]],
  [
    'entrypoint',
    (p) => projectSourceEntrypointNative(p, 'console.log("run")', context('src/main.ts')),
    [4],
  ],
  ['language selection', (p) => detectSourceLanguageNative(p, files), [4]],
  [
    'languages',
    (p) =>
      projectSourceLanguageNative(p, {
        ...context('src'),
        inputs: files.map((file) => context(file).input),
      }),
    [4, 8, 12, 16],
  ],
  [
    'language imports',
    (p) => scanLanguageImportsNative(p, 'from lib import x', 'python'),
    [4, 8, 12],
  ],
  ['API scan', (p) => scanApiBindingsNative(p, route.locator, route.source, [operation]), [4, 8]],
  ['API batch', (p) => scanApiBindingsBatchNative(p, [operation], [route]), [4, 8, 12, 16]],
  [
    'API binding',
    (p) =>
      projectApiBindingsNative(
        p,
        scope,
        'workspai.graph.provider.api-implementation-binding',
        '0.1.0-candidate',
        [{ ...operation, digest, locator: route.locator }]
      ),
    [4, 8, 12],
  ],
  [
    'API adjudication',
    (p) =>
      adjudicateApiBindingsNative(
        p,
        [operation, { ...operation, operationId: 'show' }, { ...operation, operationId: 'add' }],
        ['a.ts', 'b.ts'],
        [
          { sourceIndex: 0, operationIndex: 0 },
          { sourceIndex: 1, operationIndex: 1 },
          { sourceIndex: 0, operationIndex: 1 },
        ]
      ),
    [4, 8, 12, 16, 20, 24, 28],
  ],
];
describe('native response validation', () => {
  it.each(cases)('rejects corrupt %s responses', async (_, read, offsets) => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('missing Rust port');
    checkFrames(native, read, offsets);
  });
  it('rejects partial projected plans across manifest and schema formats', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('missing Rust port');
    const npm = parsePackageManifestNative(native, manifest);
    checkFrames(
      native,
      (p) => projectPackageManifestNative(p, npm.plan, { ...context('package.json'), ...npm }),
      [4, 8, 12]
    );
    const rust = parseEcosystemManifestNative(native, 'Cargo.toml', cargo);
    checkFrames(
      native,
      (p) => projectEcosystemManifestNative(p, rust.plan, { ...context('Cargo.toml'), ...rust }),
      [4, 8, 12]
    );
    const openapi = parseOpenApiContractNative(native, 'openapi.json', api);
    checkFrames(
      native,
      (p) =>
        projectOpenApiContractNative(p, openapi.plan, openapi.localeOrder, context('openapi.json')),
      [4, 8, 12]
    );
    const plan = parseGraphqlContractNative(native, schema);
    checkFrames(
      native,
      (p) => projectGraphqlContractNative(p, plan, context('schema.graphql')),
      [4, 8]
    );
  });
  it('rejects truncated imports in a live source session', async () => {
    const native = await loadNodeBundledGraphNativePort();
    if (!native) throw new Error('missing Rust port');
    const handle = openEcmascriptImportSession(native, files);
    try {
      checkFrames(
        native,
        (p) => scanEcmascriptImportsNative(p, handle, 'import { foo } from "./lib";'),
        [4, 8, 12]
      );
      checkFrames(
        native,
        (p) =>
          projectEcmascriptImportsCompactNative(p, handle, {
            ...context('src/main.ts'),
            specifiers: ['./lib'],
          }),
        [4, 8, 12]
      );
    } finally {
      native.releaseSourcePipelineSession!(handle);
    }
  });
});
