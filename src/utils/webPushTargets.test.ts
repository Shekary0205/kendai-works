import { describe, expect, it } from 'vitest';
import { pickWebPushTargets, staleWebPushEndpoints } from '../../supabase/functions/make-server-04680042/web_push_targets.ts';

const row = (endpoint: string, organization_id: string, updated_at: string, auth = 'a') => ({
  endpoint, organization_id, updated_at, p256dh: 'k', auth,
});

describe('pickWebPushTargets', () => {
  it('同じ端末は団体ごとに行があっても 1 回だけ送る', () => {
    const subs = [row('pc', 'o1', '2026-11-01'), row('pc', 'o2', '2026-11-01'), row('pc', 'o3', '2026-11-01')];
    expect(pickWebPushTargets(subs, 'o2')).toHaveLength(1);
  });
  it('PC とスマホの両方に送る (後から登録した端末で前の端末が消えない)', () => {
    const subs = [row('pc', 'o1', '2026-11-01'), row('phone', 'o1', '2026-11-20')];
    expect(pickWebPushTargets(subs, 'o1').map((s) => s.endpoint)).toEqual(['phone', 'pc']);
  });
  it('通知の団体の行が無い端末にも送る', () => {
    const subs = [row('pc', 'o1', '2026-11-01'), row('phone', 'o2', '2026-11-20')];
    expect(pickWebPushTargets(subs, 'o1').map((s) => s.endpoint).sort()).toEqual(['pc', 'phone']);
  });
  it('鍵は通知の団体の行を優先し、無ければ新しい行', () => {
    const subs = [row('pc', 'o1', '2026-11-01', 'old'), row('pc', 'o2', '2026-11-05', 'new')];
    expect(pickWebPushTargets(subs, 'o1')[0].auth).toBe('old');
    expect(pickWebPushTargets(subs, 'o9')[0].auth).toBe('new');
    expect(pickWebPushTargets(subs, null)[0].auth).toBe('new');
  });
  it('上限台数まで、新しい端末から', () => {
    const subs = Array.from({ length: 12 }, (_, i) => row(`e${i}`, 'o1', `2026-11-${String(i + 1).padStart(2, '0')}`));
    const picked = pickWebPushTargets(subs, 'o1', 10).map((s) => s.endpoint);
    expect(picked).toHaveLength(10);
    expect(picked).not.toContain('e0');
    expect(picked).not.toContain('e1');
  });
});

describe('staleWebPushEndpoints', () => {
  it('上限以下なら消さない', () => {
    expect(staleWebPushEndpoints([{ endpoint: 'a', updated_at: '1' }, { endpoint: 'a', updated_at: '2' }], 1)).toEqual([]);
  });
  it('古い端末から消す (同じ端末は一番新しい日時で比べる)', () => {
    const rows = [
      { endpoint: 'a', updated_at: '2026-11-01' },
      { endpoint: 'a', updated_at: '2026-11-30' },
      { endpoint: 'b', updated_at: '2026-11-10' },
      { endpoint: 'c', updated_at: '2026-11-20' },
    ];
    expect(staleWebPushEndpoints(rows, 2)).toEqual(['b']);
  });
});
