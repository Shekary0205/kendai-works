/**
 * アンケート一覧（UX §1.2 一覧 / §1.3 カード / §1.5 状態）
 *
 * 方針:
 *  - フィルタチップ（未回答 / 受付中 / 下書き / 終了 / すべて）と並び順は UX §1.2 のとおり。
 *    最後の選択は localStorage['kw-survey-filter:<orgId>'] に記憶する。
 *  - カード本体はタップ不可（UX §1.3「押せる場所を明示する」＝誤爆防止）。操作は主ボタン・副ボタン・⋯ シート。
 *  - API 呼び出し・確認ダイアログ・共有/設定/閲覧者シートは SurveyApp が持つ。ここは表示と onAction の発火だけ。
 *  - <button className="bg-…"> はテーマが筐体を描き直すため使わず、ui.tsx の Button / IconButton を使う。
 *  - 収録済み Tailwind クラスのみ（太字・未収録の余白・`.5` 系余白などは inline style）。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, BarChart3, Bell, Check, CircleDot, ClipboardList, Clock, Columns, Copy, Edit3,
  ExternalLink, EyeOff, FileSpreadsheet, Lock, MoreHorizontal, Pencil, RefreshCw,
  Settings as SettingsIcon, Share2, SquareStack, Trash2, Unlock, UserPlus,
} from 'lucide-react';
import type { Survey } from './schema';
import {
  Badge, Banner, BottomSheet, Button, Card, Chip, EmptyState, IconButton, Spinner,
  cx, deadlineLabel, formatDateTimeJa,
} from './ui';

// ============================================================
// 型
// ============================================================

/** 一覧 API が付与する派生値（schema は返らず question_count が付く。API 仕様 §2） */
interface ListSurvey extends Survey {
  question_count?: number;
}

export type SurveyListAction =
  | 'respond'        // アプリ内で回答 / 回答を編集
  | 'results'        // 集計を見る
  | 'edit'           // ビルダー
  | 'openForm'       // Google フォームを外部で開く
  | 'markResponded'  // Google フォームの自己申告（UX §1.4）
  | 'share'          // 共有シート
  | 'copyLink'       // 回答リンクをコピー
  | 'settings'       // 設定シート
  | 'viewers'        // 結果の閲覧者
  | 'remind'         // 未回答者にリマインド
  | 'close'          // 締め切る
  | 'reopen'         // 受付を再開
  | 'duplicate'      // 複製
  | 'delete'         // 削除
  | 'sync'           // Google 今すぐ同期
  | 'openSheet'      // スプレッドシートを開く
  | 'googleMapping'; // 列と設問の設定

export type SurveyFilterKey = 'unanswered' | 'open' | 'draft' | 'closed' | 'all';

/**
 * 一覧の特定カードに注目させる指示（UX §2.11 公開直後 / §3.10 通知からの直行）。
 * `nonce` が変わるたびに 1 回だけ適用する（同じカードを続けて指定できるようにするため）。
 */
export interface SurveyListFocus {
  surveyId: string;
  /** 併せて切り替えるフィルタ（公開直後は 'open'） */
  filter?: SurveyFilterKey;
  /** ハイライトの継続時間（既定 1500ms） */
  durationMs?: number;
  nonce: number;
}

export interface SurveyListProps {
  surveys: Survey[];
  /** 一覧 API の未回答件数（初期フィルタの判定に使う） */
  unansweredCount: number;
  organizationId: string;
  /** 「回答 {n}/{対象数}」の分母（送信先＝全員のとき） */
  memberCount: number;
  /** キャッシュが無い初回取得中 */
  loading: boolean;
  /** 作成導線を出す */
  canCreate: boolean;
  /** 操作中のアンケート（ボタンを loading にする） */
  busyId?: string | null;
  /** Google フォーム「回答済みにする」バナーを出す ID（UX §1.4） */
  askRespondedIds?: string[];
  onDismissAsk?: (surveyId: string) => void;
  /** 公開直後・通知からの直行で該当カードへスクロール＋ハイライトする */
  focus?: SurveyListFocus | null;
  onAction: (action: SurveyListAction, survey: Survey) => void;
  /** 空状態の「アンケートを作成」 */
  onCreate: () => void;
}

// ============================================================
// 判定ヘルパー（フックより前に置く＝ TDZ 対策）
// ============================================================

const FILTER_LABEL: Record<SurveyFilterKey, string> = {
  unanswered: '未回答',
  open: '受付中',
  draft: '下書き',
  closed: '終了',
  all: 'すべて',
};

const FILTER_ORDER: SurveyFilterKey[] = ['unanswered', 'open', 'draft', 'closed', 'all'];

function isDraft(s: Survey): boolean {
  return s.status === 'draft';
}

/** 下書きは「受付終了」ではない（isEffectivelyClosed は draft も true を返す） */
function isClosed(s: Survey): boolean {
  if (isDraft(s)) return false;
  return !!s.is_effectively_closed || s.status === 'closed';
}

function isGoogle(s: Survey): boolean {
  return s.source_type === 'google_form';
}

/** アプリ内から回答できる（対象者に配られている前提。一覧に出る時点で対象） */
function canRespondInApp(s: Survey): boolean {
  // 接続団体から共有されたアンケートは閲覧のみ（サーバーは回答を 403 で弾く）
  if (s.is_foreign) return false;
  if (isDraft(s) || isClosed(s) || isGoogle(s)) return false;
  return s.settings ? s.settings.allow_app_response !== false : true;
}

function canEditResponse(s: Survey): boolean {
  if (!canRespondInApp(s) || !s.has_responded) return false;
  return s.settings ? s.settings.allow_edit_after_submit !== false : true;
}

function isUnanswered(s: Survey): boolean {
  if (isDraft(s) || isClosed(s)) return false;
  if (s.has_responded) return false;
  // 他団体のアンケートは回答できないので「未回答」にもしない（一覧 API の件数と食い違わせない）
  if (s.is_foreign) return false;
  return canRespondInApp(s) || isGoogle(s);
}

function matchesFilter(s: Survey, filter: SurveyFilterKey): boolean {
  switch (filter) {
    case 'unanswered': return isUnanswered(s);
    case 'open': return !isDraft(s) && !isClosed(s);
    case 'draft': return isDraft(s);
    case 'closed': return isClosed(s);
    default: return true;
  }
}

/** 並び順（UX §1.2）: 未回答 → 下書き → 受付中 → 終了 */
function groupRank(s: Survey): number {
  if (isUnanswered(s)) return 0;
  if (isDraft(s)) return 1;
  if (!isClosed(s)) return 2;
  return 3;
}

function deadlineTime(s: Survey): number {
  const d = s.settings ? s.settings.deadline : null;
  if (!d) return Number.MAX_SAFE_INTEGER;
  const t = new Date(d).getTime();
  return Number.isNaN(t) ? Number.MAX_SAFE_INTEGER : t;
}

function updatedTime(s: Survey): number {
  const t = new Date(s.updated_at || s.created_at || 0).getTime();
  return Number.isNaN(t) ? 0 : t;
}

function sortSurveys(list: Survey[]): Survey[] {
  return list.slice().sort((a, b) => {
    const ra = groupRank(a);
    const rb = groupRank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 1 || ra === 3) return updatedTime(b) - updatedTime(a);
    const da = deadlineTime(a);
    const db = deadlineTime(b);
    if (da !== db) return da - db;
    return updatedTime(b) - updatedTime(a);
  });
}

function filterStorageKey(organizationId: string): string {
  return `kw-survey-filter:${organizationId}`;
}

function readStoredFilter(organizationId: string): SurveyFilterKey | null {
  try {
    const v = window.localStorage.getItem(filterStorageKey(organizationId));
    if (v && FILTER_ORDER.indexOf(v as SurveyFilterKey) >= 0) return v as SurveyFilterKey;
  } catch { /* 参照できなくても既定で動く */ }
  return null;
}

function writeStoredFilter(organizationId: string, filter: SurveyFilterKey): void {
  try { window.localStorage.setItem(filterStorageKey(organizationId), filter); } catch { /* noop */ }
}

/** 最終同期の時刻（UX §1.3 は HH:mm 表記） */
function hhmm(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 回答数の分母（送信先＝全員なら団体人数、指定メンバーならその人数） */
function targetCount(s: Survey, memberCount: number): number | null {
  if (!s.settings) return null;
  if (s.settings.target_type === 'members') {
    const ids = s.settings.target_members || [];
    return ids.length > 0 ? ids.length : null;
  }
  return memberCount > 0 ? memberCount : null;
}

// ============================================================
// バッジ（UX §0.4。一覧は最大 3 個）
// ============================================================

function cardBadges(s: Survey): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const draft = isDraft(s);
  const closed = isClosed(s);
  if (draft) {
    out.push(<Badge key="draft" tone="gray" icon={<Pencil className="w-3 h-3" />}>下書き</Badge>);
  }
  if (!draft && !closed && isUnanswered(s)) {
    out.push(<Badge key="unanswered" tone="red" icon={<AlertCircle className="w-3 h-3" />}>未回答</Badge>);
  }
  if (!draft && !closed) {
    const dl = deadlineLabel(s.settings ? s.settings.deadline : null);
    if (dl && dl.urgent) {
      out.push(<Badge key="deadline" tone="amber" icon={<Clock className="w-3 h-3" />}>{dl.text}</Badge>);
    }
    out.push(<Badge key="open" tone="green" icon={<CircleDot className="w-3 h-3" />}>受付中</Badge>);
  }
  if (closed) {
    out.push(<Badge key="closed" tone="gray" icon={<Lock className="w-3 h-3" />}>受付終了</Badge>);
  }
  if (isGoogle(s)) {
    out.push(<Badge key="google" tone="purple" icon={<FileSpreadsheet className="w-3 h-3" />}>Google フォーム</Badge>);
  }
  if (s.is_foreign) {
    const org = s.organization_name || '他団体';
    out.push(
      <Badge key="foreign" tone="purple" icon={<Share2 className="w-3 h-3" />}>
        {`${org.length > 8 ? `${org.slice(0, 8)}…` : org}から共有`}
      </Badge>,
    );
  }
  if (s.has_responded) {
    out.push(<Badge key="responded" tone="blue" icon={<Check className="w-3 h-3" />}>回答済み</Badge>);
  }
  if (s.settings && s.settings.anonymous_results) {
    out.push(<Badge key="anon" tone="gray" icon={<EyeOff className="w-3 h-3" />}>匿名</Badge>);
  }
  return out.slice(0, 3);
}

// ============================================================
// メタ行
// ============================================================

function metaParts(s: Survey, memberCount: number): { text: string; danger?: boolean }[] {
  const out: { text: string; danger?: boolean }[] = [];
  if (isDraft(s)) {
    const count = (s as ListSurvey).question_count;
    out.push({ text: `設問 ${typeof count === 'number' ? count : 0}` });
    out.push({ text: `${formatDateTimeJa(s.updated_at)} 編集` });
    return out;
  }
  if (s.created_by_name) out.push({ text: s.created_by_name });
  if (isGoogle(s)) {
    const link = s.google_form;
    if (link && link.last_sync_error) out.push({ text: '同期エラー', danger: true });
    else if (link && link.last_synced_at) out.push({ text: `最終同期 ${hhmm(link.last_synced_at)}` });
    else out.push({ text: '未同期' });
    out.push({ text: `回答 ${s.response_count || 0}` });
    return out;
  }
  const deadline = s.settings ? s.settings.deadline : null;
  if (deadline) out.push({ text: `締切 ${formatDateTimeJa(deadline)}` });
  const targets = targetCount(s, memberCount);
  const mixesPublic = !!(s.settings && s.settings.allow_public_response);
  if (targets && !mixesPublic) out.push({ text: `回答 ${s.response_count || 0}/${targets}` });
  else out.push({ text: `回答 ${s.response_count || 0}` });
  return out;
}

// ============================================================
// ⋯ シートの行
// ============================================================

function MenuRow({ icon, label, onClick, tone }: { icon: React.ReactNode; label: string; onClick: () => void; tone?: 'red' }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cx('w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 transition-colors', tone === 'red' ? 'text-red-600' : 'text-gray-900')}
      style={{ minHeight: 44 }}
    >
      <span className={tone === 'red' ? 'text-red-600 flex-shrink-0' : 'text-gray-500 flex-shrink-0'}>{icon}</span>
      <span className="text-sm">{label}</span>
    </button>
  );
}

// ============================================================
// カード
// ============================================================

interface CardProps {
  survey: Survey;
  memberCount: number;
  busy: boolean;
  ask: boolean;
  /** 公開直後・通知からの直行で一時的に強調する */
  highlight?: boolean;
  innerRef?: (el: HTMLDivElement | null) => void;
  onAction: (action: SurveyListAction, survey: Survey) => void;
  onOpenMenu: (survey: Survey) => void;
  onDismissAsk?: (surveyId: string) => void;
}

function SurveyCardRow({ survey, memberCount, busy, ask, highlight, innerRef, onAction, onOpenMenu, onDismissAsk }: CardProps) {
  const s = survey;
  const draft = isDraft(s);
  const closed = isClosed(s);
  const google = isGoogle(s);
  const canSeeResults = !!s.can_view_results;
  const respondable = canRespondInApp(s);
  const editable = canEditResponse(s);

  const actions: React.ReactNode[] = [];
  if (draft) {
    if (s.can_edit) {
      actions.push(
        <Button key="edit" variant="secondary" className="flex-1" loading={busy} icon={<Pencil className="w-4 h-4" />} onClick={() => onAction('edit', s)}>
          編集を続ける
        </Button>,
      );
    }
  } else if (google && !closed) {
    actions.push(
      <Button key="open" variant="primary" className="flex-1" icon={<ExternalLink className="w-4 h-4" />} onClick={() => onAction('openForm', s)}>
        フォームを開く
      </Button>,
    );
    if (canSeeResults) {
      actions.push(
        <Button key="results" variant="subtle" icon={<BarChart3 className="w-4 h-4" />} onClick={() => onAction('results', s)}>
          集計
        </Button>,
      );
    }
  } else if (!closed && respondable && !s.has_responded) {
    actions.push(
      <Button key="respond" variant="primary" className="flex-1" icon={<Edit3 className="w-4 h-4" />} onClick={() => onAction('respond', s)}>
        回答する
      </Button>,
    );
    if (canSeeResults) {
      actions.push(
        <IconButton key="results" label="結果を見る" onClick={() => onAction('results', s)}>
          <BarChart3 className="w-5 h-5" />
        </IconButton>,
      );
    }
  } else if (!closed && editable) {
    actions.push(
      <Button key="respond" variant="secondary" className="flex-1" icon={<Edit3 className="w-4 h-4" />} onClick={() => onAction('respond', s)}>
        回答を編集
      </Button>,
    );
    if (canSeeResults) {
      actions.push(
        <IconButton key="results" label="結果を見る" onClick={() => onAction('results', s)}>
          <BarChart3 className="w-5 h-5" />
        </IconButton>,
      );
    }
  } else if (canSeeResults) {
    actions.push(
      <Button key="results" variant="subtle" className="flex-1" icon={<BarChart3 className="w-4 h-4" />} onClick={() => onAction('results', s)}>
        結果を見る
      </Button>,
    );
    if (!closed && s.can_edit && !google) {
      actions.push(
        <Button key="edit" variant="secondary" loading={busy} icon={<Pencil className="w-4 h-4" />} onClick={() => onAction('edit', s)}>
          編集
        </Button>,
      );
    }
  } else if (closed) {
    actions.push(<span key="closed" className="flex-1 text-xs text-gray-500">受付は終了しました</span>);
  }

  const badges = cardBadges(s);
  const meta = metaParts(s, memberCount);

  // バッジが 2 個以上あるとタイトルが 104px まで潰れるので、そのときは行を分ける（UX §1.3）
  const stackBadges = badges.length >= 2;

  return (
    <div
      ref={innerRef}
      className={cx('border border-gray-200 rounded-xl p-4 hover:bg-gray-50 transition-colors', highlight && 'ring-2 ring-blue-500')}
    >
      <div className={cx(stackBadges ? 'flex flex-col gap-1' : 'flex items-start justify-between gap-2')}>
        <h3
          className={cx('truncate', s.title.trim() ? 'text-gray-900' : 'text-gray-400')}
          style={{ fontWeight: 600, flex: '1 1 auto', minWidth: stackBadges ? 0 : 160 }}
        >
          {s.title.trim() || '無題のアンケート'}
        </h3>
        {badges.length > 0 && (
          <div
            className={cx('flex flex-wrap gap-1', stackBadges ? undefined : 'justify-end')}
            style={{ flex: '0 1 auto', maxWidth: stackBadges ? '100%' : '50%' }}
          >
            {badges}
          </div>
        )}
      </div>

      {s.description && s.description.trim() && (
        <p className="text-gray-500 text-sm line-clamp-2 mt-1">{s.description}</p>
      )}

      <div className="text-xs text-gray-500 mt-2 flex flex-wrap gap-3">
        {meta.map((m, i) => (
          <span key={`${m.text}-${i}`} className={m.danger ? 'text-red-600' : undefined}>{m.text}</span>
        ))}
      </div>

      <div className="flex items-center gap-2" style={{ marginTop: 12 }}>
        {actions}
        <IconButton label="操作" onClick={() => onOpenMenu(s)}>
          <MoreHorizontal className="w-5 h-5" />
        </IconButton>
      </div>

      {ask && (
        <div className="mt-2">
          <Banner
            tone="info"
            action={
              <Button size="sm" variant="subtle" onClick={() => onAction('markResponded', s)}>回答済みにする</Button>
            }
          >
            Google フォームで回答しましたか？
          </Banner>
          <div className="flex justify-end mt-1">
            <Button size="sm" variant="ghost" onClick={() => onDismissAsk && onDismissAsk(s.id)}>閉じる</Button>
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// 本体
// ============================================================

export function SurveyList({
  surveys,
  unansweredCount,
  organizationId,
  memberCount,
  loading,
  canCreate,
  busyId,
  askRespondedIds,
  onDismissAsk,
  focus,
  onAction,
  onCreate,
}: SurveyListProps) {
  const [filter, setFilter] = useState<SurveyFilterKey>(() => readStoredFilter(organizationId) || (unansweredCount > 0 ? 'unanswered' : 'open'));
  const [menuTarget, setMenuTarget] = useState<Survey | null>(null);
  const [initialized, setInitialized] = useState(() => readStoredFilter(organizationId) !== null);
  /** 同じコミット内での効果の順序に依存しないよう、初期フィルタ決定済みかは ref でも持つ */
  const initializedRef = useRef(initialized);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  // ---- 公開直後・通知からの直行（UX §2.11 / §3.10）
  const focusNonce = focus ? focus.nonce : 0;
  const focusRef = useRef(focus);
  focusRef.current = focus;
  const stateRef = useRef({ surveys, filter });
  stateRef.current = { surveys, filter };
  useEffect(() => {
    const f = focusRef.current;
    if (!f || !focusNonce) return;
    // 指定されたフィルタ（公開直後は「受付中」）。無指定でも、今のフィルタで隠れるなら「すべて」に切り替える
    const current = stateRef.current;
    const targetSurvey = current.surveys.find((s) => s.id === f.surveyId);
    const nextFilter = f.filter
      || (targetSurvey && !matchesFilter(targetSurvey, current.filter) ? 'all' : null);
    if (nextFilter) {
      setFilter(nextFilter);
      initializedRef.current = true;
      setInitialized(true);
    }
    setHighlightId(f.surveyId);
    const scrollTimer = window.setTimeout(() => {
      const el = cardRefs.current[f.surveyId];
      if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 80);
    const clearTimerId = window.setTimeout(() => setHighlightId(null), f.durationMs || 1500);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(clearTimerId);
    };
  }, [focusNonce]);

  // 記憶が無い場合は、最初に一覧が届いた時点で「未回答があれば未回答、無ければ受付中」に合わせる
  useEffect(() => {
    if (initializedRef.current || initialized || loading) return;
    initializedRef.current = true;
    setInitialized(true);
    setFilter(unansweredCount > 0 ? 'unanswered' : 'open');
  }, [initialized, loading, unansweredCount]);

  const changeFilter = useCallback((next: SurveyFilterKey) => {
    setFilter(next);
    initializedRef.current = true;
    setInitialized(true);
    writeStoredFilter(organizationId, next);
  }, [organizationId]);

  const counts = useMemo(() => {
    const map: Record<SurveyFilterKey, number> = { unanswered: 0, open: 0, draft: 0, closed: 0, all: surveys.length };
    for (const s of surveys) {
      if (isUnanswered(s)) map.unanswered += 1;
      if (!isDraft(s) && !isClosed(s)) map.open += 1;
      if (isDraft(s)) map.draft += 1;
      if (isClosed(s)) map.closed += 1;
    }
    return map;
  }, [surveys]);

  const visible = useMemo(() => sortSurveys(surveys.filter((s) => matchesFilter(s, filter))), [surveys, filter]);

  const chips = useMemo(
    () => FILTER_ORDER.filter((k) => (k === 'draft' ? counts.draft > 0 : true)),
    [counts.draft],
  );

  const askIds = askRespondedIds || [];

  const handleMenu = useCallback((action: SurveyListAction, survey: Survey) => {
    setMenuTarget(null);
    onAction(action, survey);
  }, [onAction]);

  // ---- 空状態（UX §1.5）
  const empty = (() => {
    if (filter === 'unanswered') {
      return <EmptyState icon={<ClipboardList className="w-16 h-16" />} title="未回答のアンケートはありません" text="回答をありがとうございます" />;
    }
    if (filter === 'draft') {
      return <EmptyState icon={<ClipboardList className="w-16 h-16" />} title="下書きはありません" />;
    }
    if (filter === 'closed') {
      return <EmptyState icon={<ClipboardList className="w-16 h-16" />} title="終了したアンケートはありません" />;
    }
    if (filter === 'open') {
      return (
        <EmptyState
          icon={<ClipboardList className="w-16 h-16" />}
          title="受付中のアンケートはありません"
          action={canCreate ? <Button variant="primary" onClick={onCreate}>アンケートを作成</Button> : undefined}
        />
      );
    }
    return (
      <EmptyState
        icon={<ClipboardList className="w-16 h-16" />}
        title="アンケートはまだありません"
        text="「＋ 作成」でアプリ内アンケートを作るか、既存の Google フォームを登録して集計できます"
        action={canCreate ? <Button variant="primary" onClick={onCreate}>最初のアンケートを作成</Button> : undefined}
      />
    );
  })();

  const target = menuTarget;
  const menuGoogle = target ? isGoogle(target) : false;
  const menuDraft = target ? isDraft(target) : false;
  const menuClosed = target ? isClosed(target) : false;
  const menuLink = target ? target.google_form : null;

  return (
    <div className="space-y-4">
      {/* フィルタチップ */}
      <div className="flex gap-2 overflow-x-auto" style={{ paddingBottom: 4 }}>
        {chips.map((k) => (
          <Chip key={k} selected={filter === k} onClick={() => changeFilter(k)} className="flex-shrink-0">
            {`${FILTER_LABEL[k]} ${counts[k]}`}
          </Chip>
        ))}
      </div>

      {/* 一覧 */}
      {loading && surveys.length === 0 ? (
        <Spinner />
      ) : visible.length === 0 ? (
        <Card>{empty}</Card>
      ) : (
        <Card>
          <div className="space-y-3">
            {visible.map((s) => (
              <SurveyCardRow
                key={s.id}
                survey={s}
                memberCount={memberCount}
                busy={busyId === s.id}
                ask={askIds.indexOf(s.id) >= 0}
                highlight={highlightId === s.id}
                innerRef={(el) => { cardRefs.current[s.id] = el; }}
                onAction={onAction}
                onOpenMenu={setMenuTarget}
                onDismissAsk={onDismissAsk}
              />
            ))}
          </div>
        </Card>
      )}

      {/* ⋯ シート（UX §1.3） */}
      <BottomSheet open={!!target} onClose={() => setMenuTarget(null)} title={target ? (target.title.trim() || '無題のアンケート') : ''}>
        {target && (
          <div className="space-y-1">
            {!menuDraft && !menuClosed && canRespondInApp(target) && !target.has_responded && (
              <MenuRow icon={<Edit3 className="w-5 h-5" />} label="回答する" onClick={() => handleMenu('respond', target)} />
            )}
            {!menuClosed && canEditResponse(target) && (
              <MenuRow icon={<Edit3 className="w-5 h-5" />} label="回答を編集" onClick={() => handleMenu('respond', target)} />
            )}
            {target.can_view_results && (
              <MenuRow icon={<BarChart3 className="w-5 h-5" />} label="結果を見る" onClick={() => handleMenu('results', target)} />
            )}
            {menuGoogle && menuLink && menuLink.form_url && (
              <MenuRow icon={<ExternalLink className="w-5 h-5" />} label="フォームを開く" onClick={() => handleMenu('openForm', target)} />
            )}
            {menuGoogle && !target.has_responded && (
              <MenuRow icon={<Check className="w-5 h-5" />} label="回答済みにする" onClick={() => handleMenu('markResponded', target)} />
            )}
            {menuGoogle && menuLink && menuLink.spreadsheet_url && (
              <MenuRow icon={<FileSpreadsheet className="w-5 h-5" />} label="スプレッドシートを開く" onClick={() => handleMenu('openSheet', target)} />
            )}
            {menuGoogle && target.can_view_results && (
              <MenuRow icon={<RefreshCw className="w-5 h-5" />} label="今すぐ同期" onClick={() => handleMenu('sync', target)} />
            )}
            {target.can_edit && !menuGoogle && (
              <MenuRow icon={<Pencil className="w-5 h-5" />} label="編集" onClick={() => handleMenu('edit', target)} />
            )}
            {target.can_edit && menuGoogle && (
              <MenuRow icon={<Columns className="w-5 h-5" />} label="列と設問の設定" onClick={() => handleMenu('googleMapping', target)} />
            )}
            {target.can_edit && (
              <MenuRow icon={<SettingsIcon className="w-5 h-5" />} label="設定" onClick={() => handleMenu('settings', target)} />
            )}
            {/* 下書きの公開ページは 404 になるため、コピー導線は出さない（共有シートに誘導する） */}
            {!menuDraft && (
              <MenuRow icon={<Copy className="w-5 h-5" />} label="回答リンクをコピー" onClick={() => handleMenu('copyLink', target)} />
            )}
            <MenuRow icon={<Share2 className="w-5 h-5" />} label="共有" onClick={() => handleMenu('share', target)} />
            {target.can_edit && !menuDraft && !menuClosed && (
              <MenuRow icon={<Bell className="w-5 h-5" />} label="未回答者にリマインド" onClick={() => handleMenu('remind', target)} />
            )}
            {target.can_edit && !menuDraft && !menuClosed && (
              <MenuRow icon={<Lock className="w-5 h-5" />} label="締め切る" onClick={() => handleMenu('close', target)} />
            )}
            {target.can_edit && !menuDraft && menuClosed && (
              <MenuRow icon={<Unlock className="w-5 h-5" />} label="受付を再開" onClick={() => handleMenu('reopen', target)} />
            )}
            {target.can_edit && (
              <MenuRow icon={<UserPlus className="w-5 h-5" />} label="結果の閲覧者" onClick={() => handleMenu('viewers', target)} />
            )}
            {target.can_edit && (
              <MenuRow icon={<SquareStack className="w-5 h-5" />} label="複製" onClick={() => handleMenu('duplicate', target)} />
            )}
            {target.can_edit && (
              <MenuRow icon={<Trash2 className="w-5 h-5" />} label="削除" tone="red" onClick={() => handleMenu('delete', target)} />
            )}
          </div>
        )}
      </BottomSheet>
    </div>
  );
}
