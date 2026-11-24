/**
 * アカウントごとに1回だけ出すお知らせの既読を、Supabase Auth の user_metadata で持つ。
 * 読むのは getUser()（別の端末で付けた既読も拾う。つながらなければ手元の session）。
 * 書けなかったときは localStorage に控え、同じ端末で繰り返し出さない。
 * 純粋な部分は utils/accountNotice.ts。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createClient } from '../utils/supabase/client';
import {
  buildFiscalIntroPatch,
  buildFiscalYearPatch,
  getFiscalYearSeen,
  isFiscalIntroSeen,
  localNoticeKey,
} from '../utils/accountNotice';

type Meta = Record<string, unknown> | null;

function lsGet(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function lsSet(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* 書けない端末では諦める */ }
}

async function fetchUser(): Promise<{ id: string; meta: Meta } | null> {
  const supabase = createClient();
  try {
    const { data, error } = await supabase.auth.getUser();
    if (!error && data?.user) return { id: data.user.id, meta: (data.user.user_metadata as Meta) ?? {} };
  } catch { /* 手元の session にもどる */ }
  try {
    const { data } = await supabase.auth.getSession();
    const u = data?.session?.user;
    if (u) return { id: u.id, meta: (u.user_metadata as Meta) ?? {} };
  } catch { /* なにも分からない */ }
  return null;
}

export interface AccountNoticeState {
  /** user_metadata を読み終えたか（読めなかったときは false のまま = 出さない） */
  loaded: boolean;
  introSeen: boolean;
  /** その団体で見た年度（記録なしは null） */
  yearSeen: (organizationId: string) => number | null;
  markIntroSeen: () => Promise<void>;
  markYearSeen: (organizationId: string, year: number) => Promise<void>;
}

export function useAccountNotice(): AccountNoticeState {
  const [userId, setUserId] = useState<string | null>(null);
  const [meta, setMeta] = useState<Meta>(null);
  const [localTick, setLocalTick] = useState(0);
  const metaRef = useRef<Meta>(null);
  metaRef.current = meta;

  useEffect(() => {
    let alive = true;
    fetchUser().then(u => {
      if (!alive || !u) return;
      setUserId(u.id);
      setMeta(u.meta);
    });
    return () => { alive = false; };
  }, []);

  /** 書いた結果の user_metadata を手元にも反映する */
  const write = useCallback(async (build: (fresh: Meta) => Record<string, unknown>, onFail: () => void) => {
    try {
      const fresh = await fetchUser();
      const base = fresh?.meta ?? metaRef.current;
      const patch = build(base);
      const { data, error } = await createClient().auth.updateUser({ data: patch });
      if (error) throw error;
      const next = (data?.user?.user_metadata as Meta) ?? { ...(base ?? {}), ...patch };
      setMeta(next);
    } catch {
      onFail();
      // 手元の見え方も更新して、この画面の間は出し直さない
      setMeta(prev => ({ ...(prev ?? {}), ...build(prev) }));
    }
  }, []);

  const markIntroSeen = useCallback(async () => {
    if (userId) { lsSet(localNoticeKey(userId, 'fiscal_intro'), '1'); setLocalTick(t => t + 1); }
    await write(() => buildFiscalIntroPatch(), () => { /* 控えは上で書いてある */ });
  }, [userId, write]);

  const markYearSeen = useCallback(async (organizationId: string, year: number) => {
    if (userId) {
      const k = localNoticeKey(userId, `fiscal_year_${organizationId}`);
      lsSet(k, String(Math.max(year, Number(lsGet(k)) || 0)));
      setLocalTick(t => t + 1);
    }
    await write(fresh => buildFiscalYearPatch(fresh, organizationId, year), () => { /* 控えは上で書いてある */ });
  }, [userId, write]);

  void localTick; // 控えを書いたら読み直させる
  const introSeen = isFiscalIntroSeen(meta) || (!!userId && lsGet(localNoticeKey(userId, 'fiscal_intro')) === '1');
  const yearSeen = (organizationId: string): number | null => {
    const remote = getFiscalYearSeen(meta, organizationId);
    const local = userId ? Number(lsGet(localNoticeKey(userId, `fiscal_year_${organizationId}`))) || null : null;
    if (remote === null) return local;
    return local === null ? remote : Math.max(remote, local);
  };

  return { loaded: userId !== null && meta !== null, introSeen, yearSeen, markIntroSeen, markYearSeen };
}
