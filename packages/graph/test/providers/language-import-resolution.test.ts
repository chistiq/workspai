import { describe, expect, it } from 'vitest';

import { resolveDeclaredImportLocator } from '../support/language-imports-oracle.js';

const locators = new Set([
  'src/currency/src/server.cpp',
  'src/currency/src/logger_common.h',
  'include/vector.h',
]);

describe('frozen declared import file-resolution oracle', () => {
  it('binds a quoted header to the admitted file beside the importer', () => {
    expect(
      resolveDeclaredImportLocator('src/currency/src/server.cpp', 'logger_common.h', locators)
    ).toBe('src/currency/src/logger_common.h');
  });

  it('keeps a bare module and a missing header unresolved', () => {
    expect(resolveDeclaredImportLocator('src/app.py', 'os', locators)).toBeUndefined();
    expect(
      resolveDeclaredImportLocator('src/currency/src/server.cpp', 'missing.h', locators)
    ).toBeUndefined();
  });

  it('refuses parent traversal', () => {
    expect(
      resolveDeclaredImportLocator('src/currency/src/server.cpp', '../secret.h', locators)
    ).toBeUndefined();
  });

  it('resolves Python dotted and package-relative module names only to admitted files', () => {
    const pythonFiles = new Set([
      'aider/__init__.py',
      'aider/main.py',
      'aider/dump.py',
      'aider/coders/__init__.py',
    ]);
    expect(resolveDeclaredImportLocator('aider/__main__.py', '.main', pythonFiles, 'python')).toBe(
      'aider/main.py'
    );
    expect(
      resolveDeclaredImportLocator('aider/coders/editor.py', '..dump', pythonFiles, 'python')
    ).toBe('aider/dump.py');
    expect(resolveDeclaredImportLocator('aider/coders/editor.py', '.', pythonFiles, 'python')).toBe(
      'aider/coders/__init__.py'
    );
    expect(resolveDeclaredImportLocator('__main__.py', '.main', pythonFiles, 'python')).toBe(
      undefined
    );
    expect(
      resolveDeclaredImportLocator('aider/__main__.py', '..main', pythonFiles, 'python')
    ).toBeUndefined();
    expect(
      resolveDeclaredImportLocator('aider/__main__.py', '.missing', pythonFiles, 'python')
    ).toBeUndefined();
  });
});
