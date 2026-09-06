/**
 * 出席機能セクション (藤龍祭実行委員会専用)
 * - 自分が参加者に登録されているイベントのうち、現在進行中のものを表示
 * - 出席ボタンをタップすると出席記録される
 * - 出席者一覧を確認可能
 * - イベント終了後はホームから非表示（スケジュール画面で出席状況確認）
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, MapPin, Clock, Users, CheckCircle2, X } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { getCached, endpoints } from '../utils/dataCache';
import { useDashboardRealtime } from '../hooks/useDashboardRealtime';
import { useBackButtonClose } from '../hooks/useBackButtonClose';

interface OngoingEvent {
  id: string;
  title: string;
  event_date: string;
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

// イベント配列から自分が参加対象かつ「開催中 / 24h以内開始」のイベントを抽出
function pickOngoing(rawEvents: any[], currentUserId: string, now: Date): OngoingEvent[] {
  const ongoing: OngoingEvent[] = [];
  const oneDayMs = 24 * 60 * 60 * 1000;
  for (const e of rawEvents || []) {
    const participantIds = (e.participants || []).map((p: any) => p.id);
    if (!participantIds.includes(currentUserId)) continue;
    const dateStr = (e.event_date || '').substring(0, 10);
    if (!dateStr) continue;
    const start = new Date(`${dateStr}T${e.start_time || '00:00:00'}+09:00`);
    const end = new Date(`${dateStr}T${e.end_time || '23:59:59'}+09:00`);
    const isOngoing = now >= start && now <= end;
    const isUpcomingSoon = now < start && (start.getTime() - now.getTime()) <= oneDayMs;
    if (isOngoing || isUpcomingSoon) {
      ongoing.push({
        id: e.id,
        title: e.title,
        event_date: dateStr,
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

export function AttendanceSection({ organizationId, currentUserId, userRole = 'member' }: AttendanceSectionProps) {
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
  // キャッシュがあればローディング表示せず、即イベントを描画
  const [loading, setLoading] = useState(initialFromCache === null);

  // 出席状況: localStorage に永続化して 更新ボタン / 画面再マウント / アプリ再起動を
  // またいでも「出席済み」表示が消えないようにする。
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
  // 出席ボタン押下直後だけ「出席済み」を維持するための一時記録（eventId -> 押下時刻ms）。
  // これにより Edge 反映遅延による一瞬の false 上書きは防ぎつつ、更新/再マウント時は
  // サーバーの最新状態を反映できる（古い「出席済み」が残り続けないようにする）。
  const recentAttendRef = useRef<Record<string, number>>({});
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [attendanceListEventId, setAttendanceListEventId] = useState<string | null>(null);
  useBackButtonClose(!!attendanceListEventId, () => setAttendanceListEventId(null));
  const [attendanceList, setAttendanceList] = useState<{ attendees: { id: string; name: string; attendedAt: string }[]; absentees: { id: string; name: string }[] } | null>(null);
  const [correctingId, setCorrectingId] = useState<string | null>(null);
  const [, setNow] = useState(new Date());
  const supabase = createClient();
  const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

  // 1分ごとに現在時刻を更新（イベント時間判定用）
  useEffect(() => {
    const interval = setInterval(() => setNow(new Date()), 60000);
    return () => clearInterval(interval);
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
        responses.map(r => (r ? r.json().catch(() => null) : null))
      );
      const all = jsons.flatMap(j => (j?.events || []));

      const ongoing = pickOngoing(all, currentUserId, now);
      setEvents(ongoing);
      setLoading(false);

      // 出席状況をバックグラウンドで取得 (UI ブロックしない)
      // 各レスポンスごとに即 setState して、揃ったものから順次表示
      // ★sticky true ルール: 既に true のものはサーバーの false で
      //   上書きしない (送信成功直後の race condition 対策、Edge Function
      //   過負荷で出席登録が遅延した場合でも UI は正しく出席済み表示を維持)
      ongoing.forEach((ev) => {
        fetch(`${apiBase}/events/${organizationId}/${ev.id}/attendance`, { headers })
          .then(res => res.json())
          .then(r => {
            if (r?.success) {
              setAttendingMap(prev => {
                const recent = recentAttendRef.current[ev.id];
                // 押下直後(15秒以内)で、まだサーバーに反映されていない場合のみ true を維持。
                // それ以外はサーバーの最新値を信頼（更新/再マウントで正しく同期される）。
                if (recent && Date.now() - recent < 15000 && !r.hasAttended) {
                  return prev;
                }
                return { ...prev, [ev.id]: !!r.hasAttended };
              });
            }
          })
          .catch(() => {});
      });
    } catch (e) {
      console.error('Fetch ongoing events error:', e);
      setLoading(false);
    }
  }, [organizationId, currentUserId]);

  useEffect(() => {
    fetchOngoingEvents();
    // ポーリング撤廃: events / event_attendance テーブルは Realtime 配信対象。
    // 開始/終了の時間境界判定は 1 分 timer で setNow するだけで十分
    // (上の useEffect でやっている)。
  }, [fetchOngoingEvents]);

  // ヘッダー更新ボタンの appRefresh イベントでイベント一覧を再取得
  useEffect(() => {
    const onRefresh = () => fetchOngoingEvents();
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [fetchOngoingEvents]);

  // Realtime: イベント / 参加者 / 出席状況の即時反映
  // - events: 新規イベントが追加されたら 24h 以内対象なら表示
  // - event_participants: 自分が参加者に追加/除外されたら一覧を更新
  // - event_attendance: 自分や他メンバーが出席したら attendingMap を即更新
  useDashboardRealtime({
    enabled: !!currentUserId,
    userId: currentUserId,
    organizationId,
    onEventChange: () => {
      // events テーブルの変更があれば一覧を再取得 (24h 以内かどうかの判定が必要)
      fetchOngoingEvents();
    },
    onParticipantChange: (row, eventType) => {
      // 自分の参加者状態が変わった場合のみ反応
      if (row.user_id !== currentUserId) return;
      fetchOngoingEvents();
    },
    onAttendanceChange: (row) => {
      // 自分の出席が変わった場合は attendingMap を即時更新 (UI 即反映)
      if (row.user_id === currentUserId) {
        setAttendingMap(prev => ({ ...prev, [row.event_id]: true }));
      }
      // 他人の出席変動でも、表示中イベントの出席者数表示が変わる場合があるので
      // 軽く再取得トリガー (出席者一覧を開いている場合のため)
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
      if (!(res.ok && result.success)) {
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

  // 出席者一覧モーダルを開く
  const handleShowAttendance = async (eventId: string) => {
    setAttendanceListEventId(eventId);
    setAttendanceList(null);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`${apiBase}/events/${organizationId}/${eventId}/attendance`, {
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setAttendanceList({ attendees: r.attendees || [], absentees: r.absentees || [] });
      }
    } catch (e) {
      console.error('Get attendance list error:', e);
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
        handleShowAttendance(attendanceListEventId); // 失敗時は再取得してロールバック
      }
    } catch (e) {
      console.error('Correct attendance error:', e);
      alert('出席の修正に失敗しました');
      if (attendanceListEventId) handleShowAttendance(attendanceListEventId);
    } finally {
      setCorrectingId(null);
    }
  };

  return (
    <>
      <div className="bg-white rounded-xl shadow-sm p-4">
        <div className="flex items-center gap-2 mb-3">
          <div className="w-8 h-8 bg-rose-100 rounded-lg flex items-center justify-center">
            <CheckCircle2 className="w-4 h-4 text-rose-600" />
          </div>
          <h3 className="text-gray-900 font-bold text-sm">出席</h3>
          <span className="text-xs text-gray-500">直近のイベント</span>
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-6">
            <Loader2 className="w-5 h-5 animate-spin text-blue-500" />
          </div>
        ) : events.length === 0 ? (
          <div className="text-center py-6 text-sm text-gray-500">
            あなたが参加するイベントは現在ありません
          </div>
        ) : (
          <div className="space-y-3">
            {events.map(ev => {
              const hasAttended = !!attendingMap[ev.id];
              const isUpcoming = !!ev.isUpcoming;
              return (
                <div key={ev.id} className={`border rounded-lg p-3 ${isUpcoming ? 'border-gray-200 bg-gray-50' : 'border-rose-200 bg-rose-50'}`}>
                  <div className="flex items-start justify-between gap-2 mb-2">
                    <div className="flex-1 min-w-0">
                      <h4 className="text-gray-900 font-bold text-sm flex items-center gap-2">
                        {ev.title}
                        {isUpcoming && (
                          <span className="px-1.5 py-0.5 text-[10px] bg-gray-200 text-gray-600 rounded">予定</span>
                        )}
                        {!isUpcoming && (
                          <span className="px-1.5 py-0.5 text-[10px] bg-rose-200 text-rose-700 rounded animate-pulse">開催中</span>
                        )}
                      </h4>
                      <div className="flex items-center gap-3 mt-1 text-xs text-gray-600">
                        <span className="flex items-center gap-0.5"><Clock className="w-3 h-3" />{ev.start_time}〜{ev.end_time}</span>
                        {ev.location && <span className="flex items-center gap-0.5"><MapPin className="w-3 h-3" />{ev.location}</span>}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {hasAttended ? (
                      <div className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 bg-green-100 text-green-700 rounded-lg text-sm font-medium">
                        <CheckCircle2 className="w-4 h-4" />
                        出席済み
                      </div>
                    ) : (
                      <button
                        onClick={() => handleAttend(ev.id)}
                        disabled={submittingId === ev.id || isUpcoming}
                        className={`flex-1 px-3 py-2 rounded-lg text-sm font-bold disabled:opacity-50 transition-all border-2 flex items-center justify-center gap-1.5 ${
                          isUpcoming
                            ? 'bg-gray-100 text-gray-500 border-gray-300 cursor-not-allowed'
                            : 'bg-rose-100 text-rose-700 border-rose-500 hover:bg-rose-200 shadow-sm'
                        }`}
                      >
                        {!isUpcoming && submittingId !== ev.id && <CheckCircle2 className="w-4 h-4" />}
                        {isUpcoming ? '開始までお待ちください' : (submittingId === ev.id ? '登録中...' : '出席する')}
                      </button>
                    )}
                    <button
                      onClick={() => handleShowAttendance(ev.id)}
                      className="px-3 py-2 bg-white text-rose-600 border border-rose-300 rounded-lg text-sm hover:bg-rose-50 transition-colors flex items-center gap-1"
                    >
                      <Users className="w-4 h-4" />
                      出席者
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 出席者一覧モーダル（createPortalでoverflow:hidden/will-change親のクリップ・
          下部タブバー被りを回避。下端アンカーなので safe-area 分の下余白も確保する） */}
      {attendanceListEventId && createPortal(
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/50" style={{ paddingBottom: 'calc(1rem + env(safe-area-inset-bottom, 0px))' }} onClick={() => setAttendanceListEventId(null)}>
          <div className="bg-white w-full max-w-md sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden" style={{ maxHeight: '80vh' }} onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between p-4 border-b">
              <h3 className="font-bold text-gray-900">出席状況</h3>
              <button onClick={() => setAttendanceListEventId(null)} className="p-1 hover:bg-gray-100 rounded">
                <X className="w-5 h-5 text-gray-500" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              {!attendanceList ? (
                <div className="flex items-center justify-center py-6">
                  <Loader2 className="w-5 h-5 animate-spin text-blue-500" />
                </div>
              ) : (
                <>
                  {isAdmin && (
                    <p className="text-xs text-gray-400 mb-3">管理者: 名前の右のボタンで出席/欠席を修正できます</p>
                  )}
                  <div className="mb-4">
                    <h4 className="text-sm font-bold text-green-700 mb-2 flex items-center gap-1">
                      <CheckCircle2 className="w-4 h-4" />
                      出席済み（{attendanceList.attendees.length}人）
                    </h4>
                    {attendanceList.attendees.length === 0 ? (
                      <p className="text-gray-400 text-xs">まだ出席者はいません</p>
                    ) : (
                      <ul className="space-y-1">
                        {attendanceList.attendees.map(a => (
                          <li key={a.id} className="flex items-center justify-between gap-2 px-3 py-2 bg-green-50 rounded-lg text-sm text-gray-800">
                            <span className="truncate">{a.name}</span>
                            {isAdmin && (
                              <button
                                onClick={() => handleCorrectAttendance(a.id, a.name, false)}
                                disabled={correctingId === a.id}
                                className="flex-shrink-0 px-2 py-1 text-xs rounded-md border border-gray-300 text-gray-600 hover:bg-gray-100 disabled:opacity-50"
                              >
                                {correctingId === a.id ? '...' : '欠席にする'}
                              </button>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  <div>
                    <h4 className="text-sm font-bold text-gray-500 mb-2">未出席（{attendanceList.absentees.length}人）</h4>
                    {attendanceList.absentees.length === 0 ? (
                      <p className="text-gray-400 text-xs">全員出席しています</p>
                    ) : (
                      <ul className="space-y-1">
                        {attendanceList.absentees.map(a => (
                          <li key={a.id} className="flex items-center justify-between gap-2 px-3 py-2 bg-gray-50 rounded-lg text-sm text-gray-600">
                            <span className="truncate">{a.name}</span>
                            {isAdmin && (
                              <button
                                onClick={() => handleCorrectAttendance(a.id, a.name, true)}
                                disabled={correctingId === a.id}
                                className="flex-shrink-0 px-2 py-1 text-xs rounded-md border border-green-300 text-green-700 hover:bg-green-50 disabled:opacity-50"
                              >
                                {correctingId === a.id ? '...' : '出席にする'}
                              </button>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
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
