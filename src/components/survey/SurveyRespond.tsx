/**
 * アプリ内回答の全画面ラッパー（取得・締切/対象外・回答済み・編集・完了画面）
 *
 * 契約: docs/specs/survey-rebuild-frontend.md §4 / UX: docs/specs/survey-rebuild-ux.md §3
 *
 * 制約（必読）:
 *  - 履歴（ハードウェア戻る）は SurveyApp が `useBackButtonClose(view === 'respond', closeRespond)`
 *    で登録する。このファイルでは history を触らない・ConfirmDialog も出さない
 *    （戻る＝即閉じる。入力は sessionStorage に退避されるので失われない）。
 *  - ナビ（戻る/次へ/送信）は RespondFlow から onNavChange で受け取り、FullScreenView の
 *    フッターに描く。キーボード表示中はフッターが隠れるので本文末尾に同じボタンを描く（UX §3.4）。
 *  - window.scrollTo は使わない（スクローラは FullScreenView の body）。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, ClipboardList, ExternalLink, EyeOff, Lock, User } from 'lucide-react';
import type { Answers, Survey, SurveyResponse } from './schema';
import { isEffectivelyClosed } from './schema';
import {
  ApiError,
  getMyResponse,
  getSurvey,
  submitResponse,
  updateMyResponse,
  uploadAnswerFile,
} from './api';
import {
  Banner,
  Button,
  EmptyState,
  FullScreenView,
  Spinner,
  ViewHeader,
  formatDateTimeJa,
  openExternal,
  toast,
  useLockedViewport,
} from './ui';
import { RespondFlow } from './RespondFlow';
import type { RespondNavState } from './RespondFlow';

// ============================================================
// 純関数（フックより前に置く＝ TDZ 対策）
// ============================================================

type SubmitErrorKind = 'network' | 'closed' | 'duplicate' | 'validation' | 'noedit';

interface SubmitErrorState {
  kind: SubmitErrorKind;
  message: string;
  responseId?: string;
}

/** 送信失敗の種別を HTTP ステータス / 文言から判定（UX §3.6） */
function classifySubmitError(err: unknown): SubmitErrorState {
  if (err instanceof ApiError) {
    if (err.fieldErrors && Object.keys(err.fieldErrors).length) {
      return { kind: 'validation', message: err.message || '入力内容を確認してください' };
    }
    if (err.status === 409) {
      return { kind: 'duplicate', message: 'すでに回答済みです', responseId: err.responseId };
    }
    if (err.status === 410 || (err.status === 400 && err.message.includes('締め切')) || (err.status === 403 && err.message.includes('締め切'))) {
      return { kind: 'closed', message: 'このアンケートは締め切られました' };
    }
    if (err.status === 403 && err.message.includes('編集')) {
      return { kind: 'noedit', message: '回答の編集は許可されていません' };
    }
    if (err.status >= 400 && err.status < 500) {
      return { kind: 'network', message: err.message };
    }
  }
  return {
    kind: 'network',
    message: '送信できませんでした。通信状況を確認してもう一度お試しください。入力内容はこの端末に保存されています',
  };
}

/** 読み込み失敗の文言（UX §2.15 / §3） */
function loadErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 404) return 'アンケートが見つかりません';
    if (err.status === 403) return err.message || 'このアンケートを開く権限がありません';
    return err.message || 'アンケートを読み込めませんでした';
  }
  return 'アンケートを読み込めませんでした';
}

/** 送信先メンバーに含まれるか（サーバーの isTargeted と同じ判定） */
function isTargeted(survey: Survey, userId: string): boolean {
  const s = survey.settings;
  if (s.target_type !== 'members') return true;
  if (survey.created_by && survey.created_by === userId) return true;
  return (s.target_members || []).includes(userId);
}

// ============================================================
// Props
// ============================================================
export interface SurveyRespondProps {
  organizationId: string;
  surveyId: string;
  currentUserId: string;
  currentUserName: string;
  /** ヘッダーに出す団体名（他団体のアンケートは survey.organization_name を優先） */
  organizationName?: string;
  /** 一覧キャッシュの Survey（schema 込み）。あれば即描画してから再取得する */
  initialSurvey?: Survey | null;
  onClose: () => void;
  onSubmitted: (surveyId: string) => void;
  /** 完了画面・回答済みカードの「集計を見る」。未指定なら出さない */
  onViewResults?: (surveyId: string) => void;
}

// ============================================================
// 本体
// ============================================================
export function SurveyRespond({
  organizationId,
  surveyId,
  currentUserId,
  currentUserName,
  organizationName,
  initialSurvey,
  onClose,
  onSubmitted,
  onViewResults,
}: SurveyRespondProps) {
  const [survey, setSurvey] = useState<Survey | null>(initialSurvey && initialSurvey.schema ? initialSurvey : null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  /** 編集対象の回答（null なら新規回答） */
  const [editing, setEditing] = useState<SurveyResponse | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<SubmitErrorState | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string> | undefined>(undefined);
  const [done, setDone] = useState(false);
  const [doneIsUpdate, setDoneIsUpdate] = useState(false);
  const [lastAnswers, setLastAnswers] = useState<Answers | null>(null);
  const [lastResponseId, setLastResponseId] = useState<string | null>(null);
  const [nav, setNav] = useState<RespondNavState | null>(null);
  const [sectionInfo, setSectionInfo] = useState<{ index: number; total: number }>({ index: 0, total: 1 });
  /** RespondFlow を作り直すためのキー（新規 → 編集の切り替え時） */
  const [flowKey, setFlowKey] = useState('new');

  const { keyboardOpen } = useLockedViewport();
  const bodyRef = useRef<HTMLDivElement | null>(null);

  // ---- 取得
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getSurvey(organizationId, surveyId);
      const s = res.survey;
      setSurvey(s);
      setLoadError(null);
      const closed = s.is_effectively_closed ?? isEffectivelyClosed(s);
      if (s.has_responded && s.settings.allow_edit_after_submit && !closed) {
        try {
          const mine = await getMyResponse(organizationId, surveyId);
          if (mine.response) {
            setEditing(mine.response);
            setFlowKey(`edit:${mine.response.id}`);
          }
        } catch {
          /* 編集用の初期値が取れなくても回答済みカードは出せる */
        }
      }
    } catch (e) {
      setLoadError(loadErrorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [organizationId, surveyId]);

  useEffect(() => { void load(); }, [load]);

  // ---- 派生値
  const settings = survey ? survey.settings : null;
  const closed = survey ? (survey.is_effectively_closed ?? isEffectivelyClosed(survey)) : false;
  const isGoogle = !!survey && survey.source_type === 'google_form';
  const targeted = !!survey && isTargeted(survey, currentUserId);
  const canRespondNow = !!settings && settings.allow_app_response && targeted && !closed;
  const answered = !!survey && !!survey.has_responded;
  const canViewResults = !!survey && (!!survey.can_view_results || !!settings?.show_summary_to_respondents);
  const showResultsButton = !!onViewResults && canViewResults;

  /** 回答フォームを出す条件（未回答 or 編集中） */
  const showForm = !!survey && canRespondNow && (!answered || !!editing) && !done;

  const headerTitle = survey ? (survey.title || '（無題のアンケート）') : 'アンケート';
  const orgName = (survey && survey.organization_name) || organizationName || '';
  const headerSubtitle = editing
    ? `${formatDateTimeJa(editing.submitted_at)} に回答`
    : (orgName || undefined);

  const draftKey = useMemo(
    () => (editing ? `kw-survey-draft:${organizationId}:${surveyId}:edit` : `kw-survey-draft:${organizationId}:${surveyId}`),
    [editing, organizationId, surveyId],
  );

  const initialAnswers = useMemo<Answers | undefined>(
    () => (editing ? editing.answers : undefined),
    [editing],
  );

  // ---- 送信
  const handleSubmit = useCallback(async (answers: Answers) => {
    if (!survey) return;
    setSubmitting(true);
    setSubmitError(null);
    setFieldErrors(undefined);
    try {
      const isUpdate = !!editing;
      if (editing) {
        await updateMyResponse(organizationId, survey.id, editing.id, answers);
        toast('回答を更新しました', { tone: 'success' });
        setLastResponseId(editing.id);
      } else {
        const res = await submitResponse(organizationId, survey.id, answers);
        toast('回答を送信しました', { tone: 'success' });
        setLastResponseId(res.responseId || null);
      }
      setLastAnswers(answers);
      setDoneIsUpdate(isUpdate);
      setDone(true);
      setSurvey((prev) => (prev ? { ...prev, has_responded: true } : prev));
      onSubmitted(survey.id);
    } catch (e) {
      const info = classifySubmitError(e);
      setSubmitError(info);
      if (info.kind === 'validation' && e instanceof ApiError && e.fieldErrors) setFieldErrors(e.fieldErrors);
      else toast(info.message, { tone: 'error' });
      // 途中保存を残すため RespondFlow には失敗として伝える
      throw e;
    } finally {
      setSubmitting(false);
    }
  }, [survey, editing, organizationId, onSubmitted]);

  const uploadFile = useCallback(
    (itemId: string, file: File) => uploadAnswerFile(organizationId, surveyId, itemId, file).then((r) => r.file),
    [organizationId, surveyId],
  );

  const handleSectionChange = useCallback((info: { index: number; total: number; path: string[] }) => {
    setSectionInfo({ index: info.index, total: info.total });
  }, []);

  const handleNavChange = useCallback((n: RespondNavState) => { setNav(n); }, []);

  /** 完了画面から「回答を編集」 */
  const startEditFromDone = useCallback(async () => {
    if (!survey) return;
    try {
      const mine = await getMyResponse(organizationId, survey.id);
      if (mine.response) {
        setEditing(mine.response);
        setFlowKey(`edit:${mine.response.id}`);
      } else if (lastResponseId && lastAnswers) {
        setEditing({
          id: lastResponseId,
          survey_id: survey.id,
          user_id: currentUserId,
          respondent_name: currentUserName,
          respondent_email: null,
          respondent_organization_id: organizationId,
          respondent_organization_name: null,
          channel: 'app',
          answers: lastAnswers,
          submitted_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
        setFlowKey(`edit:${lastResponseId}`);
      }
      setDone(false);
      setSubmitError(null);
      setFieldErrors(undefined);
    } catch {
      toast('通信できませんでした。しばらくしてからお試しください', { tone: 'error' });
    }
  }, [survey, organizationId, lastResponseId, lastAnswers, currentUserId, currentUserName]);

  /** 409（すでに回答済み）から編集へ */
  const startEditFromDuplicate = useCallback(async () => {
    if (!survey) return;
    try {
      const mine = await getMyResponse(organizationId, survey.id);
      if (!mine.response) { toast('回答が見つかりませんでした', { tone: 'error' }); return; }
      setEditing(mine.response);
      setFlowKey(`edit:${mine.response.id}`);
      setSubmitError(null);
      setFieldErrors(undefined);
    } catch {
      toast('通信できませんでした。しばらくしてからお試しください', { tone: 'error' });
    }
  }, [survey, organizationId]);

  // ============================================================
  // 本文の組み立て
  // ============================================================
  const transparency = (() => {
    if (!settings) return null;
    if (settings.anonymous_results) {
      return (
        <p className="text-xs text-gray-500 flex items-center gap-1">
          <EyeOff className="w-3 h-3 flex-shrink-0" />
          匿名で集計されます（名前は表示されません）
        </p>
      );
    }
    return (
      <p className="text-xs text-gray-500 flex items-center gap-1">
        <User className="w-3 h-3 flex-shrink-0" />
        <span className="truncate">{`回答者: ${currentUserName}（作成者に表示されます）`}</span>
      </p>
    );
  })();

  const submitBanner = submitError && submitError.kind !== 'validation' ? (
    <Banner
      tone="error"
      action={
        submitError.kind === 'duplicate' && settings?.allow_edit_after_submit ? (
          <Button size="sm" variant="subtle" onClick={() => { void startEditFromDuplicate(); }}>回答を編集</Button>
        ) : submitError.kind === 'network' ? (
          <Button size="sm" variant="secondary" onClick={() => nav?.next()} disabled={submitting}>再試行</Button>
        ) : undefined
      }
    >
      {submitError.message}
    </Banner>
  ) : null;

  const renderNav = (padded: boolean) => (nav ? (
    <div className={padded ? 'flex gap-2 px-4 py-3' : 'flex gap-2'}>
      {nav.canBack ? (
        <Button variant="secondary" onClick={nav.back} disabled={nav.submitting} className="flex-shrink-0">戻る</Button>
      ) : (
        <div className="flex-shrink-0" style={{ width: 1 }} />
      )}
      <Button variant="primary" className="flex-1" onClick={nav.next} loading={nav.submitting} disabled={nav.disabled}>
        {nav.label}
      </Button>
    </div>
  ) : null);

  const closedFooter = (
    <div className="px-4 py-3">
      <Button variant="primary" full onClick={onClose}>一覧に戻る</Button>
    </div>
  );

  const footer = !showForm
    ? undefined
    : submitError && submitError.kind === 'closed'
      ? closedFooter
      : (renderNav(true) || undefined);

  // 完了画面（本文を差し替え、フッターは出さない）
  const doneBody = (
    <div className="bg-white rounded-2xl shadow-lg p-4 text-center">
      <CheckCircle2 className="w-16 h-16 mx-auto" style={{ color: '#16a34a' }} />
      <p className="text-gray-900 mt-2" style={{ fontSize: 17, fontWeight: 700 }}>
        {doneIsUpdate ? '回答を更新しました' : '回答を送信しました'}
      </p>
      <p className="text-sm text-gray-600 whitespace-pre-wrap break-words mt-1">
        {(settings && settings.confirmation_message) || '回答を送信しました。ありがとうございました。'}
      </p>
      <div className="space-y-2 mt-4">
        {showResultsButton && survey && (
          <Button variant="subtle" full onClick={() => onViewResults && onViewResults(survey.id)}>集計を見る</Button>
        )}
        {!!settings?.allow_edit_after_submit && !closed && (
          <Button variant="secondary" full onClick={() => { void startEditFromDone(); }}>回答を編集</Button>
        )}
        <Button variant="primary" full onClick={onClose}>閉じる</Button>
      </div>
    </div>
  );

  // 状態カード（締切 / 対象外 / 回答済み / 取得失敗）
  const stateBody = (() => {
    if (loadError) {
      return (
        <EmptyState
          icon={<AlertCircle className="w-16 h-16" />}
          title="アンケートを読み込めませんでした"
          text={loadError}
          action={<Button variant="primary" onClick={() => { void load(); }}>再試行</Button>}
        />
      );
    }
    if (!survey) return null;

    if (isGoogle) {
      const formUrl = survey.google_form?.form_url || '';
      return (
        <EmptyState
          icon={<ClipboardList className="w-16 h-16" />}
          title="このアンケートは Google フォームで回答します"
          text="回答は Google フォーム側で受け付けています"
          action={
            <div className="flex gap-2">
              {!!formUrl && (
                <Button variant="primary" icon={<ExternalLink className="w-4 h-4" />} onClick={() => openExternal(formUrl)}>
                  フォームを開く
                </Button>
              )}
              <Button variant="secondary" onClick={onClose}>閉じる</Button>
            </div>
          }
        />
      );
    }

    if (closed) {
      const deadline = settings?.deadline ? `締切 ${formatDateTimeJa(settings.deadline)}` : undefined;
      return (
        <EmptyState
          icon={<Lock className="w-16 h-16" />}
          title="このアンケートは締め切られました"
          text={deadline}
          action={
            <div className="flex gap-2">
              {showResultsButton && (
                <Button variant="subtle" onClick={() => onViewResults && onViewResults(survey.id)}>集計を見る</Button>
              )}
              <Button variant="secondary" onClick={onClose}>閉じる</Button>
            </div>
          }
        />
      );
    }

    if (!targeted || !settings?.allow_app_response) {
      return (
        <EmptyState
          icon={<Lock className="w-16 h-16" />}
          title={targeted ? 'このアンケートはアプリ内から回答できません' : 'このアンケートの回答対象者ではありません'}
          text={targeted ? '作成者から共有されたリンクから回答してください' : undefined}
          action={
            <div className="flex gap-2">
              {showResultsButton && (
                <Button variant="subtle" onClick={() => onViewResults && onViewResults(survey.id)}>集計を見る</Button>
              )}
              <Button variant="secondary" onClick={onClose}>閉じる</Button>
            </div>
          }
        />
      );
    }

    // 回答済み（編集不可）
    return (
      <div className="bg-white rounded-2xl shadow-lg p-4 text-center">
        <CheckCircle2 className="w-16 h-16 mx-auto" style={{ color: '#16a34a' }} />
        <p className="text-gray-900 mt-2" style={{ fontSize: 17, fontWeight: 700 }}>回答済みです</p>
        <p className="text-sm text-gray-600 mt-1">このアンケートには回答済みです。ご協力ありがとうございました。</p>
        <div className="space-y-2 mt-4">
          {showResultsButton && (
            <Button variant="subtle" full onClick={() => onViewResults && onViewResults(survey.id)}>集計を見る</Button>
          )}
          <Button variant="primary" full onClick={onClose}>閉じる</Button>
        </div>
      </div>
    );
  })();

  const showCounter = showForm && sectionInfo.total > 1;

  return (
    <FullScreenView
      bodyRef={bodyRef}
      header={
        <ViewHeader
          onBack={onClose}
          title={headerTitle}
          subtitle={headerSubtitle}
          right={showCounter ? <span className="text-xs text-gray-500">{`${sectionInfo.index + 1} / ${sectionInfo.total}`}</span> : null}
        />
      }
      footer={footer}
    >
      <div className="space-y-4" style={{ maxWidth: 720, margin: '0 auto', padding: '16px 16px 32px' }}>
        {loading && !survey ? (
          <div className="flex items-center justify-center" style={{ minHeight: 240 }}>
            <Spinner />
          </div>
        ) : done ? (
          doneBody
        ) : showForm && survey ? (
          <>
            {transparency}
            {submitBanner}
            <RespondFlow
              key={flowKey}
              schema={survey.schema}
              settings={survey.settings}
              mode="app"
              initialAnswers={initialAnswers}
              draftKey={draftKey}
              submitting={submitting}
              submitLabel={editing ? '回答を更新' : '送信'}
              onSubmit={handleSubmit}
              uploadFile={uploadFile}
              onSectionChange={handleSectionChange}
              fieldErrors={fieldErrors}
              navPlacement="none"
              onNavChange={handleNavChange}
            />
            {keyboardOpen && submitError?.kind !== 'closed' && renderNav(false)}
          </>
        ) : (
          stateBody
        )}
      </div>
    </FullScreenView>
  );
}

export default SurveyRespond;
