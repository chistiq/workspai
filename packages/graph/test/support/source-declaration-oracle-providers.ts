import { loadNodeBundledGraphNativePort } from '../../src/adapters/node/index.js';
import { createStandardRepositoryProviders } from '../../src/providers/index.js';
import {
  createSourceDeclarationsOracleProvider,
  SOURCE_DECLARATIONS_PROVIDER_ID,
} from './source-declarations-oracle.js';
export function sourceDeclarationOracleProviders() {
  return createStandardRepositoryProviders({ loadNative: loadNodeBundledGraphNativePort }).map(
    (provider) =>
      provider.manifest.id === SOURCE_DECLARATIONS_PROVIDER_ID
        ? createSourceDeclarationsOracleProvider({ loadNative: loadNodeBundledGraphNativePort })
        : provider
  );
}
