import { describe, expect, it } from 'vitest';
import { MAX_AGENT_TASK_BYTES, readAgentTaskFromStdin } from '../agent-task-input.js';

async function* chunks(...values: Uint8Array[]) {
  for (const value of values) yield value;
}

describe('agent task stdin input', () => {
  it('preserves multilingual text, quotes, shell metacharacters, and line breaks exactly', async () => {
    const request =
      '\u0641\u0627\u0631\u0633\u06cc\nFix `to_element` for "status"; keep $(touch marker) literal.\n\u65e5\u672c\u8a9e';
    const bytes = Buffer.from(request, 'utf8');
    const result = await readAgentTaskFromStdin(
      chunks(bytes.subarray(0, 7), bytes.subarray(7, 29), bytes.subarray(29))
    );

    expect(result).toBe(request);
  });

  it('rejects invalid UTF-8 rather than replacing bytes silently', async () => {
    await expect(readAgentTaskFromStdin(chunks(Buffer.from([0xc3, 0x28])))).rejects.toThrow(
      'must be valid UTF-8'
    );
  });

  it('enforces the UTF-8 byte limit while reading', async () => {
    await expect(
      readAgentTaskFromStdin(chunks(Buffer.alloc(MAX_AGENT_TASK_BYTES + 1, 0x61)))
    ).rejects.toThrow(`${MAX_AGENT_TASK_BYTES} UTF-8 bytes`);
  });
});
