/**
 * ダッシュボード関連テーブルの Supabase Realtime 購読フック。
 *
 * 対象:
 *  - organization_announcements: 全体通知の即時反映
 *  - announcement_reads: 全体通知の既読
 *  - events: イベント追加・編集・削除
 *  - event_participants: 参加者変更
 *  - event_attendance: 出席状況のライブ更新
 *
 * 使い方:
 *   useDashboardRealtime({
 *     enabled: !!userId,
 *     userId,
 *     organizationId,
 *     onAnnouncementChange,
 *     onEventChange,
 *     onAttendanceChange,
 *   });
 *
 * Realtime auth は内部で setAuth() している。RLS は events / event_participants 側で
 * 効くため、組織メンバーのみが該当行のイベントを受信する。
 * organization_announcements は authenticated_all なので組織IDで client filter する。
 * event_attendance は RLS 有効だが SELECT ポリシーが authenticated 全行許可なので
 * 全団体の行が届く。参加対象イベントかどうかの判定は呼び出し側で行う。
 * また DELETE の payload (old) は主キー id しか含まない (REPLICA IDENTITY DEFAULT) ので、
 * 誰のどのイベントの行が消えたかは分からない → 呼び出し側でサーバーと再同期すること。
 *
 * ★ハンドラを渡したテーブルだけ購読する (購読の有無はマウント時に決まる)。
 *   Dashboard は全体通知系のみ、AttendanceSection はイベント系のみを購読するため、
 *   Realtime のファンアウト (変更数 × 購読数) と RLS 判定を無駄に倍増させない。
 *
 * ★チャンネル名は購読ごとに一意にする (下の channelSeq)。
 *   realtime-js の channel(topic) は同名 topic なら既存インスタンスを返すため、
 *   Dashboard と AttendanceSection が同名で購読すると 2 回目の subscribe() が
 *   「mismatch between server and client bindings for postgres changes」で
 *   CHANNEL_ERROR になり、ダッシュボード全体の Realtime が止まる
 *   (2026-09-24 本番で再現: 別端末で出席しても「出席済み」に変わらなかった原因)。
 */
import { useEffect, useRef } from 'react';
import { createClient } from '../utils/supabase/client';

// 購読ごとに一意なチャンネル名を作るための連番 (同名衝突の防止。上記コメント参照)
let channelSeq = 0;

type AnnouncementRow = {
  id: string;
  organization_id: string;
  [k: string]: any;
};
type AnnouncementMetaRow = {
  announcement_id: string;
  organization_id: string;
  [k: string]: any;
};
type EventRow = {
  id: string;
  organization_id: string;
  [k: string]: any;
};
type EventParticipantRow = {
  event_id: string;
  user_id: string;
  [k: string]: any;
};
type EventAttendanceRow = {
  event_id: string;
  user_id: string;
  attended_at: string;
  [k: string]: any;
};

interface Params {
  enabled: boolean;
  userId: string | null | undefined;
  organizationId: string;
  onAnnouncementChange?: (row: AnnouncementRow, eventType: 'INSERT' | 'UPDATE' | 'DELETE') => void;
  onAnnouncementMetaChange?: (row: AnnouncementMetaRow, eventType: 'INSERT' | 'UPDATE' | 'DELETE') => void;
  onEventChange?: (row: EventRow, eventType: 'INSERT' | 'UPDATE' | 'DELETE') => void;
  onParticipantChange?: (row: EventParticipantRow, eventType: 'INSERT' | 'UPDATE' | 'DELETE') => void;
  onAttendanceChange?: (row: EventAttendanceRow, eventType: 'INSERT' | 'UPDATE' | 'DELETE') => void;
}

export function useDashboardRealtime({
  enabled,
  userId,
  organizationId,
  onAnnouncementChange,
  onAnnouncementMetaChange,
  onEventChange,
  onParticipantChange,
  onAttendanceChange,
}: Params) {
  // ハンドラーは ref で受けて毎レンダー再購読を回避
  const handlersRef = useRef({
    onAnnouncementChange,
    onAnnouncementMetaChange,
    onEventChange,
    onParticipantChange,
    onAttendanceChange,
  });
  handlersRef.current = {
    onAnnouncementChange,
    onAnnouncementMetaChange,
    onEventChange,
    onParticipantChange,
    onAttendanceChange,
  };

  useEffect(() => {
    if (!enabled || !userId || !organizationId) return;

    const supabase = createClient();
    let channel: any = null;
    let cleaned = false;

    const setup = async () => {
      // Realtime に access_token をセットして RLS の auth.uid() を有効化
      const { data: { session } } = await supabase.auth.getSession();
      if (cleaned) return;
      if (session?.access_token) {
        try {
          await supabase.realtime.setAuth(session.access_token);
        } catch (e) {
          console.warn('[DashboardRealtime] setAuth failed:', e);
        }
      }

      // 同名 topic の共有を避けるため購読ごとに連番を付ける
      channelSeq += 1;
      channel = supabase.channel(`dashboard-rt-${organizationId}-${userId}-${channelSeq}`);

      // どのテーブルを購読するかはマウント時のハンドラ有無で決める
      const h = handlersRef.current;

      // organization_announcements (org filter)
      if (h.onAnnouncementChange) channel.on(
        'postgres_changes' as any,
        {
          event: '*',
          schema: 'public',
          table: 'organization_announcements',
          filter: `organization_id=eq.${organizationId}`,
        },
        (payload: any) => {
          try {
            const row = (payload.new || payload.old) as AnnouncementRow;
            handlersRef.current.onAnnouncementChange?.(row, payload.eventType);
          } catch (e) {
            console.error('[DashboardRealtime] announcement handler error:', e);
          }
        },
      );

      // announcement_reads (全体通知の既読)
      // RLS が Realtime にも効くので、自分の行 or admin が見る団体の行だけが届く。
      // リアクションは匿名（自分の行しか SELECT 不可）かつ詳細モーダルでしか使わないので購読しない。
      if (h.onAnnouncementMetaChange) channel.on(
        'postgres_changes' as any,
        {
          event: '*',
          schema: 'public',
          table: 'announcement_reads',
          filter: `organization_id=eq.${organizationId}`,
        },
        (payload: any) => {
          try {
            const row = (payload.new || payload.old) as AnnouncementMetaRow;
            handlersRef.current.onAnnouncementMetaChange?.(row, payload.eventType);
          } catch (e) {
            console.error('[DashboardRealtime] announcement read handler error:', e);
          }
        },
      );

      // events (RLS により所属組織のもののみ届くが、念のため client でも org フィルタ)
      if (h.onEventChange) channel.on(
        'postgres_changes' as any,
        {
          event: '*',
          schema: 'public',
          table: 'events',
          filter: `organization_id=eq.${organizationId}`,
        },
        (payload: any) => {
          try {
            const row = (payload.new || payload.old) as EventRow;
            handlersRef.current.onEventChange?.(row, payload.eventType);
          } catch (e) {
            console.error('[DashboardRealtime] event handler error:', e);
          }
        },
      );

      // event_participants (event_id でフィルタ不可なので全件受信、上位で必要に応じて絞り込み)
      if (h.onParticipantChange) channel.on(
        'postgres_changes' as any,
        {
          event: '*',
          schema: 'public',
          table: 'event_participants',
        },
        (payload: any) => {
          try {
            const row = (payload.new || payload.old) as EventParticipantRow;
            handlersRef.current.onParticipantChange?.(row, payload.eventType);
          } catch (e) {
            console.error('[DashboardRealtime] participant handler error:', e);
          }
        },
      );

      // event_attendance (SELECT ポリシーが全行許可 → 全件受信、上位で対象判定)
      if (h.onAttendanceChange) channel.on(
        'postgres_changes' as any,
        {
          event: '*',
          schema: 'public',
          table: 'event_attendance',
        },
        (payload: any) => {
          try {
            const row = (payload.new || payload.old) as EventAttendanceRow;
            handlersRef.current.onAttendanceChange?.(row, payload.eventType);
          } catch (e) {
            console.error('[DashboardRealtime] attendance handler error:', e);
          }
        },
      );

      channel.subscribe((status: string) => {
        if (status === 'SUBSCRIBED') {
          console.log('[DashboardRealtime] subscribed', { organizationId });
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          console.warn('[DashboardRealtime] channel status:', status);
        }
      });
    };

    setup();

    // トークン更新時に Realtime にも追従
    const { data: authListener } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session?.access_token) {
        supabase.realtime.setAuth(session.access_token).catch(() => {});
      }
    });

    return () => {
      cleaned = true;
      if (channel) supabase.removeChannel(channel);
      authListener?.subscription?.unsubscribe?.();
    };
  }, [enabled, userId, organizationId]);
}
