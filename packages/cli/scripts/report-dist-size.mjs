#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hostBinaryBasename,
  packagedComposeGraphBasename,
} from '../../graph/scripts/cargo-target-root.mjs';

const cliRoot = fileURLToPath(new URL('../', import.meta.url));
const kib = 1024;
const hostLimit = 5 * kib * kib;

// Measure the logical payload, independent of filesystem block allocation.
// Only the exact host executables get a separate allowance. WASM, evidence,
// sidecars and every other file count toward the existing CLI budget.
export function measureDistribution(directory, env = process.env) {
  const cliLimit = Number(env.RAPIDKIT_BUNDLE_SIZE_LIMIT_KB ?? '10000') * kib;
  if (!Number.isSafeInteger(cliLimit) || cliLimit < 1)
    throw new Error('Invalid RAPIDKIT_BUNDLE_SIZE_LIMIT_KB.');
  const platformBinary = packagedComposeGraphBasename();
  if (!platformBinary) throw new Error('Unsupported Graph host platform.');
  const required = new Set(['index.js', 'native/graph-engine.wasm']);
  const binaries = new Set([
    'native/' + platformBinary,
    'native/' + hostBinaryBasename('graph-compose-graph'),
    'native/' + hostBinaryBasename('graph-compose-session'),
  ]);
  let cliBytes = 0;
  let hostBytes = 0;
  function collect(relative) {
    const file = path.join(directory, relative);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      if (required.has(relative) || binaries.has(relative))
        throw new Error('Expected distribution file at ' + relative);
      for (const entry of fs.readdirSync(file)) collect(path.posix.join(relative, entry));
      return;
    }
    if (!stat.isFile()) throw new Error('Invalid distribution entry at ' + relative);
    if (binaries.has(relative)) hostBytes += stat.size;
    else cliBytes += stat.size;
    if (stat.size > 0) {
      required.delete(relative);
      binaries.delete(relative);
    }
  }
  collect('');
  if (required.size || binaries.size)
    throw new Error(
      'Missing or empty distribution files: ' + [...required, ...binaries].join(', ')
    );
  return {
    cliBytes,
    hostBytes,
    totalBytes: cliBytes + hostBytes,
    cliLimit,
    hostLimit,
    passed: cliBytes <= cliLimit && hostBytes <= hostLimit,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = measureDistribution(path.join(cliRoot, 'dist'));
  console.log('CLI including WASM: %d / %d bytes', result.cliBytes, result.cliLimit);
  console.log('Graph host binaries: %d / %d bytes', result.hostBytes, result.hostLimit);
  console.log('Total distribution: %d bytes', result.totalBytes);
  if (process.argv.includes('--check') && !result.passed) process.exitCode = 1;
}
