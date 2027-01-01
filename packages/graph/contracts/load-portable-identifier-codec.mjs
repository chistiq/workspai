import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const contractPath = join(dirname(fileURLToPath(import.meta.url)), 'portable-identifier-codec.json');

export function loadPortableIdentifierCodecContract() {
  const parsed = JSON.parse(readFileSync(contractPath, 'utf8'));
  if (parsed.schema !== 'workspai.graph.portable-identifier-contract.v1') {
    throw new Error('portable-identifier-codec-contract-schema');
  }
  if (typeof parsed.id !== 'string' || typeof parsed.version !== 'string') {
    throw new Error('portable-identifier-codec-contract-shape');
  }
  return Object.freeze({
    schema: parsed.schema,
    id: parsed.id,
    version: parsed.version,
  });
}

export function portableIdentifierCodecDigestFromContract(contract) {
  return createHash('sha256').update(`${contract.id}\0${contract.version}\0`).digest('hex');
}
