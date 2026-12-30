import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import { buildTaskCapabilityPacket } from '../agent-task-capabilities.js';
import { buildRouteRefusal } from '../agent-task-route.js';
import { assertJsonSchemaContract } from '../utils/json-schema-contract.js';
import {
  AGENT_CAPABILITY_PACKET_CONTRACT_PATH,
  AGENT_TASK_ROUTE_SCHEMA_VERSION,
  AgentCapabilityPacketBudgetError,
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

  it('accounts for growth of both budget fields across a retry digit boundary', () => {
    const route = routeWithInitialPacketSize(9997, 9999);
    try {
      buildAgentCapabilityPacket(route, 9999);
      throw new Error('Expected packet overflow');
    } catch (error) {
      if (!(error instanceof AgentCapabilityPacketBudgetError)) throw error;
      expect(error.measuredBytes).toBe(10001);
      expect(error.requiredBytes).toBe(10002);
      expect(() => buildAgentCapabilityPacket(route, error.requiredBytes - 1)).toThrow(
        AgentCapabilityPacketBudgetError
      );
      expect(buildAgentCapabilityPacket(route, error.requiredBytes).budget.usedBytes).toBe(
        error.requiredBytes
      );
    }
  });

  it('keeps selection and route-only recovery usable in a minimum-size envelope', () => {
    const retry = buildRouteRefusal({
      status: 'insufficient-budget',
      reason: 'route-exceeds-budget',
      maxBytes: 8192,
      requiredBytes: 9300,
      recovery: [{ kind: 'retry', message: 'A'.repeat(500) }],
    });
    const selection = buildRouteRefusal({
      status: 'project-selection-required',
      reason: 'workspace-root',
      maxBytes: 8192,
      candidates: Array.from({ length: 6 }, (_, index) => ({
        project: 'member-' + index,
        rootFromWorkspace: 'projects/member-' + index,
      })),
      recovery: [{ kind: 'select-project', message: 'B'.repeat(500) }],
    });
    for (const route of [selection, retry]) {
      const packet = buildTaskCapabilityPacket(route, 1024);
      assertJsonSchemaContract(packet, AGENT_CAPABILITY_PACKET_CONTRACT_PATH, 'Capability packet');
      expect(packet.status).toBe(route.status);
      expect(packet.capabilities).toEqual([]);
      expect(packet.budget.usedBytes).toBe(serializedBytes(packet));
      expect(packet.budget.usedBytes).toBeLessThanOrEqual(1024);
      if (route === retry) {
        expect(packet.route).toMatchObject({
          recovery: [{ message: expect.stringContaining('--view route') }],
          budget: { requiredBytes: 9300 },
        });
      } else {
        expect(packet.route).toMatchObject({ recovery: [{ requiredOption: '--project' }] });
      }
    }
  });

  it('delivers the exact fitting packet and returns a replayable bounded refusal over stdio', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'workspai-capability-cli-'));
    const cli = path.resolve('dist/index.js');
    const request = (bytes: number, strict = false) =>
      execa(
        process.execPath,
        [
          cli,
          'agent',
          'context',
          '--task-stdin',
          '--view',
          'capabilities',
          '--max-bytes',
          String(bytes),
          ...(strict ? ['--strict'] : []),
        ],
        { cwd, input: 'Check the package scripts', reject: false }
      );
    try {
      await writeFile(
        path.join(cwd, 'package.json'),
        JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } })
      );
      const first = await request(1024);
      const refusal = JSON.parse(first.stdout);
      expect(first.exitCode).toBe(0);
      expect(refusal.status).toBe('insufficient-budget');
      expect(refusal.route.recovery[0].message).toContain('--view capabilities');
      expect(refusal.capabilities).toEqual([]);
      expect(serializedBytes(refusal)).toBeLessThanOrEqual(1024);
      const required = refusal.route.budget.requiredBytes;
      const strict = await request(required - 1, true);
      expect(strict.exitCode).toBe(2);
      expect(JSON.parse(strict.stdout).route.budget.requiredBytes).toBe(required);
      const replay = await request(required, true);
      const packet = JSON.parse(replay.stdout);
      expect(replay.exitCode).toBe(0);
      expect(packet.status).toBe('partial');
      expect(packet.capabilities.length).toBeGreaterThan(0);
      expect(serializedBytes(packet)).toBe(required);
      expect(packet.budget.usedBytes).toBe(required);
      for (const result of [refusal, JSON.parse(strict.stdout), packet]) {
        assertJsonSchemaContract(
          result,
          AGENT_CAPABILITY_PACKET_CONTRACT_PATH,
          'Capability packet'
        );
      }
    } finally {
      await rm(cwd, { force: true, recursive: true });
    }
  });
});
