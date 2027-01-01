import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildNodeRepoGraph } from '../src/adapters/node/index.ts';
import { disposeResidentSessions } from '../src/application/native-partition-session.ts';
import { SOURCE_DECLARATIONS_PROVIDER_ID } from '../src/providers/source-declarations.ts';

const journal = mkdtempSync(join(tmpdir(), 'dup-j-'));
const snapshot = mkdtempSync(join(tmpdir(), 'dup-s-'));
process.env.WORKSPAI_GRAPH_JOURNAL_ROOT = journal;
process.env.WORKSPAI_GRAPH_SNAPSHOT_ROOT = snapshot;
process.env.WORKSPAI_GRAPH_COMPOSE_KERNEL = '1';
process.env.WORKSPAI_GRAPH_NATIVE_COMPACT_INPUT = '1';
const root = mkdtempSync(join(tmpdir(), 'dup-r-'));
mkdirSync(join(root, 'src', 'shared'), { recursive: true });
writeFileSync(join(root, 'SKILL.md'), '# skill\n');
writeFileSync(join(root, 'CODEOWNERS'), '* @example/team\n');
writeFileSync(join(root, 'README.md'), '# readme\n');
const body = 'export function twin() {\n  return 1;\n}\nexport default twin;\n';
writeFileSync(join(root, 'src', 'shared', 'a.ts'), body);
writeFileSync(join(root, 'src', 'shared', 'b.ts'), body);
writeFileSync(
  join(root, 'src', 'index.ts'),
  'import twin from "./shared/a.ts";\nimport "./shared/b.ts";\ntwin();\n'
);
writeFileSync(join(root, 'package.json'), '{"name":"dup-content-fixture"}\n');
const ts = await buildNodeRepoGraph({ root, rustStructuralSource: false });
await disposeResidentSessions();
const rs = await buildNodeRepoGraph({ root, rustStructuralSource: true });
const count = (r: typeof ts) =>
  r.providers?.find((p) => p.provider.id === SOURCE_DECLARATIONS_PROVIDER_ID)?.factCount;
console.log(
  JSON.stringify(
    {
      tsCount: count(ts),
      rsCount: count(rs),
      factDigestEq:
        ts.compositionReceipt?.factSetDigest.value === rs.compositionReceipt?.factSetDigest.value,
      contentEq:
        ts.compositionReceipt?.contentDigest.value === rs.compositionReceipt?.contentDigest.value,
      tsFact: ts.compositionReceipt?.factSetDigest.value,
      rsFact: rs.compositionReceipt?.factSetDigest.value,
      tsNativeFacts: ts.nativeSnapshot?.factCount,
      rsNativeFacts: rs.nativeSnapshot?.factCount,
      batch: rs.sourceDeclarationsStructuralBatch ?? rs.metrics.sourceDeclarationsStructuralBatch,
    },
    null,
    2
  )
);
await disposeResidentSessions();
rmSync(root, { recursive: true, force: true });
rmSync(journal, { recursive: true, force: true });
rmSync(snapshot, { recursive: true, force: true });
