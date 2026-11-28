/**
 * プロフィールのふりがなと「設定が終わっていない項目」の判定 (設定画面・ホームの「やること」で共通)
 *
 * ふりがなは auth の user_metadata.nameKana に入っている (Edge の PUT/GET /users/profile)。
 * 既存のメンバーは空なので、空でも並び順や検索が困らないようにしてある。
 */
import { endpoints } from './dataCache';

/** 本人のプロフィール (GET /users/profile の結果)。ホームの「やること」もこれを見る */
export const profileEndpoint = () => endpoints.userProfile();

/**
 * ふりがなを保存用にそろえる (Edge の normalizeNameKana と同じ決まり)。
 * 全角・半角をそろえ、空白は1つの半角空白に。ひらがな・カタカナ・長音・中点・空白以外があれば null。
 */
export function normalizeNameKana(raw: string | null | undefined): string | null {
  const t = String(raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (t === '') return '';
  if (t.length > 40) return null;
  if (!/^[ぁ-ゖゝゞァ-ヺー-ヾ・ ]+$/.test(t)) return null;
  return t;
}

/** カタカナ → ひらがな (並び替え用。ヴ などひらがなに無い文字はそのまま) */
function toHiragana(s: string): string {
  return s.replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60));
}

/**
 * 名前の並び替え。ふりがながある人はふりがなで (ひらがな・カタカナは同じ扱い)、
 * 無い人は表示名で比べる。日本語の並びでは かな が漢字より前に来るので、
 * ふりがなが入っている人が あいうえお順 で先に並び、未入力の人は後ろにまとまる。
 */
export function compareMemberName(
  a: { name?: string | null; nameKana?: string | null },
  b: { name?: string | null; nameKana?: string | null },
): number {
  const ka = toHiragana(String(a.nameKana || '').replace(/\s+/g, ''));
  const kb = toHiragana(String(b.nameKana || '').replace(/\s+/g, ''));
  const va = ka || String(a.name || '');
  const vb = kb || String(b.name || '');
  return va.localeCompare(vb, 'ja') || String(a.name || '').localeCompare(String(b.name || ''), 'ja');
}

export interface ProfileForSetup {
  nameKana?: string | null;
}

export interface ProfileSetupItem {
  key: 'nameKana';
  label: string;
}

/**
 * 設定が終わっていない項目。ホームの「やること」に件数を出し、押すとプロフィール設定を開く。
 * 項目を増やすときはここに足す (どれを出すかはシェカリさんと相談して決める)。
 * サーバーが古くて nameKana を返さないとき (フィールドが無い) は数えない。
 */
export function profileSetupMissing(profile: ProfileForSetup | null | undefined): ProfileSetupItem[] {
  if (!profile || typeof profile !== 'object') return [];
  const items: ProfileSetupItem[] = [];
  if ('nameKana' in profile && !String(profile.nameKana ?? '').trim()) {
    items.push({ key: 'nameKana', label: 'ふりがな' });
  }
  return items;
}
