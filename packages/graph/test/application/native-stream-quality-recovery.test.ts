import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  buildNodeRepoGraph,
  createGraphProductBuildSession,
} from '../../src/adapters/node/index.js';
import {
  compactPooledResidentJournal,
  disposeResidentSessions,
  restartPooledResidentSession,
} from '../../src/application/native-partition-session.js';
import { GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT } from '../../src/application/native-input-configuration.js';

const roots: string[] = [];
const prior = new Map<string, string | undefined>();
afterEach(async () => {
  await disposeResidentSessions();
  for (const [key, value] of prior) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  prior.clear();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

it('keeps zero-fact and receipt coverage identical across cold, warm and compact restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'native-stream-quality-'));
  roots.push(root);
  const journal = mkdtempSync(join(tmpdir(), 'native-stream-quality-journal-'));
  roots.push(journal);
  const snapshots = mkdtempSync(join(tmpdir(), 'native-stream-quality-snapshot-'));
  roots.push(snapshots);
  for (const [key, value] of Object.entries({
    WORKSPAI_GRAPH_JOURNAL_ROOT: journal,
    WORKSPAI_GRAPH_SNAPSHOT_ROOT: snapshots,
    WORKSPAI_GRAPH_COMPOSE_DIAG: '1',
  })) {
    prior.set(key, process.env[key]);
    process.env[key] = value;
  }
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'package.json'), '{"name":"quality-regression","type":"module"}');
  writeFileSync(
    join(root, 'src/index.ts'),
    'import { Hono } from "hono";\nconst app = new Hono();\napp.get("/health", () => "ok");\n'
  );
  writeFileSync(join(root, 'src/empty.ts'), 'export const value = 1;\n');
  writeFileSync(join(root, 'empty.yaml'), 'ordinary: config\n');
  writeFileSync(
    join(root, 'compose.yaml'),
    'services:\n  api:\n    image: app:latest\n    depends_on: [missing]\n'
  );
  mkdirSync(join(root, 'helm'));
  writeFileSync(
    join(root, 'helm/service.yaml'),
    'apiVersion: v1\nkind: Service\nmetadata:\n  name: {{ .Values.name }}\n'
  );
  const session = createGraphProductBuildSession();
  try {
    const build = () =>
      buildNodeRepoGraph({ root, session, nativeInput: GRAPH_NATIVE_INPUT_KERNEL_COMPACT_STRICT });
    const cold = await build();
    expect(cold.status, JSON.stringify(cold.diagnostics)).toBe('partial');
    const digest = cold.nativeSnapshot?.factDigest.value;
    expect(digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(cold.quality.unsupportedZones).toContainEqual(
      expect.objectContaining({ code: 'graph.kubernetes-templated-unsupported' })
    );
    expect(cold.quality.unknownZones).toContainEqual(
      expect.objectContaining({
        code: 'graph.compose-dependency-unresolved',
        scope: 'compose.yaml#services/api/depends_on/missing',
      })
    );
    const stableQuality = (result: typeof cold) => {
      const { generation: _generation, ...graph } = result.quality.graph!;
      return { ...result.quality, graph };
    };
    for (const restart of [false, true]) {
      if (restart) {
        await compactPooledResidentJournal();
        await restartPooledResidentSession();
      }
      const result = await build();
      expect(result.status).toBe(cold.status);
      expect(result.nativeSnapshot?.factDigest.value).toBe(digest);
      expect(result.nativeSnapshot?.contentDigest.value).toBe(
        cold.nativeSnapshot?.contentDigest.value
      );
      expect(result.metrics.compositionTimings?.ownedComposeDiagnostic).toBeDefined();
      expect(stableQuality(result)).toEqual(stableQuality(cold));
    }
  } finally {
    await session.dispose();
  }
}, 90_000);
