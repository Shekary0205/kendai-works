/**
 * Supabase Realtime によるチャット即時更新フック。
 *
 * - 1on1 チャット (`chat_messages`): RLS で自分が sender / receiver の行のみ
 *   配信されるため、フィルタなしで購読しても他人の会話は届かない
 * - グループチャット (`chat_group_messages`): RLS は authenticated 全体に
 *   開いているので、加入グループ ID ごとにフィルタ購読する
 *
 * 各イベント受信時に `onDirectMessage` / `onGroupMessage` を呼び、上位
 * (Chat.tsx) で会話一覧の再取得や現在の会話への即時反映を行う。
 *
 * 接続が落ちたケースに備えて、上位はポーリングをフォールバックとして残す
 * (ただし頻度は緩めて良い)。Realtime が再接続したら自動で再購読される。
 */
import { useEffect, useRef } from 'react';
import { createClient } from '../utils/supabase/client';

interface ChatMessageRow {
  id: string;
  organization_id: string;
  sender_id: string;
  receiver_id: string;
  message_type: string;
  content: string | null;
  created_at: string;
  [k: string]: any;
}

interface ChatGroupMessageRow {
  id: string;
  group_id: string;
  sender_id: string;
  message_type: string;
  content: string | null;
  created_at: string;
  [k: string]: any;
}

export function useChatRealtime({
  enabled,
  userId,
  groupIds,
  onDirectMessage,
  onGroupMessage,
}: {
  enabled: boolean;
  userId: string | null | undefined;
  groupIds: string[];
  onDirectMessage: (msg: ChatMessageRow) => void;
  onGroupMessage: (msg: ChatGroupMessageRow) => void;
}) {
  // ハンドラーは ref で受けることで、useEffect の依存に入れずに
  // 最新のクロージャを維持できる (毎レンダーで再購読しないため)
  const directHandlerRef = useRef(onDirectMessage);
  const groupHandlerRef = useRef(onGroupMessage);
  directHandlerRef.current = onDirectMessage;
  groupHandlerRef.current = onGroupMessage;

  // groupIds は stable な文字列にして比較
  const groupIdsKey = groupIds.slice().sort().join(',');

  useEffect(() => {
    if (!enabled || !userId) return;

    const supabase = createClient();
    let channel: any = null;
    let cleaned = false;

    const setup = async () => {
      // ★Realtime に現在の access_token をセットする
      // これがないと WebSocket が anon ロールで接続され、
      // chat_messages の RLS (auth.uid() = sender_id OR auth.uid() = receiver_id)
      // が常に false 評価になり INSERT イベントが配信されない
      const { data: { session } } = await supabase.auth.getSession();
      if (cleaned) return;
      if (session?.access_token) {
        try {
          await supabase.realtime.setAuth(session.access_token);
        } catch (e) {
          console.warn('[Realtime] setAuth failed:', e);
        }
      }

      channel = supabase.channel(`chat-rt-${userId}`);

      // 1on1: RLS により自分宛 / 自分発の INSERT のみ届く
      channel.on(
        'postgres_changes' as any,
        {
          event: 'INSERT',
          schema: 'public',
          table: 'chat_messages',
        },
        (payload: any) => {
          try {
            directHandlerRef.current(payload.new as ChatMessageRow);
          } catch (e) {
            console.error('[Realtime] direct message handler error:', e);
          }
        },
      );

      // グループ: 加入グループごとにフィルタ購読
      for (const gid of groupIds) {
        channel.on(
          'postgres_changes' as any,
          {
            event: 'INSERT',
            schema: 'public',
            table: 'chat_group_messages',
            filter: `group_id=eq.${gid}`,
          },
          (payload: any) => {
            try {
              groupHandlerRef.current(payload.new as ChatGroupMessageRow);
            } catch (e) {
              console.error('[Realtime] group message handler error:', e);
            }
          },
        );
      }

      channel.subscribe((status: string) => {
        if (status === 'SUBSCRIBED') {
          console.log('[Realtime] chat subscribed', { userId, groupCount: groupIds.length });
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          console.warn('[Realtime] channel status:', status);
        }
      });
    };

    setup();

    // トークン更新時に Realtime にも同期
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
  }, [enabled, userId, groupIdsKey]);
}
