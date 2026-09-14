/**
 * 公開回答ページ（`?survey=<token>`。ログイン不要）
 *
 * UX: docs/specs/survey-rebuild-ux.md §3.9 / 契約: docs/specs/survey-rebuild-frontend.md §4
 *
 * 制約（必読）:
 *  - ここだけは body がスクローラ（Dashboard の外側で動く単独ページ）。3 段 fixed にしない。
 *  - Dashboard のラッパが無いので <ToastHost /> を自前で 1 つ描く。
 *  - 通信は survey/api.ts 経由のみ。alert/confirm は使わない。
 *  - history は触らない（このページはモーダルではない）。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ClipboardList, Loader2, Lock, Pause, User } from 'lucide-react';
import type { Answers, GridColumn, SurveyItem, QuestionSummary } from './survey/schema';
import { allQuestions } from './survey/schema';
import {
  ApiError,
  getDeviceKey,
  getPublicResponse,
  getPublicSummary,
  getPublicSurvey,
  loadStoredPublicResponse,
  saveStoredPublicResponse,
  submitPublicResponse,
  updatePublicResponse,
  uploadPublicAnswerFile,
} from './survey/api';
import type { PublicSurveyResult, StoredPublicResponse } from './survey/api';
import {
  Banner,
  Button,
  ToastHost,
  formatDateTimeJa,
  toast,
} from './survey/ui';
import { RespondFlow } from './survey/RespondFlow';
import { BarList, GridHeatmap, Histogram } from './survey/results/Charts';

// ============================================================
// 純関数（フックより前に置く＝ TDZ 対策）
// ============================================================

const NAME_STORAGE_KEY = 'kw-survey-name';

/** 旧「日程調整」設問の列（QuestionInput の SCHEDULE_COLUMNS と同じ） */
const LEGACY_SCHEDULE_COLUMNS: GridColumn[] = [
  { id: '○', label: '○' },
  { id: '△', label: '△' },
  { id: '×', label: '×' },
];

function readStoredName(): string {
  try { return localStorage.getItem(NAME_STORAGE_KEY) || ''; } catch { return ''; }
}
function writeStoredName(name: string): void {
  try { localStorage.setItem(NAME_STORAGE_KEY, name); } catch { /* noop */ }
}

/**
 * 回答者欄（名前・メール）の途中保存（UX §3.7）。
 * RespondFlow は answers しか退避しないので、この 2 つはここで sessionStorage に退避する。
 */
function respondentDraftKey(token: string): string {
  return `kw-survey-respondent:${token}`;
}

function readRespondentDraft(token: string): { name: string; email: string } | null {
  try {
    const raw = sessionStorage.getItem(respondentDraftKey(token));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { name?: unknown; email?: unknown };
    return {
      name: typeof parsed.name === 'string' ? parsed.name : '',
      email: typeof parsed.email === 'string' ? parsed.email : '',
    };
  } catch {
    return null;
  }
}

function writeRespondentDraft(token: string, value: { name: string; email: string }): void {
  try {
    if (!value.name && !value.email) sessionStorage.removeItem(respondentDraftKey(token));
    else sessionStorage.setItem(respondentDraftKey(token), JSON.stringify(value));
  } catch { /* noop */ }
}

function clearRespondentDraft(token: string): void {
  try { sessionStorage.removeItem(respondentDraftKey(token)); } catch { /* noop */ }
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message || fallback;
  return fallback;
}

/** 送信失敗の文言（UX §3.6） */
function submitErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 409) return 'すでに回答済みです';
    if (err.fieldErrors && Object.keys(err.fieldErrors).length) return '入力内容を確認してください';
    if (err.status >= 400 && err.status < 500) return err.message;
  }
  return '送信できませんでした。通信状況を確認してもう一度お試しください。入力内容はこの端末に保存されています';
}

// ============================================================
// Props
// ============================================================
interface SurveyResponseProps {
  token: string;
  onExit?: () => void;
}

type Phase = 'form' | 'done' | 'summary';

// ============================================================
// 本体
// ============================================================
export function SurveyResponse({ token, onExit }: SurveyResponseProps) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadErrorStatus, setLoadErrorStatus] = useState<number | null>(null);
  const [data, setData] = useState<PublicSurveyResult | null>(null);

  // 途中保存（sessionStorage）→ 無ければ前回の名前（localStorage）
  const respondentDraft = useRef<{ name: string; email: string } | null>(readRespondentDraft(token));
  const [name, setName] = useState<string>(() => (respondentDraft.current && respondentDraft.current.name) || readStoredName());
  const [email, setEmail] = useState<string>(() => (respondentDraft.current ? respondentDraft.current.email : ''));
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string> | undefined>(undefined);

  const [stored, setStored] = useState<StoredPublicResponse | null>(() => loadStoredPublicResponse(token));
  /** 編集中の回答（stored + 取得済みの answers） */
  const [editing, setEditing] = useState<{ responseId: string; editToken: string; answers: Answers } | null>(null);
  /** 再訪バナーを無視して新しく回答する */
  const [startedNew, setStartedNew] = useState(false);
  const [phase, setPhase] = useState<Phase>('form');
  const [doneIsUpdate, setDoneIsUpdate] = useState(false);
  const [doneEditToken, setDoneEditToken] = useState<string | null>(null);
  const [doneResponseId, setDoneResponseId] = useState<string | null>(null);

  const [summary, setSummary] = useState<{ total: number; summaries: QuestionSummary[] } | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [flowKey, setFlowKey] = useState('new');

  const exit = useCallback(() => {
    if (onExit) onExit();
    else window.location.href = '/';
  }, [onExit]);

  const topRef = useRef<HTMLDivElement | null>(null);

  // ---- 取得
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getPublicSurvey(token);
      setData(res);
      setLoadError(null);
      setLoadErrorStatus(null);
    } catch (e) {
      setLoadError(errorMessage(e, '無効なリンクです'));
      setLoadErrorStatus(e instanceof ApiError ? e.status : null);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => { void load(); }, [load]);

  // 名前・メールの途中保存（500ms デバウンス。answers と同じ粒度で復元できるようにする）
  useEffect(() => {
    const t = window.setTimeout(() => writeRespondentDraft(token, { name, email }), 500);
    return () => window.clearTimeout(t);
  }, [token, name, email]);

  // ---- 派生値
  const survey = data ? data.survey : null;
  const settings = survey ? survey.settings : null;
  const viewer = data ? data.viewer : null;
  const publicDisabled = !!data && !!data.publicDisabled;
  const closed = !!survey && survey.is_effectively_closed;
  const deadlinePassed = !!settings && !!settings.deadline && new Date(settings.deadline).getTime() <= Date.now();
  const loggedIn = !!viewer && !!viewer.loggedIn;
  /** サーバーがアプリ回答として保存する条件（ログイン済み かつ その団体のメンバー） */
  const asApp = loggedIn && !!viewer?.isMember;

  const questions = useMemo<SurveyItem[]>(() => (survey ? allQuestions(survey.schema) : []), [survey]);

  const canEditStored = !!settings && !!settings.allow_edit_after_submit && !!stored && !closed;
  const showRevisitBanner = !!stored && !editing && !startedNew && phase === 'form';

  // ---- 送信
  const handleSubmit = useCallback(async (answers: Answers) => {
    if (!survey) return;
    setSubmitting(true);
    setSubmitError(null);
    setFieldErrors(undefined);
    try {
      if (editing) {
        await updatePublicResponse(token, editing.responseId, {
          editToken: editing.editToken,
          respondentName: asApp ? undefined : (name.trim() || undefined),
          respondentEmail: email.trim() ? email.trim() : undefined,
          answers,
        });
        setDoneIsUpdate(true);
        setDoneResponseId(editing.responseId);
        setDoneEditToken(editing.editToken);
        const next: StoredPublicResponse = {
          responseId: editing.responseId,
          editToken: editing.editToken,
          submittedAt: new Date().toISOString(),
        };
        saveStoredPublicResponse(token, next);
        setStored(next);
        toast('回答を更新しました', { tone: 'success' });
      } else {
        const res = await submitPublicResponse(token, {
          respondentName: asApp ? (viewer?.name || name.trim()) : name.trim(),
          respondentEmail: email.trim() ? email.trim() : undefined,
          answers,
          deviceKey: getDeviceKey(),
        });
        setDoneIsUpdate(false);
        setDoneResponseId(res.responseId);
        setDoneEditToken(res.editToken);
        if (res.editToken) {
          const next: StoredPublicResponse = {
            responseId: res.responseId,
            editToken: res.editToken,
            submittedAt: new Date().toISOString(),
          };
          saveStoredPublicResponse(token, next);
          setStored(next);
        }
        toast('回答を送信しました', { tone: 'success' });
      }
      if (!asApp && name.trim()) writeStoredName(name.trim());
      clearRespondentDraft(token);
      setEditing(null);
      setPhase('done');
    } catch (e) {
      if (e instanceof ApiError && e.fieldErrors && Object.keys(e.fieldErrors).length) {
        setFieldErrors(e.fieldErrors);
      } else {
        const msg = submitErrorMessage(e);
        setSubmitError(msg);
        toast(msg, { tone: 'error' });
      }
      throw e;
    } finally {
      setSubmitting(false);
    }
  }, [survey, editing, token, name, email, asApp, viewer]);

  const uploadFile = useCallback(
    (itemId: string, file: File) => uploadPublicAnswerFile(token, itemId, file).then((r) => r.file),
    [token],
  );

  // ---- 回答を編集
  const startEdit = useCallback(async (target: StoredPublicResponse) => {
    try {
      const res = await getPublicResponse(token, target.responseId, target.editToken);
      setEditing({ responseId: target.responseId, editToken: target.editToken, answers: res.response.answers || {} });
      setFlowKey(`edit:${target.responseId}`);
      if (res.response.respondent_name) setName(res.response.respondent_name);
      if (res.response.respondent_email) setEmail(res.response.respondent_email);
      setPhase('form');
      setSubmitError(null);
      setFieldErrors(undefined);
    } catch (e) {
      toast(errorMessage(e, '回答を読み込めませんでした'), { tone: 'error' });
    }
  }, [token]);

  // ---- 集計を見る
  const openSummary = useCallback(async () => {
    setPhase('summary');
    if (summary || summaryLoading) return;
    setSummaryLoading(true);
    try {
      const res = await getPublicSummary(token);
      setSummary({ total: res.total, summaries: res.summaries });
    } catch (e) {
      toast(errorMessage(e, '集計を読み込めませんでした'), { tone: 'error' });
      setPhase('done');
    } finally {
      setSummaryLoading(false);
    }
  }, [token, summary, summaryLoading]);

  // ============================================================
  // 描画
  // ============================================================
  const wrap = (children: React.ReactNode) => (
    <div className="min-h-screen w-full bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50" style={{ minHeight: '100vh' }}>
      <div ref={topRef} className="max-w-2xl mx-auto px-4 py-8 space-y-4">{children}</div>
      <ToastHost bottom={24} />
    </div>
  );

  const stateCard = (icon: React.ReactNode, title: string, text?: React.ReactNode, extra?: React.ReactNode) => (
    <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 text-center">
      <div className="flex items-center justify-center text-gray-300">{icon}</div>
      <p className="text-gray-900 mt-2" style={{ fontSize: 17, fontWeight: 700 }}>{title}</p>
      {!!text && <p className="text-sm text-gray-600 whitespace-pre-wrap break-words mt-1">{text}</p>}
      <div className="space-y-2 mt-4">
        {extra}
        <Button variant="secondary" full onClick={exit}>アプリを開く</Button>
      </div>
    </div>
  );

  // ---- 読み込み中
  if (loading && !data) {
    return wrap(
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 text-center">
        <div className="flex items-center justify-center">
          <Loader2 className="w-8 h-8 animate-spin text-indigo-600" />
        </div>
        <p className="text-sm text-gray-600 mt-2">アンケートを読み込んでいます…</p>
      </div>,
    );
  }

  // ---- 無効なリンク / 読み込み失敗
  if (loadError || !survey || !settings) {
    // 404（無効なトークン）は再試行しても直らないので、再試行ボタンは出さない
    const retryable = loadErrorStatus !== 404;
    return wrap(stateCard(
      <ClipboardList className="w-16 h-16" />,
      'アンケートを開けませんでした',
      loadError && loadError !== '無効なリンクです' ? loadError : 'リンクが正しいか、送信者に確認してください',
      retryable
        ? <Button variant="primary" full loading={loading} onClick={() => { void load(); }}>再試行</Button>
        : undefined,
    ));
  }

  const headerCard = (
    <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
      <div className="flex items-center gap-2">
        <div className="rounded-xl flex items-center justify-center flex-shrink-0" style={{ width: 36, height: 36, backgroundColor: 'var(--color-indigo-50)' }}>
          <ClipboardList className="w-5 h-5" style={{ color: 'var(--color-indigo-600)' }} />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="text-gray-900 break-words" style={{ fontSize: 20, fontWeight: 700 }}>{survey.title || '（無題のアンケート）'}</h1>
          {!!survey.organizationName && <p className="text-xs text-gray-500">{survey.organizationName}</p>}
        </div>
      </div>
      {!!survey.description && (
        <p className="text-sm text-gray-700 whitespace-pre-wrap break-words mt-2">{survey.description}</p>
      )}
      {!!settings.deadline && (
        <p className="text-xs text-gray-500 mt-2">{`締切 ${formatDateTimeJa(settings.deadline)}`}</p>
      )}
      <p className="text-xs text-gray-500 mt-1">* は必須項目です</p>
    </div>
  );

  // ---- 公開リンク OFF
  if (publicDisabled) {
    return wrap(
      <>
        {headerCard}
        {stateCard(
          <Lock className="w-16 h-16" />,
          'このアンケートはアプリ内でのみ回答できます',
          'このリンクからの回答は受け付けていません。アプリから回答してください',
        )}
      </>,
    );
  }

  // ---- 締切 / 受付停止
  if (closed && phase !== 'summary') {
    return wrap(
      <>
        {headerCard}
        {deadlinePassed
          ? stateCard(
            <Lock className="w-16 h-16" />,
            'このアンケートは締め切られました',
            settings.deadline ? `締切 ${formatDateTimeJa(settings.deadline)}` : undefined,
            settings.show_summary_to_respondents && stored
              ? <Button variant="subtle" full onClick={() => { void openSummary(); }}>集計を見る</Button>
              : undefined,
          )
          : stateCard(
            <Pause className="w-16 h-16" />,
            '現在このアンケートは回答を受け付けていません',
            undefined,
            settings.show_summary_to_respondents && stored
              ? <Button variant="subtle" full onClick={() => { void openSummary(); }}>集計を見る</Button>
              : undefined,
          )}
      </>,
    );
  }

  // ---- 集計（回答者向けモード。質問ごとのみ・自由記述と名前は出さない）
  if (phase === 'summary') {
    return wrap(
      <>
        {headerCard}
        <Banner tone="info">質問ごとの集計のみ表示しています</Banner>
        {summaryLoading && !summary ? (
          <div className="bg-white rounded-2xl shadow-lg p-4 flex items-center justify-center">
            <Loader2 className="w-8 h-8 animate-spin text-indigo-600" />
          </div>
        ) : (
          <>
            <p className="text-sm text-gray-600">{`回答 ${summary ? summary.total : 0} 件`}</p>
            {(summary ? summary.summaries : []).map((s) => {
              const item = questions.find((q) => q.id === s.itemId);
              if (!item || item.type === 'file') return null;
              const body = renderSummaryBody(item, s);
              return (
                <div key={s.itemId} className="bg-white rounded-2xl shadow-lg p-4">
                  <p className="text-gray-900 break-words" style={{ fontSize: 15, fontWeight: 600 }}>{item.title || '（無題の質問）'}</p>
                  <p className="text-xs text-gray-500 mt-1">{`${s.answered} 件の回答`}</p>
                  {!!body && <div style={{ marginTop: 12 }}>{body}</div>}
                </div>
              );
            })}
          </>
        )}
        <Button variant="secondary" full onClick={() => setPhase(doneResponseId ? 'done' : 'form')}>戻る</Button>
      </>,
    );
  }

  // ---- 送信完了
  if (phase === 'done') {
    return wrap(
      <>
        {headerCard}
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 text-center">
          <CheckCircle2 className="w-16 h-16 mx-auto" style={{ color: '#16a34a' }} />
          <p className="text-gray-900 mt-2" style={{ fontSize: 17, fontWeight: 700 }}>
            {doneIsUpdate ? '回答を更新しました' : '回答を送信しました'}
          </p>
          <p className="text-sm text-gray-600 whitespace-pre-wrap break-words mt-1">
            {settings.confirmation_message || '回答を送信しました。ありがとうございました。'}
          </p>
          <div className="space-y-2 mt-4">
            {!!settings.show_summary_to_respondents && (
              <Button variant="subtle" full onClick={() => { void openSummary(); }}>集計を見る</Button>
            )}
            {!!settings.allow_edit_after_submit && !!doneEditToken && !!doneResponseId && !closed && (
              <Button
                variant="secondary"
                full
                onClick={() => { void startEdit({ responseId: doneResponseId, editToken: doneEditToken, submittedAt: new Date().toISOString() }); }}
              >
                回答を編集する
              </Button>
            )}
            <Button variant="primary" full onClick={exit}>アプリを開く</Button>
          </div>
        </div>
      </>,
    );
  }

  // ---- この端末から回答済み（編集不可）
  if (stored && !settings.allow_edit_after_submit && !startedNew && !editing) {
    return wrap(
      <>
        {headerCard}
        {stateCard(
          <CheckCircle2 className="w-16 h-16" />,
          'この端末から回答済みです',
          'ご協力ありがとうございました。',
          settings.show_summary_to_respondents
            ? <Button variant="subtle" full onClick={() => { void openSummary(); }}>集計を見る</Button>
            : undefined,
        )}
      </>,
    );
  }

  // ---- 回答フォーム
  return wrap(
    <>
      {headerCard}

      {showRevisitBanner && stored && (
        <Banner
          tone="info"
          action={canEditStored ? (
            <Button size="sm" variant="subtle" onClick={() => { void startEdit(stored); }}>回答を編集</Button>
          ) : undefined}
        >
          {`この端末から ${formatDateTimeJa(stored.submittedAt)} に回答済みです`}
        </Banner>
      )}
      {showRevisitBanner && stored && !settings.limit_one_response && (
        <Button size="sm" variant="secondary" onClick={() => setStartedNew(true)}>新しく回答する</Button>
      )}

      {asApp ? (
        <p className="text-xs text-gray-500 flex items-center gap-1">
          <User className="w-3 h-3 flex-shrink-0" />
          <span className="truncate">{`${viewer?.name || 'ログイン中のアカウント'} として回答します`}</span>
        </p>
      ) : (
        <p className="text-xs text-gray-500 flex items-center gap-1">
          <User className="w-3 h-3 flex-shrink-0" />
          入力したお名前が作成者に表示されます
        </p>
      )}

      {!!submitError && (
        <Banner
          tone="error"
          action={submitError === 'すでに回答済みです' && canEditStored && stored ? (
            <Button size="sm" variant="subtle" onClick={() => { void startEdit(stored); }}>回答を編集</Button>
          ) : undefined}
        >
          {submitError}
        </Banner>
      )}

      <RespondFlow
        key={flowKey}
        schema={survey.schema}
        settings={settings}
        mode="public"
        initialAnswers={editing ? editing.answers : undefined}
        draftKey={editing ? `${token}:edit` : token}
        respondent={{
          name,
          email,
          askName: !asApp,
          askEmail: !asApp && !!settings.collect_email,
          onChange: (v) => { setName(v.name); setEmail(v.email); },
        }}
        submitting={submitting}
        submitLabel={editing ? '回答を更新' : '送信'}
        onSubmit={handleSubmit}
        uploadFile={uploadFile}
        fieldErrors={fieldErrors}
      />

      <div className="text-center" style={{ paddingBottom: 24 }}>
        <button type="button" onClick={exit} className="text-sm text-gray-500" style={{ minHeight: 44, padding: '0 8px' }}>
          アプリを開く
        </button>
      </div>
    </>,
  );
}

// ============================================================
// 集計カードの本体（回答者向けモード）
// ============================================================
function renderSummaryBody(item: SurveyItem, summary: QuestionSummary): React.ReactNode {
  switch (item.type) {
    case 'single':
    case 'multiple':
    case 'dropdown':
      return <BarList counts={summary.counts || []} total={summary.answered} />;
    case 'linear_scale':
      return (
        <Histogram
          distribution={summary.distribution || []}
          average={summary.average ?? null}
          minLabel={item.scale_min_label}
          maxLabel={item.scale_max_label}
        />
      );
    case 'rating':
      return (
        <Histogram
          distribution={summary.distribution || []}
          average={summary.average ?? null}
          icon={item.rating_icon || 'star'}
        />
      );
    case 'grid_single':
    case 'grid_multiple':
    case 'legacy_schedule':
      return (
        <GridHeatmap
          rows={item.rows || []}
          columns={
            item.columns && item.columns.length
              ? item.columns
              : (item.type === 'legacy_schedule' ? LEGACY_SCHEDULE_COLUMNS : [])
          }
          grid={summary.grid || {}}
          total={summary.answered}
        />
      );
    default:
      // 記述式・日付・時刻は件数だけ（カード見出しの「{n} 件の回答」で足りる）
      return null;
  }
}

export default SurveyResponse;
