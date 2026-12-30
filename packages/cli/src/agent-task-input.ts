import { TextDecoder } from 'node:util';

/** Maximum untrusted task payload accepted by agent context, measured as UTF-8 bytes. */
export const MAX_AGENT_TASK_BYTES = 4 * 1024;

/** Read a bounded UTF-8 task from stdin without involving shell argument parsing. */
export async function readAgentTaskFromStdin(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;

  for await (const chunk of stream) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_AGENT_TASK_BYTES) {
      throw new Error(`Task input on stdin must not exceed ${MAX_AGENT_TASK_BYTES} UTF-8 bytes.`);
    }
    chunks.push(buffer);
  }

  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new Error('Task input on stdin must be valid UTF-8.');
  }
}
