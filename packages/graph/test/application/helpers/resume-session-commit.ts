import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { GraphCompositionRequest } from '../../../src/application/composition-types.js';

const directory = process.argv[2];
if (!directory) {
  process.stderr.write('missing session directory\n');
  process.exit(2);
}

const requestPath = `${directory}/replay-request.json`;
const payload = JSON.parse(readFileSync(requestPath, 'utf8')) as {
  request: GraphCompositionRequest;
  evaluatedAt: string;
};

const { NativePartitionSession } = await import(
  pathToFileURL(
    fileURLToPath(new URL('../../../src/application/native-partition-session.ts', import.meta.url))
  ).href
);

const resumed = await NativePartitionSession.resume(directory);
try {
  await resumed.beginBuild();
  const committed = await resumed.commit(payload.request, payload.evaluatedAt);
  process.stdout.write(`${JSON.stringify({ factDigest: committed.factDigest })}\n`);
} finally {
  await resumed.close();
}
