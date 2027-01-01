/** Output allocation policy only. Rust remains the request validation authority. */
export function sourcePipelineOutputCapacity(request: Uint8Array): number {
  if (
    request.byteLength >= 16 &&
    request[0] === 0x53 &&
    request[1] === 0x50 &&
    request[2] === 0x32 &&
    request[3] === 0
  ) {
    const view = new DataView(request.buffer, request.byteOffset, request.byteLength);
    const op = view.getUint32(8, true);
    if (view.getUint32(4, true) === 2) {
      if (op === 50) {
        const prefix = new TextDecoder().decode(
          request.subarray(20, Math.min(request.byteLength, 20 + 128))
        );
        if (
          prefix.startsWith('{"operation":"workspace-project-graph-open"') ||
          prefix.startsWith('{"operation":"workspace-project-graph-append"') ||
          prefix.startsWith('{"operation":"workspace-project-graph-release"')
        ) {
          return 4_096;
        }
      }
      if ((op >= 1 && op <= 3) || op === 6) return 0;
      // Projection output scales with facts, not request/source byte length.
      if (op === 4 || op === 5 || op === 7 || op === 8) return 65_536;
    }
  }
  return Math.min(24 * 1024 * 1024, Math.max(request.byteLength * 2, 65_536));
}
