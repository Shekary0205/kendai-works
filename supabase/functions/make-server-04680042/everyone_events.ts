// 新しく団体に加入したメンバーを「全員参加」の予定に加える対象を決める (純粋な関数、テストは src/utils/everyoneEvents.test.ts)。
//
// 予定には「全員参加」の印 (列) は無く、画面 (SharedCalendar の参加者表示) と同じく
// 「参加者が団体メンバー全員と一致する」ものを全員参加とみなす。加入した人を除いた既存メンバーが
// 全員参加者に入っている予定だけを選ぶので、作成者があとから誰かを外した予定には加えない。
// 過去の予定に加えると出席の集計で欠席扱いになるため、今日 (日本時間) 以降に続く予定だけを対象にする。

export interface EveryoneEventRow {
  id: string;
  event_date: string; // YYYY-MM-DD
  end_date?: string | null;
}

export function pickEveryoneEventIds(
  events: EveryoneEventRow[],
  participants: { event_id: string; user_id: string }[],
  existingMemberIds: string[],
  newUserId: string,
  todayJst: string,
): string[] {
  const others = Array.from(new Set(existingMemberIds.filter((id) => id && id !== newUserId)));
  if (others.length === 0) return [];
  const byEvent = new Map<string, Set<string>>();
  for (const p of participants) {
    if (!byEvent.has(p.event_id)) byEvent.set(p.event_id, new Set());
    byEvent.get(p.event_id)!.add(p.user_id);
  }
  const picked: string[] = [];
  for (const e of events) {
    const lastDay = e.end_date || e.event_date;
    if (!lastDay || lastDay < todayJst) continue;
    const set = byEvent.get(e.id);
    if (!set || set.has(newUserId)) continue;
    if (others.every((id) => set.has(id))) picked.push(e.id);
  }
  return picked;
}
