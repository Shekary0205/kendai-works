/**
 * メンバー一覧の「氏名で検索」の判定 (全画面共通)
 *
 * - 全角/半角・大文字/小文字の違いは無視する (NFKC + 小文字化)
 * - 空白 (半角・全角) は無視するので「山田 太郎」「山田太郎」「山田　太郎」はどれでも見つかる
 * - ひらがなとカタカナは同じ扱い (氏名がカナで登録されている人も、ひらがなで探せる)
 * - 学籍番号 (メールアドレスの @ より前) でも見つかる
 *
 * 学籍番号は団体メンバー一覧 API (/organizations/:id/members) の email から取る。
 * 各画面のメンバー配列が email を持っていない場合でも、端末に保存済みの
 * 一覧 (dataCache) から引けるようにしている。
 */
import { useMemo } from 'react';
import { endpoints, getCached } from './dataCache';

/** 検索用に文字をそろえる */
export function normalizeForSearch(s: string | null | undefined): string {
  if (!s) return '';
  let t = String(s).normalize('NFKC').toLowerCase();
  // 空白 (NFKC 後は全角空白も半角になる) を取り除く
  t = t.replace(/\s+/g, '');
  // ひらがな → カタカナ (ぁ U+3041 〜 ゖ U+3096)
  t = t.replace(/[ぁ-ゖ]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0x60));
  return t;
}

export interface SearchableMember {
  id: string;
  name: string;
  email?: string;
  studentId?: string;
}

/** メールアドレスから学籍番号 (@ より前) を取り出す */
export function studentIdFromEmail(email: string | null | undefined): string {
  if (!email) return '';
  const at = email.indexOf('@');
  return at > 0 ? email.slice(0, at) : '';
}

/**
 * 検索語に合うか。検索語が空なら常に true。
 * studentIds: メンバーID → 学籍番号 (useMemberStudentIds の結果)。無くてもよい。
 */
export function memberMatchesQuery(
  m: SearchableMember,
  query: string,
  studentIds?: Map<string, string>,
): boolean {
  const q = normalizeForSearch(query);
  if (!q) return true;
  if (normalizeForSearch(m.name).includes(q)) return true;
  const sid = m.studentId || studentIdFromEmail(m.email) || studentIds?.get(m.id) || '';
  if (sid && normalizeForSearch(sid).includes(q)) return true;
  return false;
}

/** 端末に保存済みのメンバー一覧から「メンバーID → 学籍番号」を作る */
export function readMemberStudentIds(organizationId: string | null | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!organizationId) return map;
  try {
    const entry = getCached<any>(endpoints.organizationMembers(organizationId));
    const list: any[] = entry?.data?.members || [];
    for (const m of list) {
      const sid = studentIdFromEmail(m?.email);
      if (m?.id && sid) map.set(m.id, sid);
    }
  } catch {}
  return map;
}

export function useMemberStudentIds(organizationId: string | null | undefined): Map<string, string> {
  return useMemo(() => readMemberStudentIds(organizationId), [organizationId]);
}
