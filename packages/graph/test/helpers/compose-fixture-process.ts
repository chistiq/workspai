import type { SpawnOptions } from 'node:child_process';
import { vi } from 'vitest';

// Run the test protocol peers as real Node children on every host. Windows
// cannot execute a POSIX shebang. Native binaries still use the original spawn.
vi.mock('node:child_process', async (importOriginal) => {
  const child = await importOriginal<typeof import('node:child_process')>();
  return {
    ...child,
    spawn(command: string, args: readonly string[], options: SpawnOptions) {
      if (command === process.env.WORKSPAI_GRAPH_COMPOSE_BIN && command.endsWith('.mjs')) {
        return child.spawn(process.execPath, [command, ...args], options);
      }
      return child.spawn(command, args, options);
    },
  };
});
