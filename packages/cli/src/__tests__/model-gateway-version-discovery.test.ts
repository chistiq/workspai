import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import YAML from 'yaml';

import {
  MODEL_GATEWAY_DISCOVERY_EXIT,
  discoverModelGatewayVersions,
  discoveryExitCode,
  formatModelGatewayDiscoverySummary,
} from '../model-gateways/version-discovery.js';
import {
  BUILTIN_MODEL_GATEWAY_VERSION_BASELINES,
  sdkCorePackage,
} from '../model-gateways/version-policy.js';

type JsonMap = Record<string, unknown>;

function jsonResponse(
  payload: unknown
): Promise<{ ok: true; status: 200; json: () => Promise<unknown> }> {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: async () => payload,
  });
}

function npmPackument(name: string, latest: string, extra: JsonMap = {}): JsonMap {
  return {
    'dist-tags': { latest },
    versions: {
      [latest]: extra,
    },
  };
}

function pypiPayload(version: string, yanked = false): JsonMap {
  return {
    info: { version },
    releases: {
      [version]: [{ yanked }],
    },
  };
}

function githubRelease(tag: string, flags?: { prerelease?: boolean; draft?: boolean }): JsonMap {
  return {
    tag_name: tag,
    prerelease: flags?.prerelease === true,
    draft: flags?.draft === true,
  };
}

function goProxy(version: string): JsonMap {
  return { Version: version };
}

function mockedFetch(routes: Record<string, unknown>): typeof fetch {
  return (async (input: string) => {
    const url = String(input);
    const match = Object.entries(routes).find(([pattern]) => url.includes(pattern));
    if (!match) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    return jsonResponse(match[1]);
  }) as unknown as typeof fetch;
}

const typescript = sdkCorePackage(
  BUILTIN_MODEL_GATEWAY_VERSION_BASELINES.find(
    (entry) => entry.adapterId === 'openrouter-typescript'
  )!
);
const python = sdkCorePackage(
  BUILTIN_MODEL_GATEWAY_VERSION_BASELINES.find((entry) => entry.adapterId === 'openrouter-python')!
);

describe('model gateway version discovery', () => {
  it('authenticates only GitHub requests and never serializes the token', async () => {
    const seen: { url: string; authorization?: string }[] = [];
    const routes = mockedFetch({
      'registry.npmjs.org/@openrouter/sdk': npmPackument(typescript.name, typescript.version),
      'pypi.org/pypi/openrouter/json': pypiPayload(python.version),
      'OpenRouterTeam/typescript-sdk/releases': [githubRelease(`v${typescript.version}`)],
      'OpenRouterTeam/python-sdk/releases': [githubRelease(`v${python.version}`)],
      'proxy.golang.org': goProxy('v0.8.32'),
    });
    const discovery = await discoverModelGatewayVersions({
      githubToken: 'test-discovery-token',
      fetcher: async (url, init) => {
        seen.push({ url, authorization: init?.headers?.authorization });
        return routes(url);
      },
    });
    expect(discovery.outcome).toBe('current');
    expect(seen.filter((call) => call.url.startsWith('https://api.github.com/'))).toHaveLength(2);
    for (const call of seen) {
      expect(call.authorization).toBe(
        call.url.startsWith('https://api.github.com/') ? 'Bearer test-discovery-token' : undefined
      );
    }
    expect(JSON.stringify(discovery)).not.toContain('test-discovery-token');
  });

  it('preserves registry evidence when GitHub rejects the lookup', async () => {
    const routes = mockedFetch({
      'registry.npmjs.org/@openrouter/sdk': npmPackument(typescript.name, typescript.version),
      'pypi.org/pypi/openrouter/json': pypiPayload(python.version),
      'proxy.golang.org': goProxy('v0.8.32'),
    });
    const discovery = await discoverModelGatewayVersions({
      githubToken: '',
      fetcher: async (url) =>
        url.startsWith('https://api.github.com/')
          ? { ok: false, status: 403, json: async () => ({}) }
          : routes(url),
    });
    expect(discovery.outcome).toBe('unavailable');
    expect(discovery.proposedDocument).toBeNull();
    for (const adapter of discovery.adapters) {
      expect(adapter.registryVersion).toBe(adapter.pinnedVersion);
      expect(adapter.githubVersion).toBeNull();
      expect(adapter.detail).toContain('HTTP 403');
    }
  });

  it('reports current when registry and GitHub agree with the baseline', async () => {
    const discovery = await discoverModelGatewayVersions({
      generatedAt: '2026-09-21T00:00:00.000Z',
      fetcher: mockedFetch({
        'registry.npmjs.org/@openrouter/sdk': npmPackument(typescript.name, typescript.version),
        'pypi.org/pypi/openrouter/json': pypiPayload(python.version),
        'OpenRouterTeam/typescript-sdk/releases': [githubRelease(`v${typescript.version}`)],
        'OpenRouterTeam/python-sdk/releases': [githubRelease(`v${python.version}`)],
        'proxy.golang.org': goProxy('v0.8.32'),
      }),
    });
    expect(discovery.outcome).toBe('current');
    expect(discovery.automaticMutation).toBe(false);
    expect(discovery.proposedDocument).toBeNull();
    expect(discoveryExitCode(discovery.outcome)).toBe(MODEL_GATEWAY_DISCOVERY_EXIT.CURRENT);
    expect(discovery.excluded[0]?.status).toBe('still-excluded');
    expect(formatModelGatewayDiscoverySummary(discovery)).toContain(
      'CURRENT openrouter-typescript'
    );
  });

  it('proposes an update only when every source agrees on a newer stable version', async () => {
    const nextTs = '9.9.9';
    const discovery = await discoverModelGatewayVersions({
      generatedAt: '2026-09-22T00:00:00.000Z',
      fetcher: mockedFetch({
        'registry.npmjs.org/@openrouter/sdk': npmPackument(typescript.name, nextTs),
        'pypi.org/pypi/openrouter/json': pypiPayload(python.version),
        'OpenRouterTeam/typescript-sdk/releases': [githubRelease(`v${nextTs}`)],
        'OpenRouterTeam/python-sdk/releases': [githubRelease(`v${python.version}`)],
        'proxy.golang.org': goProxy('v0.8.32'),
      }),
    });
    expect(discovery.outcome).toBe('update-available');
    expect(discovery.proposedDocument?.baselines[0]?.sdkVersion).toBe(nextTs);
    expect(discovery.proposedDocument?.baselines[1]?.sdkVersion).toBe(python.version);
    expect(discoveryExitCode(discovery.outcome)).toBe(
      MODEL_GATEWAY_DISCOVERY_EXIT.UPDATE_AVAILABLE
    );
  });

  it('classifies registry/GitHub disagreement without proposing a write', async () => {
    const discovery = await discoverModelGatewayVersions({
      fetcher: mockedFetch({
        'registry.npmjs.org/@openrouter/sdk': npmPackument(typescript.name, '9.9.9'),
        'pypi.org/pypi/openrouter/json': pypiPayload(python.version),
        'OpenRouterTeam/typescript-sdk/releases': [githubRelease(`v${typescript.version}`)],
        'OpenRouterTeam/python-sdk/releases': [githubRelease(`v${python.version}`)],
        'proxy.golang.org': goProxy('v0.8.32'),
      }),
    });
    expect(discovery.outcome).toBe('disagreement');
    expect(discovery.proposedDocument).toBeNull();
    expect(discoveryExitCode(discovery.outcome)).toBe(MODEL_GATEWAY_DISCOVERY_EXIT.DISAGREEMENT);
  });

  it('rejects prerelease, yanked, deprecated, and unavailable sources', async () => {
    const prerelease = await discoverModelGatewayVersions({
      fetcher: mockedFetch({
        'registry.npmjs.org/@openrouter/sdk': npmPackument(typescript.name, '9.9.9-rc.1'),
        'pypi.org/pypi/openrouter/json': pypiPayload(python.version),
        'OpenRouterTeam/typescript-sdk/releases': [
          githubRelease('v9.9.9-rc.1', { prerelease: true }),
        ],
        'OpenRouterTeam/python-sdk/releases': [githubRelease(`v${python.version}`)],
        'proxy.golang.org': goProxy('v0.8.32'),
      }),
    });
    expect(prerelease.outcome).toBe('invalid');

    const yanked = await discoverModelGatewayVersions({
      fetcher: mockedFetch({
        'registry.npmjs.org/@openrouter/sdk': npmPackument(typescript.name, typescript.version),
        'pypi.org/pypi/openrouter/json': pypiPayload('9.9.9', true),
        'OpenRouterTeam/typescript-sdk/releases': [githubRelease(`v${typescript.version}`)],
        'OpenRouterTeam/python-sdk/releases': [githubRelease('v9.9.9')],
        'proxy.golang.org': goProxy('v0.8.32'),
      }),
    });
    expect(
      yanked.adapters.find((adapter) => adapter.adapterId === 'openrouter-python')?.status
    ).toBe('invalid');

    const deprecated = await discoverModelGatewayVersions({
      fetcher: mockedFetch({
        'registry.npmjs.org/@openrouter/sdk': npmPackument(typescript.name, '9.9.9', {
          deprecated: 'do not use',
        }),
        'pypi.org/pypi/openrouter/json': pypiPayload(python.version),
        'OpenRouterTeam/typescript-sdk/releases': [githubRelease('v9.9.9')],
        'OpenRouterTeam/python-sdk/releases': [githubRelease(`v${python.version}`)],
        'proxy.golang.org': goProxy('v0.8.32'),
      }),
    });
    expect(deprecated.outcome).toBe('invalid');

    const unavailable = await discoverModelGatewayVersions({
      fetcher: mockedFetch({
        'pypi.org/pypi/openrouter/json': pypiPayload(python.version),
        'OpenRouterTeam/python-sdk/releases': [githubRelease(`v${python.version}`)],
        'proxy.golang.org': goProxy('v0.8.32'),
      }),
    });
    expect(unavailable.outcome).toBe('unavailable');
    expect(discoveryExitCode(unavailable.outcome)).toBe(MODEL_GATEWAY_DISCOVERY_EXIT.UNAVAILABLE);
  });
});

describe('model gateway workflows', () => {
  it('pins actions and never commits, publishes, or uses pull_request_target', () => {
    const repositoryRoot = path.resolve(__dirname, '..', '..', '..', '..');
    const qualification = fs.readFileSync(
      path.join(repositoryRoot, '.github/workflows/model-gateway-qualification.yml'),
      'utf8'
    );
    const discovery = fs.readFileSync(
      path.join(repositoryRoot, '.github/workflows/model-gateway-version-discovery.yml'),
      'utf8'
    );
    for (const workflow of [qualification, discovery]) {
      expect(workflow).not.toContain('pull_request_target');
      expect(workflow).not.toContain('git commit');
      expect(workflow).not.toContain('git push');
      expect(workflow).not.toContain('gh pr create');
      expect(workflow).not.toContain('npm publish');
      expect(workflow).not.toMatch(/OPENROUTER_API_KEY:\s*\$\{\{/);
      const uses = [...workflow.matchAll(/uses:\s+([^\s#]+)/g)].map((match) => match[1]!);
      for (const reference of uses) {
        if (reference.startsWith('./')) {
          const actionDirectory = path.resolve(repositoryRoot, reference);
          const relativeActionDirectory = path.relative(repositoryRoot, actionDirectory);
          expect(relativeActionDirectory).not.toBe('..');
          expect(relativeActionDirectory.startsWith(`..${path.sep}`)).toBe(false);
          expect(
            fs.existsSync(path.join(actionDirectory, 'action.yml')) ||
              fs.existsSync(path.join(actionDirectory, 'action.yaml'))
          ).toBe(true);
          continue;
        }
        expect(reference).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[a-f0-9]{40}$/);
      }
    }
    const qualificationWorkflow = YAML.parse(qualification);
    const runnerMatrix = qualificationWorkflow.jobs.qualify.strategy.matrix.os;
    expect(runnerMatrix).toContain('["ubuntu-24.04"]');
    expect(runnerMatrix).toContain('["ubuntu-24.04","macos-latest","windows-latest"]');
    expect(runnerMatrix).not.toContain('ubuntu-latest');
    expect(qualification).toContain("inputs.qualification_mode == 'fast'");
    expect(qualification).not.toContain("inputs.qualification_mode == 'full'");
    expect(qualification).toContain('OpenRouter gateways');
    expect(qualification).not.toContain('kit: [typescript, python]');
    expect(qualification).not.toContain('matrix.kit');
    expect(qualification).not.toContain('NPM_CONFIG_CACHE');
    expect(qualification).not.toMatch(/^\s{6}(?:npm_config_cache|PIP_CACHE_DIR):/m);
    expect(qualification).toContain('model-gateway-generated-projects.test.ts');
    expect(qualification).toContain('model-gateway-workspace-lifecycle.test.ts');
    expect(qualification).toContain('model-gateway-policy-parity.test.ts');
    expect(discovery).toContain('propose-model-gateway-version-update.ts');
    const discoveryStep = YAML.parse(discovery).jobs.discover.steps.find(
      (step: { id?: string }) => step.id === 'discover'
    );
    expect(discoveryStep.env.GITHUB_TOKEN).toBe('${{ github.token }}');
    expect(discovery).toContain('adapter.detail');
    expect(discovery).toContain('diff -u');
    expect(discovery).toContain('proposed.json');
    expect(discovery).not.toContain('0 current, 10 update available');
    expect(discovery).not.toContain('--write');
    expect(YAML.parse(discovery).permissions).toEqual({ contents: 'read' });
    expect(qualificationWorkflow.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    });
  });
});
