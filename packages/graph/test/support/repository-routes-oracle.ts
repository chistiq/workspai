/** Frozen independent TS oracle. Tests only; no production import. */
import {
  GRAPH_JS_HTTP_ROUTER_EXPORTS,
  GRAPH_JS_HTTP_SPECIFIERS,
  goHttpMethodsFor,
  pythonHttpConstructorsFor,
} from '../../src/providers/http-runtime-capabilities.js';
import { scanEcmascriptCallChains } from '../../src/providers/ecmascript-syntax.js';
interface LiteralRoute {
  readonly method: string;
  readonly path: string;
}
function appendMatches(
  source: string,
  expression: RegExp,
  methodIndex: number,
  pathIndex: number,
  routes: LiteralRoute[]
): void {
  for (const match of source.matchAll(expression)) {
    const method = match[methodIndex]?.toUpperCase();
    const routePath = match[pathIndex];
    if (
      method &&
      routePath &&
      routePath.length <= 2_048 &&
      !routePath.includes('\\') &&
      !routePath.includes('\0') &&
      !routePath.includes('${')
    )
      routes.push({ method, path: routePath });
  }
}

const NODE_ROUTE_HTTP_METHODS = 'get|post|put|patch|delete|options|head|all';
const NODE_ROUTE_METHOD = new Set(NODE_ROUTE_HTTP_METHODS.split('|'));

function addUniqueName(target: Set<string>, name: string | undefined): void {
  if (name && /^[A-Za-z_$][\w$]*$/u.test(name)) target.add(name);
}

/**
 * `const app = new Hono<{ Variables: AppVariables }>()` — TypeScript type
 * arguments sit between the constructor name and `(`, so a naive `new Ident(`
 * pattern misses Hono/Express generic construction and leaves routes unproven.
 */
function jsNewConstructorBindings(
  source: string
): readonly { readonly left: string; readonly ctor: string }[] {
  const bindings: { left: string; ctor: string }[] = [];
  const assign =
    /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+([A-Za-z_$][\w$]*)/gu;
  for (const match of source.matchAll(assign)) {
    let index = (match.index ?? 0) + match[0].length;
    while (index < source.length && /\s/u.test(source[index] ?? '')) index += 1;
    if (source[index] === '<') {
      let depth = 0;
      for (; index < source.length; index += 1) {
        const character = source[index] ?? '';
        if (character === '<') depth += 1;
        else if (character === '>') {
          depth -= 1;
          if (depth === 0) {
            index += 1;
            break;
          }
        }
      }
      while (index < source.length && /\s/u.test(source[index] ?? '')) index += 1;
    }
    if (source[index] === '(') {
      bindings.push({ left: match[1] ?? '', ctor: match[2] ?? '' });
    }
  }
  return bindings;
}

function collectJsTsRouteReceivers(source: string): {
  readonly receivers: ReadonlySet<string>;
  readonly factories: ReadonlySet<string>;
  readonly routers: ReadonlySet<string>;
} {
  const factories = new Set<string>();
  const routers = new Set<string>();
  const receivers = new Set<string>();
  const specifier = String.raw`['"](@?[\w][\w./-]*)['"]`;
  for (const match of source.matchAll(
    new RegExp(
      String.raw`\bimport\s+(?:([A-Za-z_$][\w$]*)\s*,\s*)?(?:([A-Za-z_$][\w$]*)|\*\s+as\s+([A-Za-z_$][\w$]*)|\{([^}]*)\})\s+from\s+${specifier}`,
      'gu'
    )
  )) {
    const moduleName = match[5] ?? '';
    if (!GRAPH_JS_HTTP_SPECIFIERS.has(moduleName)) continue;
    addUniqueName(factories, match[1] ?? match[2] ?? match[3]);
    for (const clause of (match[4] ?? '').split(',')) {
      const named =
        /^\s*(?:([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?|default\s+as\s+([A-Za-z_$][\w$]*))\s*$/u.exec(
          clause
        );
      if (!named) continue;
      if (named[3]) {
        addUniqueName(factories, named[3]);
        continue;
      }
      const exported = named[1] ?? '';
      const local = named[2] ?? exported;
      if (GRAPH_JS_HTTP_ROUTER_EXPORTS.has(exported) || exported === 'default') {
        addUniqueName(routers, local);
      } else addUniqueName(factories, local);
    }
  }
  for (const match of source.matchAll(
    new RegExp(
      String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*${specifier}\s*\)\s*(?:\(\s*|\.\s*Router\s*\()`,
      'gu'
    )
  )) {
    if (GRAPH_JS_HTTP_SPECIFIERS.has(match[2] ?? '')) addUniqueName(receivers, match[1]);
  }
  for (const match of source.matchAll(
    new RegExp(
      String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*${specifier}\s*\)(?!\s*(?:\(|\.Router\s*\())`,
      'gu'
    )
  )) {
    if (GRAPH_JS_HTTP_SPECIFIERS.has(match[2] ?? '')) addUniqueName(factories, match[1]);
  }
  for (const match of source.matchAll(
    new RegExp(
      String.raw`\b(?:const|let|var)\s+\{\s*([^}]*)\}\s*=\s*require\s*\(\s*${specifier}\s*\)`,
      'gu'
    )
  )) {
    if (!GRAPH_JS_HTTP_SPECIFIERS.has(match[2] ?? '')) continue;
    for (const clause of (match[1] ?? '').split(',')) {
      const named = /^\s*([A-Za-z_$][\w$]*)(?:\s*:\s*([A-Za-z_$][\w$]*))?\s*$/u.exec(clause);
      if (!named) continue;
      const exported = named[1] ?? '';
      const local = named[2] ?? exported;
      if (exported === 'Router') addUniqueName(routers, local);
      else addUniqueName(factories, local);
    }
  }
  for (let round = 0; round < 8; round += 1) {
    const before = receivers.size;
    for (const match of source.matchAll(
      /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*(?:\(\s*[\s\S]*?\)|\.Router\s*\(\s*[\s\S]*?\)|new\s+[A-Za-z_$][\w$]*\s*\(\s*[\s\S]*?\))/gu
    )) {
      const left = match[1] ?? '';
      const right = match[2] ?? '';
      const text = match[0] ?? '';
      if (text.includes('.Router') && factories.has(right)) addUniqueName(receivers, left);
      else if (/\bnew\s+/u.test(text) && routers.has(right)) addUniqueName(receivers, left);
      else if (factories.has(right) || routers.has(right) || receivers.has(right)) {
        addUniqueName(receivers, left);
      }
    }
    for (const binding of jsNewConstructorBindings(source)) {
      if (routers.has(binding.ctor) || factories.has(binding.ctor)) {
        addUniqueName(receivers, binding.left);
      }
    }
    for (const match of source.matchAll(
      /\b([A-Za-z_$][\w$]*)\s*\.\s*use\s*\(\s*(?:(['"`])[^'"`]*\2\s*,\s*)?([A-Za-z_$][\w$]*)\s*[,)]/gu
    )) {
      if (receivers.has(match[1] ?? '')) addUniqueName(receivers, match[3]);
    }
    for (const match of source.matchAll(
      /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*[;,\n]/gu
    )) {
      if (receivers.has(match[2] ?? '')) addUniqueName(receivers, match[1]);
    }
    if (receivers.size === before) break;
  }
  return { receivers, factories, routers };
}

function splitTopLevelCallArgs(source: string, openParen: number): readonly string[] | undefined {
  let depth = 0;
  let quote: string | undefined;
  let escaped = false;
  let start = openParen + 1;
  const args: string[] = [];
  for (let index = openParen; index < source.length; index += 1) {
    const character = source[index] ?? '';
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      quote = character;
      continue;
    }
    if (character === '(' || character === '{' || character === '[') {
      depth += 1;
      continue;
    }
    if (character === ')' || character === '}' || character === ']') {
      if (character === ')' && depth === 1) {
        args.push(source.slice(start, index).trim());
        return args.filter((value) => value.length > 0);
      }
      depth -= 1;
      continue;
    }
    if (character === ',' && depth === 1) {
      args.push(source.slice(start, index).trim());
      start = index + 1;
    }
  }
  return undefined;
}

function literalRoutePath(argument: string): string | undefined {
  const matched = /^(['"`])([^'"`\r\n]*)\1$/u.exec(argument.trim());
  const routePath = matched?.[2];
  if (
    routePath === undefined ||
    routePath.includes('\\') ||
    routePath.includes('\0') ||
    routePath.includes('${') ||
    routePath.length > 2_048
  ) {
    return undefined;
  }
  return routePath;
}

function looksLikeRouteHandlerArg(argument: string): boolean {
  const trimmed = argument.trim();
  if (trimmed.length === 0) return false;
  if (/^(?:async\s+)?(?:\(|function\b)/u.test(trimmed)) return true;
  if (/=>/u.test(trimmed)) return true;
  if (/^[A-Za-z_$][\w$]*$/u.test(trimmed)) {
    return /(?:handler|middleware|controller|callback|requireUser|requireAdmin)$/iu.test(trimmed);
  }
  return false;
}

function isRouteShapedCall(method: string, args: readonly string[]): boolean {
  if (!NODE_ROUTE_METHOD.has(method.toLowerCase())) return false;
  if (args.length === 0) return false;
  const path = literalRoutePath(args[0] ?? '');
  if (path !== undefined) {
    return path.startsWith('/') || path.startsWith('*') || path.length === 0;
  }
  // Dynamic first arg (routeFromConfig) only counts with a handler-like later arg.
  // This avoids Map/Store `.get(key, value)` false positives poisoning the file.
  if (args.length < 2) return false;
  return args.slice(1).some((arg) => looksLikeRouteHandlerArg(arg));
}

interface JsTsRouteExtraction {
  readonly routes: readonly LiteralRoute[];
  readonly provenDynamic: number;
  readonly unprovenRouteShaped: number;
}

function collectPythonRouteReceivers(source: string): ReadonlySet<string> {
  const constructors = new Set<string>();
  const modules = new Map<string, Set<string>>();
  const receivers = new Set<string>();
  for (const match of source.matchAll(/^\s*from\s+([A-Za-z_][\w.]*)\s+import\s+([^\n#]+)/gmu)) {
    const imported = pythonHttpConstructorsFor(match[1] ?? '');
    if (imported.size === 0) continue;
    for (const clause of (match[2] ?? '').split(',')) {
      const named = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/u.exec(clause);
      if (!named?.[1] || !imported.has(named[1])) continue;
      addUniqueName(constructors, named[2] ?? named[1]);
    }
  }
  for (const match of source.matchAll(
    /^\s*import\s+([A-Za-z_][\w.]*)(?:\s+as\s+([A-Za-z_]\w*))?/gmu
  )) {
    const specifier = match[1] ?? '';
    const imported = pythonHttpConstructorsFor(specifier);
    if (imported.size === 0) continue;
    const alias = match[2] ?? specifier.split('.').pop() ?? specifier;
    modules.set(alias, new Set(imported));
  }
  for (const match of source.matchAll(
    /\b([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)(?:\s*\.\s*([A-Za-z_]\w*))?\s*\(/gu
  )) {
    const left = match[1] ?? '';
    const owner = match[2] ?? '';
    const member = match[3];
    if (member && (modules.get(owner)?.has(member) ?? false)) addUniqueName(receivers, left);
    else if (!member && constructors.has(owner)) addUniqueName(receivers, left);
  }
  for (let round = 0; round < 4; round += 1) {
    const before = receivers.size;
    for (const match of source.matchAll(/\b([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)\s*(?:[#\n]|$)/gmu)) {
      if (receivers.has(match[2] ?? '')) addUniqueName(receivers, match[1]);
    }
    if (receivers.size === before) break;
  }
  return receivers;
}

function extractPythonRoutes(source: string): JsTsRouteExtraction {
  const receivers = collectPythonRouteReceivers(source);
  const routes: LiteralRoute[] = [];
  let provenDynamic = 0;
  let unprovenRouteShaped = 0;
  const decorator =
    /@\s*([A-Za-z_]\w*)\s*\.\s*(get|post|put|patch|delete|options|head|route)\s*\(\s*(['"])([^'"\r\n]+)\3([^)]*)\)/giu;
  for (const match of source.matchAll(decorator)) {
    const receiver = match[1] ?? '';
    const methodName = (match[2] ?? '').toLowerCase();
    const routePath = match[4] ?? '';
    const rest = match[5] ?? '';
    const proven = receivers.has(receiver);
    if (
      !routePath ||
      routePath.length > 2_048 ||
      routePath.includes('\\') ||
      routePath.includes('\0') ||
      routePath.includes('${')
    ) {
      if (proven) provenDynamic += 1;
      else unprovenRouteShaped += 1;
      continue;
    }
    if (!proven) {
      unprovenRouteShaped += 1;
      continue;
    }
    if (methodName === 'route') {
      const methods = [...rest.matchAll(/['"](GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)['"]/giu)].map(
        (item) => (item[1] ?? '').toUpperCase()
      );
      if (methods.length === 0) routes.push({ method: 'GET', path: routePath });
      else for (const method of methods) routes.push({ method, path: routePath });
      continue;
    }
    routes.push({ method: methodName.toUpperCase(), path: routePath });
  }
  return { routes, provenDynamic, unprovenRouteShaped };
}

function collectGoImportedHttpPackages(source: string): ReadonlyMap<string, ReadonlySet<string>> {
  const packages = new Map<string, Set<string>>();
  const record = (specifier: string, alias: string | undefined): void => {
    const methods = goHttpMethodsFor(specifier);
    if (methods.size === 0) return;
    const name = alias || specifier.split('/').pop() || specifier;
    const existing = packages.get(name) ?? new Set<string>();
    for (const method of methods) existing.add(method);
    packages.set(name, existing);
  };
  for (const match of source.matchAll(
    /^\s*(?:import\s+)?(?:([A-Za-z_]\w*)\s+)?["']([^"']+)["']/gmu
  )) {
    record(match[2] ?? '', match[1]);
  }
  return packages;
}

function extractGoRoutes(source: string): JsTsRouteExtraction {
  const packages = collectGoImportedHttpPackages(source);
  const receivers = new Map<string, Set<string>>();
  for (const [name, methods] of packages) receivers.set(name, new Set(methods));
  for (const match of source.matchAll(
    /\b([A-Za-z_]\w*)\s*:?=\s*([A-Za-z_]\w*)\s*\.\s*(?:New|Default|NewRouter|DefaultServeMux)\s*\(/gu
  )) {
    const methods = receivers.get(match[2] ?? '');
    if (!methods) continue;
    receivers.set(match[1] ?? '', new Set(methods));
  }
  const routes: LiteralRoute[] = [];
  let provenDynamic = 0;
  let unprovenRouteShaped = 0;
  const call =
    /\b([A-Za-z_]\w*)\s*\.\s*(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|Any|HandleFunc|Handle)\s*\(\s*(['"])([^'"\r\n]*)\3/gmu;
  for (const match of source.matchAll(call)) {
    const receiver = match[1] ?? '';
    const methodName = match[2] ?? '';
    const routePath = match[4] ?? '';
    const admitted = receivers.get(receiver);
    const proven = Boolean(admitted?.has(methodName));
    if (
      !routePath ||
      routePath.length > 2_048 ||
      routePath.includes('\\') ||
      routePath.includes('\0')
    ) {
      if (proven) provenDynamic += 1;
      else unprovenRouteShaped += 1;
      continue;
    }
    if (!proven) {
      unprovenRouteShaped += 1;
      continue;
    }
    const method =
      methodName === 'HandleFunc' || methodName === 'Handle' ? 'GET' : methodName.toUpperCase();
    routes.push({ method: method === 'ANY' ? 'GET' : method, path: routePath });
  }
  return { routes, provenDynamic, unprovenRouteShaped };
}

function recordJsTsRouteCall(
  source: string,
  receiverProven: boolean,
  method: string,
  openParen: number,
  routes: LiteralRoute[],
  counts: { provenDynamic: number; unprovenRouteShaped: number }
): void {
  const args = splitTopLevelCallArgs(source, openParen);
  if (!args) {
    if (receiverProven) counts.provenDynamic += 1;
    else if (NODE_ROUTE_METHOD.has(method.toLowerCase())) counts.unprovenRouteShaped += 1;
    return;
  }
  const shaped = isRouteShapedCall(method, args);
  if (!receiverProven) {
    if (shaped) counts.unprovenRouteShaped += 1;
    return;
  }
  const routePath = literalRoutePath(args[0] ?? '');
  if (routePath !== undefined) {
    routes.push({ method: method.toUpperCase(), path: routePath });
    return;
  }
  counts.provenDynamic += 1;
}

function jsHttpReceiverProvenBefore(
  chain: {
    readonly root: string;
    readonly usedNew: boolean;
    readonly requireSpecifier: string | undefined;
    readonly steps: readonly (
      | { readonly kind: 'member'; readonly name: string }
      | { readonly kind: 'call'; readonly openParen: number }
    )[];
  },
  memberIndex: number,
  receivers: ReadonlySet<string>,
  factories: ReadonlySet<string>,
  routers: ReadonlySet<string>
): boolean {
  let identFactory =
    factories.has(chain.root) ||
    Boolean(chain.requireSpecifier && GRAPH_JS_HTTP_SPECIFIERS.has(chain.requireSpecifier));
  let identRouter = routers.has(chain.root);
  let valueReceiver = receivers.has(chain.root);
  let pendingConstruct = chain.usedNew && (identFactory || identRouter);
  for (let index = 0; index < memberIndex; index += 1) {
    const step = chain.steps[index];
    if (!step) continue;
    if (step.kind === 'member') {
      if (GRAPH_JS_HTTP_ROUTER_EXPORTS.has(step.name) && identFactory) {
        identRouter = true;
        identFactory = false;
        valueReceiver = false;
      }
      continue;
    }
    if (pendingConstruct || identFactory || identRouter || valueReceiver) {
      valueReceiver = true;
      pendingConstruct = false;
      identFactory = false;
      identRouter = false;
    }
  }
  return valueReceiver;
}

function extractJsTsRoutes(source: string): JsTsRouteExtraction {
  const { receivers, factories, routers } = collectJsTsRouteReceivers(source);
  const routes: LiteralRoute[] = [];
  const counts = { provenDynamic: 0, unprovenRouteShaped: 0 };
  for (const chain of scanEcmascriptCallChains(source)) {
    for (const [stepIndex, step] of chain.steps.entries()) {
      const call = chain.steps[stepIndex + 1];
      if (
        step.kind !== 'member' ||
        call?.kind !== 'call' ||
        !NODE_ROUTE_METHOD.has(step.name.toLowerCase())
      ) {
        continue;
      }
      const proven = jsHttpReceiverProvenBefore(chain, stepIndex, receivers, factories, routers);
      recordJsTsRouteCall(source, proven, step.name, call.openParen, routes, counts);
    }
  }
  return {
    routes,
    provenDynamic: counts.provenDynamic,
    unprovenRouteShaped: counts.unprovenRouteShaped,
  };
}

const NODE_ROUTE_EXTENSIONS = new Set([
  '.cjs',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.mts',
  '.ts',
  '.tsx',
]);

function extractLiteralRoutesFromView(source: string, sourceExtension: string): LiteralRoute[] {
  const routes: LiteralRoute[] = [];
  if (NODE_ROUTE_EXTENSIONS.has(sourceExtension)) {
    routes.push(...extractJsTsRoutes(source).routes);
  } else if (sourceExtension === '.py') {
    routes.push(...extractPythonRoutes(source).routes);
  } else if (sourceExtension === '.go') {
    routes.push(...extractGoRoutes(source).routes);
  } else if (['.java', '.kt', '.kts'].includes(sourceExtension)) {
    appendMatches(
      source,
      /@(Get|Post|Put|Patch|Delete)Mapping\s*\(\s*(?:value\s*=\s*)?(['"])([^'"\r\n]+)\2/gmu,
      1,
      3,
      routes
    );
  } else if (sourceExtension === '.cs') {
    appendMatches(
      source,
      /\[Http(Get|Post|Put|Patch|Delete|Options|Head)\s*\(\s*(['"])([^'"\r\n]*)\2/gmu,
      1,
      3,
      routes
    );
    appendMatches(
      source,
      /\bMap(Get|Post|Put|Patch|Delete)\s*\(\s*(['"])([^'"\r\n]*)\2/gmu,
      1,
      3,
      routes
    );
    for (const match of source.matchAll(/\bMapHealthChecks\s*\(\s*(['"])([^'"\r\n]*)\2/gmu)) {
      const routePath = match[2];
      if (
        routePath !== undefined &&
        routePath.length <= 2_048 &&
        !routePath.includes('\\') &&
        !routePath.includes('\0') &&
        !routePath.includes('${')
      ) {
        routes.push({ method: 'GET', path: routePath });
      }
    }
  } else if (['.ex', '.exs'].includes(sourceExtension)) {
    appendMatches(
      source,
      /^\s*(get|post|put|patch|delete|options|head)\s+(['"])([^'"\r\n]+)\2/gimu,
      1,
      3,
      routes
    );
  }
  return uniqueSortedRoutes(routes);
}

function uniqueSortedRoutes(routes: readonly LiteralRoute[]): LiteralRoute[] {
  return [
    ...new Map(
      routes
        .map((route) => ({
          method: route.method,
          path: route.path.length === 0 ? '/' : route.path,
        }))
        .map((route) => [`${route.method}\0${route.path}`, route])
    ).values(),
  ].sort(
    (left, right) => left.method.localeCompare(right.method) || left.path.localeCompare(right.path)
  );
}

interface CachedRouteObservation {
  readonly routes: readonly LiteralRoute[];
  readonly provenDynamic: number;
  readonly unprovenRouteShaped: number;
  readonly extraCandidates: number;
}

/**
 * Sound negative filter: when false, full observation must be empty. Used to
 * skip expensive call-chain scans on files with no route-shaped tokens.
 * Exported for oracle parity probes only.
 */
export function mayContainLiteralRouteShape(source: string, sourceExtension: string): boolean {
  if (NODE_ROUTE_EXTENSIONS.has(sourceExtension)) {
    return new RegExp(
      String.raw`(?:\.\s*(?:${NODE_ROUTE_HTTP_METHODS}|use|route|method)\s*\(|\b(?:Router|Hono|Application|NestFactory)\b|\b(?:express|fastify|koa|hono)\b|@hono/|@nestjs/)`,
      'i'
    ).test(source);
  }
  if (sourceExtension === '.py') {
    return /@(?:[\w]+\.)*(?:get|post|put|patch|delete|options|head|route)\s*\(|(?:FastAPI|APIRouter|Flask|Blueprint|Sanic|Quart)\s*\(/i.test(
      source
    );
  }
  if (sourceExtension === '.go') {
    return /\.\s*(?:Any|Handle(?:Func)?|Methods|PathPrefix|GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\s*\(|\b(?:http\.Handle|mux\.|gin\.|echo\.|chi\.)/i.test(
      source
    );
  }
  if (['.java', '.kt', '.kts'].includes(sourceExtension)) {
    return /@(?:Get|Post|Put|Patch|Delete|Request)Mapping\s*\(/u.test(source);
  }
  if (sourceExtension === '.cs') {
    return /\[Http(?:Get|Post|Put|Patch|Delete|Options|Head)\s*\(|\bMap(?:Get|Post|Put|Patch|Delete|Methods|HealthChecks)\s*\(/u.test(
      source
    );
  }
  if (['.ex', '.exs'].includes(sourceExtension)) {
    return /^\s*(?:get|post|put|patch|delete|options|head)\s+/imu.test(source);
  }
  return true;
}

/** Test/oracle: full observation without the negative filter. */
export function observeLiteralRoutesForOracle(
  source: string,
  sourceExtension: string
): CachedRouteObservation {
  if (NODE_ROUTE_EXTENSIONS.has(sourceExtension)) {
    const extracted = extractJsTsRoutes(source);
    return {
      routes: uniqueSortedRoutes(extracted.routes),
      provenDynamic: extracted.provenDynamic,
      unprovenRouteShaped: extracted.unprovenRouteShaped,
      extraCandidates: 0,
    };
  }
  if (sourceExtension === '.py') {
    const extracted = extractPythonRoutes(source);
    return {
      routes: uniqueSortedRoutes(extracted.routes),
      provenDynamic: extracted.provenDynamic,
      unprovenRouteShaped: extracted.unprovenRouteShaped,
      extraCandidates: 0,
    };
  }
  if (sourceExtension === '.go') {
    const extracted = extractGoRoutes(source);
    return {
      routes: uniqueSortedRoutes(extracted.routes),
      provenDynamic: extracted.provenDynamic,
      unprovenRouteShaped: extracted.unprovenRouteShaped,
      extraCandidates: 0,
    };
  }
  const routes = extractLiteralRoutesFromView(source, sourceExtension);
  return {
    routes,
    provenDynamic: 0,
    unprovenRouteShaped: 0,
    extraCandidates: Math.max(0, routeCandidateCount(source, sourceExtension) - routes.length),
  };
}

function routeCandidateCount(source: string, sourceExtension: string): number {
  if (NODE_ROUTE_EXTENSIONS.has(sourceExtension)) {
    const extracted = extractJsTsRoutes(source);
    return extracted.routes.length + extracted.provenDynamic + extracted.unprovenRouteShaped;
  }
  if (sourceExtension === '.py') {
    const extracted = extractPythonRoutes(source);
    return extracted.routes.length + extracted.provenDynamic + extracted.unprovenRouteShaped;
  }
  if (sourceExtension === '.go') {
    const extracted = extractGoRoutes(source);
    return extracted.routes.length + extracted.provenDynamic + extracted.unprovenRouteShaped;
  }
  if (['.ex', '.exs'].includes(sourceExtension)) {
    return [...source.matchAll(/^\s*(?:get|post|put|patch|delete|options|head)\s+/gimu)].length;
  }
  if (['.java', '.kt', '.kts'].includes(sourceExtension)) {
    return [...source.matchAll(/@(?:Get|Post|Put|Patch|Delete|Request)Mapping\s*\(/gu)].length;
  }
  if (sourceExtension === '.cs') {
    return [
      ...source.matchAll(
        /(?:\[Http(?:Get|Post|Put|Patch|Delete|Options|Head)\s*\(|\bMap(?:Get|Post|Put|Patch|Delete|Methods|HealthChecks)\s*\()/gu
      ),
    ].length;
  }
  return 0;
}
