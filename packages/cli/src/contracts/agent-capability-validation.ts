import Ajv2020 from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv';
import { findMcpCapability } from './agent-capability-contract.js';

const validatorCache = new Map<string, ValidateFunction>();
const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });

/** Validate an MCP call against the canonical capability input schema. */
export function validateMcpCapabilityInput(
  name: string,
  input: Record<string, unknown>
): string | null {
  const capability = findMcpCapability(name);
  if (!capability) return `Unknown tool: ${name}`;
  let validate = validatorCache.get(capability.id);
  if (!validate) {
    validate = ajv.compile(capability.inputSchema);
    validatorCache.set(capability.id, validate);
  }
  if (validate(input)) return null;
  const errors = (validate.errors ?? [])
    .slice(0, 5)
    .map((error) => {
      const location = error.instancePath || '/';
      return `${location} ${error.message ?? error.keyword}`;
    })
    .join('; ');
  return errors || 'Arguments do not match the capability input schema.';
}
