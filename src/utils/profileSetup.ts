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

/** LINE連携の状態 (GET /line/status の結果)。設定 > LINE連携 を開くと書き換わる */
export const lineStatusEndpoint = () => endpoints.lineStatus();

export interface ProfileForSetup {
  nameKana?: string | null;
  faculty?: string | null;
  department?: string | null;
  grade?: string | null;
}

export interface LineStatusForSetup {
  configured?: boolean;
  linked?: boolean;
}

export interface ProfileSetupItem {
  key: 'nameKana' | 'department' | 'grade' | 'line';
  label: string;
  /** 押したときに開く設定のページ */
  page: 'profile' | 'line';
}

/**
 * 設定で、まだ済んでいない項目。ホームの「やること」に、page が profile のものは「プロフィールの登録」として件数を、
 * LINE連携は「LINE連携」として別に出す。
 * 項目を増やすときはここに足す。
 * - ふりがな: サーバーが古くて nameKana を返さないとき (フィールドが無い) は数えない
 * - LINE連携: 連携の状態が取れて、LINE連携が使える (configured) ときだけ数える
 */
export function profileSetupMissing(
  profile: ProfileForSetup | null | undefined,
  line?: LineStatusForSetup | null,
): ProfileSetupItem[] {
  const items: ProfileSetupItem[] = [];
  if (profile && typeof profile === 'object') {
    const empty = (v: unknown) => !String(v ?? '').trim();
    if ('nameKana' in profile && empty(profile.nameKana)) items.push({ key: 'nameKana', label: 'ふりがな', page: 'profile' });
    if (empty(profile.department)) items.push({ key: 'department', label: empty(profile.faculty) ? '学部・学科' : '学科', page: 'profile' });
    if (empty(profile.grade)) items.push({ key: 'grade', label: '学年', page: 'profile' });
  }
  if (line && line.configured && line.linked === false) items.push({ key: 'line', label: 'LINE連携', page: 'line' });
  return items;
}

export interface GradePromotion {
  year: number;
  from: string;
  to: string;
}

/** まだ見ていない「学年が繰り上がりました」(GET /users/profile の gradePromotion) */
export function pendingGradePromotion(profile: any): GradePromotion | null {
  const g = profile?.gradePromotion;
  if (!g || typeof g !== 'object' || !g.year || !g.to) return null;
  return { year: Number(g.year), from: String(g.from || ''), to: String(g.to) };
}
