#!/usr/bin/env node
/**
 * Product inventory: admitted matrix source files from one Node repo graph build.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildNodeRepoGraph } from '../src/adapters/node/index.ts';
import { extensionOf } from '../src/providers/observed-edge-fact.ts';
import {
  MATRIX_SOURCE_EXTENSIONS,
  matrixLanguageFor,
} from '../src/providers/matrix-source-language.ts';
import { resolvePortableFile } from './structural-shadow-openbot.mjs';

const openBotRoot = process.argv[2];
const outPath = process.argv[3];
if (!openBotRoot || !outPath) {
  process.stderr.write(
    'usage: structural-shadow-collect-inventory.mjs <openbot-root> <output.json>\n'
  );
  process.exit(2);
}

const files = [];
const result = await buildNodeRepoGraph({ root: path.resolve(openBotRoot) });
const inputs = [...(result.admittedInputs ?? [])].sort((left, right) =>
  left.locator.localeCompare(right.locator)
);
for (const input of inputs) {
  const extension = extensionOf(input.locator);
  if (!MATRIX_SOURCE_EXTENSIONS.has(extension)) continue;
  const language = matrixLanguageFor(input.locator);
  if (language === null) continue;
  const absolutePath = resolvePortableFile(openBotRoot, input.locator);
  files.push(
    Object.freeze({
      locator: input.locator,
      digest: input.digest.value,
      language,
      inputBytes: undefined,
    })
  );
}

writeFileSync(
  outPath,
  `${JSON.stringify(
    Object.freeze({
      schema: 'workspai.graph.structural-shadow-inventory.v1',
      openBotRoot: path.resolve(openBotRoot),
      fileCount: files.length,
      files,
    }),
    null,
    2
  )}\n`,
  'utf8'
);
