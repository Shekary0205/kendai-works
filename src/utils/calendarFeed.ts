/**
 * カレンダーの購読用URL (設定 > カレンダーで購読)。
 * サーバーは supabase/functions/make-server-04680042/calendar_feed.ts。
 * URL は Vercel の /cal/<鍵>.ics を Edge Function へ渡す (vercel.json)。プレビューでも本番の URL を配る
 * (カレンダーに登録した URL はずっと使われるため)。
 */
export interface CalendarFeed {
  token: string;
  onlyParticipating: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  lastFetchedAt: string | null;
}

export const CALENDAR_FEED_HOST = 'kendai-works.vercel.app';

export function calendarFeedUrls(token: string): { https: string; webcal: string; google: string } {
  const path = `${CALENDAR_FEED_HOST}/cal/${encodeURIComponent(token)}.ics`;
  const webcal = `webcal://${path}`;
  return {
    https: `https://${path}`,
    webcal,
    google: `https://calendar.google.com/calendar/render?cid=${encodeURIComponent(webcal)}`,
  };
}
