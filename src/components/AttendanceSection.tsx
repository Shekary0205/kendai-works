/**
 * 出席機能セクション (藤龍祭実行委員会専用)
 * - 自分が参加者に登録されているイベントのうち、現在進行中のものを表示
 * - 出席ボタンをタップすると出席記録される
 * - 出席者一覧を確認可能
 * - イベント終了後はホームから非表示（スケジュール画面で出席状況確認）
 *
 * 「出席済み」表示の真実はサーバー (event_attendance テーブル)。
 * localStorage は初回描画を速くするためのキャッシュに過ぎず、
 * 表示時 / タブ復帰時 / 1 分ごと / Realtime 変更時にサーバーと同期する
 * (スマホで出席 → PC でも「出席済み」になる、管理者が欠席に訂正 → 本人の画面にも反映)。
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, CheckCircle2, X, ChevronRight } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { getCached, endpoints, MEMBERS_CHANGED_EVENT } from '../utils/dataCache';
import { MemberSearchInput, useMemberSearch } from './MemberSearchInput';
import { useDashboardRealtime } from '../hooks/useDashboardRealtime';
import { useBackButtonClose } from '../hooks/useBackButtonClose';

interface OngoingEvent {
  id: string;
  title: string;
  event_date: string;
  /** 複数日の予定の最後の日 (YYYY-MM-DD)。単日は無し */
  end_date?: string;
  start_time: string;
  end_time: string;
  location?: string;
  description?: string;
  participants: { id: string; name: string }[];
  isUpcoming?: boolean; // まだ開始してない
}

interface AttendanceSectionProps {
  organizationId: string;
  currentUserId: string;
  userRole?: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
}

// 終了日 (end_date) が開始日より後なら、その YYYY-MM-DD
function lastDayStr(dateStr: string, endDate?: string | null): string | null {
  const e = (endDate || '').substring(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(e) && e > dateStr ? e : null;
}

// 予定の時間の文字。複数日なら「11/24 10:00〜11/26 17:00」
function eventTimeLabel(ev: Pick<OngoingEvent, 'event_date' | 'end_date' | 'start_time' | 'end_time'>): string {
  const last = lastDayStr(ev.event_date, ev.end_date);
  if (!last) return `${ev.start_time}〜${ev.end_time}`;
  const md = (d: string) => `${Number(d.substring(5, 7))}/${Number(d.substring(8, 10))}`;
  return `${md(ev.event_date)} ${ev.start_time}〜${md(last)} ${ev.end_time}`;
}

// イベントの終了日時 (JST)。終了日があればその日の終了時刻。
// 単日で終了時刻 <= 開始時刻 (例 22:00〜01:00) は翌日終了として扱う
function getEventEnd(dateStr: string, startTime?: string, endTime?: string, endDate?: string | null): Date {
  const last = lastDayStr(dateStr, endDate);
  if (!endTime) return new Date(`${last || dateStr}T23:59:59+09:00`);
  if (last) return new Date(`${last}T${endTime.substring(0, 5)}:00+09:00`);
  const st = (startTime || '').substring(0, 5);
  const et = endTime.substring(0, 5);
  const end = new Date(`${dateStr}T${et}:00+09:00`);
  if (st && et <= st) end.setTime(end.getTime() + 24 * 60 * 60 * 1000);
  return end;
}

// イベント配列から自分が参加対象かつ「開催中 / 24h以内開始」のイベントを抽出
function pickOngoing(rawEvents: any[], currentUserId: string, now: Date): OngoingEvent[] {
  const ongoing: OngoingEvent[] = [];
  const oneDayMs = 24 * 60 * 60 * 1000;
  // 月をまたぐ複数日の予定は、今月と翌月の両方の一覧に入るので1つにする
  const seen = new Set<string>();
  for (const e of rawEvents || []) {
    if (!e?.id || seen.has(e.id)) continue;
    seen.add(e.id);
    const participantIds = (e.participants || []).map((p: any) => p.id);
    if (!participantIds.includes(currentUserId)) continue;
    const dateStr = (e.event_date || '').substring(0, 10);
    if (!dateStr) continue;
    const start = new Date(`${dateStr}T${e.start_time || '00:00:00'}+09:00`);
    const end = getEventEnd(dateStr, e.start_time, e.end_time, e.end_date);
    const isOngoing = now >= start && now <= end;
    const isUpcomingSoon = now < start && (start.getTime() - now.getTime()) <= oneDayMs;
    if (isOngoing || isUpcomingSoon) {
      ongoing.push({
        id: e.id,
        title: e.title,
        event_date: dateStr,
        end_date: lastDayStr(dateStr, e.end_date) || undefined,
        start_time: e.start_time?.substring(0, 5) || '',
        end_time: e.end_time?.substring(0, 5) || '',
        location: e.location || '',
        description: e.description || '',
        participants: e.participants || [],
        isUpcoming: !isOngoing,
      });
    }
  }
  // 開始時刻でソート (JST基準)
  ongoing.sort((a, b) => {
    const aStart = new Date(`${a.event_date}T${a.start_time || '00:00'}+09:00`).getTime();
    const bStart = new Date(`${b.event_date}T${b.start_time || '00:00'}+09:00`).getTime();
    return aStart - bStart;
  });
  return ongoing;
}

// event_date (YYYY-MM-DD) が JST の今日または明日か (24h 以内に始まり得る = 出席セクションの対象になり得る)。
// 終了日があれば、今日が開始日〜終了日のあいだ (開催中になり得る) のときも
function isNearTodayJst(dateStr: string, endDate?: string | null): boolean {
  const jstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const today = jstNow.toISOString().slice(0, 10);
  const tomorrow = new Date(jstNow.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const last = lastDayStr(dateStr, endDate);
  if (last && dateStr <= today && today <= last) return true;
  return dateStr === today || dateStr === tomorrow;
}

export function AttendanceSection({ organizationId, currentUserId, userRole = 'member' }: AttendanceSectionProps) {
  // 出席者一覧の窓を閉じるとき、下へすべり終わるまで残す
  const [attendanceListClosing, setAttendanceListClosing] = useState(false);
  // 出席の訂正は管理者に加え「一般メンバー(出席管理)」も可能
  const isAdmin = userRole === 'admin' || userRole === 'attendance_manager';
  // キャッシュから初期表示を作る (即時 paint で長いロードを回避)
  // 当月 + 翌月の両方を見て月境界をまたぐ 24h 以内のイベントも拾う
  const initialFromCache = (() => {
    const now = new Date();
    const y = now.getFullYear();
    const m = now.getMonth() + 1;
    const cur = getCached<any>(endpoints.events(organizationId, y, m));
    const nextDate = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const next = getCached<any>(
      endpoints.events(organizationId, nextDate.getFullYear(), nextDate.getMonth() + 1)
    );
    const all = [
      ...(cur?.data?.events || []),
      ...(next?.data?.events || []),
    ];
    if (all.length === 0 && !cur && !next) return null;
    return pickOngoing(all, currentUserId, now);
  })();

  const [events, setEvents] = useState<OngoingEvent[]>(initialFromCache || []);
  // タイマー / Realtime ハンドラから最新のイベント一覧を参照するための ref
  const eventsRef = useRef<OngoingEvent[]>(events);
  eventsRef.current = events;
  // キャッシュがあればローディング表示せず、即イベントを描画
  const [loading, setLoading] = useState(initialFromCache === null);

  // 出席状況: localStorage に永続化して 更新ボタン / 画面再マウント / アプリ再起動を
  // またいでも「出席済み」表示が一瞬消えないようにする (初回描画用キャッシュ)。
  // 真実はサーバー側で、下の syncMyAttendance が常にサーバー値で上書きする。
  const ATTENDED_KEY = `kw-attended:${organizationId}:${currentUserId}`;
  const [attendingMap, setAttendingMap] = useState<Record<string, boolean>>(() => {
    try {
      const raw = localStorage.getItem(ATTENDED_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch { return {}; }
  });
  // 変化のたびに localStorage へ書き戻す
  useEffect(() => {
    try { localStorage.setItem(ATTENDED_KEY, JSON.stringify(attendingMap)); } catch {}
  }, [ATTENDED_KEY, attendingMap]);
  // 同期処理から最新の attendingMap を参照するための ref
  const attendingMapRef = useRef(attendingMap);
  attendingMapRef.current = attendingMap;
  // 出席ボタン押下直後だけ「出席済み」を維持するための一時記録（eventId -> 押下時刻ms）。
  // これにより Edge 反映遅延による一瞬の false 上書きは防ぎつつ、更新/再マウント時は
  // サーバーの最新状態を反映できる（古い「出席済み」が残り続けないようにする）。
  const recentAttendRef = useRef<Record<string, number>>({});
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [attendanceListEventId, setAttendanceListEventId] = useState<string | null>(null);
  useBackButtonClose(!!attendanceListEventId, () => setAttendanceListEventId(null));
  const rosterSearch = useMemberSearch(organizationId);
  const [attendanceList, setAttendanceList] = useState<{ attendees: { id: string; name: string; attendedAt: string }[]; absentees: { id: string; name: string }[] } | null>(null);
  // 出席者一覧モーダルで開いているイベント (Realtime ハンドラ / 非同期応答のガード用)
  const attendanceListEventIdRef = useRef<string | null>(null);
  attendanceListEventIdRef.current = attendanceListEventId;
  const [correctingId, setCorrectingId] = useState<string | null>(null);
  const [, setNow] = useState(new Date());
  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

  // サーバーの出席状況を attendingMap に反映する。
  // 押下直後 (15 秒以内) でまだサーバーに反映されていない場合だけ true を維持し、
  // それ以外はサーバー値を信頼する (別端末での出席 / 管理者の欠席訂正がそのまま映る)。
  const applyServerStatus = useCallback((status: Record<string, boolean>) => {
    setAttendingMap(prev => {
      let changed = false;
      const next = { ...prev };
      for (const [id, attended] of Object.entries(status)) {
        const recent = recentAttendRef.current[id];
        if (!attended && recent && Date.now() - recent < 15000) continue;
        if (next[id] !== attended) { next[id] = attended; changed = true; }
      }
      return changed ? next : prev;
    });
  }, []);

  // 自分の出席状況をサーバーから取得して同期する。
  //  1) event_attendance を直接 SELECT (RLS: authenticated は閲覧可) — 1 リクエストで軽量
  //  2) 失敗時は Edge の GET /attendance (hasAttended) にイベントごとにフォールバック
  // minIntervalMs を指定すると直近の同期からその時間内なら省略する (連続トリガーの抑制)。
  // 「出席済み」→「未出席」へ倒す変更だけは Edge の hasAttended で裏取りしてから適用する
  // (RLS 変更やセッション不良で直接 SELECT が空配列を返しても、全員が未出席に倒れないようにする。
  //  通常時は差分が無いので追加リクエストは発生しない)。
  const lastSyncRef = useRef(0);
  const syncMyAttendance = useCallback(async (eventIds: string[], opts?: { minIntervalMs?: number }) => {
    if (!currentUserId || eventIds.length === 0) return;
    const minInterval = opts?.minIntervalMs ?? 0;
    if (minInterval > 0 && Date.now() - lastSyncRef.current < minInterval) return;
    lastSyncRef.current = Date.now();

    // Edge の GET /attendance で自分の出席状況を取る (直接 SELECT の代替 / 裏取り用)
    const fetchEdgeStatus = async (ids: string[]): Promise<Record<string, boolean>> => {
      const out: Record<string, boolean> = {};
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) return out;
        const headers = { 'Authorization': `Bearer ${session.access_token}` };
        await Promise.all(ids.map(async (id) => {
          try {
            const res = await fetch(`${apiBase}/events/${organizationId}/${id}/attendance`, { headers });
            const r = await res.json();
            if (res.ok && r?.success) out[id] = !!r.hasAttended;
          } catch {
            // 取れなかったイベントは現状維持
          }
        }));
      } catch {
        // ネットワーク断など。次のトリガーで再同期する
      }
      return out;
    };

    let status: Record<string, boolean> | null = null;
    try {
      // セッションが無い (期限切れ / 未復元) と anon 扱いになり RLS で空配列が返るので同期しない
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const { data, error } = await supabase
        .from('event_attendance')
        .select('event_id')
        .eq('user_id', currentUserId)
        .in('event_id', eventIds);
      if (!error && Array.isArray(data)) {
        const attended = new Set((data as { event_id: string }[]).map(r => r.event_id));
        status = Object.fromEntries(eventIds.map(id => [id, attended.has(id)]));
      }
    } catch {
      // 直接 SELECT が使えない場合は下のフォールバックへ
    }

    if (!status) {
      const edge = await fetchEdgeStatus(eventIds);
      if (Object.keys(edge).length > 0) applyServerStatus(edge);
      return;
    }

    const local = attendingMapRef.current;
    const downgrades = eventIds.filter(id => {
      if (local[id] !== true || status![id] !== false) return false;
      const recent = recentAttendRef.current[id];
      return !(recent && Date.now() - recent < 15000); // 押下直後の分は applyServerStatus 側で維持される
    });
    if (downgrades.length > 0) {
      const edge = await fetchEdgeStatus(downgrades);
      for (const id of downgrades) {
        if (edge[id] === undefined) delete status[id]; // 裏取りできなければ現状維持
        else status[id] = edge[id];
      }
    }
    applyServerStatus(status);
  }, [organizationId, currentUserId, applyServerStatus]);
  const syncRef = useRef(syncMyAttendance);
  syncRef.current = syncMyAttendance;
  const currentEventIds = () => eventsRef.current.map(e => e.id);

  // 一覧再取得の予約 (Realtime 起因 / 取得失敗時の再試行)。
  // 団体全員が同時に Edge を叩かないよう既定で 0.5〜6 秒散らし、予約済みならまとめる。
  const fetchRef = useRef<() => Promise<void>>(async () => {});
  const fetchRetryRef = useRef(0);
  const refetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleRefetch = useCallback((delayMs?: number) => {
    if (refetchTimerRef.current) return; // 予約済み
    const delay = delayMs ?? (500 + Math.random() * 5500);
    refetchTimerRef.current = setTimeout(() => {
      refetchTimerRef.current = null;
      void fetchRef.current();
    }, delay);
  }, []);
  useEffect(() => () => {
    if (refetchTimerRef.current) clearTimeout(refetchTimerRef.current);
  }, []);

  // 自分が参加者の進行中のイベントを取得
  // - 当月のみ取得 (通常時)。月末2日 (28〜31日) のときだけ翌月も取得して
  //   月境界またぎ 24h 以内のイベントをカバー (リクエスト数を最小化)
  // - イベント取得が完了したらまずレンダリング (loading=false)
  // - 出席状況フェッチは Promise.all を await せず、各イベントごとに並列で
  //   バックグラウンド実行 (UI ブロックしない)
  const fetchOngoingEvents = useCallback(async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { setLoading(false); return; }
      const headers = { 'Authorization': `Bearer ${session.access_token}` };

      const now = new Date();
      const curUrl = endpoints.events(organizationId, now.getFullYear(), now.getMonth() + 1);
      // 月末 2 日以内なら翌月も取得 (24h 後が翌月にまたぐ可能性)
      const isMonthEnd = now.getDate() >= 28;

      const fetches: Promise<Response | null>[] = [
        fetch(curUrl, { headers }).catch(() => null),
      ];
      if (isMonthEnd) {
        const nextDate = new Date(now.getFullYear(), now.getMonth() + 1, 1);
        const nextUrl = endpoints.events(organizationId, nextDate.getFullYear(), nextDate.getMonth() + 1);
        fetches.push(fetch(nextUrl, { headers }).catch(() => null));
      }

      const responses = await Promise.all(fetches);
      const jsons = await Promise.all(
        responses.map(r => (r && r.ok ? r.json().catch(() => null) : null))
      );
      if (jsons.some(j => !j || !Array.isArray(j.events))) {
        // 取得失敗 (ネットワーク断 / Edge 過負荷 546 など)。空一覧で上書きすると出席ボタンも
        // 出席済み表示も消えてしまうので現在の表示と出席キャッシュを維持し、少し待って再試行 (最大 2 回)。
        setLoading(false);
        if (fetchRetryRef.current < 2) {
          fetchRetryRef.current += 1;
          scheduleRefetch(5000 + Math.random() * 10000);
        } else {
          fetchRetryRef.current = 0; // 上限到達。次の契機 (Realtime / 更新ボタン / 復帰) でまた再試行できるようにする
        }
        return;
      }
      fetchRetryRef.current = 0;
      const all = jsons.flatMap(j => j.events);

      const ongoing = pickOngoing(all, currentUserId, now);
      setEvents(ongoing);
      setLoading(false);

      // 表示対象外になったイベントの出席キャッシュは捨てる (localStorage 肥大防止)
      const ids = new Set(ongoing.map(e => e.id));
      setAttendingMap(prev => {
        const keys = Object.keys(prev);
        if (keys.every(k => ids.has(k))) return prev;
        const next: Record<string, boolean> = {};
        for (const k of keys) if (ids.has(k)) next[k] = prev[k];
        return next;
      });

      // 出席状況をサーバーと同期 (UI ブロックしない)
      void syncRef.current(ongoing.map(e => e.id));
    } catch (e) {
      console.error('Fetch ongoing events error:', e);
      setLoading(false);
    }
  }, [organizationId, currentUserId, scheduleRefetch]);
  fetchRef.current = fetchOngoingEvents;

  useEffect(() => {
    fetchOngoingEvents();
    // ポーリング撤廃: events / event_attendance テーブルは Realtime 配信対象。
    // Realtime が切れていた場合の保険として、下の 1 分 timer で出席状況だけ軽く同期する。
  }, [fetchOngoingEvents]);

  // 1分ごとに現在時刻を更新（イベント時間判定用）。
  // あわせて (a) 開始/終了の時間境界をまたいだら一覧を再取得 (「開始までお待ちください」
  // → 「出席する」への切替、終了イベントの非表示)、(b) 出席状況をサーバーと同期する。
  useEffect(() => {
    const interval = setInterval(() => {
      const now = new Date();
      setNow(now);
      const crossed = eventsRef.current.some(ev => {
        const start = new Date(`${ev.event_date}T${ev.start_time || '00:00'}:00+09:00`);
        const end = getEventEnd(ev.event_date, ev.start_time, ev.end_time, ev.end_date);
        return (ev.isUpcoming && now >= start) || (!ev.isUpcoming && now > end);
      });
      if (crossed) {
        fetchRef.current();
      } else {
        void syncRef.current(currentEventIds(), { minIntervalMs: 30000 });
      }
    }, 60000);
    return () => clearInterval(interval);
  }, []);

  // タブ復帰 / ウィンドウフォーカス時にサーバーと同期 (別端末で出席した分を反映)。
  // 5 分以上裏にいた場合は Realtime 切断中のイベント追加/参加者変更を取りこぼしている
  // 可能性があるので一覧ごと再取得する (完了時に出席状況も同期される)。
  const hiddenAtRef = useRef<number | null>(null);
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') { hiddenAtRef.current = Date.now(); return; }
      if (document.visibilityState !== 'visible') return;
      const hiddenFor = hiddenAtRef.current ? Date.now() - hiddenAtRef.current : 0;
      hiddenAtRef.current = null;
      if (hiddenFor > 5 * 60 * 1000) { void fetchRef.current(); return; }
      void syncRef.current(currentEventIds(), { minIntervalMs: 2000 });
    };
    const onFocus = () => { void syncRef.current(currentEventIds(), { minIntervalMs: 2000 }); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  // Realtime の event_attendance DELETE (payload は id のみで誰の行か分からない) 起因の同期は
  // 1 本のタイマーにまとめて散らす (イベント削除の CASCADE で DELETE が連発しても 1 回だけ同期)。
  const attendanceSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleAttendanceSync = () => {
    if (attendanceSyncTimerRef.current) return; // 予約済み
    attendanceSyncTimerRef.current = setTimeout(() => {
      attendanceSyncTimerRef.current = null;
      void syncRef.current(currentEventIds());
    }, 300 + Math.random() * 1500);
  };
  // event_participants の DELETE (同じく id のみ) は、自分が表示中イベントの参加者から
  // 外されたかを軽い直接 SELECT で確かめ、外されていたときだけ一覧を再取得する。
  const participationCheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleParticipationCheck = () => {
    if (participationCheckTimerRef.current) return; // 予約済み
    participationCheckTimerRef.current = setTimeout(async () => {
      participationCheckTimerRef.current = null;
      const ids = currentEventIds();
      if (ids.length === 0 || !currentUserId) return;
      try {
        const { data, error } = await supabase
          .from('event_participants')
          .select('event_id')
          .eq('user_id', currentUserId)
          .in('event_id', ids);
        if (error || !Array.isArray(data)) return;
        const mine = new Set((data as { event_id: string }[]).map(r => r.event_id));
        if (ids.some(id => !mine.has(id))) scheduleRefetch();
      } catch {
        // 確認できなければ次の契機に任せる
      }
    }, 500 + Math.random() * 3000);
  };
  // 表示中でないイベントに自分が参加者として追加された (INSERT) ときは、そのイベントが今日/明日の
  // ものかを軽い直接 SELECT で確かめてから一覧を再取得する。イベント編集は参加者を全削除→再挿入
  // するため、来月のイベントの説明文修正で団体全員が一斉に Edge を叩かないようにする。
  const eventDateCheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingEventDateCheckRef = useRef<Set<string>>(new Set());
  const scheduleEventDateCheck = (eventId: string) => {
    pendingEventDateCheckRef.current.add(eventId);
    if (eventDateCheckTimerRef.current) return; // 予約済み (対象はまとめて確認)
    eventDateCheckTimerRef.current = setTimeout(async () => {
      eventDateCheckTimerRef.current = null;
      const targets = Array.from(pendingEventDateCheckRef.current);
      pendingEventDateCheckRef.current.clear();
      if (targets.length === 0) return;
      try {
        const { data, error } = await supabase
          .from('events')
          .select('id, event_date, end_date')
          .in('id', targets);
        if (error || !Array.isArray(data)) { scheduleRefetch(); return; } // 確認できなければ安全側で再取得
        const near = (data as { id: string; event_date: string; end_date?: string | null }[])
          .some(e => isNearTodayJst((e.event_date || '').substring(0, 10), e.end_date));
        if (near) scheduleRefetch();
      } catch {
        scheduleRefetch();
      }
    }, 500 + Math.random() * 3000);
  };
  useEffect(() => () => {
    if (attendanceSyncTimerRef.current) clearTimeout(attendanceSyncTimerRef.current);
    if (participationCheckTimerRef.current) clearTimeout(participationCheckTimerRef.current);
    if (eventDateCheckTimerRef.current) clearTimeout(eventDateCheckTimerRef.current);
  }, []);

  // ヘッダー更新ボタンの appRefresh イベントでイベント一覧を再取得
  useEffect(() => {
    const onRefresh = () => fetchOngoingEvents();
    window.addEventListener('appRefresh', onRefresh);
    window.addEventListener(MEMBERS_CHANGED_EVENT, onRefresh);
    return () => {
      window.removeEventListener('appRefresh', onRefresh);
      window.removeEventListener(MEMBERS_CHANGED_EVENT, onRefresh);
    };
  }, [fetchOngoingEvents]);

  // 出席者一覧を取得 (モーダルが別イベントに切り替わっていたら結果を捨てる)
  const loadAttendanceList = useCallback(async (eventId: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`${apiBase}/events/${organizationId}/${eventId}/attendance`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      const r = await res.json();
      if (res.ok && r.success && attendanceListEventIdRef.current === eventId) {
        setAttendanceList({ attendees: r.attendees || [], absentees: r.absentees || [] });
      }
    } catch (e) {
      console.error('Get attendance list error:', e);
    }
  }, [organizationId]);

  // 出席者一覧モーダルを開く
  const handleShowAttendance = (eventId: string) => {
    setAttendanceListEventId(eventId);
    attendanceListEventIdRef.current = eventId;
    setAttendanceList(null);
    void loadAttendanceList(eventId);
  };

  // Realtime で出席が動いたときの一覧再読込 (連続する出席をまとめる)
  const listReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleAttendanceListReload = (eventId: string) => {
    if (listReloadTimerRef.current) clearTimeout(listReloadTimerRef.current);
    listReloadTimerRef.current = setTimeout(() => {
      listReloadTimerRef.current = null;
      if (attendanceListEventIdRef.current === eventId) void loadAttendanceList(eventId);
    }, 500);
  };
  useEffect(() => () => {
    if (listReloadTimerRef.current) clearTimeout(listReloadTimerRef.current);
  }, []);

  // Realtime: イベント / 参加者 / 出席状況の即時反映
  // - events: 新規イベントが追加されたら 24h 以内対象なら表示
  // - event_participants: 自分が参加者に追加/除外されたら一覧を更新
  // - event_attendance: 自分や他メンバーが出席したら attendingMap を即更新
  useDashboardRealtime({
    enabled: !!currentUserId,
    userId: currentUserId,
    organizationId,
    onEventChange: (row, eventType) => {
      // 表示に関係し得るイベント (表示中のもの / 今日・明日のもの) の変更だけ一覧を再取得する。
      // 来月のイベントの説明文修正などで団体全員が一斉に Edge を叩かないようにする。
      const ids = currentEventIds();
      if (row?.id && ids.includes(row.id)) { scheduleRefetch(); return; }
      if (eventType === 'DELETE') return; // payload は id のみ。表示中でなければ無関係
      const dateStr = (row?.event_date || '').substring(0, 10);
      if (!dateStr || isNearTodayJst(dateStr, row?.end_date)) scheduleRefetch();
    },
    onParticipantChange: (row, eventType) => {
      if (eventType === 'DELETE') {
        // payload は id のみ → 自分が外されたかは直接 SELECT で確認してから再取得
        scheduleParticipationCheck();
        return;
      }
      // 自分が参加者に追加された場合のみ反応
      if (row.user_id !== currentUserId) return;
      if (!row.event_id || currentEventIds().includes(row.event_id)) { scheduleRefetch(); return; }
      scheduleEventDateCheck(row.event_id); // 表示外のイベントは今日/明日のものだけ再取得
    },
    onAttendanceChange: (row, eventType) => {
      const ids = currentEventIds();
      if (eventType === 'DELETE') {
        // DELETE の payload は主キー id のみ (誰のどのイベントか分からない)
        // → 管理者が誰かを欠席に訂正した可能性があるのでサーバーと同期 (まとめて 1 回)
        if (ids.length > 0) scheduleAttendanceSync();
        if (attendanceListEventIdRef.current) scheduleAttendanceListReload(attendanceListEventIdRef.current);
        return;
      }
      // 自分の出席 (別端末からの出席も含む) は即時に「出席済み」へ
      if (row.user_id === currentUserId && row.event_id && ids.includes(row.event_id)) {
        delete recentAttendRef.current[row.event_id];
        // 描画コミット前に処理される古い SELECT 応答 (コミット前スナップショット) が
        // 「出席済み→未出席」の裏取り判定をすり抜けないよう、ref も即時に true にしておく
        attendingMapRef.current = { ...attendingMapRef.current, [row.event_id]: true };
        setAttendingMap(prev => (prev[row.event_id] ? prev : { ...prev, [row.event_id]: true }));
      }
      // 出席者一覧を開いているイベントなら一覧も更新
      if (row.event_id && attendanceListEventIdRef.current === row.event_id) {
        scheduleAttendanceListReload(row.event_id);
      }
    },
  });

  // 出席ボタン
  const handleAttend = async (eventId: string) => {
    setSubmittingId(eventId);
    // 楽観的更新: 先に「出席済み」表示にして即時反映（失敗時にロールバック）
    recentAttendRef.current[eventId] = Date.now();
    setAttendingMap(prev => ({ ...prev, [eventId]: true }));
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { delete recentAttendRef.current[eventId]; setAttendingMap(prev => ({ ...prev, [eventId]: false })); return; }
      const res = await fetch(`${apiBase}/events/${organizationId}/${eventId}/attend`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      const result = await res.json();
      if (res.ok && result.success) {
        // 成功: 猶予の起点を更新して「出席済み」を確定 (POST に 15 秒以上かかり、その間の
        // 同期で false に倒されていても戻す。コミット前に発行された古い SELECT 結果にも猶予を効かせる)
        recentAttendRef.current[eventId] = Date.now();
        setAttendingMap(prev => (prev[eventId] ? prev : { ...prev, [eventId]: true }));
      } else {
        delete recentAttendRef.current[eventId];
        setAttendingMap(prev => ({ ...prev, [eventId]: false }));
        alert(result.error || '出席登録に失敗しました');
      }
    } catch (e) {
      delete recentAttendRef.current[eventId];
      setAttendingMap(prev => ({ ...prev, [eventId]: false }));
      console.error('Attend error:', e);
      alert('出席登録中にエラーが発生しました');
    } finally {
      setSubmittingId(null);
    }
  };

  // 出席状況の修正（管理者のみ）。欠席↔出席を切り替える。
  const handleCorrectAttendance = async (targetUserId: string, name: string, attended: boolean) => {
    if (!isAdmin || !attendanceListEventId || correctingId) return;
    setCorrectingId(targetUserId);
    // 楽観的更新（即座にリスト間を移動）
    setAttendanceList(prev => {
      if (!prev) return prev;
      if (attended) {
        return {
          attendees: [...prev.attendees, { id: targetUserId, name, attendedAt: new Date().toISOString() }],
          absentees: prev.absentees.filter(a => a.id !== targetUserId),
        };
      }
      return {
        attendees: prev.attendees.filter(a => a.id !== targetUserId),
        absentees: [...prev.absentees, { id: targetUserId, name }],
      };
    });
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `${apiBase}/events/${organizationId}/${attendanceListEventId}/attendance/${targetUserId}`,
        {
          method: 'PUT',
          headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ attended }),
        }
      );
      const r = await res.json();
      if (!(res.ok && r.success)) {
        alert(r.error || '出席の修正に失敗しました');
        void loadAttendanceList(attendanceListEventId); // 失敗時は再取得してロールバック
      }
    } catch (e) {
      console.error('Correct attendance error:', e);
      alert('出席の修正に失敗しました');
      if (attendanceListEventId) void loadAttendanceList(attendanceListEventId);
    } finally {
      setCorrectingId(null);
    }
  };

  // 開催中を大きなカードで先に、開始前は行で下に並べる
  const ongoingEvents = events.filter(ev => !ev.isUpcoming);
  const upcomingEvents = events.filter(ev => !!ev.isUpcoming);
  const closeAttendanceList = () => {
    setAttendanceListClosing(true);
    window.setTimeout(() => { setAttendanceListEventId(null); setAttendanceListClosing(false); rosterSearch.setQuery(''); }, 200);
  };

  return (
    <>
      <div className="kw" style={{ background: 'transparent', overflow: 'visible' }}>
        <section className="kw-sec">
          {loading ? (
            <div className="kw-card" style={{ alignItems: 'center' }}>
              <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
            </div>
          ) : events.length === 0 ? (
            <div className="kw-group">
              <div className="kw-row"><span className="kw-row-main"><span>あなたが参加するイベントは現在ありません</span></span></div>
            </div>
          ) : (
            <>
              {ongoingEvents.map(ev => {
                const hasAttended = !!attendingMap[ev.id];
                return (
                  <div key={ev.id} className="kw-card kw-swap">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <span className="kw-pill is-ng">開催中</span>
                      <button className="kw-more" onClick={() => handleShowAttendance(ev.id)}>出席者<ChevronRight /></button>
                    </div>
                    <div>
                      <b style={{ fontSize: 20, lineHeight: 1.4, display: 'block' }}>{ev.title}</b>
                      <span className="kw-sub" style={{ fontSize: 14 }}>
                        {eventTimeLabel(ev)}{ev.location ? ` ・ ${ev.location}` : ''}
                      </span>
                    </div>
                    {hasAttended ? (
                      <div className="kw-btn is-block" style={{ background: 'var(--kw-ok-soft)', color: 'var(--kw-ok)' }}>
                        <CheckCircle2 />出席済み
                      </div>
                    ) : (
                      <button className="kw-btn is-primary is-block" onClick={() => handleAttend(ev.id)} disabled={submittingId === ev.id}>
                        {submittingId === ev.id ? '登録中...' : '出席する'}
                      </button>
                    )}
                  </div>
                );
              })}
              {upcomingEvents.length > 0 && (
                <div className="kw-group">
                  {upcomingEvents.map(ev => (
                    <button key={ev.id} className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => handleShowAttendance(ev.id)}>
                      <span className="kw-row-main">
                        <b className="kw-ellip">{ev.title}</b>
                        <span>{eventTimeLabel(ev)}{ev.location ? ` ・ ${ev.location}` : ''}</span>
                      </span>
                      <span className="kw-pill">{attendingMap[ev.id] ? '出席済み' : '開始前'}</span>
                      <ChevronRight className="kw-chev" />
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      </div>

      {/* 出席者一覧(下から出る窓)。createPortal で overflow:hidden/will-change 親のクリップと
          下部タブバー被りを回避。下端アンカーなので safe-area 分の下余白も確保する */}
      {attendanceListEventId && createPortal(
        <div className={`kw${attendanceListClosing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={closeAttendanceList} />
          <div className="kw-sheet is-wide" style={{ maxHeight: '80vh', paddingBottom: 'calc(28px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <h2>出席状況</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={closeAttendanceList}><X /></button>
            </div>
            <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 20, minHeight: 0 }}>
              {!attendanceList ? (
                <div style={{ display: 'grid', placeItems: 'center', padding: 24 }}>
                  <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
                </div>
              ) : (
                <>
                <MemberSearchInput value={rosterSearch.query} onChange={rosterSearch.setQuery} style={{ flex: 'none' }} />
                <div className="kw-pair">
                  <section className="kw-sec">
                    <div className="kw-label">出席済み {attendanceList.attendees.length}人</div>
                    <div>
                      {attendanceList.attendees.length === 0 && (
                        <div className="kw-row"><span className="kw-row-main"><span>まだ出席者はいません</span></span></div>
                      )}
                      {attendanceList.attendees.length > 0 && attendanceList.attendees.filter(rosterSearch.matches).length === 0 && (
                        <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
                      )}
                      {attendanceList.attendees.filter(rosterSearch.matches).map(a => (
                        <div key={a.id} className="kw-row">
                          <span className="kw-avatar">{(a.name || '').trim().charAt(0)}</span>
                          <span className="kw-row-main"><b className="kw-ellip">{a.name}</b></span>
                          {/* 出席の訂正は管理者・出席管理のみ */}
                          {isAdmin && (
                            <button className="kw-btn is-secondary is-sm" onClick={() => handleCorrectAttendance(a.id, a.name, false)} disabled={correctingId === a.id}>
                              {correctingId === a.id ? '...' : '欠席にする'}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </section>
                  <section className="kw-sec">
                    <div className="kw-label">未出席 {attendanceList.absentees.length}人</div>
                    <div>
                      {attendanceList.absentees.length === 0 && (
                        <div className="kw-row"><span className="kw-row-main"><span>全員出席しています</span></span></div>
                      )}
                      {attendanceList.absentees.length > 0 && attendanceList.absentees.filter(rosterSearch.matches).length === 0 && (
                        <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
                      )}
                      {attendanceList.absentees.filter(rosterSearch.matches).map(a => (
                        <div key={a.id} className="kw-row">
                          <span className="kw-avatar">{(a.name || '').trim().charAt(0)}</span>
                          <span className="kw-row-main"><b className="kw-ellip">{a.name}</b></span>
                          {isAdmin && (
                            <button className="kw-btn is-tonal is-sm" onClick={() => handleCorrectAttendance(a.id, a.name, true)} disabled={correctingId === a.id}>
                              {correctingId === a.id ? '...' : '出席にする'}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </section>
                </div>
                </>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
