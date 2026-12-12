import { describe, expect, it } from 'vitest';
import { batchFiles } from '../src/api/client';

const f = (size: number) => ({ size });

describe('batchFiles', () => {
  it('keeps each batch under the limit and preserves order', () => {
    const files = [f(40), f(40), f(40), f(10), f(200), f(5)];
    expect(batchFiles(files, 100).map((b) => b.map((x) => x.size))).toEqual([[40, 40], [40, 10], [200], [5]]);
  });

  it('returns no batches for no files', () => {
    expect(batchFiles([], 100)).toEqual([]);
  });
});
