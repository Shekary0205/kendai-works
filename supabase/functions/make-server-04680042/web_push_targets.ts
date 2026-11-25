// Web Push の送り先選び (index.ts から使う。テストしやすいよう別ファイルにしている)

// 1 ユーザーあたりの Web Push 端末 (endpoint) の上限
export const MAX_WEB_PUSH_ENDPOINTS_PER_USER = 10;

// 送信先の端末を選ぶ。endpoint ごとに 1 件 (同じ端末に同じ通知を重ねて送らない)。
// 鍵は、通知の団体の行があればそれを、無ければ最後に保存した行のものを使う (同じ端末なら鍵は同じはずだが念のため)。
// 最後に保存した日時が新しい端末から最大 limit 台まで
export function pickWebPushTargets<T extends { endpoint: string; organization_id: string; updated_at: string | null }>(
  subs: T[],
  organizationId: string | null | undefined,
  limit: number = MAX_WEB_PUSH_ENDPOINTS_PER_USER,
): T[] {
  const byEndpoint = new Map<string, T>();
  for (const sub of subs) {
    if (!sub?.endpoint) continue;
    const prev = byEndpoint.get(sub.endpoint);
    if (!prev) { byEndpoint.set(sub.endpoint, sub); continue; }
    const prevMatch = !!organizationId && prev.organization_id === organizationId;
    const curMatch = !!organizationId && sub.organization_id === organizationId;
    if (curMatch && !prevMatch) { byEndpoint.set(sub.endpoint, sub); continue; }
    if (curMatch === prevMatch && (sub.updated_at || '') > (prev.updated_at || '')) byEndpoint.set(sub.endpoint, sub);
  }
  return [...byEndpoint.values()]
    .sort((a, b) => ((a.updated_at || '') < (b.updated_at || '') ? 1 : (a.updated_at || '') > (b.updated_at || '') ? -1 : 0))
    .slice(0, limit);
}

// 上限を超えた端末 (最後に保存した日時が古い順) の endpoint を返す
export function staleWebPushEndpoints(
  rows: Array<{ endpoint: string; updated_at: string | null }>,
  limit: number = MAX_WEB_PUSH_ENDPOINTS_PER_USER,
): string[] {
  const latest = new Map<string, string>();
  for (const r of rows) {
    if (!r?.endpoint) continue;
    const t = r.updated_at || '';
    const prev = latest.get(r.endpoint);
    if (prev === undefined || t > prev) latest.set(r.endpoint, t);
  }
  if (latest.size <= limit) return [];
  return [...latest.entries()]
    .sort((a, b) => (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0))
    .slice(limit)
    .map(([endpoint]) => endpoint);
}
