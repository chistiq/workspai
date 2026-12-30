import os from 'node:os';
import path from 'node:path';

import fsExtra from 'fs-extra';
import { afterEach, describe, expect, it } from 'vitest';

import { readTaskAcceptance, resolveTaskCheckPython } from '../goals/task-acceptance.js';
import { getVenvPythonPath } from '../utils/platform-capabilities.js';

const roots: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const root = await fsExtra.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fsExtra.remove(root)));
});

describe('task acceptance input and runtime resolution', () => {
  it('accepts UTF-8 criteria inside the workspace and rejects paths that escape it', async () => {
    const workspaceRoot = await temporaryDirectory('workspai-task-criteria-');
    const criteria = {
      summary: '\u0628\u0631\u0631\u0633\u06cc \u0641\u0631\u0645',
      requirements: [
        {
          id: 'empty-state',
          expected:
            '\u067e\u06cc\u0627\u0645 \u062e\u0627\u0644\u06cc \u0628\u0648\u062f\u0646 \u0646\u0645\u0627\u06cc\u0634 \u062f\u0627\u062f\u0647 \u0634\u0648\u062f.',
          verification: {
            kind: 'project-check',
            project: 'web',
            name: 'test:mobile',
            path: 'package.json',
          },
        },
      ],
    };
    await fsExtra.writeFile(
      path.join(workspaceRoot, 'criteria.json'),
      `\uFEFF${JSON.stringify(criteria)}`,
      'utf8'
    );

    await expect(readTaskAcceptance('criteria.json', workspaceRoot)).resolves.toEqual(criteria);
    await expect(
      readTaskAcceptance(path.join(workspaceRoot, 'criteria.json'), workspaceRoot)
    ).resolves.toEqual(criteria);
    await expect(readTaskAcceptance('../outside.json', workspaceRoot)).rejects.toThrow(
      'inside the selected workspace'
    );

    const externalRoot = await temporaryDirectory('workspai-task-outside-');
    const externalCriteria = path.join(externalRoot, 'criteria.json');
    await fsExtra.writeJson(externalCriteria, criteria);
    await fsExtra.symlink(externalCriteria, path.join(workspaceRoot, 'external.json'));
    await expect(readTaskAcceptance('external.json', workspaceRoot)).rejects.toThrow(
      'resolve inside the selected workspace'
    );
  });

  it('rejects unknown fields, injected commands, duplicates, and oversized criteria lists', async () => {
    const workspaceRoot = await temporaryDirectory('workspai-task-invalid-');
    const valid = {
      summary: 'Check the outcome',
      requirements: [
        {
          id: 'behavior',
          expected: 'The result is correct.',
          verification: { kind: 'observation' },
        },
      ],
    };
    const cases = [
      { ...valid, extra: true },
      {
        ...valid,
        requirements: [
          {
            ...valid.requirements[0],
            verification: { kind: 'project-check', project: 'web', name: 'test', command: 'node' },
          },
        ],
      },
      {
        ...valid,
        requirements: [
          {
            id: 'outside-path',
            expected: 'The result is correct.',
            verification: {
              kind: 'project-check',
              project: 'web',
              name: 'test',
              path: '../outside',
            },
          },
        ],
      },
      { ...valid, requirements: [valid.requirements[0], valid.requirements[0]] },
      {
        ...valid,
        requirements: Array.from({ length: 17 }, (_, index) => ({
          ...valid.requirements[0],
          id: `check-${index}`,
        })),
      },
    ];

    for (const [index, value] of cases.entries()) {
      const file = `invalid-${index}.json`;
      await fsExtra.writeJson(path.join(workspaceRoot, file), value);
      await expect(readTaskAcceptance(file, workspaceRoot)).rejects.toThrow();
    }
  });

  it('rejects malformed, invalid UTF-8, and oversized criteria files', async () => {
    const workspaceRoot = await temporaryDirectory('workspai-task-file-');
    await fsExtra.writeFile(path.join(workspaceRoot, 'malformed.json'), '{invalid', 'utf8');
    await fsExtra.writeFile(path.join(workspaceRoot, 'invalid-utf8.json'), Buffer.from([0xff]));
    await fsExtra.writeFile(
      path.join(workspaceRoot, 'oversized.json'),
      Buffer.alloc(32 * 1024 + 1, 0x20)
    );

    await expect(readTaskAcceptance('malformed.json', workspaceRoot)).rejects.toThrow(
      'valid UTF-8 JSON'
    );
    await expect(readTaskAcceptance('invalid-utf8.json', workspaceRoot)).rejects.toThrow(
      'valid UTF-8 JSON'
    );
    await expect(readTaskAcceptance('oversized.json', workspaceRoot)).rejects.toThrow('32 KiB');
  });

  it('prefers project, package, then workspace Python environments', async () => {
    const workspaceRoot = await temporaryDirectory('workspai-task-python-');
    const projectRoot = path.join(workspaceRoot, 'projects', 'api');
    const unitRoot = path.join(projectRoot, 'packages', 'service');
    await fsExtra.ensureDir(unitRoot);
    const workspacePython = getVenvPythonPath(path.join(workspaceRoot, '.venv'));
    await fsExtra.ensureDir(path.dirname(workspacePython));
    await fsExtra.writeFile(workspacePython, '');
    await fsExtra.chmod(workspacePython, 0o755);

    await expect(
      resolveTaskCheckPython({
        projectRoot,
        workspaceRoot,
        cwd: unitRoot,
        executable: 'python3',
      })
    ).resolves.toEqual({ executable: workspacePython, source: 'workspace-venv' });

    const unitPython = getVenvPythonPath(path.join(unitRoot, '.venv'));
    await fsExtra.ensureDir(path.dirname(unitPython));
    await fsExtra.writeFile(unitPython, '');
    await fsExtra.chmod(unitPython, 0o755);
    await expect(
      resolveTaskCheckPython({
        projectRoot,
        workspaceRoot,
        cwd: unitRoot,
        executable: 'python3',
      })
    ).resolves.toEqual({ executable: unitPython, source: 'unit-venv' });

    const projectPython = getVenvPythonPath(path.join(projectRoot, '.venv'));
    await fsExtra.ensureDir(path.dirname(projectPython));
    await fsExtra.writeFile(projectPython, '');
    await fsExtra.chmod(projectPython, 0o755);
    await expect(
      resolveTaskCheckPython({
        projectRoot,
        workspaceRoot,
        cwd: unitRoot,
        executable: 'python3',
      })
    ).resolves.toEqual({ executable: projectPython, source: 'project-venv' });

    await expect(
      resolveTaskCheckPython({
        projectRoot,
        workspaceRoot,
        cwd: projectRoot,
        executable: '/opt/custom/python',
      })
    ).resolves.toBeUndefined();
  });
});
