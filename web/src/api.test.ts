import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fetchVeille } from './api';

describe('401 handling', () => {
  const reload = vi.fn();
  beforeEach(() => {
    reload.mockClear();
    vi.stubGlobal('location', { ...window.location, reload, search: '' });
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 401 }));
  });
  it('reloads once, not again within 10 s, and still throws', async () => {
    await expect(fetchVeille(null, null)).rejects.toThrow('401');
    expect(reload).toHaveBeenCalledTimes(1);
    await expect(fetchVeille(null, null)).rejects.toThrow('401');
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
