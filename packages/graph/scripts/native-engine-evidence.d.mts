export interface NativeEngineSourceEvidence {
  readonly digest: string;
  readonly inputs: readonly string[];
  readonly scope: string;
}
export function nativeEngineSourceInputFiles(): string[];
export function nativeEngineSourceEvidence(): NativeEngineSourceEvidence;
