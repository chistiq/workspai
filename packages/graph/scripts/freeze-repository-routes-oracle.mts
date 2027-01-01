/**
 * Freeze TypeScript repository-routes oracle observations for Rust parity.
 * Observations use syntaxView(source) — the same string product observeRoutes sees.
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  mayContainLiteralRouteShape,
  observeLiteralRoutesForOracle,
} from '../src/providers/repository-routes.ts';

const OPENBOT = process.env.WORKSPAI_OPENBOT_PIN ?? '/tmp/workspai-openbot-clean-ba3ab6e4';
const OUT = join(
  fileURLToPath(new URL('..', import.meta.url)),
  'fixtures/repository-routes-oracle'
);

const SUPPORTED = new Set([
  '.cjs',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.mts',
  '.ts',
  '.tsx',
  '.py',
  '.go',
  '.java',
  '.cs',
  '.ex',
  '.exs',
  '.kt',
  '.kts',
]);

/** Mirror of repository-routes syntaxView (keep string literals intact). */
function syntaxView(source: string, sourceExtension: string): string {
  let result = '';
  let quote: string | undefined;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  const hashComment = ['.py', '.ex', '.exs'].includes(sourceExtension);
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index] ?? '';
    const next = source[index + 1] ?? '';
    if (lineComment) {
      if (character === '\n') {
        lineComment = false;
        result += character;
      } else result += ' ';
      continue;
    }
    if (blockComment) {
      if (character === '*' && next === '/') {
        blockComment = false;
        result += '  ';
        index += 1;
      } else result += character === '\n' ? '\n' : ' ';
      continue;
    }
    if (quote) {
      result += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      quote = character;
      result += character;
    } else if (hashComment && character === '#') {
      lineComment = true;
      result += ' ';
    } else if (!hashComment && character === '/' && next === '/') {
      lineComment = true;
      result += '  ';
      index += 1;
    } else if (!hashComment && character === '/' && next === '*') {
      blockComment = true;
      result += '  ';
      index += 1;
    } else result += character;
  }
  return result;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git' || name === 'dist' || name === 'build') continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walk(path, out);
    else out.push(path);
  }
  return out;
}

const unitCases: readonly { id: string; ext: string; source: string }[] = [
  {
    id: 'express-basic',
    ext: '.ts',
    source: `import express from 'express';\nconst app = express();\napp.get('/health', (_req, res) => res.send('ok'));\napp.post('/orders', handler);\n`,
  },
  {
    id: 'hono-generic-new',
    ext: '.ts',
    source: `import { Hono } from 'hono';\nconst app = new Hono<{ Variables: AppVariables }>();\napp.get('/', (c) => c.text('ok'));\napp.delete('/:id', handler);\n`,
  },
  {
    id: 'router-use-mount',
    ext: '.ts',
    source: `import express, { Router } from 'express';\nconst app = express();\nconst r = Router();\nr.get('/nested', h);\napp.use('/api', r);\napp.get('*', h);\n`,
  },
  {
    id: 'unproven-map-get',
    ext: '.ts',
    source: `const cache = new Map();\ncache.get('key', fallback);\nconst x = obj.get('/looks-like-path', handler);\n`,
  },
  {
    id: 'flask-basic',
    ext: '.py',
    source: `from flask import Flask\napp = Flask(__name__)\n@app.get("/health")\ndef health():\n    return "ok"\n@app.route("/items", methods=["GET", "POST"])\ndef items():\n    return "x"\n`,
  },
  {
    id: 'go-gin-basic',
    ext: '.go',
    source: `package main\nimport "github.com/gin-gonic/gin"\nfunc main() {\n  r := gin.Default()\n  r.GET("/health", h)\n  r.POST("/orders", h)\n}\n`,
  },
  {
    id: 'java-mapping',
    ext: '.java',
    source: `@RestController\nclass C {\n  @GetMapping("/health")\n  String health() { return "ok"; }\n  @PostMapping(path = "/orders")\n  void orders() {}\n}\n`,
  },
  {
    id: 'csharp-mapget',
    ext: '.cs',
    source: `app.MapGet("/health", () => "ok");\napp.MapPost("/orders", handler);\n[HttpGet("/legacy")]\npublic IActionResult Legacy() => Ok();\n`,
  },
  {
    id: 'elixir-router',
    ext: '.ex',
    source: `defmodule R do\n  get "/health", C, :health\n  post "/orders", C, :create\nend\n`,
  },
];

mkdirSync(OUT, { recursive: true });

type Fixture = {
  id: string;
  kind: 'unit' | 'openbot';
  extension: string;
  locator?: string;
  source: string;
  filterMaybe: boolean;
  observation: ReturnType<typeof observeLiteralRoutesForOracle>;
};

const fixtures: Fixture[] = [];
for (const c of unitCases) {
  const view = syntaxView(c.source, c.ext);
  fixtures.push({
    id: c.id,
    kind: 'unit',
    extension: c.ext,
    source: c.source,
    filterMaybe: mayContainLiteralRouteShape(view, c.ext),
    observation: observeLiteralRoutesForOracle(view, c.ext),
  });
}

let openbotKept = 0;
let openbotEmptyFilterPass = 0;
for (const abs of walk(OPENBOT)) {
  const ext = extname(abs).toLowerCase();
  if (!SUPPORTED.has(ext)) continue;
  const source = readFileSync(abs, 'utf8');
  if (Buffer.byteLength(source, 'utf8') > 256 * 1024) continue;
  const view = syntaxView(source, ext);
  const filter = mayContainLiteralRouteShape(view, ext);
  const observation = observeLiteralRoutesForOracle(view, ext);
  const nonempty =
    observation.routes.length +
      observation.provenDynamic +
      observation.unprovenRouteShaped +
      observation.extraCandidates >
    0;
  if (!filter && !nonempty) continue;
  if (!nonempty) {
    openbotEmptyFilterPass += 1;
    if (openbotEmptyFilterPass > 12) continue;
  }
  const locator = relative(OPENBOT, abs).replaceAll('\\', '/');
  fixtures.push({
    id: `openbot:${locator}`,
    kind: 'openbot',
    extension: ext,
    locator,
    source,
    filterMaybe: filter,
    observation,
  });
  openbotKept += 1;
}

const manifest = {
  schema: 'workspai.graph.repository-routes-oracle.v1',
  frozenAt: new Date().toISOString(),
  openbotPin: 'ba3ab6e4',
  openbotRoot: OPENBOT,
  caseCount: fixtures.length,
  unitCount: unitCases.length,
  openbotCount: openbotKept,
  note: 'Observations are on syntaxView(source), matching product observeRoutes input.',
};

writeFileSync(join(OUT, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
writeFileSync(join(OUT, 'cases.json'), `${JSON.stringify(fixtures, null, 2)}\n`);
console.log(JSON.stringify(manifest, null, 2));
console.log(
  'nonempty',
  fixtures
    .filter((f) => f.observation.routes.length > 0)
    .slice(0, 5)
    .map((f) => ({
      id: f.id,
      routes: f.observation.routes.length,
      pd: f.observation.provenDynamic,
      ur: f.observation.unprovenRouteShaped,
    }))
);
