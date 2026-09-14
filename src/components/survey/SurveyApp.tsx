/**
 * アンケート機能のルート（UX §0.2 ビュー構成 / §1 一覧）
 *
 * 方針:
 *  - ビューは 'list' | 'builder' | 'respond' | 'results' | 'google'。ハードウェア戻るは
 *    ビューごとに独立した `useBackButtonClose` で登録する（1 本にまとめない / 確認ダイアログを出さない）。
 *    'google' は GoogleFormRegister 自身が `useBackButtonClose` を持つため、ここでは二重登録しない。
 *  - 一覧はキャッシュ即描画（getCached → listSurveys → writeCache）。楽観更新は updateCachedData。
 *  - 'appRefresh'（Dashboard ヘッダーの更新ボタン / 引き下げ更新）で再取得する。このオーバーレイが
 *    Dashboard のヘッダーを覆うため、一覧ヘッダーにも更新ボタンを必ず置く（UX §1.2）。
 *  - window.scrollTo は使わない（スクローラは Dashboard のオーバーレイ）。位置復元は useScrollMemory。
 *  - 通知は toast()、確認は ConfirmDialog。alert/confirm/prompt は使わない。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft, ChevronDown, ClipboardList, FileSpreadsheet, LayoutGrid, Plus, RefreshCw,
} from 'lucide-react';
import { useBackButtonClose } from '../../hooks/useBackButtonClose';
import { useScrollMemory } from '../../hooks/useScrollMemory';
import { getCached, updateCachedData, writeCache } from '../../utils/dataCache';
import { ConfirmDialog } from '../ConfirmDialog';
import {
  ApiError, buildPublicUrl, closeSurvey, createSurvey, deleteSurvey, duplicateSurvey, getShareLink,
  getSurvey, listNonRespondents, listSurveys, remindNonRespondents, reopenSurvey, surveyListUrl,
  syncGoogleForm, updateSurvey, updateViewers, publishSurvey,
} from './api';
import type { ListResult } from './api';
import { GoogleFormRegister } from './GoogleFormRegister';
import { defaultSettings, emptySchema } from './schema';
import type { Survey, SurveySettings } from './schema';
import { SettingsSheet } from './builder/SettingsSheet';
import { ShareSheet } from './builder/ShareSheet';
import { ViewersDialog } from './builder/ViewersDialog';
import { SurveyBuilder } from './SurveyBuilder';
import { SurveyList } from './SurveyList';
import type { SurveyListAction, SurveyListFocus } from './SurveyList';
import { SurveyRespond } from './SurveyRespond';
import { SurveyResults } from './SurveyResults';
import {
  Banner, BottomSheet, Button, Card, IconButton, ToastHost, copyToClipboard, cx, formatDateTimeJa,
  openExternal, toast,
} from './ui';

// ============================================================
// props（docs/specs/survey-rebuild-frontend.md §2）
// ============================================================

export interface SurveyProps {
  organizationName: string;
  organizationId: string;
  currentUserId: string;
  currentUserName: string;
  currentUserRole?: 'admin' | 'member' | 'accountant' | 'secretary' | 'attendance_manager';
  /** 一覧ヘッダーの戻るボタンだけが呼ぶ */
  onBack: () => void;
  onSurveyResponded?: (surveyId: string) => void;
  onSurveyClosed?: (surveyId: string) => void;
  initialSurveyId?: string | null;
  initialSurveyView?: 'respond' | 'results' | null;
  onInitialSurveyHandled?: () => void;
  organizationMembers?: { id: string; name: string }[];
  crossOrgMemberGroups?: { organizationName: string; members: { id: string; name: string }[] }[];
}

type View = 'list' | 'builder' | 'respond' | 'results' | 'google';

type ConfirmKind = 'close' | 'reopen' | 'delete' | 'remind';

interface ConfirmState {
  kind: ConfirmKind;
  survey: Survey;
  /** リマインド対象人数 */
  count?: number;
}

// ============================================================
// 純ヘルパー（フックより前に置く＝ TDZ 対策）
// ============================================================

const GENERIC_ERROR = '通信できませんでした。しばらくしてからお試しください';

function errorMessage(e: unknown, fallback: string = GENERIC_ERROR): string {
  if (e instanceof ApiError && e.message) return e.message;
  return fallback;
}

function isGoogleForm(s: Survey): boolean {
  return s.source_type === 'google_form';
}

function isClosedSurvey(s: Survey): boolean {
  if (s.status === 'draft') return false;
  return !!s.is_effectively_closed || s.status === 'closed';
}

/** Google フォームの編集 URL を回答 URL に寄せる */
function toViewForm(url: string): string {
  return url.replace(/\/edit(\?[^#]*)?(#.*)?$/, '/viewform');
}

/** 一覧 API は schema を返さないので、結果画面が落ちないよう空 schema を補う */
function withSchema(s: Survey): Survey {
  if (s.schema && Array.isArray(s.schema.sections)) return s;
  return { ...s, schema: emptySchema() };
}

function askedKey(surveyId: string): string {
  return `kw-gf-asked:${surveyId}`;
}

function alreadyAsked(surveyId: string): boolean {
  try { return window.sessionStorage.getItem(askedKey(surveyId)) === '1'; } catch { return false; }
}

function markAsked(surveyId: string): void {
  try { window.sessionStorage.setItem(askedKey(surveyId), '1'); } catch { /* noop */ }
}

/** 締切日時が過ぎているか（再開の確認文言の出し分け） */
function deadlinePassed(s: Survey): boolean {
  const d = s.settings ? s.settings.deadline : null;
  if (!d) return false;
  const t = new Date(d).getTime();
  return !Number.isNaN(t) && t <= Date.now();
}

function confirmTitle(state: ConfirmState): string {
  switch (state.kind) {
    case 'close': return 'アンケートを締め切りますか？';
    case 'reopen': return '受付を再開しますか？';
    case 'remind': return 'リマインドを送りますか？';
    default: return isGoogleForm(state.survey) ? '登録を削除しますか？' : 'アンケートを削除しますか？';
  }
}

function confirmMessage(state: ConfirmState): string {
  const title = state.survey.title.trim() || '無題のアンケート';
  switch (state.kind) {
    case 'close':
      return `「${title}」への新しい回答を受け付けなくなります。集まった回答と閲覧設定はそのまま残り、あとから再開できます。`;
    case 'reopen':
      return `締切日時（${formatDateTimeJa(state.survey.settings ? state.survey.settings.deadline : null)}）を過ぎています。締切を解除して受付を再開します。`;
    case 'remind':
      return `未回答の ${state.count || 0} 人に「回答のお願い」を通知します（24 時間に 1 回まで）。`;
    default:
      return isGoogleForm(state.survey)
        ? `「${title}」のアプリ上の登録と取り込み済みの回答を削除します。Google フォームとスプレッドシートは削除されません。`
        : `「${title}」と ${state.survey.response_count || 0} 件の回答をすべて削除します。この操作は取り消せません。`;
  }
}

function confirmLabel(state: ConfirmState): string {
  switch (state.kind) {
    case 'close': return '締め切る';
    case 'reopen': return '締切を解除して再開';
    case 'remind': return '送る';
    default: return '削除する';
  }
}

// ============================================================
// 作成メニューの行
// ============================================================

function SheetRow({ icon, label, hint, onClick }: { icon: React.ReactNode; label: string; hint?: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 transition-colors text-gray-900"
      style={{ minHeight: 44 }}
    >
      <span className="text-gray-500 flex-shrink-0">{icon}</span>
      <span className="min-w-0">
        <span className="text-sm block">{label}</span>
        {hint && <span className="text-xs text-gray-500 block">{hint}</span>}
      </span>
    </button>
  );
}

// ============================================================
// 本体
// ============================================================

export function SurveyApp({
  organizationName,
  organizationId,
  currentUserId,
  currentUserName,
  currentUserRole,
  onBack,
  onSurveyResponded,
  onSurveyClosed,
  initialSurveyId,
  initialSurveyView,
  onInitialSurveyHandled,
  organizationMembers,
  crossOrgMemberGroups,
}: SurveyProps) {
  const listUrl = surveyListUrl(organizationId);
  const cached = getCached<ListResult>(listUrl);

  const [view, setView] = useState<View>('list');
  const rootRef = useScrollMemory<HTMLDivElement>(view);

  // ---- 一覧データ
  const [surveys, setSurveys] = useState<Survey[]>(() => (cached && cached.data ? cached.data.surveys || [] : []));
  const [unansweredCount, setUnansweredCount] = useState<number>(() => (cached && cached.data ? cached.data.unansweredCount || 0 : 0));
  const [loading, setLoading] = useState<boolean>(!(cached && cached.data));
  const [refreshing, setRefreshing] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);

  // ---- 操作状態
  const [busyId, setBusyId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createMenu, setCreateMenu] = useState(false);

  // ---- 対象
  const [activeSurvey, setActiveSurvey] = useState<Survey | null>(null);
  const [googleTarget, setGoogleTarget] = useState<Survey | null>(null);
  const [shareTarget, setShareTarget] = useState<Survey | null>(null);
  const [viewersTarget, setViewersTarget] = useState<Survey | null>(null);
  const [settingsTarget, setSettingsTarget] = useState<Survey | null>(null);
  const [settingsDraft, setSettingsDraft] = useState<SurveySettings | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  // ---- Google フォーム「回答済みにする」バナー（UX §1.4）
  const [askIds, setAskIds] = useState<string[]>([]);
  const pendingAskRef = useRef<string | null>(null);

  // ---- 一覧のカードを一時ハイライト（UX §2.11 公開直後 / §3.10 通知からの直行）
  const [listFocus, setListFocus] = useState<SurveyListFocus | null>(null);
  const focusNonceRef = useRef(0);
  const focusCard = useCallback((surveyId: string, opts?: { filter?: SurveyListFocus['filter']; durationMs?: number }) => {
    focusNonceRef.current += 1;
    setListFocus({
      surveyId,
      filter: opts ? opts.filter : undefined,
      durationMs: opts ? opts.durationMs : undefined,
      nonce: focusNonceRef.current,
    });
  }, []);

  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);

  const isAdmin = currentUserRole === 'admin';
  const members = useMemo(() => organizationMembers || [], [organizationMembers]);
  const crossGroups = useMemo(() => crossOrgMemberGroups || [], [crossOrgMemberGroups]);

  // ---- 取得 ------------------------------------------------
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await listSurveys(organizationId);
      if (!mountedRef.current) return;
      setSurveys(res.surveys || []);
      setUnansweredCount(res.unansweredCount || 0);
      writeCache(listUrl, res);
      setListError(null);
      setOffline(false);
    } catch (e) {
      if (!mountedRef.current) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) setOffline(true);
      else setListError(errorMessage(e, '一覧を更新できませんでした。表示中の内容は前回取得時のものです。'));
    } finally {
      if (mountedRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [organizationId, listUrl]);

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    void refreshRef.current();
  }, [organizationId]);

  useEffect(() => {
    const onAppRefresh = () => { void refreshRef.current(); };
    window.addEventListener('appRefresh', onAppRefresh);
    return () => window.removeEventListener('appRefresh', onAppRefresh);
  }, []);

  // ---- 楽観更新 --------------------------------------------
  /** patch が null なら削除 */
  const patchSurvey = useCallback((surveyId: string, patch: Partial<Survey> | null) => {
    setSurveys((prev) => (patch === null
      ? prev.filter((s) => s.id !== surveyId)
      : prev.map((s) => (s.id === surveyId ? { ...s, ...patch } : s))));
    updateCachedData<ListResult>(listUrl, (cur) => {
      const list = (cur && cur.surveys) || [];
      const next = patch === null
        ? list.filter((s) => s.id !== surveyId)
        : list.map((s) => (s.id === surveyId ? { ...s, ...patch } : s));
      return { ...cur, surveys: next };
    });
  }, [listUrl]);

  const upsertSurvey = useCallback((survey: Survey) => {
    setSurveys((prev) => (prev.some((s) => s.id === survey.id)
      ? prev.map((s) => (s.id === survey.id ? { ...s, ...survey } : s))
      : [survey, ...prev]));
    updateCachedData<ListResult>(listUrl, (cur) => {
      const list = (cur && cur.surveys) || [];
      const next = list.some((s) => s.id === survey.id)
        ? list.map((s) => (s.id === survey.id ? { ...s, ...survey } : s))
        : [survey, ...list];
      return { ...cur, surveys: next };
    });
    setActiveSurvey((prev) => (prev && prev.id === survey.id ? { ...prev, ...survey } : prev));
  }, [listUrl]);

  // ---- ビューを開く ----------------------------------------
  const openBuilder = useCallback(async (s: Survey) => {
    setBusyId(s.id);
    try {
      const res = await getSurvey(organizationId, s.id);
      if (!mountedRef.current) return;
      setActiveSurvey(res.survey);
      setView('builder');
    } catch (e) {
      const err = e as ApiError;
      if (err && err.status === 403) toast('編集できるのは作成者と管理者だけです', { tone: 'error' });
      else toast(errorMessage(e, 'アンケートを読み込めませんでした'), { tone: 'error' });
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  }, [organizationId]);

  const openRespond = useCallback((s: Survey) => {
    setActiveSurvey(withSchema(s));
    setView('respond');
  }, []);

  const openResults = useCallback((s: Survey) => {
    setActiveSurvey(withSchema(s));
    setView('results');
  }, []);

  const closeToList = useCallback(() => {
    setView('list');
  }, []);

  // 戻るボタン（ビューごとに独立して登録。onClose で確認ダイアログは出さない）
  useBackButtonClose(view === 'builder', closeToList);
  useBackButtonClose(view === 'respond', closeToList);
  useBackButtonClose(view === 'results', closeToList);

  // ---- 作成 ------------------------------------------------
  const handleCreate = useCallback(async () => {
    if (creating) return;
    setCreating(true);
    setCreateMenu(false);
    try {
      const res = await createSurvey(organizationId, { title: '' });
      if (!mountedRef.current) return;
      // 未編集のまま閉じた下書きはビルダーが削除するため、ここでは一覧に足さない
      setActiveSurvey(res.survey);
      setView('builder');
    } catch (e) {
      toast(errorMessage(e), { tone: 'error' });
    } finally {
      if (mountedRef.current) setCreating(false);
    }
  }, [creating, organizationId]);

  const openGoogleRegister = useCallback(() => {
    setCreateMenu(false);
    setGoogleTarget(null);
    setView('google');
  }, []);

  // ---- 個別操作 --------------------------------------------
  const handleCopyLink = useCallback(async (s: Survey) => {
    try {
      // 下書きのリンクは公開ページで 404 になる。共有シート（下書きバナー＋「公開する」）へ回す（UX §6）
      if (s.status === 'draft' && !isGoogleForm(s)) {
        setShareTarget(s);
        return;
      }
      if (isGoogleForm(s)) {
        const url = s.google_form ? s.google_form.form_url : '';
        if (!url) { toast('フォームの URL がありません', { tone: 'error' }); return; }
        const ok = await copyToClipboard(toViewForm(url));
        toast(ok ? 'リンクをコピーしました' : 'コピーできませんでした', { tone: ok ? 'info' : 'error' });
        return;
      }
      let token = s.public_token;
      if (!token) {
        const res = await getShareLink(organizationId, s.id);
        token = res.token;
        patchSurvey(s.id, { public_token: token });
      }
      const ok = await copyToClipboard(buildPublicUrl(token));
      toast(ok ? 'リンクをコピーしました' : 'コピーできませんでした', { tone: ok ? 'info' : 'error' });
    } catch (e) {
      toast(errorMessage(e), { tone: 'error' });
    }
  }, [organizationId, patchSurvey]);

  const handleMarkResponded = useCallback((s: Survey) => {
    markAsked(s.id);
    setAskIds((prev) => prev.filter((id) => id !== s.id));
    patchSurvey(s.id, { has_responded: true });
    setUnansweredCount((n) => Math.max(0, n - 1));
    toast('回答済みにしました', { tone: 'success' });
    if (onSurveyResponded) onSurveyResponded(s.id);
  }, [patchSurvey, onSurveyResponded]);

  const handleOpenForm = useCallback((s: Survey) => {
    const url = s.google_form ? s.google_form.form_url : '';
    if (!url) { toast('フォームの URL がありません', { tone: 'error' }); return; }
    // メール一致で自動判定されるフォームでも、未回答のときだけ自己申告を促す（UX §1.4）
    if (!s.has_responded && !alreadyAsked(s.id)) pendingAskRef.current = s.id;
    openExternal(url);
  }, []);

  const handleSync = useCallback(async (s: Survey) => {
    setBusyId(s.id);
    try {
      const res = await syncGoogleForm(organizationId, s.id);
      toast(res.imported > 0 ? `同期しました（新着 ${res.imported} 件）` : '最新の状態です', { tone: 'success' });
      await refreshRef.current();
    } catch (e) {
      toast(errorMessage(e), { tone: 'error' });
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  }, [organizationId]);

  const handleDuplicate = useCallback(async (s: Survey) => {
    setBusyId(s.id);
    try {
      const res = await duplicateSurvey(organizationId, s.id);
      if (!mountedRef.current) return;
      upsertSurvey(res.survey);
      toast('複製しました（下書き）', { tone: 'success' });
      setActiveSurvey(res.survey);
      setView('builder');
    } catch (e) {
      toast(errorMessage(e), { tone: 'error' });
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  }, [organizationId, upsertSurvey]);

  const handleReopenDirect = useCallback(async (s: Survey) => {
    const before = { status: s.status, is_effectively_closed: s.is_effectively_closed, closed_at: s.closed_at };
    patchSurvey(s.id, { status: 'active', is_effectively_closed: false, closed_at: null });
    try {
      const res = await reopenSurvey(organizationId, s.id);
      upsertSurvey(res.survey);
      toast('受付を再開しました', { tone: 'success' });
    } catch (e) {
      patchSurvey(s.id, before);
      toast(errorMessage(e), { tone: 'error' });
    }
  }, [organizationId, patchSurvey, upsertSurvey]);

  const handleRemindRequest = useCallback(async (s: Survey) => {
    setBusyId(s.id);
    try {
      const res = await listNonRespondents(organizationId, s.id);
      if (!mountedRef.current) return;
      const count = (res.nonRespondents || []).length;
      if (count === 0) {
        toast('未回答の人はいません');
        return;
      }
      setConfirmState({ kind: 'remind', survey: s, count });
    } catch (e) {
      toast(errorMessage(e), { tone: 'error' });
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  }, [organizationId]);

  const handleAction = useCallback((action: SurveyListAction, s: Survey) => {
    switch (action) {
      case 'respond': openRespond(s); break;
      case 'results': openResults(s); break;
      case 'edit': void openBuilder(s); break;
      case 'openForm': handleOpenForm(s); break;
      case 'markResponded': handleMarkResponded(s); break;
      case 'share': setShareTarget(s); break;
      case 'copyLink': void handleCopyLink(s); break;
      case 'settings':
        setSettingsTarget(s);
        setSettingsDraft(defaultSettings(s.settings));
        break;
      case 'viewers': setViewersTarget(s); break;
      case 'remind': void handleRemindRequest(s); break;
      case 'close': setConfirmState({ kind: 'close', survey: s }); break;
      case 'reopen':
        if (deadlinePassed(s)) setConfirmState({ kind: 'reopen', survey: s });
        else void handleReopenDirect(s);
        break;
      case 'duplicate': void handleDuplicate(s); break;
      case 'delete': setConfirmState({ kind: 'delete', survey: s }); break;
      case 'sync': void handleSync(s); break;
      case 'openSheet': {
        const url = s.google_form ? s.google_form.spreadsheet_url : null;
        if (url) openExternal(url);
        else toast('スプレッドシートが連携されていません', { tone: 'error' });
        break;
      }
      case 'googleMapping':
        setGoogleTarget(s);
        setView('google');
        break;
      default: break;
    }
  }, [openRespond, openResults, openBuilder, handleOpenForm, handleMarkResponded, handleCopyLink, handleRemindRequest, handleReopenDirect, handleDuplicate, handleSync]);

  // ---- 確認ダイアログの実行 ---------------------------------
  const runConfirm = useCallback(async () => {
    const state = confirmState;
    if (!state || confirmBusy) return;
    const s = state.survey;
    setConfirmBusy(true);
    try {
      if (state.kind === 'close') {
        const before = { status: s.status, is_effectively_closed: s.is_effectively_closed, closed_at: s.closed_at };
        patchSurvey(s.id, { status: 'closed', is_effectively_closed: true, closed_at: new Date().toISOString() });
        setConfirmState(null);
        try {
          const res = await closeSurvey(organizationId, s.id);
          upsertSurvey(res.survey);
          toast('締め切りました', { tone: 'success' });
          if (onSurveyClosed) onSurveyClosed(s.id);
        } catch (e) {
          patchSurvey(s.id, before);
          toast(errorMessage(e), { tone: 'error' });
        }
        return;
      }
      if (state.kind === 'reopen') {
        setConfirmState(null);
        try {
          // 締切日時が過ぎているので、締切を解除してから再開する
          const settings = defaultSettings(s.settings);
          await updateSurvey(organizationId, s.id, { settings: { ...settings, deadline: null } });
          const res = await reopenSurvey(organizationId, s.id);
          upsertSurvey(res.survey);
          toast('受付を再開しました', { tone: 'success' });
        } catch (e) {
          toast(errorMessage(e), { tone: 'error' });
        }
        return;
      }
      if (state.kind === 'delete') {
        setConfirmState(null);
        const snapshot = s;
        patchSurvey(s.id, null);
        if (activeSurvey && activeSurvey.id === s.id) {
          setActiveSurvey(null);
          setView('list');
        }
        try {
          await deleteSurvey(organizationId, s.id);
          toast('削除しました', { tone: 'success' });
        } catch (e) {
          upsertSurvey(snapshot);
          toast(errorMessage(e), { tone: 'error' });
        }
        return;
      }
      // remind
      setConfirmState(null);
      try {
        const res = await remindNonRespondents(organizationId, s.id);
        toast(`未回答の ${res.notified} 人に通知しました`, { tone: 'success' });
      } catch (e) {
        const err = e as ApiError;
        if (err && err.status === 429) toast('リマインドは 24 時間に 1 回までです', { tone: 'error' });
        else toast(errorMessage(e), { tone: 'error' });
      }
    } finally {
      if (mountedRef.current) setConfirmBusy(false);
    }
  }, [confirmState, confirmBusy, organizationId, patchSurvey, upsertSurvey, activeSurvey, onSurveyClosed]);

  // ---- 設定シート（変更は即保存。ヘッダーは無いのでトーストのみ） --------
  const settingsTimerRef = useRef<number | null>(null);
  const settingsPendingRef = useRef<{ surveyId: string; settings: SurveySettings } | null>(null);

  const flushSettings = useCallback(() => {
    if (settingsTimerRef.current !== null) {
      window.clearTimeout(settingsTimerRef.current);
      settingsTimerRef.current = null;
    }
    const pending = settingsPendingRef.current;
    if (!pending) return;
    settingsPendingRef.current = null;
    updateSurvey(organizationId, pending.surveyId, { settings: pending.settings })
      .then((res) => { upsertSurvey(res.survey); })
      .catch(() => { toast(GENERIC_ERROR, { tone: 'error' }); });
  }, [organizationId, upsertSurvey]);

  const handleSettingsChange = useCallback((next: SurveySettings) => {
    setSettingsDraft(next);
    const target = settingsTarget;
    if (!target) return;
    settingsPendingRef.current = { surveyId: target.id, settings: next };
    if (settingsTimerRef.current !== null) window.clearTimeout(settingsTimerRef.current);
    settingsTimerRef.current = window.setTimeout(() => {
      settingsTimerRef.current = null;
      const pending = settingsPendingRef.current;
      if (!pending) return;
      settingsPendingRef.current = null;
      updateSurvey(organizationId, pending.surveyId, { settings: pending.settings })
        .then((res) => { upsertSurvey(res.survey); })
        .catch(() => { toast(GENERIC_ERROR, { tone: 'error' }); });
    }, 800);
  }, [settingsTarget, organizationId, upsertSurvey]);

  const closeSettings = useCallback(() => {
    flushSettings();
    setSettingsTarget(null);
    setSettingsDraft(null);
  }, [flushSettings]);

  // ---- Google フォーム: 戻ってきたら自己申告を促す（UX §1.4） -----------
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      const id = pendingAskRef.current;
      if (!id) return;
      pendingAskRef.current = null;
      if (alreadyAsked(id)) return;
      markAsked(id);
      setAskIds((prev) => (prev.indexOf(id) >= 0 ? prev : [...prev, id]));
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  const dismissAsk = useCallback((surveyId: string) => {
    setAskIds((prev) => prev.filter((id) => id !== surveyId));
  }, []);

  // ---- 通知ディープリンク（UX §3.10） ----------------------
  const handledInitialRef = useRef<string | null>(null);
  useEffect(() => {
    if (!initialSurveyId) {
      handledInitialRef.current = null;
      return;
    }
    if (handledInitialRef.current === initialSurveyId) return;
    if (loading) return; // 一覧の初回取得を待つ
    handledInitialRef.current = initialSurveyId;

    const target = surveys.find((s) => s.id === initialSurveyId);
    if (!target) {
      toast('アンケートが見つかりませんでした', { tone: 'error' });
      if (onInitialSurveyHandled) onInitialSurveyHandled();
      return;
    }
    const closed = isClosedSurvey(target);
    const google = isGoogleForm(target);
    const canRespondNow = !closed && target.status === 'active' && !google && !target.is_foreign
      && (target.settings ? target.settings.allow_app_response !== false : true);
    const wanted = initialSurveyView
      || (canRespondNow && (!target.has_responded || (target.settings && target.settings.allow_edit_after_submit)) ? 'respond' : null)
      || (target.can_view_results ? 'results' : null);

    // 下書きはビルダーへ（空の集計画面を開かない。UX §1.3 スマートアクション）
    if (!initialSurveyView && target.status === 'draft' && target.can_edit) void openBuilder(target);
    // Google 型は外部遷移をユーザーの明示タップに限る（UX §3.10）。一覧でカードをハイライトするだけ
    else if (wanted === 'respond' && google) focusCard(target.id, { durationMs: 2000 });
    else if (wanted === 'respond' && canRespondNow) openRespond(target);
    else if (wanted === 'results' && target.can_view_results) openResults(target);
    else if (target.can_view_results) openResults(target);
    else focusCard(target.id, { durationMs: 2000 });

    if (onInitialSurveyHandled) onInitialSurveyHandled();
  }, [initialSurveyId, initialSurveyView, loading, surveys, onInitialSurveyHandled, openRespond, openResults, openBuilder, focusCard]);

  // ---- 一覧に渡す（キャッシュ由来で権限フラグが無い場合を補う） -----------
  const listSurveysForView = useMemo(
    () => surveys.map((s) => (s.can_edit === undefined
      ? { ...s, can_edit: isAdmin || (!!s.created_by && s.created_by === currentUserId) }
      : s)),
    [surveys, isAdmin, currentUserId],
  );

  const activeCanEdit = !!(activeSurvey && activeSurvey.can_edit);

  // ============================================================
  // 描画
  // ============================================================
  return (
    <>
      {/* ToastHost はビュー切替（key でツリーを作り直す）で消えないよう外側に置く。
          公開・削除・複製のトーストは直後にビューが変わるため、内側だと表示前に破棄される */}
      <ToastHost />
    <div
      ref={rootRef}
      key={`survey-${view}`}
      className="space-y-4 animate-view-enter"
      style={{ padding: '0 16px 32px', maxWidth: 720, margin: '0 auto' }}
    >

      {view === 'list' && (
        <>
          <Card>
            <button
              type="button"
              onClick={onBack}
              className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors text-sm"
            >
              <ArrowLeft className="w-4 h-4" />
              ダッシュボードに戻る
            </button>

            {/* 44px のボタンを 375px 幅に並べると見出しが潰れるので、入らないときは操作行を折り返す */}
            <div className="flex items-center gap-2 flex-wrap">
              <div className="w-10 h-10 bg-blue-50 rounded-lg flex items-center justify-center border border-blue-200 flex-shrink-0">
                <ClipboardList className="w-5 h-5 text-blue-500" />
              </div>
              <div className="flex-1" style={{ minWidth: 140 }}>
                <h2 className="text-gray-900 truncate" style={{ fontSize: 18, fontWeight: 700 }}>アンケート</h2>
                <p className="text-gray-500 text-xs truncate">{organizationName}</p>
              </div>
              <div className="flex items-center gap-1 flex-shrink-0 ml-auto">
                <IconButton label="更新" onClick={() => { void refresh(); }} style={{ width: 44, height: 44 }}>
                  <RefreshCw className={cx('w-5 h-5', refreshing && 'animate-spin')} />
                </IconButton>
                {/* 分割ボタン（ネスト禁止のため兄弟の 2 ボタン） */}
                <div className="flex gap-1">
                  <Button variant="primary" size="sm" loading={creating} icon={<Plus className="w-4 h-4" />} onClick={() => { void handleCreate(); }} style={{ minHeight: 44, padding: '0 12px' }}>
                    作成
                  </Button>
                  <Button variant="primary" size="sm" aria-label="作成メニューを開く" onClick={() => setCreateMenu(true)} style={{ minHeight: 44, width: 44, padding: 0 }}>
                    <ChevronDown className="w-4 h-4" />
                  </Button>
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={openGoogleRegister}
              className="flex items-center gap-2 text-sm text-blue-600 mt-4"
              style={{ minHeight: 44 }}
            >
              <FileSpreadsheet className="w-4 h-4" />
              既存の Google フォームを登録 →
            </button>
          </Card>

          {offline && (
            <Banner tone="warning">オフラインです。前回取得した一覧を表示しています。</Banner>
          )}
          {!offline && listError && (
            <Banner
              tone="error"
              action={<Button size="sm" variant="secondary" onClick={() => { void refresh(); }}>再試行</Button>}
            >
              {listError}
            </Banner>
          )}

          <SurveyList
            surveys={listSurveysForView}
            unansweredCount={unansweredCount}
            organizationId={organizationId}
            memberCount={members.length}
            loading={loading}
            canCreate
            busyId={busyId}
            askRespondedIds={askIds}
            onDismissAsk={dismissAsk}
            focus={listFocus}
            onAction={handleAction}
            onCreate={() => { void handleCreate(); }}
          />
        </>
      )}

      {view === 'results' && activeSurvey && (
        <SurveyResults
          organizationId={organizationId}
          survey={activeSurvey}
          currentUserId={currentUserId}
          canEdit={activeCanEdit}
          onBack={closeToList}
          onEdit={activeCanEdit ? () => { void openBuilder(activeSurvey); } : undefined}
          onShare={() => setShareTarget(activeSurvey)}
          onViewers={activeCanEdit ? () => setViewersTarget(activeSurvey) : undefined}
          onAction={handleAction}
          onClosedChange={(s) => {
            upsertSurvey(s);
            if (isClosedSurvey(s) && onSurveyClosed) onSurveyClosed(s.id);
          }}
        />
      )}

      {view === 'builder' && activeSurvey && (
        <SurveyBuilder
          organizationId={organizationId}
          organizationName={organizationName}
          currentUserId={currentUserId}
          survey={activeSurvey}
          members={members}
          crossOrgMemberGroups={crossGroups}
          onClose={(latest) => {
            upsertSurvey(latest);
            setView('list');
          }}
          onPublished={(s) => {
            // 公開したらビルダーを閉じて一覧へ（UX §2.11）。フィルタを「受付中」にし、該当カードを 1.5 秒ハイライト
            upsertSurvey(s);
            setActiveSurvey(null);
            setView('list');
            focusCard(s.id, { filter: 'open', durationMs: 1500 });
            void refreshRef.current();
          }}
          onSaved={(s) => upsertSurvey(s)}
          onDeleted={(surveyId) => {
            patchSurvey(surveyId, null);
            setActiveSurvey(null);
            setView('list');
          }}
        />
      )}

      {view === 'respond' && activeSurvey && (
        <SurveyRespond
          organizationId={organizationId}
          surveyId={activeSurvey.id}
          currentUserId={currentUserId}
          currentUserName={currentUserName}
          organizationName={activeSurvey.organization_name || organizationName}
          initialSurvey={(activeSurvey.schema && (activeSurvey.schema.sections || []).length > 0) ? activeSurvey : null}
          onClose={closeToList}
          onSubmitted={(surveyId) => {
            patchSurvey(surveyId, { has_responded: true });
            setUnansweredCount((n) => Math.max(0, n - 1));
            if (onSurveyResponded) onSurveyResponded(surveyId);
            void refreshRef.current();
          }}
          onViewResults={activeSurvey.can_view_results ? () => openResults(activeSurvey) : undefined}
        />
      )}

      {view === 'google' && (
        <GoogleFormRegister
          organizationId={organizationId}
          currentUserId={currentUserId}
          existing={googleTarget}
          members={members}
          crossOrgMemberGroups={crossGroups}
          onClose={() => {
            setGoogleTarget(null);
            setView('list');
          }}
          onDone={(s) => {
            upsertSurvey(s);
            setGoogleTarget(null);
            setView('list');
            void refreshRef.current();
          }}
        />
      )}

      {/* 作成メニュー（＋作成 の ▾） */}
      <BottomSheet open={createMenu} onClose={() => setCreateMenu(false)} title="アンケートを作成">
        <div className="space-y-1">
          <SheetRow
            icon={<Plus className="w-5 h-5" />}
            label="新しいアンケートを作成"
            onClick={() => { void handleCreate(); }}
          />
          <SheetRow
            icon={<LayoutGrid className="w-5 h-5" />}
            label="テンプレートから作成"
            hint="出欠確認 / 満足度 / 意見・要望 / 名簿・連絡先 / 持ち物・シフト希望"
            onClick={() => { void handleCreate(); }}
          />
          <SheetRow
            icon={<FileSpreadsheet className="w-5 h-5" />}
            label="Google フォームを登録"
            hint="既存のフォームの回答をアプリで集計します"
            onClick={openGoogleRegister}
          />
        </div>
      </BottomSheet>

      {/* 共有シート */}
      {shareTarget && (
        <ShareSheet
          open={!!shareTarget}
          onClose={() => setShareTarget(null)}
          survey={shareTarget}
          organizationId={organizationId}
          onEnablePublicLink={shareTarget.can_edit ? () => {
            const s = shareTarget;
            const settings = { ...defaultSettings(s.settings), allow_public_response: true };
            patchSurvey(s.id, { settings });
            setShareTarget({ ...s, settings });
            updateSurvey(organizationId, s.id, { settings })
              .then((res) => upsertSurvey(res.survey))
              .catch(() => toast(GENERIC_ERROR, { tone: 'error' }));
          } : undefined}
          onPublish={shareTarget.can_edit && shareTarget.status === 'draft' ? () => {
            const s = shareTarget;
            publishSurvey(organizationId, s.id)
              .then((res) => {
                upsertSurvey(res.survey);
                setShareTarget(res.survey);
                toast('公開しました', { tone: 'success' });
              })
              .catch((e) => toast(errorMessage(e), { tone: 'error' }));
          } : undefined}
        />
      )}

      {/* 設定シート（変更は即保存） */}
      {settingsTarget && settingsDraft && (
        <SettingsSheet
          open={!!settingsTarget}
          onClose={closeSettings}
          survey={settingsTarget}
          settings={settingsDraft}
          onChange={handleSettingsChange}
          members={members}
          crossOrgMemberGroups={crossGroups}
          onOpenViewers={() => {
            const s = settingsTarget;
            closeSettings();
            setViewersTarget(s);
          }}
        />
      )}

      {/* 結果の閲覧者 */}
      {viewersTarget && (
        <ViewersDialog
          open={!!viewersTarget}
          onClose={() => setViewersTarget(null)}
          selected={(viewersTarget.settings && viewersTarget.settings.result_viewers) || []}
          onSave={async (ids) => {
            const s = viewersTarget;
            await updateViewers(organizationId, s.id, ids);
            const settings = { ...defaultSettings(s.settings), result_viewers: ids };
            patchSurvey(s.id, { settings });
            toast('閲覧者を更新しました', { tone: 'success' });
            setViewersTarget(null);
          }}
          members={members}
          crossOrgMemberGroups={crossGroups}
          currentUserId={currentUserId}
        />
      )}

      {/* 破壊的操作の確認 */}
      <ConfirmDialog
        isOpen={!!confirmState}
        title={confirmState ? confirmTitle(confirmState) : ''}
        message={confirmState ? confirmMessage(confirmState) : ''}
        confirmText={confirmState ? confirmLabel(confirmState) : '確認'}
        cancelText="キャンセル"
        onConfirm={() => { void runConfirm(); }}
        onCancel={() => setConfirmState(null)}
      />
    </div>
    </>
  );
}
