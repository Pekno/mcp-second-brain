import { describe, expect, it } from 'vitest';
import { captureLog, log, type RunLine } from '../src/log.js';

describe('run log lines', () => {
  it('leaves out a value that is not set, keeps null, zero and false', async () => {
    const lines: RunLine[] = [];
    await captureLog(lines, async () => log.info('job finished', { job: 'x', ok: false, items: 0, message: undefined, last: null }));
    expect(lines.map((l) => l.detail)).toEqual(['job=x · ok=false · items=0 · last=null']);
  });
});
