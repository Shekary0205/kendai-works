/**
 * ダッシュボード関連テーブルの Supabase Realtime 購読フック。
 *
 * 対象:
 *  - organization_announcements: 全体通知の即時反映
 *  - announcement_reads / announcement_reactions: 全体通知の既読・絵文字リアクション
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
 * event_attendance は RLS なしで全行配信されるため、参加対象イベントのみ通知する
 * 判定を呼び出し側で行う。
 */
import { useEffect, useRef } from 'react';
import { createClient } from '../utils/supabase/client';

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

      channel = supabase.channel(`dashboard-rt-${organizationId}-${userId}`);

      // organization_announcements (org filter)
      channel.on(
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

      // announcement_reads / announcement_reactions (既読・リアクション)
      // RLS が Realtime にも効くので、既読行は自分の行 or admin が見る団体の行だけが届く。
      // リアクションは匿名化（自分の行のみ SELECT 可）のため他人の分は届かない。
      // 他メンバーのリアクション件数は詳細を開いたとき / 更新ボタンで取り直す。
      for (const table of ['announcement_reads', 'announcement_reactions']) {
        channel.on(
          'postgres_changes' as any,
          {
            event: '*',
            schema: 'public',
            table,
            filter: `organization_id=eq.${organizationId}`,
          },
          (payload: any) => {
            try {
              const row = (payload.new || payload.old) as AnnouncementMetaRow;
              handlersRef.current.onAnnouncementMetaChange?.(row, payload.eventType);
            } catch (e) {
              console.error('[DashboardRealtime] announcement meta handler error:', e);
            }
          },
        );
      }

      // events (RLS により所属組織のもののみ届くが、念のため client でも org フィルタ)
      channel.on(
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
      channel.on(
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

      // event_attendance (RLS なし → 全件受信、上位で対象判定)
      channel.on(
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
