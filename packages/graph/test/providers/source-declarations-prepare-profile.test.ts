import { describe, expect, it } from 'vitest';

import {
  SourceDeclarationsPrepareProfile,
  sourceDeclarationsPrepareProfileEnabled,
} from '../../src/providers/source-declarations-prepare-profile.js';

describe('SourceDeclarationsPrepareProfile', () => {
  it('is disabled unless WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE=1', () => {
    const previous = process.env.WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE;
    delete process.env.WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE;
    expect(sourceDeclarationsPrepareProfileEnabled()).toBe(false);
    if (previous === undefined) delete process.env.WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE;
    else process.env.WORKSPAI_GRAPH_SOURCE_PREPARE_PROFILE = previous;
  });

  it('counts knownPreparePct from named buckets only', () => {
    const profile = new SourceDeclarationsPrepareProfile(true);
    profile.notePreparePullMs(100);
    profile.add('declarationExtraction', 40);
    profile.add('callSiteScanning', 30);
    profile.add('perFileResidual', 25, { files: 1 });
    expect(profile.namedPrepareMs()).toBe(70);
    expect(profile.perFileResidualTotalMs()).toBe(25);
    expect(100 - profile.namedPrepareMs()).toBe(30);
  });

  it('accumulates bucket wall time when enabled', () => {
    const profile = new SourceDeclarationsPrepareProfile(true);
    const file = profile.beginFile();
    profile.notePreparePullMs(10);
    file.add('matrixDecode', 0.007);
    file.add('declarationExtraction', 0.008);
    profile.recordStats('declarationExtraction', { symbolsProduced: 3 });
    file.close();
    expect(profile.isEnabled()).toBe(true);
    profile.finish();
  });

  it('counts ordering and re-export indexing as named prepare work', () => {
    const profile = new SourceDeclarationsPrepareProfile(true);
    profile.notePreparePullMs(100);
    profile.add('preparedFileOrdering', 7);
    profile.add('reexportIndex', 13);
    expect(profile.namedPrepareMs()).toBe(20);
  });

  it('attributes exclusive residual into prepareOrchestration without double-count', () => {
    const profile = new SourceDeclarationsPrepareProfile(true);
    profile.notePreparePullMs(100);
    profile.add('declarationExtraction', 40);
    profile.add('perFileResidual', 10, { files: 1 });
    profile.attributeExclusiveResidual('prepareOrchestration');
    expect(profile.namedPrepareMs()).toBe(90);
    expect(profile.perFileResidualTotalMs()).toBe(10);
    profile.attributeExclusiveResidual('prepareOrchestration');
    expect(profile.namedPrepareMs()).toBe(90);
  });
});
