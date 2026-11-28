/** 団体に結び付けた LINE グループの名前 (予定の「LINEグループに出席ボタンを送る」を出すかどうかに使う) */
import { useEffect, useState } from 'react';
import { createClient } from './supabase/client';
import { projectId } from './supabase/info';

const cache = new Map<string, string[]>();

export function useLineGroupNames(organizationId: string | null | undefined): string[] {
  const [names, setNames] = useState<string[]>(() => (organizationId && cache.get(organizationId)) || []);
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
        if (!res.ok || !Array.isArray(data?.names)) return;
        const list = data.names.filter((n: unknown): n is string => typeof n === 'string');
        cache.set(organizationId, list);
        if (alive) setNames(list);
      } catch { /* 読めないときはスイッチを出さない */ }
    })();
    return () => { alive = false; };
  }, [organizationId]);
  return names;
}
