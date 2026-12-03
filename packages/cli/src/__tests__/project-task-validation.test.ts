import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildProjectLifecycleContext } from '../project-lifecycle-context.js';
import { assertJsonSchemaContract } from '../utils/json-schema-contract.js';
import { requestedProjectChecks } from '../project-check-declarations.js';
import {
  buildProjectTaskValidation,
  selectProjectLifecycleUnit,
} from '../project-task-validation.js';

describe('project task validation commands', () => {
  let project: string;

  beforeEach(async () => {
    project = await fs.mkdtemp(path.join(os.tmpdir(), 'workspai-native-validation-'));
  });

  afterEach(async () => {
    await fs.remove(project);
  });

  it('resolves named checks in the affected package even when a primary test exists', async () => {
    await fs.outputJson(path.join(project, 'package.json'), {
      name: 'workspace',
      packageManager: 'bun@1.2.0',
      workspaces: ['apps/*'],
      scripts: { 'check:root': 'echo root-only' },
    });
    await fs.outputJson(path.join(project, 'apps/site/package.json'), {
      name: 'site',
      dependencies: { next: '16.0.0' },
      scripts: {
        test: 'bun test',
        'audit:catalog': 'node catalog.js',
        'preaudit:catalog': 'node setup.js',
      },
    });
    await fs.outputFile(path.join(project, 'apps/site/index.tsx'), 'export const page = null;');
    const request = requestedProjectChecks(
      'Run the audit:catalog check, then run `bun run check:root`.'
    );
    const context = buildProjectLifecycleContext(project, {
      path: 'apps/site/index.tsx',
      requireExistingPath: true,
      requestedChecks: request,
    });
    assertJsonSchemaContract(
      context,
      'contracts/project-lifecycle-context.v1.json',
      'Scoped check'
    );
    expect(context).toMatchObject({
      status: 'ready',
      units: [
        {
          runtime: 'bun',
          ecosystem: 'bun',
          packageManager: 'bun',
          framework: { key: 'nextjs', source: 'manifest' },
          manifest: 'apps/site/package.json',
        },
      ],
      validation: {
        requestedChecks: [
          { name: 'audit:catalog', status: 'found', manifest: 'apps/site/package.json' },
          { name: 'check:root', runner: 'package-script', status: 'not-declared' },
        ],
        checks: [
          {
            cwd: 'apps/site',
            argvSequence: [{ executable: 'bun', args: ['run', 'audit:catalog'] }],
            hookScripts: ['preaudit:catalog'],
            workspaceOwner: { root: '.', manifest: 'package.json' },
          },
        ],
      },
    });
  });

  it('distinguishes ambiguous declarations while ignoring conditional Make rules', async () => {
    await fs.outputJson(path.join(project, 'package.json'), {
      name: 'sample',
      scripts: { 'audit-integration': 'node audit.js' },
    });
    await fs.outputFile(path.join(project, 'index.ts'), 'export const ok = true;');
    await fs.outputFile(
      path.join(project, 'Makefile'),
      [
        'audit-integration:',
        '\tgo test ./...',
        'ifdef CONFIG',
        'check-danger:',
        '\t@echo conditional',
        'endif',
        'check-assignment: OTHER=one',
      ].join('\n')
    );
    const result = buildProjectLifecycleContext(project, {
      path: 'index.ts',
      requestedChecks: [
        { name: 'audit-integration' },
        { name: 'audit-integration', runner: 'make' },
        { name: 'check-danger', runner: 'make' },
      ],
    });
    expect(result).toMatchObject({
      validation: {
        checks: [
          {
            manifest: 'Makefile',
            argvSequence: [
              {
                executable: 'make',
                args: ['-f', 'Makefile', 'audit-integration'],
              },
            ],
          },
        ],
        requestedChecks: [{ status: 'ambiguous' }, { status: 'found' }, { status: 'not-declared' }],
      },
    });
  });

  it('reports an unsupported package boundary and accepts only its local explicit checks', async () => {
    await fs.outputJson(path.join(project, 'package.json'), {
      name: 'root',
      scripts: { 'check-mobile': 'wrong-root' },
    });
    await fs.outputFile(path.join(project, 'mobile/pubspec.yaml'), 'name: mobile\n');
    await fs.outputFile(path.join(project, 'mobile/lib/main.dart'), 'void main() {}\n');
    const source = 'mobile/lib/main.dart';
    const defaultPlan = buildProjectLifecycleContext(project, {
      path: source,
      requireExistingPath: true,
    });
    expect(defaultPlan).toMatchObject({
      status: 'path-not-mapped',
      finding: { code: 'unsupported-manifest', manifest: 'mobile/pubspec.yaml' },
    });
    expect(buildProjectLifecycleContext(path.join(project, 'mobile'))).toMatchObject({
      status: 'no-lifecycle-units',
      finding: { code: 'unsupported-manifest', manifest: 'pubspec.yaml' },
    });
    assertJsonSchemaContract(
      defaultPlan,
      'contracts/project-lifecycle-context.v1.json',
      'Coverage'
    );
    await fs.outputJson(path.join(project, 'mobile/workspai.checks.json'), {
      schemaVersion: 'workspai.project-checks.v1',
      checks: {
        'check-mobile': {
          kind: 'test',
          executable: 'flutter',
          args: ['test'],
          inputs: ['pubspec.yaml'],
        },
        'check-missing': {
          executable: 'flutter',
          args: ['test'],
          inputs: ['test/mobile_test.dart'],
        },
        'check-escape': { executable: 'flutter', args: ['test'], inputs: ['../package.json'] },
      },
    });
    const plan = buildProjectLifecycleContext(project, {
      path: source,
      requireExistingPath: true,
      requestedChecks: ['check-mobile', 'check-missing', 'check-escape'].map((name) => ({ name })),
    });
    expect(plan).toMatchObject({
      status: 'ready',
      units: [],
      finding: { code: 'unsupported-manifest', manifest: 'mobile/pubspec.yaml' },
      validation: {
        checks: [
          {
            kind: 'test',
            provenance: 'declared-check',
            cwd: 'mobile',
            manifest: 'mobile/workspai.checks.json',
            argvSequence: [{ executable: 'flutter', args: ['test'] }],
            inputs: ['pubspec.yaml'],
          },
        ],
        requestedChecks: [
          { status: 'found' },
          { status: 'missing-inputs' },
          { status: 'invalid-declaration' },
        ],
      },
    });
    assertJsonSchemaContract(plan, 'contracts/project-lifecycle-context.v1.json', 'Declared check');
    for (const anchor of ['mobile', 'mobile/workspai.checks.json']) {
      expect(
        buildProjectLifecycleContext(project, {
          path: anchor,
          requireExistingPath: true,
          requestedChecks: [{ name: 'check-mobile' }],
        })
      ).toMatchObject({
        status: 'ready',
        units: [],
        validation: {
          checks: [{ cwd: 'mobile', provenance: 'declared-check' }],
          requestedChecks: [{ status: 'found' }],
        },
      });
    }
  });

  it('uses the deepest declared package owner in a mixed lifecycle inventory', async () => {
    await fs.outputJson(path.join(project, 'package.json'), {
      name: 'workspace-root',
      scripts: { dev: 'root-preview' },
    });
    await fs.outputJson(path.join(project, 'x/package.json'), {
      name: 'view',
      scripts: { dev: 'member-preview' },
    });
    const source = 'x/src/View.tsx';
    await fs.outputFile(path.join(project, source), 'export const view = null;');
    const all = buildProjectLifecycleContext(project, { includeWorkspaceMembers: true });
    if (!('units' in all)) throw new Error('Expected lifecycle unit evidence');

    expect(selectProjectLifecycleUnit(all.units, source)?.unit.manifest).toBe('x/package.json');
    expect(buildProjectTaskValidation(project, all.units, source)).toMatchObject({
      behavior: {
        kind: 'ui-observation',
        source,
        preview: {
          manifest: 'x/package.json',
          cwd: 'x',
          argvSequence: [{ executable: 'npm', args: ['run', 'dev'] }],
        },
      },
    });
    expect(buildProjectTaskValidation(project, all.units, 'x/missing.tsx')).toBeUndefined();
    expect(
      buildProjectLifecycleContext(project, { path: source, requireExistingPath: true })
    ).toMatchObject({ units: [{ manifest: 'x/package.json' }] });
  });

  it('reports an authored Make smoke check within a Go unit that already has tests', async () => {
    const source = 'services/api/health.go';
    await fs.outputFile(path.join(project, 'Makefile'), 'smoke:\n\t@workspace-check\n');
    await fs.outputFile(path.join(project, 'services/api/go.mod'), 'module example.net/api\n');
    await fs.outputFile(path.join(project, source), 'package api\n');

    const options = { path: source, requireExistingPath: true };
    expect(buildProjectLifecycleContext(project, options)).not.toHaveProperty('validation');

    const make = path.join(project, 'services/api/Makefile');
    await fs.outputFile(make, 'ifdef CI\nsmoke:\n\t@ci-check\nendif\n');
    expect(buildProjectLifecycleContext(project, options)).not.toHaveProperty('validation');

    await fs.outputFile(make, 'check-health:\n\t@authored-health-check\n');
    const selected = buildProjectLifecycleContext(project, options);
    expect(selected).toMatchObject({
      units: [
        {
          manifest: 'services/api/go.mod',
          stages: expect.arrayContaining([expect.objectContaining({ stage: 'test' })]),
        },
      ],
      validation: {
        checks: [
          {
            kind: 'check',
            effect: 'execute-project-check',
            cwd: 'services/api',
            manifest: 'services/api/Makefile',
            provenance: 'declared-target',
            argvSequence: [{ executable: 'make', args: ['-f', 'Makefile', 'check-health'] }],
          },
        ],
      },
    });
    expect(JSON.stringify(selected)).not.toContain('authored-health-check');
  });

  it('routes Deno JSONC preview and smoke tasks by their declared keys', async () => {
    const source = 'view/Widget.tsx';
    await fs.outputFile(path.join(project, source), 'export const widget = null;');
    await fs.outputFile(
      path.join(project, 'view/deno.jsonc'),
      '{\n// Project-native checks\n"tasks": {"dev": "private-preview", "test:smoke": "private-smoke",},\n}\n'
    );

    const result = buildProjectLifecycleContext(project, {
      path: source,
      requireExistingPath: true,
    });
    expect(result).toMatchObject({
      validation: {
        checks: [
          {
            kind: 'check',
            manifest: 'view/deno.jsonc',
            cwd: 'view',
            argvSequence: [{ executable: 'deno', args: ['task', 'test:smoke'] }],
          },
        ],
        behavior: {
          kind: 'ui-observation',
          source,
          hostAvailability: 'not-observed',
          preview: {
            effect: 'start-local-process',
            manifest: 'view/deno.jsonc',
            cwd: 'view',
            argvSequence: [{ executable: 'deno', args: ['task', 'dev'] }],
          },
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain('private-preview');
    expect(JSON.stringify(result)).not.toContain('private-smoke');
  });

  it('keeps Composer script arrays inside the manifest', async () => {
    const source = 'src/Api.php';
    await fs.outputFile(path.join(project, source), '<?php class Api {}');
    await fs.outputJson(path.join(project, 'composer.json'), {
      name: 'example/api',
      scripts: { smoke: ['first-check', 'second-check'] },
    });
    const result = buildProjectLifecycleContext(project, { path: source });
    expect(result).toMatchObject({
      validation: {
        checks: [
          {
            kind: 'check',
            manifest: 'composer.json',
            cwd: '.',
            argvSequence: [{ executable: 'composer', args: ['run-script', 'smoke'] }],
          },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toContain('first-check');
    expect(JSON.stringify(result)).not.toContain('second-check');
  });

  it('uses the Bun runner selected by the legacy package lock', async () => {
    const source = 'src/View.tsx';
    await fs.outputFile(path.join(project, source), 'export const view = null;');
    await fs.outputFile(path.join(project, 'bun.lockb'), '');
    await fs.outputJson(path.join(project, 'package.json'), {
      name: 'bun-view',
      scripts: { dev: 'authored-preview', smoke: 'authored-smoke' },
    });
    const result = buildProjectLifecycleContext(project, {
      path: source,
      requireExistingPath: true,
    });
    expect(result).toMatchObject({
      units: [{ runtime: 'bun' }],
      validation: {
        checks: [{ kind: 'check', argvSequence: [{ executable: 'bun', args: ['run', 'smoke'] }] }],
        behavior: {
          preview: { argvSequence: [{ executable: 'bun', args: ['run', 'dev'] }] },
        },
      },
    });
  });
});
