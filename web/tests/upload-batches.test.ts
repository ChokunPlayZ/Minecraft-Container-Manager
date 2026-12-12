import { describe, expect, it, vi } from 'vitest';
import * as csrf from '../src/api/csrf';
import { api, batchFiles } from '../src/api/client';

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

describe('api.uploadFiles', () => {
  it('sends small files in batches and large files in chunks', async () => {
    vi.spyOn(csrf, 'ensureCsrf').mockResolvedValue('t');
    const sent: Array<{ url: string; size: number }> = [];
    class FakeXHR {
      upload: { onprogress?: (e: ProgressEvent) => void } = {};
      status = 0;
      responseText = '';
      onload?: () => void;
      onerror?: () => void;
      withCredentials = false;
      private url = '';
      open(_m: string, url: string) { this.url = url; }
      setRequestHeader() {}
      send(body: Blob | FormData) {
        const size = body instanceof Blob ? body.size : [...body.values()].reduce((n, v) => n + (v as File).size, 0);
        sent.push({ url: this.url, size });
        const params = new URL(this.url, 'http://x').searchParams;
        const last = !params.has('offset') || Number(params.get('offset')) + size === Number(params.get('total'));
        this.status = last ? 201 : 202;
        this.responseText = JSON.stringify(params.has('offset') ? (last ? { name: params.get('name') } : { received: 1 }) : []);
        this.onload?.();
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXHR);
    const MB = 1024 * 1024;
    const file = (name: string, size: number) => ({ name, size, slice: (a: number, b: number) => new Blob([new Uint8Array(Math.min(b, size) - a)]) }) as unknown as File;
    const progress: number[] = [];
    await api.uploadFiles('s', [new File([new Uint8Array(10 * MB)], 'a.jar'), file('big.zip', 200 * MB)], 'mods', (loaded) => progress.push(loaded));

    expect(sent.map((r) => r.size)).toEqual([10 * MB, 90 * MB, 90 * MB, 20 * MB]);
    expect(sent[0].url).toContain('/files/upload?dir=mods');
    const offsets = sent.slice(1).map((r) => new URL(r.url, 'http://x').searchParams.get('offset'));
    expect(offsets).toEqual(['0', String(90 * MB), String(180 * MB)]);
    expect(progress.at(-1)).toBe(210 * MB);
    vi.unstubAllGlobals();
  });
});
