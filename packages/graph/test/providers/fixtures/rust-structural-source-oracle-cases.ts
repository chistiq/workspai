import type { GraphStructuralLanguage } from '../../../src/contracts/index.js';

export type StructuralSourceOracleCase = Readonly<{
  readonly id: string;
  readonly language: GraphStructuralLanguage | null;
  readonly source: string;
}>;

/** Sources only; expected oracle is frozen in manifest.ssa2.json (TypeScript-derived). */
export const RUST_STRUCTURAL_SOURCE_ORACLE_CASES: readonly StructuralSourceOracleCase[] =
  Object.freeze([
    { id: 'empty-node', language: 'node', source: '' },
    {
      id: 'crlf-export-call',
      language: 'node',
      source: 'export { x };\r\na();\r\n',
    },
    {
      id: 'duplicate-export-alias',
      language: 'node',
      source: 'export { a, b as a };\n',
    },
    {
      id: 'unicode-emoji-before-call',
      language: 'node',
      source: '🙂\nfoo();\n',
    },
    {
      id: 'combining-before-call',
      language: 'node',
      source: 'e\u0301\nbar();\n',
    },
    {
      id: 'comment-regex-template-call',
      language: 'node',
      source: '// hidden();\nconst re = /not\\(a\\)/;\n`template ${hidden()} text`;\nactual();\n',
    },
    {
      id: 'export-brace-multiline',
      language: 'node',
      source: 'export {\n  one,\n  two as alias,\n};\nrun();\n',
    },
    {
      id: 'node-dollar-call',
      language: 'node',
      source: 'const $x = 1;\n$x();\n',
    },
    { id: 'python-def-call', language: 'python', source: 'def run():\n    ping()\n' },
    { id: 'go-func-call', language: 'go', source: 'package main\nfunc main() { ping() }\n' },
    {
      id: 'java-method-call',
      language: 'java',
      source: 'class App { void run() { ping(); } }\n',
    },
    {
      id: 'dotnet-method-call',
      language: 'dotnet',
      source: 'class App { void Run() { Ping(); } }\n',
    },
    { id: 'rust-fn-call', language: 'rust', source: 'fn main() { ping(); }\n' },
    { id: 'cpp-main-call', language: 'c-cpp', source: 'int main() { ping(); return 0; }\n' },
    { id: 'php-call', language: 'php', source: '<?php ping();\n' },
    { id: 'ruby-bare-call', language: 'ruby', source: 'def run\n  ping\nend\n' },
    { id: 'swift-func-call', language: 'swift', source: 'func run() { ping() }\n' },
    {
      id: 'elixir-call',
      language: 'elixir',
      source: 'defmodule M do\n  def run, do: ping()\nend\n',
    },
    { id: 'kotlin-func-call', language: 'kotlin', source: 'fun run() { ping() }\n' },
    {
      id: 'objective-c-bracket-selector',
      language: 'objective-c-matlab',
      source: '- (void)run { [self ping]; }\n',
    },
  ]);
