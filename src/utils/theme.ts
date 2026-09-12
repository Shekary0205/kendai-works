/**
 * アプリの着せ替えテーマ (ユーザー単位の設定)
 *
 * - 適用: <html data-theme="..."> を切り替える (配色は src/themes.css)
 * - 保存先: サーバー (Edge Function `/user-theme`, ユーザーごと) + localStorage
 *   (起動直後のちらつき防止用キャッシュ。index.html の先頭スクリプトも同じキーを読む)
 *   + ユーザーIDごとの localStorage キャッシュ (ログアウト→再ログイン時に、サーバー
 *   応答を待たずに前回のテーマを即座に復元するため)
 * - 団体メンバー全員に反映されるものではなく、設定したユーザー本人の端末表示だけが変わる
 * - 切り替え時は applyTheme(id, { animate: true }) でクロスフェードのエフェクトを付けられる
 *   (View Transitions API 対応ブラウザは画面全体をクロスフェード、非対応ブラウザは
 *   色プロパティの CSS トランジションで代替。配色/エフェクトの CSS は src/themes.css)
 */
import { projectId } from './supabase/info';
import { authedFetch } from './authedFetch';

export type ThemeId = 'default' | 'forest' | 'sakura' | 'umi' | 'win98' | 'kpal' | 'touryu' | 'gakuyu';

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
  {
    id: 'win98',
    name: 'Windows 98',
    colors: { primary: '#000080', secondary: '#1084d0', accent: '#008080', soft: '#c0c0c0' },
    themeColor: '#000080',
  },
  // ----- 団体専用テーマ -----
  // requiredOrganizationIds は organization_members.organization_id の値 (例: "org-004")。
  // organizations テーブルの UUID ではないので注意 (所属判定は Edge 側も同じ値で行う)。
  {
    id: 'kpal',
    name: 'KPAL',
    colors: { primary: '#d95fcc', secondary: '#a0479d', accent: '#4fae52', soft: '#fdf3fc' },
    themeColor: '#d95fcc',
    requiredOrganizationIds: ['org-004'],
    restrictedLabel: 'KPAL限定',
    previewImage: '/themes/kpal-elly.png',
  },
  {
    id: 'touryu',
    name: '藤龍祭',
    colors: { primary: '#3a8f4d', secondary: '#7550a8', accent: '#a9559a', soft: '#f5f8f4' },
    themeColor: '#3a8f4d',
    requiredOrganizationIds: ['org-002'],
    restrictedLabel: '藤龍祭限定',
    previewImage: '/themes/touryu-ryuryu.png',
  },
  {
    id: 'gakuyu',
    name: '学友会執行部',
    colors: { primary: '#1a1a1a', secondary: '#3a3a3a', accent: '#a8262d', soft: '#f1f1f0' },
    themeColor: '#111111',
    requiredOrganizationIds: ['org-001'],
    restrictedLabel: '学友会限定',
    previewImage: '/themes/gakuyu-oni.png',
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

/** ユーザーIDごとのテーマキャッシュのキー接頭辞 (`kendai-theme:user:<userId>`) */
const USER_THEME_KEY_PREFIX = 'kendai-theme:user:';

/**
 * 現在ログイン中のユーザーID。applyTheme で保存する際に、このユーザー用の
 * キャッシュにも書き込む (ログアウト時は null にしてから標準テーマへ戻すこと)。
 */
let boundUserId: string | null = null;

/** テーマ保存先となるログインユーザーを関連付ける (ログアウト時は null) */
export function bindThemeUser(userId: string | null) {
  boundUserId = userId;
}

/** ユーザーIDごとに端末へキャッシュされたテーマ (未保存なら null) */
export function getCachedUserTheme(userId: string): ThemeId | null {
  try {
    const raw = localStorage.getItem(USER_THEME_KEY_PREFIX + userId);
    return isThemeId(raw) ? raw : null;
  } catch {
    return null;
  }
}

function storeTheme(id: ThemeId) {
  try {
    if (id === DEFAULT_THEME) localStorage.removeItem(THEME_STORAGE_KEY);
    else localStorage.setItem(THEME_STORAGE_KEY, id);
    if (boundUserId) localStorage.setItem(USER_THEME_KEY_PREFIX + boundUserId, id);
  } catch {}
}

/** 現在 DOM に適用されているテーマ */
export function getAppliedTheme(): ThemeId {
  if (typeof document === 'undefined') return DEFAULT_THEME;
  const current = document.documentElement.getAttribute('data-theme');
  return isThemeId(current) ? current : DEFAULT_THEME;
}

/** 切り替えエフェクトの長さ (ms)。themes.css のトランジション時間と揃えること */
const THEME_TRANSITION_MS = 550;
/** 非対応ブラウザ向けフォールバック用: data-theme-transition 属性を外すタイマー */
let fallbackTransitionTimer: number | undefined;

type DocumentWithViewTransition = Document & {
  startViewTransition?: (update: () => void | Promise<void>) => unknown;
};

/**
 * DOM の更新をテーマ切り替えエフェクト付きで実行する。
 * - View Transitions API 対応ブラウザ: 画面全体をクロスフェード (グラデーション背景や
 *   背景イラストも含めて滑らかに切り替わる)
 * - 非対応ブラウザ: <html data-theme-transition> を一時的に付け、色関連プロパティの
 *   CSS トランジションで代替する
 * - OS の「視差効果を減らす」設定が有効な場合はエフェクトなしで即時切り替え
 */
function runWithThemeTransition(update: () => void) {
  const reduceMotion = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduceMotion) {
    update();
    return;
  }

  const doc = document as DocumentWithViewTransition;
  if (typeof doc.startViewTransition === 'function') {
    try {
      doc.startViewTransition(update);
      return;
    } catch {
      // 対応ブラウザでも例外になった場合は CSS トランジションで代替
    }
  }

  const root = document.documentElement;
  root.setAttribute('data-theme-transition', '');
  // 属性追加によるスタイルを確定させてから色を変えることで、現在の色からトランジションを開始させる
  void root.offsetWidth;
  update();
  window.clearTimeout(fallbackTransitionTimer);
  fallbackTransitionTimer = window.setTimeout(() => {
    root.removeAttribute('data-theme-transition');
  }, THEME_TRANSITION_MS + 50);
}

export interface ApplyThemeOptions {
  /** true なら現在のテーマから滑らかにクロスフェードして切り替える (変化がなければ何もしない) */
  animate?: boolean;
}

/**
 * テーマを DOM に適用し、端末キャッシュにも保存する (サーバーには保存しない)。
 */
export function applyTheme(id: ThemeId, options: ApplyThemeOptions = {}) {
  const theme = getThemeDefinition(id);
  storeTheme(theme.id);
  if (typeof document === 'undefined') return;

  const updateDom = () => {
    const root = document.documentElement;
    if (theme.id === DEFAULT_THEME) root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme.id);

    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = theme.themeColor;
  };

  if (options.animate && getAppliedTheme() !== theme.id) {
    runWithThemeTransition(updateDom);
  } else {
    updateDom();
  }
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
