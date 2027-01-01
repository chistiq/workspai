import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const scriptsRoot = join(fileURLToPath(new URL('../..', import.meta.url)), 'scripts');
const require = createRequire(join(scriptsRoot, '../package.json'));
const { sampleProcessTreeRss } = require(join(scriptsRoot, 'process-tree-rss.mjs')) as {
  sampleProcessTreeRss: (
    pid: number,
    fs?: {
      readFileSync: (path: string, encoding?: string) => string;
      readdirSync: (path: string) => string[];
      existsSync: (path: string) => boolean;
    },
    platform?: string
  ) => {
    coverage: string;
    rootReadable: boolean;
    mb: number | null;
    unreadableLiveChildren: number;
    enumerationErrors: number;
    discoveredChildren: number;
    exitedDiscovered: number;
  };
};

describe('process-tree-rss completeness', () => {
  it('distinguishes a kernel-confirmed zombie root from a live unreadable root', () => {
    const makeFs = (state: string) => ({
      existsSync: () => true,
      readdirSync: () => [],
      readFileSync: () => `State: ${state}\n`,
    });
    expect(sampleProcessTreeRss(101, makeFs('Z (zombie)'), 'linux').coverage).toBe('exited');
    expect(sampleProcessTreeRss(101, makeFs('R (running)'), 'linux').coverage).toBe('partial');
  });

  it('excludes a vanished root only when ENOENT and absence are both confirmed', () => {
    const fs = {
      existsSync: () => false,
      readdirSync: () => [],
      readFileSync: () => {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      },
    };
    expect(sampleProcessTreeRss(101, fs, 'linux').coverage).toBe('exited');
    expect(sampleProcessTreeRss(101, { ...fs, existsSync: () => true }, 'linux').coverage).toBe(
      'partial'
    );
  });

  it('marks discovered-but-unreadable live children as partial (review probe)', () => {
    const fs = {
      existsSync: (path: string) =>
        path === '/proc/101/task' || path === '/proc/101' || path === '/proc/202',
      readdirSync: (path: string) => {
        if (path === '/proc/101/task') return ['101'];
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
      readFileSync: (path: string) => {
        if (path === '/proc/101/status') return 'VmRSS: 102400 kB\n';
        if (path === '/proc/101/task/101/children') return '202';
        if (path === '/proc/202/status') {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        }
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    };
    const sample = sampleProcessTreeRss(101, fs, 'linux');
    expect(sample.coverage).toBe('partial');
    expect(sample.rootReadable).toBe(true);
    expect(sample.discoveredChildren).toBe(1);
    expect(sample.unreadableLiveChildren).toBe(1);
    expect(sample.mb).toBeNull();
  });

  it('treats vanished discovered children as exited, not incomplete', () => {
    const fs = {
      existsSync: (path: string) => path === '/proc/101/task' || path === '/proc/101',
      readdirSync: (path: string) => {
        if (path === '/proc/101/task') return ['101'];
        return [];
      },
      readFileSync: (path: string) => {
        if (path === '/proc/101/status') return 'VmRSS: 102400 kB\n';
        if (path === '/proc/101/task/101/children') return '202';
        if (path === '/proc/202/status') {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    };
    const sample = sampleProcessTreeRss(101, fs, 'linux');
    expect(sample.coverage).toBe('complete');
    expect(sample.mb).toBe(100);
    expect(sample.exitedDiscovered).toBe(1);
    expect(sample.unreadableLiveChildren).toBe(0);
  });

  it('marks child-enumeration failure as partial (review probe)', () => {
    const fs = {
      existsSync: (path: string) => path === '/proc/101/task',
      readdirSync: () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
      readFileSync: (path: string) => {
        if (path === '/proc/101/status') return 'VmRSS: 102400 kB\n';
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    };
    const sample = sampleProcessTreeRss(101, fs, 'linux');
    expect(sample.coverage).toBe('partial');
    expect(sample.rootReadable).toBe(true);
    expect(sample.enumerationErrors).toBeGreaterThan(0);
    expect(sample.mb).toBeNull();
  });

  it('treats root-only readable tree with successful empty enumeration as complete', () => {
    const fs = {
      existsSync: (path: string) => path === '/proc/101/task',
      readdirSync: (path: string) => {
        if (path === '/proc/101/task') return ['101'];
        return [];
      },
      readFileSync: (path: string) => {
        if (path === '/proc/101/status') return 'VmRSS: 102400 kB\n';
        if (path === '/proc/101/task/101/children') return '';
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    };
    const sample = sampleProcessTreeRss(101, fs, 'linux');
    expect(sample.coverage).toBe('complete');
    expect(sample.mb).toBe(100);
    expect(sample.discoveredChildren).toBe(0);
  });

  it('marks an exited root as non-complete (harness must stop sampling on worker exit)', () => {
    const fs = {
      existsSync: () => false,
      readdirSync: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      readFileSync: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    };
    const sample = sampleProcessTreeRss(101, fs, 'linux');
    expect(sample.coverage).not.toBe('complete');
    expect(sample.rootReadable).toBe(false);
    expect(sample.mb).toBeNull();
  });
});
