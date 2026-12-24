import { describe, expect, it } from 'vitest';
import {
  AGENT_TASK_ROUTE_SCHEMA_VERSION,
  buildAgentCapabilityPacket,
  buildAgentCapabilityPacketSchema,
  type AgentTaskRouteLike,
} from '../contracts/agent-capability-contract.js';

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(`${JSON.stringify(value)}\n`, 'utf8');
}

function routeWithInitialPacketSize(targetBytes: number, maxBytes: number): AgentTaskRouteLike {
  const route: AgentTaskRouteLike = {
    schemaVersion: AGENT_TASK_ROUTE_SCHEMA_VERSION,
    status: 'ready',
    scope: { project: '' },
    actions: [],
  };
  const baseline = buildAgentCapabilityPacket(route, maxBytes);
  const initialPacket = {
    ...baseline,
    budget: { ...baseline.budget, usedBytes: 0 },
  };
  const baselineBytes = serializedBytes(initialPacket);
  const paddingBytes = targetBytes - baselineBytes;
  if (paddingBytes < 0) {
    throw new Error(`Target byte size ${targetBytes} is below packet baseline ${baselineBytes}.`);
  }
  return {
    ...route,
    scope: { project: 'x'.repeat(paddingBytes) },
  };
}

describe('agent capability packet byte accounting', () => {
  it('documents model compliance as a host observation rather than a model profile', () => {
    const schema = buildAgentCapabilityPacketSchema() as {
      properties: {
        host: { properties: { modelCompliance: { description?: string } } };
      };
    };

    expect(schema.properties.host.properties.modelCompliance.description).toContain(
      'not a provider/model feature profile'
    );
  });

  it('reports the exact UTF-8 JSON wire size when the usedBytes field crosses a digit boundary', () => {
    const route = routeWithInitialPacketSize(999, 8192);
    const packet = buildAgentCapabilityPacket(route, 8192);

    expect(packet.budget.usedBytes).toBe(serializedBytes(packet));
    expect(packet.budget.usedBytes).toBeGreaterThan(999);
    expect(packet.budget.usedBytes).toBeLessThanOrEqual(packet.budget.maxBytes);
  });

  it('enforces the actual byte budget after the self-referential count is stabilized', () => {
    const route = routeWithInitialPacketSize(1023, 1024);

    expect(() => buildAgentCapabilityPacket(route, 1024)).toThrow(
      'Agent capability packet exceeds its 1024-byte UTF-8 budget'
    );
  });

  it('counts multibyte UTF-8 values using serialized bytes rather than string length', () => {
    const route: AgentTaskRouteLike = {
      schemaVersion: AGENT_TASK_ROUTE_SCHEMA_VERSION,
      status: 'ready',
      scope: { project: 'caf\u00e9-\ud83e\udded' },
      actions: [],
    };
    const packet = buildAgentCapabilityPacket(route, 8192);

    expect(packet.budget.usedBytes).toBe(serializedBytes(packet));
    expect(packet.budget.usedBytes).toBeGreaterThan(JSON.stringify(packet).length);
  });
});
