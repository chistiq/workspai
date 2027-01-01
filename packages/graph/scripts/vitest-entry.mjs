import { createRequire } from 'node:module';
import path from 'node:path';

// Run the installed CLI directly with Node, including on hosts with only npx.cmd.
const require = createRequire(import.meta.url);
const manifest = require.resolve('vitest/package.json');
export const vitestEntry = path.resolve(path.dirname(manifest), require(manifest).bin.vitest);
