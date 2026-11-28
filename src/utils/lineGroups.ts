/** 団体に結び付けた LINE グループ (予定の「LINEグループに出席ボタンを送る」と送るグループの選択に使う) */
import { useEffect, useState } from 'react';
import { createClient } from './supabase/client';
import { projectId } from './supabase/info';

export type LineGroupOption = { id: string; name: string };
const cache = new Map<string, LineGroupOption[]>();

export function useLineGroups(organizationId: string | null | undefined): LineGroupOption[] {
  const [names, setNames] = useState<LineGroupOption[]>(() => (organizationId && cache.get(organizationId)) || []);
  useEffect(() => {
    if (!organizationId) return;
    let alive = true;
    (async () => {
      try {
        const { data: { session } } = await createClient().auth.getSession();
        if (!session) return;
        const res = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/line/groups/${organizationId}/names`, {
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !Array.isArray(data?.groups)) return;
        const list: LineGroupOption[] = data.groups
          .filter((g: any) => g && typeof g.id === 'string' && typeof g.name === 'string')
          .map((g: any) => ({ id: g.id, name: g.name }));
        cache.set(organizationId, list);
        if (alive) setNames(list);
      } catch { /* 読めないときはスイッチを出さない */ }
    })();
    return () => { alive = false; };
  }, [organizationId]);
  return names;
}
