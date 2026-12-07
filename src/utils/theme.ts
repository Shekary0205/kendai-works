/**
 * アプリの着せ替えテーマ (ユーザー × 団体ごとの設定)
 *
 * - 適用: <html data-theme="..."> を切り替える (配色は src/themes.css)
 * - 設定の単位: 「ログインユーザー」と「開いている団体」の組み合わせ。
 *   例) ユーザーAは藤龍祭ではテーマA、KPALではテーマB、というように団体ごとに変えられる。
 *   団体を開いていない画面 (ログイン/団体選択) では、直前に適用していたテーマを維持する。
 * - 保存先: サーバー (Edge Function `/user-theme?organizationId=...`, ユーザー×団体ごと)
 *   + localStorage
 *   ・`kendai-theme` … 最後に適用したテーマ (起動直後のちらつき防止用。index.html の
 *     先頭スクリプトも同じキーを読む)
 *   ・`kendai-theme:user:<userId>:org:<organizationId>` … ユーザー×団体ごとのキャッシュ
 *     (団体を開いた直後に、サーバー応答を待たずに前回のテーマを即座に復元するため)
 * - 団体メンバー全員に反映されるものではなく、設定したユーザー本人の端末表示だけが変わる
 * - 切り替え時は applyTheme(id, { animate: true }) でクロスフェードのエフェクトを付けられる
 *   (View Transitions API 対応ブラウザは画面全体をクロスフェード、非対応ブラウザは
 *   色プロパティの CSS トランジションで代替。配色/エフェクトの CSS は src/themes.css)
 */
import { projectId } from './supabase/info';
import { authedFetch } from './authedFetch';

export type ThemeId = 'default' | 'forest' | 'sakura' | 'umi' | 'aero' | 'win98' | 'kira8bit' | 'haijinja' | 'kpal' | 'touryu' | 'gakuyu' | 'neon';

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
  /**
   * 団体専用テーマの別判定: プロフィール設定「所属団体 > 団体を追加」で入力した団体名
   * (externalOrganizations) がここに挙げた名称のいずれかと一致 (空白・大文字小文字を無視) しても選択可。
   * Edge Function 側 (RESTRICTED_THEME_ORG_NAMES) と必ず一致させること。
   */
  requiredOrganizationNames?: string[];
  /** 団体専用テーマのカードに表示するラベル (例: "KPAL限定") */
  restrictedLabel?: string;
  /** カードのプレビューに表示する画像 (任意) */
  previewImage?: string;
  /**
   * true の間は設定画面のテーマ一覧に出さない (公開前の下書き)。
   * テーマID自体は有効なまま (CSS・Edge の USER_THEME_IDS も残す) なので、
   * すでにそのテーマを選んでいるユーザーの画面はそのまま保たれ、
   * この 1 行を消すだけで公開できる。
   */
  hidden?: boolean;
  /**
   * テーマ適用時にだけ読み込む追加スタイルシート (フォント定義など)。
   * バンドルに含めたくない大きな CSS (例: 123 分割の @font-face) を public/ に置き、
   * <link> で遅延読み込みする。index.html の先頭スクリプトにも同じ URL を書くこと
   * (起動直後のフォント切替ちらつき防止)。
   */
  stylesheets?: string[];
}

/** ゆるっとIT部の団体ID (organization_members.organization_id)。Edge Function 側の RESTRICTED_THEME_ORGS.neon と一致させること */
const YURUTTO_IT_ORG_ID = 'org-10e5c455';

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
    // Frutiger Aero (2004〜2013 年頃の Windows Vista/7 Aero Glass・初期 iOS のガラスと光沢、空と緑の自然モチーフ)。
    // 配色/装飾は themes.css、欧文フォント Hind は public/fonts/aero-fonts.css
    // (テーマ適用時だけ <link> で読み込む。index.html の起動スクリプトも同じ URL)
    id: 'aero',
    name: 'Frutiger Aero',
    colors: { primary: '#1277cf', secondary: '#0d5fbe', accent: '#6db823', soft: '#e4f2ff' },
    themeColor: '#8bbff0',   // Sky ガラスのヘッダー (上端 #aad0f4〜49% #6caeec) の中間色。ステータスバーがタイトルバーと一続きに見える
    previewImage: '/themes/aero-preview.png',
    stylesheets: ['/fonts/aero-fonts.css'],
  },
  {
    id: 'win98',
    name: 'Windows 98',
    colors: { primary: '#000080', secondary: '#1084d0', accent: '#008080', soft: '#c0c0c0' },
    themeColor: '#000080',
  },
  {
    // NEEDY GIRL OVERDOSE 風の夢かわ 8bit。配色/装飾は themes.css、ピクセルフォントは
    // public/fonts/pixel-fonts.css (テーマ適用時だけ <link> で読み込む。index.html の起動スクリプトも同じ URL)
    id: 'kira8bit',
    name: 'キラキラ8bit★',
    colors: { primary: '#cc2d7c', secondary: '#7452f0', accent: '#1a94dc', soft: '#fceeff' },
    themeColor: '#f8daf3',
    previewImage: '/themes/kira8bit-preview.png',
    stylesheets: ['/fonts/pixel-fonts.css'],
  },
  {
    // 杉木立に呑まれた朽ちた社。配色/装飾は themes.css、明朝体は
    // public/fonts/mincho-fonts.css (テーマ適用時だけ <link> で読み込む。index.html の起動スクリプトも同じ URL)
    id: 'haijinja',
    name: '廃神社',
    colors: { primary: '#a3452c', secondary: '#485c3f', accent: '#9c7c28', soft: '#f4f2ea' },
    themeColor: '#f7f4ea',
    previewImage: '/themes/haijinja-preview.svg',
    stylesheets: ['/fonts/mincho-fonts.css'],
    hidden: true,   // 公開保留中。公開するときはこの 1 行を消す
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
    requiredOrganizationNames: ['KPAL', 'ケーパル'],
    restrictedLabel: 'KPAL限定',
    previewImage: '/themes/kpal-elly.png',
  },
  {
    id: 'touryu',
    name: '藤龍祭',
    colors: { primary: '#3a8f4d', secondary: '#7550a8', accent: '#a9559a', soft: '#f5f8f4' },
    themeColor: '#3a8f4d',
    requiredOrganizationIds: ['org-002'],
    requiredOrganizationNames: ['藤龍祭実行委員会', '藤龍祭', '藤龍祭実行委員'],
    restrictedLabel: '藤龍祭限定',
    previewImage: '/themes/touryu-ryuryu.png',
  },
  {
    id: 'gakuyu',
    name: '学友会執行部',
    colors: { primary: '#1a1a1a', secondary: '#3a3a3a', accent: '#a8262d', soft: '#f1f1f0' },
    themeColor: '#111111',
    requiredOrganizationIds: ['org-001'],
    requiredOrganizationNames: ['学友会執行部', '学友会'],
    restrictedLabel: '学友会限定',
    previewImage: '/themes/gakuyu-oni.png',
  },
  {
    // 夜のネオン街のサイバーパンク (初めての暗いテーマ)。配色/背景は themes.css、部品の見た目は styles/kw-themes.css、
    // 書体 (Oxanium + M PLUS 1) は public/fonts/neon-fonts.css (テーマ適用時だけ <link> で読み込む。index.html の起動スクリプトも同じ URL)
    id: 'neon',
    name: 'チカチカネオン',
    colors: { primary: '#2de2ff', secondary: '#ff3d9a', accent: '#f5e663', soft: '#dff8ff' },
    themeColor: '#060914',
    requiredOrganizationIds: [YURUTTO_IT_ORG_ID],
    requiredOrganizationNames: ['ゆるっとIT部', 'ゆるっとIT部(サークル)', 'ゆるっとIT'],
    restrictedLabel: 'ゆるっとIT部限定',
    previewImage: '/themes/neon-preview.png',
    stylesheets: ['/fonts/neon-fonts.css'],
  },
];

export const DEFAULT_THEME: ThemeId = 'default';

/** 団体名の比較用正規化 (前後/内部の空白を除去、全角英数を半角に、小文字化) */
export function normalizeOrganizationName(name: string): string {
  return String(name ?? '')
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[\s\u3000]+/g, '')
    .toLowerCase();
}

/**
 * そのテーマを選択できるか。団体専用テーマは次のいずれかで選択可:
 *  - アプリ内で所属している団体ID (organization_members) が requiredOrganizationIds に含まれる
 *  - プロフィール設定「団体を追加」で登録した団体名 (externalOrganizations) が requiredOrganizationNames に一致
 */
export function isThemeAvailable(
  theme: ThemeDefinition,
  memberOrganizationIds: string[],
  externalOrganizationNames: string[] = [],
): boolean {
  const restricted = (theme.requiredOrganizationIds?.length ?? 0) > 0 || (theme.requiredOrganizationNames?.length ?? 0) > 0;
  if (!restricted) return true;
  if (theme.requiredOrganizationIds?.some(id => memberOrganizationIds.includes(id))) return true;
  if (theme.requiredOrganizationNames && theme.requiredOrganizationNames.length > 0) {
    const wanted = new Set(theme.requiredOrganizationNames.map(normalizeOrganizationName));
    if (externalOrganizationNames.some(n => wanted.has(normalizeOrganizationName(n)))) return true;
  }
  return false;
}

/**
 * 設定画面に並べるテーマ一覧。
 *  - 団体専用テーマは所属団体ID + プロフィールの外部団体名で絞り込む
 *  - hidden (公開保留) のテーマは出さない。ただし今まさに適用中のテーマだけは、
 *    どれが選ばれているか分からなくなるのを避けるために残す
 */
export function getAvailableThemes(
  memberOrganizationIds: string[],
  externalOrganizationNames: string[] = [],
  currentThemeId?: ThemeId,
): ThemeDefinition[] {
  return THEMES.filter(t =>
    (!t.hidden || t.id === currentThemeId)
    && isThemeAvailable(t, memberOrganizationIds, externalOrganizationNames));
}

/** localStorage のキー (index.html の先頭スクリプトと必ず一致させること) */
export const THEME_STORAGE_KEY = 'kendai-theme';

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && THEMES.some(t => t.id === value);
}

export function getThemeDefinition(id: ThemeId): ThemeDefinition {
  return THEMES.find(t => t.id === id) ?? THEMES[0];
}

/**
 * 端末に最後に適用されたテーマ (未保存なら default)。
 * 起動直後のちらつき防止用で、団体ごとのテーマは App がログイン後に適用する。
 */
export function getStoredTheme(): ThemeId {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeId(raw) ? raw : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

/** テーマキャッシュのキー接頭辞 (`kendai-theme:user:<userId>:org:<organizationId>`) */
const USER_THEME_KEY_PREFIX = 'kendai-theme:user:';

/** ユーザー×団体ごとのキャッシュキー */
function userThemeKey(userId: string, organizationId: string): string {
  return `${USER_THEME_KEY_PREFIX}${userId}:org:${organizationId}`;
}

/**
 * 旧バージョン (アカウント単位) のキャッシュキー。
 * 団体ごとの設定がまだ無い団体では、この値を初期値として引き継ぐ (サーバー側も同じ移行ルール)。
 * 書き込みはもう行わない (読み取り専用)。
 */
function legacyUserThemeKey(userId: string): string {
  return USER_THEME_KEY_PREFIX + userId;
}

/**
 * 現在テーマを保存する対象 (ログイン中のユーザーID / 開いている団体ID)。
 * applyTheme はこの組み合わせのキャッシュにも書き込む。
 * ログアウト時は (null, null)、団体選択画面など団体を開いていない間は organizationId を null にする。
 */
let boundUserId: string | null = null;
let boundOrganizationId: string | null = null;

/** テーマの保存先 (ログインユーザー × 開いている団体) を関連付ける */
export function bindThemeScope(userId: string | null, organizationId: string | null) {
  boundUserId = userId;
  boundOrganizationId = userId ? organizationId : null;
}

/**
 * ユーザー×団体ごとに端末へキャッシュされたテーマ (未保存なら null)。
 * その団体の設定がまだ無ければ、旧アカウント単位のキャッシュを引き継ぐ。
 */
export function getCachedUserTheme(userId: string, organizationId: string): ThemeId | null {
  try {
    const raw = localStorage.getItem(userThemeKey(userId, organizationId));
    if (isThemeId(raw)) return raw;
    const legacy = localStorage.getItem(legacyUserThemeKey(userId));
    return isThemeId(legacy) ? legacy : null;
  } catch {
    return null;
  }
}

function storeTheme(id: ThemeId) {
  try {
    if (id === DEFAULT_THEME) localStorage.removeItem(THEME_STORAGE_KEY);
    else localStorage.setItem(THEME_STORAGE_KEY, id);
    // 団体を開いている間だけ、その団体のキャッシュを更新する。
    // 「標準」も明示的に保存する (旧アカウント単位の設定へ意図せず戻らないようにするため)
    if (boundUserId && boundOrganizationId) {
      localStorage.setItem(userThemeKey(boundUserId, boundOrganizationId), id);
    }
  } catch {}
}

/**
 * ユーザーがテーマを選んだ回数。
 * 団体を開いた直後のサーバー取得 (約1秒) が遅れて返ってきたときに、その間にユーザーが
 * 選び直したテーマを上書きしないよう、取得開始時の値と比較するために使う。
 */
let themeChoiceSeq = 0;

/** ユーザーが自分でテーマを選んだことを記録する (設定画面から呼ぶ) */
export function markThemeChosen(): void {
  themeChoiceSeq += 1;
}

/** 現在の選択シーケンス番号 (サーバー応答を適用してよいかの判定用) */
export function getThemeChoiceSeq(): number {
  return themeChoiceSeq;
}

/** 適用中テーマの変更を購読する (設定画面のチェック表示を実際の画面と同期させるため) */
type ThemeListener = (id: ThemeId) => void;
const themeListeners = new Set<ThemeListener>();

/** テーマ変更の購読を開始する。戻り値を呼ぶと解除 */
export function subscribeTheme(listener: ThemeListener): () => void {
  themeListeners.add(listener);
  return () => { themeListeners.delete(listener); };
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

/**
 * テーマ専用の追加スタイルシートを <head> に一度だけ挿入する (index.html の先頭スクリプトが
 * 既に同じ href を挿入済みなら何もしない)。
 */
function ensureThemeStylesheets(theme: ThemeDefinition) {
  if (!theme.stylesheets || typeof document === 'undefined') return;
  for (const href of theme.stylesheets) {
    if (document.querySelector(`link[rel="stylesheet"][href="${href}"]`)) continue;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    document.head.appendChild(link);
  }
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

  // テーマ専用の追加スタイルシート (フォント等) は、切り替えエフェクトの前に読み込みを始める
  ensureThemeStylesheets(theme);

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

  for (const listener of themeListeners) {
    try { listener(theme.id); } catch {}
  }
}

const API_BASE = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;

/**
 * サーバーに保存された「この団体でのテーマ」を取得する。
 * 未ログイン・通信失敗・サーバー未対応 (404) の場合は null を返す。
 */
export async function fetchUserTheme(organizationId: string): Promise<ThemeId | null> {
  try {
    const res = await authedFetch(`${API_BASE}/user-theme?organizationId=${encodeURIComponent(organizationId)}`);
    if (!res.ok) return null;
    const json = await res.json();
    return isThemeId(json?.theme) ? json.theme : DEFAULT_THEME;
  } catch {
    return null;
  }
}

export interface SaveThemeResult {
  ok: boolean;
  /** サーバーが拒否した場合の理由 (通信自体に失敗した場合は undefined) */
  error?: string;
}

/** サーバーに「この団体でのテーマ」を保存する。 */
export async function saveUserTheme(id: ThemeId, organizationId: string): Promise<SaveThemeResult> {
  try {
    const res = await authedFetch(`${API_BASE}/user-theme`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: id, organizationId }),
    });
    if (res.ok) return { ok: true };
    // 所属していない団体・選択できないテーマなど、サーバーが理由を返した場合はそれを伝える
    let error: string | undefined;
    try {
      const json = await res.json();
      if (typeof json?.error === 'string' && json.error) error = json.error;
    } catch {}
    return { ok: false, error };
  } catch {
    return { ok: false };
  }
}
