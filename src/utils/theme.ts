/**
 * アプリの着せ替えテーマ (ユーザー単位の設定)
 *
 * - 適用: <html data-theme="..."> を切り替える (配色は src/themes.css)
 * - 保存先: サーバー (Edge Function `/user-theme`, ユーザーごと) + localStorage
 *   (起動直後のちらつき防止用キャッシュ。index.html の先頭スクリプトも同じキーを読む)
 * - 団体メンバー全員に反映されるものではなく、設定したユーザー本人の端末表示だけが変わる
 */
import { projectId } from './supabase/info';
import { authedFetch } from './authedFetch';

export type ThemeId = 'default' | 'forest' | 'sakura' | 'umi' | 'kpal';

export interface ThemeDefinition {
  id: ThemeId;
  name: string;
  /** プレビュー用の代表色 (プライマリ / セカンダリ / アクセント / 薄い背景) */
  colors: {
    primary: string;
    secondary: string;
    accent: string;
    soft: string;
  };
  /** <meta name="theme-color"> に設定する色 (ブラウザUI・PWAのステータスバー) */
  themeColor: string;
  /**
   * 団体専用テーマ: ここに挙げた団体のいずれかに所属しているユーザーだけが選択できる
   * (所属していれば、他の団体を開いている時でも選択可)。
   * Edge Function 側 (RESTRICTED_THEME_ORGS) と必ず一致させること。
   */
  requiredOrganizationIds?: string[];
  /** 団体専用テーマのカードに表示するラベル (例: "KPAL限定") */
  restrictedLabel?: string;
  /** カードのプレビューに表示する画像 (任意) */
  previewImage?: string;
}

export const THEMES: ThemeDefinition[] = [
  {
    id: 'default',
    name: '標準',
    colors: { primary: '#3b82f6', secondary: '#4f46e5', accent: '#9333ea', soft: '#eff6ff' },
    themeColor: '#3b82f6',
  },
  {
    id: 'forest',
    name: '森林',
    colors: { primary: '#3a8f4d', secondary: '#2f6f4f', accent: '#7d57b6', soft: '#f1f8f2' },
    themeColor: '#3a8f4d',
  },
  {
    id: 'sakura',
    name: 'さくら',
    colors: { primary: '#ef5a8c', secondary: '#c8458f', accent: '#b955c7', soft: '#fff2f6' },
    themeColor: '#ef5a8c',
  },
  {
    id: 'umi',
    name: '海',
    colors: { primary: '#1f9a91', secondary: '#2c73a3', accent: '#dd6642', soft: '#effaf8' },
    themeColor: '#1f9a91',
  },
  // ----- 団体専用テーマ -----
  {
    id: 'kpal',
    name: 'KPAL',
    colors: { primary: '#d95fcc', secondary: '#a0479d', accent: '#4fae52', soft: '#fdf3fc' },
    themeColor: '#d95fcc',
    requiredOrganizationIds: ['dd9348f3-78de-413e-be92-49c423fb6332'],
    restrictedLabel: 'KPAL限定',
    previewImage: '/themes/kpal-elly.png',
  },
];

export const DEFAULT_THEME: ThemeId = 'default';

/** そのテーマを選択できるか (団体専用テーマは所属団体IDのいずれかが一致する場合のみ) */
export function isThemeAvailable(theme: ThemeDefinition, memberOrganizationIds: string[]): boolean {
  if (!theme.requiredOrganizationIds || theme.requiredOrganizationIds.length === 0) return true;
  return theme.requiredOrganizationIds.some(id => memberOrganizationIds.includes(id));
}

/** ユーザーが選択できるテーマ一覧 (所属団体IDで団体専用テーマを絞り込む) */
export function getAvailableThemes(memberOrganizationIds: string[]): ThemeDefinition[] {
  return THEMES.filter(t => isThemeAvailable(t, memberOrganizationIds));
}

/** localStorage のキー (index.html の先頭スクリプトと必ず一致させること) */
export const THEME_STORAGE_KEY = 'kendai-theme';

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && THEMES.some(t => t.id === value);
}

export function getThemeDefinition(id: ThemeId): ThemeDefinition {
  return THEMES.find(t => t.id === id) ?? THEMES[0];
}

/** 端末に保存されているテーマ (未保存なら default) */
export function getStoredTheme(): ThemeId {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeId(raw) ? raw : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

function storeTheme(id: ThemeId) {
  try {
    if (id === DEFAULT_THEME) localStorage.removeItem(THEME_STORAGE_KEY);
    else localStorage.setItem(THEME_STORAGE_KEY, id);
  } catch {}
}

/** 現在 DOM に適用されているテーマ */
export function getAppliedTheme(): ThemeId {
  if (typeof document === 'undefined') return DEFAULT_THEME;
  const current = document.documentElement.getAttribute('data-theme');
  return isThemeId(current) ? current : DEFAULT_THEME;
}

/**
 * テーマを DOM に適用し、端末キャッシュにも保存する (サーバーには保存しない)。
 */
export function applyTheme(id: ThemeId) {
  const theme = getThemeDefinition(id);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    if (theme.id === DEFAULT_THEME) root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme.id);

    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = theme.themeColor;
  }
  storeTheme(theme.id);
}

const API_BASE = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

/**
 * サーバーに保存されたユーザーのテーマを取得する。
 * 未ログイン・通信失敗・サーバー未対応 (404) の場合は null を返す。
 */
export async function fetchUserTheme(): Promise<ThemeId | null> {
  try {
    const res = await authedFetch(`${API_BASE}/user-theme`);
    if (!res.ok) return null;
    const json = await res.json();
    return isThemeId(json?.theme) ? json.theme : DEFAULT_THEME;
  } catch {
    return null;
  }
}

/** サーバーにユーザーのテーマを保存する。成功したら true。 */
export async function saveUserTheme(id: ThemeId): Promise<boolean> {
  try {
    const res = await authedFetch(`${API_BASE}/user-theme`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: id }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
