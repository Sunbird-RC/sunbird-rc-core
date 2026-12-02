import { importOnce } from './esm-import';

describe('importOnce', () => {
  it('returns the same module for repeated calls', async () => {
    expect(await importOnce('path')).toBe(await importOnce('path'));
  });

  it('retries a load that failed', async () => {
    const missing = 'rc-module-that-does-not-exist';
    const first = importOnce(missing);
    await expect(first).rejects.toThrow();
    expect(importOnce(missing)).not.toBe(first);
  });
});
