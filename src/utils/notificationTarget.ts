/**
 * 通知をタップしたときに開く画面を決める、ひとつの入口。
 *
 * 通知は 3 つの道から届く:
 *  - アプリ (iPhone・Android) の通知 (FCM)
 *  - ブラウザの通知 (Web Push。public/sw.js)
 *  - LINE の知らせの「アプリで見る」リンク (/open/?l=... 。アプリが入っていればアプリで開く)
 * どれも「種類 (type)・関係する ID (relatedId)・送った人 (senderId)・団体」を持つので、ここで行き先 (link) に直す。
 * サーバーが付けた link は古い形 ('/members' や 'accounting') のものがあるため、種類と ID から決め直す。
 * アプリ内の通知一覧から開くときも同じ関数を使う。
 *
 * 行き先の書き方 (Dashboard の handleNotificationNavigation が開く):
 *   member:<userId> / member:me   メンバーのプロフィール
 *   members                       メンバー一覧 (参加の承認待ちが一番上に出る)
 *   accounting:<expenseId>        支出伺いの詳細
 *   budget:<budgetItemId>         予算項目の詳細
 *   income:<incomeId>             収入報告の詳細
 *   accounting                    会計
 *   board:<postId>                ボードの投稿
 *   event:<eventId>               予定の詳細
 *   project:<projectId>           案件の詳細
 *   task:<taskId>                 タスクの詳細
 *   manual:<manualId>             マニュアルの詳細
 *   announcement:<id>             全体通知の詳細
 *   survey:<id> / schedulePoll:<id> / drive[:folderId] / googleAuth[:tab]
 *   settings:profile              設定のプロフィール
 *   home
 */

export type NotificationTap = {
  link?: string | null;
  type?: string | null;
  relatedId?: string | null;
  senderId?: string | null;
  senderName?: string | null;
  organizationId?: string | null;
};

const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** 種類・ID・古い link から、開く画面 (link) を決める */
export function resolveNotificationLink(tap: NotificationTap): string | null {
  const type = s(tap.type);
  const id = s(tap.relatedId);
  const sender = s(tap.senderId);
  const raw = s(tap.link);
  const link = raw.replace(/^\//, '');

  switch (type) {
    case 'new_member':
      // 加入した人 = 送った人
      if (sender) return `member:${sender}`;
      return 'members';
    case 'join_request':
      return 'members';
    case 'join_approved':
      return 'home';
    case 'role_changed':
      // 自分の権限が変わった → 自分のプロフィール (権限が載っている)
      return 'member:me';
    case 'grade_promoted':
      return 'settings:profile';
    case 'board_post':
    case 'board_comment':
      return id ? `board:${id}` : 'board';
    case 'event_participant':
      return id ? `event:${id}` : 'calendar';
    case 'project_assigned':
      return id ? `project:${id}` : 'projects';
    case 'task_assigned':
    case 'task_comment':
      return id ? `task:${id}` : 'projects';
    case 'manual_added':
      return id ? `manual:${id}` : 'manual';
    case 'announcement':
      return id ? `announcement:${id}` : 'home';
    case 'survey':
      return id ? `survey:${id}` : 'survey';
    case 'schedule_poll':
      return id ? `schedulePoll:${id}` : 'schedule';
    case 'income_submitted':
    case 'income_confirmed':
      return id ? `income:${id}` : 'accounting';
    case 'expense_deleted':
    case 'budget_deleted':
      // 消えたものは開けないので会計の一覧へ
      return 'accounting';
    default:
      break;
  }
  if (type.startsWith('expense_')) return id ? `accounting:${id}` : 'accounting';
  if (type.startsWith('budget_')) return id ? `budget:${id}` : 'accounting';

  // 種類で決まらないものは、サーバーが付けた link をそのまま使う (古い形は読み替える)
  if (!link) return null;
  if (link === 'manuals') return 'manual';
  return link;
}

// ---------------------------------------------------------------
// タップされた通知の受け渡し
// ---------------------------------------------------------------
// 通知のタップは、画面 (React) が出来上がる前に届くことがある (アプリが閉じていたとき)。
// そこで、まずここに預け、団体の画面 (Dashboard) が出来たときに受け取る。
// 預けた通知は sessionStorage にも書き、読み込み直しがあっても失わない。

const KEY = 'kw-pending-notification-tap';
export const NOTIFICATION_TAP_EVENT = 'kw-notification-tap';

type Stored = NotificationTap & { at: number };
let memory: Stored | null = null;

/** 通知のタップを預ける (届いた道に関係なく、これを呼ぶ) */
export function queueNotificationTap(tap: NotificationTap): void {
  const stored: Stored = {
    link: s(tap.link) || null,
    type: s(tap.type) || null,
    relatedId: s(tap.relatedId) || null,
    senderId: s(tap.senderId) || null,
    senderName: s(tap.senderName) || null,
    organizationId: s(tap.organizationId) || null,
    at: Date.now(),
  };
  if (!resolveNotificationLink(stored)) return;
  memory = stored;
  try { sessionStorage.setItem(KEY, JSON.stringify(stored)); } catch { /* 保存できない環境でも、この起動中は memory で渡せる */ }
  try { window.dispatchEvent(new CustomEvent(NOTIFICATION_TAP_EVENT)); } catch { /* noop */ }
}

/** 預かっている通知を見る (取り出さない)。10分より古いものは捨てる */
export function peekNotificationTap(): NotificationTap | null {
  let v: Stored | null = memory;
  if (!v) {
    try {
      const raw = sessionStorage.getItem(KEY);
      v = raw ? JSON.parse(raw) as Stored : null;
    } catch { v = null; }
  }
  if (!v) return null;
  if (typeof v.at !== 'number' || Date.now() - v.at > 10 * 60 * 1000) {
    clearNotificationTap();
    return null;
  }
  return v;
}

export function clearNotificationTap(): void {
  memory = null;
  try { sessionStorage.removeItem(KEY); } catch { /* noop */ }
}

/**
 * この団体の画面で開く通知があれば取り出す。
 * 別の団体の通知は残しておく (団体を切り替えたあとの画面が受け取る)
 */
export function takeNotificationTapFor(organizationId: string): NotificationTap | null {
  const v = peekNotificationTap();
  if (!v) return null;
  if (v.organizationId && v.organizationId !== organizationId) return null;
  clearNotificationTap();
  return v;
}

/**
 * LINE の知らせなどのリンク (https://<サイト>/open/?l=<行き先>&o=<団体>) を読む。
 * そのリンクでなければ null
 */
export function parseOpenUrl(href: string): NotificationTap | null {
  try {
    const u = new URL(href);
    if (!/^\/open\/?$/.test(u.pathname)) return null;
    const link = u.searchParams.get('l');
    if (!link) return { link: 'home', organizationId: u.searchParams.get('o') };
    return { link, organizationId: u.searchParams.get('o') };
  } catch {
    return null;
  }
}

/**
 * 開いた URL が通知から来たものなら預けて、URL をきれいにする (画面を描く前に main.tsx から呼ぶ)。
 *  - /open/?l=...&o=...           LINE の知らせのリンク
 *  - /?notificationLink=...&nt=... ブラウザの通知から新しく開いたとき (public/sw.js)
 */
export function consumeNotificationLaunchUrl(): void {
  try {
    const href = window.location.href;
    const open = parseOpenUrl(href);
    if (open) {
      queueNotificationTap(open);
      window.history.replaceState(null, '', '/');
      return;
    }
    const u = new URL(href);
    const p = u.searchParams;
    if (!p.has('notificationLink') && !p.has('nt')) return;
    queueNotificationTap({
      link: p.get('notificationLink'),
      type: p.get('nt'),
      relatedId: p.get('nr'),
      senderId: p.get('ns'),
      organizationId: p.get('notificationOrgId'),
    });
    ['notificationLink', 'notificationOrgId', 'nt', 'nr', 'ns'].forEach(k => p.delete(k));
    window.history.replaceState(null, '', u.pathname + (p.toString() ? `?${p}` : '') + u.hash);
  } catch { /* 読めなければ、ふだんどおり開く */ }
}
