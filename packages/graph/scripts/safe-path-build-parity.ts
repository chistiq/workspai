/** Semantic equality and coverage completion are independent acceptance facts. */
export function assessNativeBuildParity(
  runs: readonly { readonly status: string; readonly nativeFactDigest?: string | null }[]
) {
  const digests = runs
    .map((run) => run.nativeFactDigest)
    .filter((digest): digest is string => typeof digest === 'string' && digest.length > 0);
  const unique = [...new Set(digests)];
  return {
    buildsComplete: runs.length > 0 && runs.every((run) => run.status === 'complete'),
    digestMatch: runs.length > 0 && digests.length === runs.length && unique.length === 1,
    digests: unique,
  };
}
