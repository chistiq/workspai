/** Unit-specific native execution gates for safe-path measurement workers. */
export function safePathShouldAssertSourceEdges(mode: string, nativeTreatment: boolean): boolean {
  return (
    mode === 'identity' ||
    mode === 'call-graph' ||
    mode === 'repository-routes' ||
    mode === 'source-file' ||
    mode === 'native-core' ||
    mode === 'provider-boundaries' ||
    mode === 'language-imports' ||
    (mode === 'source-edges' && nativeTreatment)
  );
}

export function safePathShouldAssertRepositoryRoutes(
  mode: string,
  eligibleInputs: number
): boolean {
  return mode === 'repository-routes' || eligibleInputs > 0;
}
