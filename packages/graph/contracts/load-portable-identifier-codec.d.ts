export function loadPortableIdentifierCodecContract(): {
  readonly schema: string;
  readonly id: string;
  readonly version: string;
};

export function portableIdentifierCodecDigestFromContract(contract: {
  readonly id: string;
  readonly version: string;
}): string;
