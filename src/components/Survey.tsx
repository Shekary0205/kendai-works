import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  ClipboardList, Plus, Loader2, X, ChevronRight, Check, BarChart3, Trash2, Share2, Building2, UserPlus,
  ChevronLeft, Lock, MoreHorizontal, Search, ArrowUp, ArrowDown, Copy, Download, PenLine,
} from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { useScrollMemory } from '../hooks/useScrollMemory';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { usePcLayout } from '../hooks/usePcLayout';
import { PcPageHead, pcWide } from './PcPageHead';
import { PcMenuButton } from './PcMenuButton';
import { ConfirmDialog } from './ConfirmDialog';
import { kwToast } from '../utils/kwToast';
import { projectId } from '../utils/supabase/info';
import { MemberSearchInput, useMemberSearch } from './MemberSearchInput';
import { getCached, writeCache, updateCachedData } from '../utils/dataCache';

interface ShareMember {
  id: string;
  name: string;
  profileImageUrl?: string;
  organizationName?: string;
}

interface SurveyProps {
  organizationName: string;
  organizationId: string;
  currentUserId: string;
  currentUserName: string;
  onBack: () => void;
  onSurveyResponded?: (surveyId: string) => void;
  // 締め切り時に、Dashboard 側で該当アンケートの未読通知を既読化するための
  // コールバック (ホームの未回答アンケートカードと more タブの未読バッジを
  // 即時に更新するのに使用)
  onSurveyClosed?: (surveyId: string) => void;
  initialSurveyId?: string | null;
  onInitialSurveyHandled?: () => void;
  organizationMembers?: { id: string; name: string }[];
}

type QuestionType = 'text' | 'single' | 'multiple';

interface SurveyQuestion {
  id: string;
  type: QuestionType;
  question: string;
  options?: string[];
  required: boolean;
}

interface SurveySection {
  id: string;
  title: string;
  // 'schedule' は以前のアンケートにだけある日程調整セクション (今は作れない。結果の表示だけ残す)
  type?: 'normal' | 'schedule';
  questions: SurveyQuestion[];
  schedule_slots?: string[];
}

interface Survey {
  id: string;
  title: string;
  description?: string;
  survey_type?: 'general' | 'schedule';
  sections: SurveySection[];
  created_by: string;
  created_by_name: string;
  created_at: string;
  is_active: boolean;
  closed_at?: string;
  response_count: number;
  has_responded?: boolean;
  is_shared?: boolean;
  source_organization_id?: string;
  source_organization_name?: string;
  result_viewers?: string[];
  // アプリ内回答を受け付けるか
  allow_app_response?: boolean;
  // 匿名で回答を集めるか（未設定は記名）
  anonymous?: boolean;
  // 表示先（'all' = 全員 / 'members' = 指定メンバー）
  target_type?: 'all' | 'orgs' | 'members';
  target_members?: string[];
}

interface SurveyResponse {
  id: string;
  survey_id: string;
  user_id: string;
  user_name: string;
  user_avatar_url?: string;
  organization_id?: string;
  organization_name?: string;
  answers: { [questionId: string]: string | string[] };
  submitted_at: string;
}

type View = 'list' | 'create' | 'detail';
type ListFilter = 'all' | 'todo' | 'open' | 'closed' | 'mine';

const TYPE_LABEL: Record<QuestionType, string> = { text: '記述式', single: '単一選択', multiple: '複数選択' };
const API = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;
// 記述式の回答は最初にこの件数だけ出し、残りは「すべて表示」で開く
const TEXT_PREVIEW = 5;

let idSeq = 0;
const newId = (prefix: string) => `${prefix}-${Date.now()}-${++idSeq}`;
const newQuestion = (type: QuestionType): SurveyQuestion => ({
  id: newId('question'), type, question: '', options: type !== 'text' ? ['', ''] : undefined, required: false,
});
const newSection = (): SurveySection => ({ id: newId('section'), title: '', questions: [] });

export function Survey({ organizationName: _organizationName, organizationId, currentUserId, currentUserName: _currentUserName, onBack, onSurveyResponded, onSurveyClosed, initialSurveyId, onInitialSurveyHandled, organizationMembers = [] }: SurveyProps) {
  // アンケート一覧のキャッシュURL（即時表示用）
  const surveyListUrl = `${API}/surveys/${organizationId}`;
  // キャッシュがあれば即描画し、ローディングスピナーを出さない（裏で最新を取得）
  const [surveys, setSurveys] = useState<Survey[]>(() => getCached<Survey[]>(surveyListUrl)?.data ?? []);
  const [loading, setLoading] = useState(() => !getCached(surveyListUrl));
  const isPc = usePcLayout();
  const toast = { show: (m: string, kind: 'ok' | 'error' = 'ok') => kwToast(m, kind === 'error' ? 'error' : 'info') };
  const supabase = createClient();

  // ---- 画面の切り替え ----
  // スマホ: 一覧 → 中身(detail) / 作成。PC: 一覧の右に中身を出し、作成だけ画面を切り替える
  const [view, setViewState] = useState<View>('list');
  const [dir, setDir] = useState<'fwd' | 'back'>('fwd');
  const listScrollRef = useRef(0);
  const viewRef = useRef<View>('list');
  viewRef.current = view;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedSurvey = surveys.find(s => s.id === selectedId) || null;
  // 中身の画面で回答フォームを出しているか
  const [answering, setAnswering] = useState(false);
  const scrollMemoryRef = useScrollMemory<HTMLDivElement>(view);

  // 一覧の検索と絞り込み
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ListFilter>('all');

  // 結果
  const [responses, setResponses] = useState<SurveyResponse[]>([]);
  const [responsesLoading, setResponsesLoading] = useState(false);
  const [resultMode, setResultMode] = useState<'byQuestion' | 'byPerson'>('byQuestion');
  const [expandedTexts, setExpandedTexts] = useState<Record<string, boolean>>({});

  // 作成
  const [newSurveyTitle, setNewSurveyTitle] = useState('');
  const [newSurveyDescription, setNewSurveyDescription] = useState('');
  const [newSurveySections, setNewSurveySections] = useState<SurveySection[]>(() => [newSection()]);
  const [isCreating, setIsCreating] = useState(false);
  const [targetType, setTargetType] = useState<'all' | 'members'>('all');
  const [targetMemberIds, setTargetMemberIds] = useState<string[]>([]);
  const targetSearch = useMemberSearch(organizationId);
  const viewerSearch = useMemberSearch(organizationId);
  const [allowAppResponse, setAllowAppResponse] = useState(true);
  const [anonymous, setAnonymous] = useState(false);
  // 送信しようとして足りなかった項目に印を付ける
  const [showErrors, setShowErrors] = useState(false);

  // 回答
  const [answers, setAnswers] = useState<{ [questionId: string]: string | string[] }>({});
  const [submittingResponse, setSubmittingResponse] = useState(false);
  const [missingIds, setMissingIds] = useState<string[]>([]);

  // 回答閲覧者
  const [showViewerModal, setShowViewerModal] = useState(false);
  const viewerModal = useAnimatedModal(showViewerModal, () => setShowViewerModal(false));
  const [viewerMembers, setViewerMembers] = useState<ShareMember[]>([]);
  const [selectedViewers, setSelectedViewers] = useState<string[]>([]);
  const [viewerLoading, setViewerLoading] = useState(false);
  const [viewerSaving, setViewerSaving] = useState(false);

  // スマホの「…」操作シート (対象のアンケートID)
  const [actionSurveyId, setActionSurveyId] = useState<string | null>(null);
  const actionModal = useAnimatedModal(actionSurveyId !== null, () => setActionSurveyId(null));
  const [copiedSurveyId, setCopiedSurveyId] = useState<string | null>(null);

  // 確認の窓 (ブラウザ標準の confirm の代わり)
  const [confirmState, setConfirmState] = useState<{ title: string; message: string; confirmText: string; danger?: boolean; onConfirm: () => void; onCancel?: () => void } | null>(null);

  const getSession = async () => (await supabase.auth.getSession()).data.session;
  const surveyOrgIdOf = (s: Survey) => (s.is_shared && s.source_organization_id ? s.source_organization_id : organizationId);

  // ---- 取得 ----
  const fetchSurveys = async () => {
    try {
      const session = await getSession();
      if (!session) return;
      const response = await fetch(surveyListUrl, { headers: { Authorization: `Bearer ${session.access_token}` } });
      const result = await response.json();
      if (response.ok && result.success) {
        const list = result.surveys || [];
        setSurveys(list);
        writeCache(surveyListUrl, list);
      }
    } catch (error) {
      console.error('Failed to fetch surveys:', error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { fetchSurveys(); }, [organizationId]);

  // 更新ボタン/プルダウン更新で再取得
  useEffect(() => {
    const onRefresh = () => fetchSurveys();
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [organizationId]);

  const fetchResponses = async (survey: Survey) => {
    setResponsesLoading(true);
    setResponses([]);
    try {
      const session = await getSession();
      if (!session) return;
      const response = await fetch(`${API}/surveys/${surveyOrgIdOf(survey)}/${survey.id}/responses`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      const result = await response.json();
      if (response.ok && result.success) setResponses(result.responses || []);
    } catch (error) {
      console.error('Failed to fetch responses:', error);
    } finally {
      setResponsesLoading(false);
    }
  };

  // ---- 権限 ----
  const canViewResults = (s: Survey) => s.created_by === currentUserId || (s.result_viewers || []).includes(currentUserId);
  const canAnswer = (s: Survey) => s.allow_app_response !== false && s.is_active !== false && s.survey_type !== 'schedule';
  const isOwner = (s: Survey) => s.created_by === currentUserId;

  // ---- 移動 ----
  const pushHistory = (v: View) => {
    try { window.history.pushState({ ...(window.history.state || {}), surveyView: v }, '', window.location.href); } catch {}
  };
  const goTo = (v: View) => {
    if (viewRef.current === 'list') listScrollRef.current = window.scrollY;
    if (v !== 'list' && viewRef.current === 'list') pushHistory(v);
    setDir('fwd');
    setViewState(v);
    requestAnimationFrame(() => window.scrollTo(0, 0));
  };
  // 実際に一覧へ戻す (履歴は呼び出し側で扱う)
  const landOnList = () => {
    setDir('back');
    setViewState('list');
    setAnswering(false);
    setMissingIds([]);
    if (!isPc) setSelectedId(null);
    const y = listScrollRef.current;
    requestAnimationFrame(() => window.scrollTo(0, y));
  };

  // 作成の入力があるか (途中で戻るときに確認する)
  const createDirty = newSurveyTitle.trim() !== '' || newSurveyDescription.trim() !== ''
    || newSurveySections.some(s => s.title.trim() !== '' || s.questions.length > 0);
  const answerDirty = Object.values(answers).some(a => (Array.isArray(a) ? a.length > 0 : !!a && a.trim() !== ''));
  const dirtyRef = useRef(false);
  dirtyRef.current = (view === 'create' && createDirty) || (answering && answerDirty);

  const askDiscard = (then: () => void) => {
    const isCreate = viewRef.current === 'create';
    setConfirmState({
      title: isCreate ? '作成をやめますか' : '回答をやめますか',
      message: isCreate ? '入力した内容は消えます。' : '入力した回答は送信されずに消えます。',
      confirmText: 'やめる',
      danger: true,
      onConfirm: () => { setConfirmState(null); then(); },
    });
  };

  // 一覧へ戻る (画面の戻るボタン・削除・作成のあとなど)。
  // 先に画面を戻し、積んだ履歴は少し待ってから取り除く (確認の窓が閉じるときの履歴操作と重ならないように)
  const leaveToList = () => {
    if (viewRef.current === 'create') resetCreateForm();
    dirtyRef.current = false;
    landOnList();
    window.setTimeout(() => {
      if ((window.history.state as { surveyView?: string } | null)?.surveyView) {
        try { window.history.back(); } catch {}
      }
    }, 350);
  };

  // ブラウザ・端末の戻る
  useEffect(() => {
    if (view === 'list') return;
    const handler = (e: PopStateEvent) => {
      const st = e.state as { __modalLayer?: boolean; surveyView?: string } | null;
      // 窓の開け閉めの履歴操作 (まだこの画面の履歴の上にいる) は無視する
      if (st?.__modalLayer || st?.surveyView) return;
      if (dirtyRef.current) {
        // 入力中: 確認し、やめないなら履歴を積み直す
        setConfirmState({
          title: viewRef.current === 'create' ? '作成をやめますか' : '回答をやめますか',
          message: viewRef.current === 'create' ? '入力した内容は消えます。' : '入力した回答は送信されずに消えます。',
          confirmText: 'やめる',
          danger: true,
          onConfirm: () => {
            setConfirmState(null);
            if (viewRef.current === 'create') resetCreateForm();
            dirtyRef.current = false;
            landOnList();
          },
          onCancel: () => { window.setTimeout(() => pushHistory(viewRef.current), 350); },
        });
        return;
      }
      if (viewRef.current === 'create') resetCreateForm();
      landOnList();
    };
    window.addEventListener('popstate', handler);
    return () => window.removeEventListener('popstate', handler);
  }, [view]);

  // 画面の「戻る」
  const handleBack = () => {
    if (view === 'list') { onBack(); return; }
    if (dirtyRef.current) askDiscard(leaveToList); else leaveToList();
  };

  const openSurvey = (survey: Survey, opts: { answer?: boolean } = {}) => {
    const proceed = () => {
      setSelectedId(survey.id);
      setAnswers({});
      setMissingIds([]);
      setExpandedTexts({});
      setResultMode('byQuestion');
      setAnswering(!!opts.answer);
      if (canViewResults(survey)) fetchResponses(survey);
      if (!isPc) goTo('detail');
    };
    // PC で回答の入力中に別のアンケートを選んだときは確認する
    if (isPc && answering && answerDirty && survey.id !== selectedId) askDiscard(proceed);
    else proceed();
  };

  // 通知から開く: 回答できるなら回答フォーム、結果を見られるなら結果、それ以外は中身
  useEffect(() => {
    if (initialSurveyId && !loading && surveys.length > 0) {
      const target = surveys.find(s => s.id === initialSurveyId);
      if (target) {
        openSurvey(target, { answer: canAnswer(target) && !target.has_responded && !canViewResults(target) });
      }
      onInitialSurveyHandled?.();
    }
  }, [initialSurveyId, loading, surveys]);

  // ---- 回答閲覧者 ----
  const openViewerModal = async (survey: Survey) => {
    setSelectedId(survey.id);
    setViewerLoading(true);
    viewerSearch.setQuery('');
    setShowViewerModal(true);
    setSelectedViewers(survey.result_viewers || []);
    try {
      const session = await getSession();
      if (!session) return;
      const res = await fetch(`${API}/organizations/${organizationId}/members`, { headers: { Authorization: `Bearer ${session.access_token}` } });
      const r = await res.json();
      setViewerMembers(res.ok && r.members
        ? r.members.filter((m: any) => m.id !== currentUserId).map((m: any) => ({ id: m.id, name: m.name, profileImageUrl: m.profileImageUrl }))
        : []);
    } catch (error) {
      console.error('Failed to fetch members:', error);
    } finally {
      setViewerLoading(false);
    }
  };

  const handleSaveViewers = async () => {
    if (!selectedSurvey || viewerSaving) return;
    setViewerSaving(true);
    try {
      const session = await getSession();
      if (!session) return;
      const res = await fetch(`${API}/surveys/${surveyOrgIdOf(selectedSurvey)}/${selectedSurvey.id}/viewers`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ viewerIds: selectedViewers }),
      });
      const r = await res.json();
      if (res.ok && r.success) {
        setSurveys(prev => prev.map(s => (s.id === selectedSurvey.id ? { ...s, result_viewers: selectedViewers } : s)));
        viewerModal.requestClose();
        toast.show('結果を見られるメンバーを更新しました');
      } else {
        toast.show(r.error || '更新に失敗しました', 'error');
      }
    } catch (error) {
      console.error('Failed to save viewers:', error);
      toast.show('更新に失敗しました', 'error');
    } finally {
      setViewerSaving(false);
    }
  };

  // ---- 回答リンク ----
  const copyToClipboard = async (text: string): Promise<boolean> => {
    try { await navigator.clipboard.writeText(text); return true; } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.focus(); ta.select();
      const ok = document.execCommand('copy'); document.body.removeChild(ta); return ok;
    } catch { return false; }
  };
  // コピーできなかったときにリンクを見せて手で写してもらう窓
  const [linkFallback, setLinkFallback] = useState<string | null>(null);
  const linkModal = useAnimatedModal(linkFallback !== null, () => setLinkFallback(null));

  const handleCopyShareLink = async (survey: Survey) => {
    try {
      const session = await getSession();
      if (!session) { toast.show('ログインし直してください', 'error'); return; }
      const res = await fetch(`${API}/surveys/${organizationId}/${survey.id}/share-link`, {
        method: 'POST', headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
      });
      const r = await res.json();
      if (!res.ok || !r.success) { toast.show(r.error || 'リンクを作れませんでした', 'error'); return; }
      const url = `${window.location.origin}${window.location.pathname}?survey=${r.token}`;
      if (await copyToClipboard(url)) {
        setCopiedSurveyId(survey.id);
        setTimeout(() => setCopiedSurveyId(null), 2000);
        toast.show('回答リンクをコピーしました');
      } else {
        setLinkFallback(url);
      }
    } catch (e) {
      console.error('[Survey] share-link error', e);
      toast.show('リンクを作れませんでした', 'error');
    }
  };

  // ---- 作成 ----
  const resetCreateForm = () => {
    setNewSurveyTitle('');
    setNewSurveyDescription('');
    setNewSurveySections([newSection()]);
    setTargetType('all');
    setTargetMemberIds([]);
    setAllowAppResponse(true);
    setAnonymous(false);
    setShowErrors(false);
    targetSearch.setQuery('');
  };

  const startCreate = () => {
    resetCreateForm();
    goTo('create');
  };

  // 空の選択肢は送らない
  const cleanedSections = (): SurveySection[] => newSurveySections.map(s => ({
    ...s,
    title: s.title.trim(),
    questions: s.questions.map(q => ({
      ...q,
      question: q.question.trim(),
      options: q.type === 'text' ? undefined : (q.options || []).map(o => o.trim()).filter(Boolean),
    })),
  }));

  const createProblems = (): string[] => {
    const list: string[] = [];
    if (!newSurveyTitle.trim()) list.push('アンケート名を入力してください');
    const qs = newSurveySections.flatMap(s => s.questions);
    if (qs.length === 0) list.push('質問を1つ以上追加してください');
    if (qs.some(q => !q.question.trim())) list.push('質問文が空の質問があります');
    if (qs.some(q => q.type !== 'text' && (q.options || []).filter(o => o.trim()).length === 0)) list.push('選択肢が空の質問があります');
    if (qs.some(q => q.type !== 'text' && new Set((q.options || []).map(o => o.trim()).filter(Boolean)).size !== (q.options || []).map(o => o.trim()).filter(Boolean).length)) list.push('同じ選択肢が2つある質問があります');
    if (targetType === 'members' && targetMemberIds.length === 0) list.push('表示するメンバーを1人以上選んでください');
    return list;
  };

  const handleCreateSurvey = async () => {
    const problems = createProblems();
    if (problems.length > 0) {
      setShowErrors(true);
      toast.show(problems[0], 'error');
      return;
    }
    // 質問のないセクションは送らない (見出しだけのセクション)
    const sections = cleanedSections().filter(s => s.questions.length > 0);
    setIsCreating(true);
    try {
      const session = await getSession();
      if (!session) return;
      const response = await fetch(surveyListUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: newSurveyTitle.trim(),
          description: newSurveyDescription.trim(),
          sections,
          survey_type: 'general',
          allowAppResponse,
          anonymous,
          targetType,
          targetMembers: targetType === 'members' ? targetMemberIds : [],
        }),
      });
      const result = await response.json();
      if (response.ok && result.success) {
        const created: Survey = { ...result.survey, response_count: 0, has_responded: false, result_viewers: [] };
        delete (created as any).public_token;
        const next = [created, ...surveys.filter(s => s.id !== created.id)];
        setSurveys(next);
        writeCache(surveyListUrl, next);
        resetCreateForm();
        dirtyRef.current = false;
        toast.show('アンケートを作成しました。回答リンクから共有できます');
        // 作ったアンケートを開く (スマホは作成画面と入れ替え、PC は一覧の右に出す)
        setSelectedId(created.id);
        setAnswering(false);
        setResponses([]);
        setResultMode('byQuestion');
        if (isPc) {
          leaveToList();
        } else {
          try { window.history.replaceState({ ...(window.history.state || {}), surveyView: 'detail' }, '', window.location.href); } catch {}
          setDir('fwd');
          setViewState('detail');
          requestAnimationFrame(() => window.scrollTo(0, 0));
        }
        fetchSurveys();
      } else {
        toast.show(result.error || 'アンケートを作成できませんでした', 'error');
      }
    } catch (error) {
      console.error('Failed to create survey:', error);
      toast.show('アンケートを作成できませんでした', 'error');
    } finally {
      setIsCreating(false);
    }
  };

  // セクション・質問の編集
  const patchSection = (sectionId: string, fn: (s: SurveySection) => SurveySection) =>
    setNewSurveySections(prev => prev.map(s => (s.id === sectionId ? fn(s) : s)));
  const patchQuestion = (sectionId: string, questionId: string, fn: (q: SurveyQuestion) => SurveyQuestion) =>
    patchSection(sectionId, s => ({ ...s, questions: s.questions.map(q => (q.id === questionId ? fn(q) : q)) }));
  const addQuestion = (sectionId: string, type: QuestionType) =>
    patchSection(sectionId, s => ({ ...s, questions: [...s.questions, newQuestion(type)] }));
  const removeQuestion = (sectionId: string, questionId: string) =>
    patchSection(sectionId, s => ({ ...s, questions: s.questions.filter(q => q.id !== questionId) }));
  const duplicateQuestion = (sectionId: string, questionId: string) =>
    patchSection(sectionId, s => {
      const i = s.questions.findIndex(q => q.id === questionId);
      if (i < 0) return s;
      const copy = { ...s.questions[i], id: newId('question'), options: s.questions[i].options ? [...s.questions[i].options!] : undefined };
      return { ...s, questions: [...s.questions.slice(0, i + 1), copy, ...s.questions.slice(i + 1)] };
    });
  // 上下に動かす。セクションの端では隣のセクションへ移す
  const moveQuestion = (sectionId: string, questionId: string, delta: -1 | 1) =>
    setNewSurveySections(prev => {
      const si = prev.findIndex(s => s.id === sectionId);
      if (si < 0) return prev;
      const qs = prev[si].questions;
      const qi = qs.findIndex(q => q.id === questionId);
      const to = qi + delta;
      const next = prev.map(s => ({ ...s, questions: [...s.questions] }));
      if (to >= 0 && to < qs.length) {
        [next[si].questions[qi], next[si].questions[to]] = [next[si].questions[to], next[si].questions[qi]];
        return next;
      }
      const ns = si + delta;
      if (ns < 0 || ns >= prev.length) return prev;
      const [q] = next[si].questions.splice(qi, 1);
      if (delta < 0) next[ns].questions.push(q); else next[ns].questions.unshift(q);
      return next;
    });
  const changeType = (sectionId: string, questionId: string, type: QuestionType) =>
    patchQuestion(sectionId, questionId, q => ({
      ...q, type,
      options: type === 'text' ? undefined : (q.options && q.options.length > 0 ? q.options : ['', '']),
    }));

  // ---- 回答 ----
  const handleSubmitResponse = async () => {
    const survey = selectedSurvey;
    if (!survey) return;
    const missing: string[] = [];
    for (const section of survey.sections) {
      if (section.type === 'schedule') continue;
      for (const q of section.questions) {
        if (!q.required) continue;
        const a = answers[q.id];
        if (a === undefined || (typeof a === 'string' && a.trim() === '') || (Array.isArray(a) && a.length === 0)) missing.push(q.id);
      }
    }
    setMissingIds(missing);
    if (missing.length > 0) {
      toast.show(`必須の質問が${missing.length}つ未回答です`, 'error');
      document.getElementById(`sv-q-${missing[0]}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    setSubmittingResponse(true);
    try {
      const session = await getSession();
      if (!session) return;
      const response = await fetch(`${API}/surveys/${surveyOrgIdOf(survey)}/${survey.id}/respond`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ answers, respondentOrganizationId: organizationId }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) { toast.show(result.error || '回答を送信できませんでした', 'error'); return; }
      toast.show('回答を送信しました。ありがとうございました');
      const mark = (list: Survey[]) => list.map(s => (s.id === survey.id ? { ...s, has_responded: true, response_count: (s.response_count || 0) + 1 } : s));
      setSurveys(mark);
      updateCachedData<Survey[]>(surveyListUrl, cur => mark(cur || []));
      setAnswers({});
      setAnswering(false);
      dirtyRef.current = false;
      onSurveyResponded?.(survey.id);
      if (canViewResults(survey)) fetchResponses(survey);
      else if (!isPc) leaveToList();
    } catch (e) {
      console.error('Submit response error:', e);
      toast.show('回答を送信できませんでした', 'error');
    } finally {
      setSubmittingResponse(false);
    }
  };

  // ---- 締め切り・削除 ----
  const closeSurvey = async (surveyId: string) => {
    const previous = surveys;
    const closedAt = new Date().toISOString();
    setSurveys(prev => prev.map(s => (s.id === surveyId ? { ...s, is_active: false, closed_at: closedAt } : s)));
    try {
      const session = await getSession();
      if (!session) { setSurveys(previous); return; }
      const response = await fetch(`${API}/surveys/${organizationId}/${surveyId}/close`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (!response.ok) {
        const r = await response.json().catch(() => ({}));
        setSurveys(previous);
        toast.show(r.error || '締め切れませんでした', 'error');
        return;
      }
      toast.show('締め切りました');
      onSurveyClosed?.(surveyId);
    } catch (error) {
      console.error('Failed to close survey:', error);
      setSurveys(previous);
      toast.show('締め切れませんでした', 'error');
    }
  };
  const handleCloseSurvey = (surveyId: string) => setConfirmState({
    title: 'アンケートを締め切りますか',
    message: '締め切ると新しい回答を受け付けなくなります。集まった回答と、結果を見られるメンバーの設定はそのまま残ります。',
    confirmText: '締め切る',
    onConfirm: () => { setConfirmState(null); closeSurvey(surveyId); },
  });

  const deleteSurvey = async (surveyId: string) => {
    const previous = surveys;
    setSurveys(prev => prev.filter(s => s.id !== surveyId));
    updateCachedData<Survey[]>(surveyListUrl, cur => (cur || []).filter(s => s.id !== surveyId));
    if (selectedId === surveyId) {
      if (isPc) setSelectedId(null);
      else leaveToList();
    }
    const rollback = (msg: string) => { setSurveys(previous); writeCache(surveyListUrl, previous); toast.show(msg, 'error'); };
    try {
      const session = await getSession();
      if (!session) { rollback('ログインし直してください'); return; }
      const response = await fetch(`${API}/surveys/${organizationId}/${surveyId}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (!response.ok) {
        const r = await response.json().catch(() => ({}));
        rollback(r.error || '削除できませんでした');
        return;
      }
      toast.show('削除しました');
    } catch (error) {
      console.error('Failed to delete survey:', error);
      rollback('削除できませんでした');
    }
  };
  const handleDeleteSurvey = (surveyId: string) => setConfirmState({
    title: 'アンケートを削除しますか',
    message: '集まった回答もすべて削除され、元に戻せません。',
    confirmText: '削除',
    danger: true,
    onConfirm: () => { setConfirmState(null); deleteSurvey(surveyId); },
  });

  // ---- Excel 書き出し ----
  const [exporting, setExporting] = useState(false);
  const handleExport = async (survey: Survey) => {
    if (exporting) return;
    setExporting(true);
    try {
      let list = selectedId === survey.id && !responsesLoading ? responses : [];
      if (selectedId !== survey.id || responsesLoading) {
        const session = await getSession();
        if (!session) return;
        const res = await fetch(`${API}/surveys/${surveyOrgIdOf(survey)}/${survey.id}/responses`, { headers: { Authorization: `Bearer ${session.access_token}` } });
        const r = await res.json();
        list = res.ok && r.success ? r.responses || [] : [];
      }
      const ExcelJS = (await import('exceljs')).default;
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('回答');
      const qs = survey.sections.flatMap(s => s.questions.map(q => ({ ...q, schedule: s.type === 'schedule' })));
      const head = ['回答日時', ...(survey.anonymous ? [] : ['回答者']), ...qs.map(q => q.question || '(質問)')];
      ws.addRow(head);
      ws.getRow(1).font = { bold: true };
      const fmt = (iso: string) => {
        const d = new Date(iso);
        return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      };
      [...list].sort((a, b) => new Date(a.submitted_at).getTime() - new Date(b.submitted_at).getTime()).forEach(r => {
        ws.addRow([
          fmt(r.submitted_at),
          ...(survey.anonymous ? [] : [r.user_name || '']),
          ...qs.map(q => {
            const a = r.answers[q.id];
            return Array.isArray(a) ? a.join('、') : (a ?? '');
          }),
        ]);
      });
      ws.columns.forEach((col, i) => { col.width = i === 0 ? 18 : Math.min(40, Math.max(12, String(head[i] || '').length * 2 + 4)); });
      const buffer = await wb.xlsx.writeBuffer();
      const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${survey.title.replace(/[\\/:*?"<>|]/g, '_')}_回答.xlsx`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.show(`回答${list.length}件を書き出しました`);
    } catch (e) {
      console.error('Survey export error:', e);
      toast.show('書き出せませんでした', 'error');
    } finally {
      setExporting(false);
    }
  };

  // ---- 表示の部品 ----
  const formatDate = (iso: string) => {
    const d = new Date(iso);
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  };

  // 操作の一覧 (スマホは「…」の窓、PC は「メニュー」)
  type Action = { key: string; label: string; icon: React.ReactNode; danger?: boolean; keepOpen?: boolean; run: () => void };
  const getActions = (survey: Survey): Action[] => {
    const list: Action[] = [];
    const owner = isOwner(survey);
    if (owner && !survey.is_shared && survey.is_active !== false) {
      list.push({ key: 'link', label: copiedSurveyId === survey.id ? 'コピーしました' : '回答リンクをコピー', icon: copiedSurveyId === survey.id ? <Check /> : <Share2 />, keepOpen: true, run: () => handleCopyShareLink(survey) });
    }
    if (owner) list.push({ key: 'viewers', label: '結果を見られるメンバー', icon: <UserPlus />, run: () => openViewerModal(survey) });
    if (canViewResults(survey)) list.push({ key: 'export', label: 'Excelに書き出す', icon: <Download />, run: () => handleExport(survey) });
    if (owner && survey.is_active !== false) list.push({ key: 'close', label: '締め切る', icon: <Lock />, run: () => handleCloseSurvey(survey.id) });
    if (owner) list.push({ key: 'delete', label: '削除', icon: <Trash2 />, danger: true, run: () => handleDeleteSurvey(survey.id) });
    return list;
  };
  const actionSurvey = surveys.find(s => s.id === actionSurveyId) || null;

  const statusPills = (s: Survey) => (
    <>
      {s.is_active === false
        ? <span className="kw-pill">締め切り</span>
        : s.allow_app_response !== false && !s.has_responded ? <span className="kw-pill is-wait">未回答</span> : null}
      {s.has_responded && <span className="kw-pill is-ok">回答済み</span>}
      <span className="kw-pill">{s.anonymous ? '匿名' : '記名'}</span>
      {s.is_shared && <span className="kw-pill is-info">共有</span>}
    </>
  );

  const avatarOf = (name: string, url?: string) => url ? (
    <img src={url} alt={name} style={{ width: 40, height: 40, borderRadius: '50%', objectFit: 'cover', flex: 'none' }} />
  ) : (
    <span className="kw-avatar">{(name || '?').charAt(0).toUpperCase()}</span>
  );

  const optionRow = (kind: 'radio' | 'check', checked: boolean, label: string, onClick: () => void) => (
    <button
      key={label}
      type="button"
      role={kind === 'radio' ? 'radio' : 'checkbox'}
      aria-checked={checked}
      onClick={onClick}
      className="kw-press"
      style={{ background: 'var(--kw-soft)', display: 'flex', alignItems: 'center', gap: 12, minHeight: 52, padding: '8px 16px', borderRadius: 16, textAlign: 'left', width: '100%' }}
    >
      {kind === 'radio'
        ? <span className={`kw-radio${checked ? ' is-on' : ''}`} />
        : <span className={`kw-check${checked ? ' is-on' : ''}`}>{checked && <Check />}</span>}
      <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{label}</span>
    </button>
  );

  // 一覧の絞り込み
  const counts = useMemo(() => ({
    all: surveys.length,
    todo: surveys.filter(s => canAnswer(s) && !s.has_responded).length,
    open: surveys.filter(s => s.is_active !== false).length,
    closed: surveys.filter(s => s.is_active === false).length,
    mine: surveys.filter(s => isOwner(s)).length,
  }), [surveys, currentUserId]);
  const filtered = surveys.filter(s => {
    if (filter === 'todo' && !(canAnswer(s) && !s.has_responded)) return false;
    if (filter === 'open' && s.is_active === false) return false;
    if (filter === 'closed' && s.is_active !== false) return false;
    if (filter === 'mine' && !isOwner(s)) return false;
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return [s.title, s.description || '', s.created_by_name || ''].some(t => t.toLowerCase().includes(q));
  });
  const FILTERS: [ListFilter, string][] = [['all', 'すべて'], ['todo', '未回答'], ['open', '受付中'], ['closed', '締め切り'], ['mine', '自分が作成']];

  // ---- 中身: 回答フォーム ----
  const renderRespond = (survey: Survey) => (
    <>
      {survey.sections.filter(s => s.type !== 'schedule').map(section => (
        <div key={section.id} className="kw-sec">
          {section.title.trim() && !/^セクション\s*\d+$/.test(section.title.trim()) && <div className="kw-sec-h"><h2>{section.title}</h2></div>}
          {section.questions.map(q => {
            const missing = missingIds.includes(q.id);
            return (
              <div key={q.id} id={`sv-q-${q.id}`} className="kw-card" style={{ gap: 12, boxShadow: missing ? 'inset 0 0 0 2px var(--kw-ng)' : undefined }}>
                <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>
                  {q.question}
                  {q.required && <span className="kw-req">必須</span>}
                  {q.type === 'multiple' && <span className="kw-sub" style={{ fontWeight: 400, fontSize: 13, marginLeft: 6 }}>(いくつでも)</span>}
                </div>
                {q.type === 'text' && (
                  <textarea
                    className="kw-input is-area"
                    value={(answers[q.id] as string) || ''}
                    onChange={(e) => setAnswers(prev => ({ ...prev, [q.id]: e.target.value }))}
                    maxLength={5000}
                    rows={3}
                    placeholder="回答を入力"
                  />
                )}
                {q.type === 'single' && (
                  <div role="radiogroup" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {(q.options || []).map(opt =>
                      optionRow('radio', answers[q.id] === opt, opt, () => setAnswers(prev => ({ ...prev, [q.id]: prev[q.id] === opt && !q.required ? '' : opt }))),
                    )}
                  </div>
                )}
                {q.type === 'multiple' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {(q.options || []).map(opt => {
                      const arr = (answers[q.id] as string[]) || [];
                      return optionRow('check', arr.includes(opt), opt, () => setAnswers(prev => {
                        const cur = (prev[q.id] as string[]) || [];
                        return { ...prev, [q.id]: cur.includes(opt) ? cur.filter(o => o !== opt) : [...cur, opt] };
                      }));
                    })}
                  </div>
                )}
                {missing && <span style={{ color: 'var(--kw-ng)', fontSize: 13, fontWeight: 600 }}>回答してください</span>}
              </div>
            );
          })}
        </div>
      ))}
      <div className="kw-note is-info">
        {survey.anonymous ? 'この回答は匿名で集計されます。名前は誰にも表示されません' : '回答者の名前は、作成者と結果を見られるメンバーに表示されます'}
      </div>
    </>
  );

  // ---- 中身: 結果 ----
  const renderResults = (survey: Survey) => {
    if (responsesLoading) {
      return <div style={{ display: 'flex', justifyContent: 'center', padding: '48px 0' }}><Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} /></div>;
    }
    if (responses.length === 0) {
      return (
        <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '36px 20px' }}>
          <span className="kw-ic" style={{ width: 56, height: 56 }}><BarChart3 style={{ width: 28, height: 28 }} /></span>
          <p className="kw-sub">まだ回答がありません</p>
          {isOwner(survey) && survey.is_active !== false && !survey.is_shared && (
            <button className="kw-btn is-tonal is-sm" onClick={() => handleCopyShareLink(survey)}><Share2 />回答リンクをコピー</button>
          )}
        </div>
      );
    }
    const normalSections = survey.sections.filter(s => s.type !== 'schedule');
    const byPersonAllowed = survey.anonymous !== true;
    const mode = byPersonAllowed ? resultMode : 'byQuestion';
    const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 100) : 0);
    return (
      <>
        {/* 以前のアンケートの日程調整セクション (表示だけ) */}
        {survey.sections.filter(s => s.type === 'schedule').map(section => {
          const question = section.questions[0];
          if (!question?.options || question.options.length === 0) return null;
          const stats: Record<string, { ok: string[]; maybe: string[]; ng: string[] }> = {};
          for (const opt of question.options) stats[opt] = { ok: [], maybe: [], ng: [] };
          for (const resp of responses) {
            const raw = resp.answers[question.id];
            let parsed: Record<string, string> = {};
            try { if (typeof raw === 'string' && raw.startsWith('{')) parsed = JSON.parse(raw); } catch {}
            for (const opt of question.options!) {
              const v = parsed[opt];
              if (v === '○') stats[opt].ok.push(resp.user_name); else if (v === '△') stats[opt].maybe.push(resp.user_name); else stats[opt].ng.push(resp.user_name);
            }
          }
          return (
            <div key={section.id} className="kw-sec">
              <div className="kw-sec-h"><h2>{section.title}</h2></div>
              <div className="kw-group">
                {question.options.map(slot => (
                  <div key={slot} className="kw-row">
                    <div className="kw-row-main"><b>{slot}</b><span>○{stats[slot].ok.length}  △{stats[slot].maybe.length}  ×{stats[slot].ng.length}</span></div>
                  </div>
                ))}
              </div>
            </div>
          );
        })}

        {normalSections.length > 0 && byPersonAllowed && (
          <div className="kw-seg" role="tablist">
            <button role="tab" aria-selected={mode === 'byQuestion'} className={mode === 'byQuestion' ? 'is-on' : ''} onClick={() => setResultMode('byQuestion')}>質問ごと</button>
            <button role="tab" aria-selected={mode === 'byPerson'} className={mode === 'byPerson' ? 'is-on' : ''} onClick={() => setResultMode('byPerson')}>回答者ごと</button>
          </div>
        )}

        {mode === 'byQuestion' ? (
          <div key="byQuestion" className={`kw-swap${isPc ? ' pc-sv-grid' : ''}`} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {normalSections.map(section => (
              <React.Fragment key={section.id}>
                {section.title.trim() && !/^セクション\s*\d+$/.test(section.title.trim()) && normalSections.length > 1 && (
                  <div className="kw-sec-h" style={{ gridColumn: '1 / -1' }}><h2>{section.title}</h2></div>
                )}
                {section.questions.map(question => {
                  if (question.type === 'text') {
                    const texts = responses.map(r => r.answers[question.id]).filter((a): a is string => typeof a === 'string' && a.trim() !== '');
                    const open = !!expandedTexts[question.id];
                    const shown = open ? texts : texts.slice(0, TEXT_PREVIEW);
                    return (
                      <div key={question.id} className="kw-card" style={{ gap: 12 }}>
                        <div>
                          <b style={{ overflowWrap: 'anywhere' }}>{question.question}</b>
                          <div className="kw-sub">記述式 ・ <span className="kw-num">{texts.length}</span>件</div>
                        </div>
                        {texts.length === 0 ? <p className="kw-sub">回答なし</p> : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                            {shown.map((t, i) => (
                              <div key={i} style={{ background: 'var(--kw-soft)', borderRadius: 14, padding: '10px 14px', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{t}</div>
                            ))}
                            {texts.length > TEXT_PREVIEW && (
                              <button className="kw-btn is-text is-sm" style={{ alignSelf: 'flex-start' }} onClick={() => setExpandedTexts(p => ({ ...p, [question.id]: !open }))}>
                                {open ? '少なく表示' : `すべて表示(${texts.length}件)`}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  }
                  const opts = question.options || [];
                  const counts: Record<string, number> = {};
                  opts.forEach(o => { counts[o] = 0; });
                  let answered = 0;
                  for (const r of responses) {
                    const a = r.answers[question.id];
                    const arr = Array.isArray(a) ? a : (typeof a === 'string' && a ? [a] : []);
                    if (arr.length > 0) answered++;
                    (question.type === 'multiple' ? arr : arr.slice(0, 1)).forEach(v => { if (v in counts) counts[v]++; });
                  }
                  const max = Math.max(0, ...opts.map(o => counts[o]));
                  return (
                    <div key={question.id} className="kw-card" style={{ gap: 14 }}>
                      <div>
                        <b style={{ overflowWrap: 'anywhere' }}>{question.question}</b>
                        <div className="kw-sub">{TYPE_LABEL[question.type]} ・ <span className="kw-num">{answered}</span>人が回答</div>
                      </div>
                      {opts.map(opt => {
                        const c = counts[opt];
                        const p = pct(c, answered);
                        return (
                          <div key={opt} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
                              <span style={{ overflowWrap: 'anywhere', fontWeight: c === max && c > 0 ? 700 : 400 }}>{opt}</span>
                              <span className="kw-num" style={{ flex: 'none', fontSize: 14 }}>
                                <b>{p}%</b><span className="kw-sub" style={{ marginLeft: 6 }}>{c}人</span>
                              </span>
                            </div>
                            <div className="kw-bar"><i style={{ width: `${p}%` }} /></div>
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </React.Fragment>
            ))}
          </div>
        ) : (
          <div key="byPerson" className={`kw-swap${isPc ? ' pc-sv-grid' : ''}`} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {responses.map(response => (
              <div key={response.id} className="kw-card">
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  {avatarOf(response.user_name, response.user_avatar_url)}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <b className="kw-ellip" style={{ display: 'block' }}>{response.user_name}</b>
                    {response.organization_name && response.organization_id && response.organization_id !== organizationId && (
                      <span className="kw-sub kw-ellip" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <Building2 style={{ width: 14, height: 14 }} />{response.organization_name}
                      </span>
                    )}
                  </div>
                  <span className="kw-sub kw-num" style={{ flex: 'none' }}>{formatDate(response.submitted_at)}</span>
                </div>
                {normalSections.flatMap(s => s.questions).map(question => {
                  const answer = response.answers[question.id];
                  const text = Array.isArray(answer) ? answer.join('、') : answer;
                  return (
                    <div key={question.id}>
                      <div className="kw-sub" style={{ fontSize: 13, overflowWrap: 'anywhere' }}>{question.question}</div>
                      <div style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap', color: text ? undefined : 'var(--kw-sub)' }}>{text || '未回答'}</div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </>
    );
  };

  // 中身の上の概要 (説明・作成者・件数・状態)
  const renderSummary = (survey: Survey) => (
    <div className="kw-card" style={{ gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>{statusPills(survey)}</div>
      {survey.description && <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.7 }}>{survey.description}</p>}
      <span className="kw-sub" style={{ fontSize: 13 }}>
        <span style={{ whiteSpace: 'nowrap' }}>{survey.is_shared ? `${survey.source_organization_name}から共有` : `作成者 ${survey.created_by_name}`}</span>
        {' ・ '}<span className="kw-num" style={{ whiteSpace: 'nowrap' }}>{formatDate(survey.created_at)}</span>
        {canViewResults(survey) && <>{' ・ '}<span style={{ whiteSpace: 'nowrap' }}>回答 <span className="kw-num">{survey.response_count}</span>件</span></>}
        {survey.allow_app_response === false && <>{' ・ '}<span style={{ whiteSpace: 'nowrap' }}>リンクからだけ回答</span></>}
      </span>
    </div>
  );

  // 中身の本文 (スマホの detail と PC の右側で共通)
  const showRespondFor = (s: Survey) => answering || (!canViewResults(s) && canAnswer(s) && !s.has_responded);
  const renderDetailBody = (survey: Survey) => {
    if (showRespondFor(survey) && canAnswer(survey)) {
      return (
        <>
          {renderSummary(survey)}
          {renderRespond(survey)}
        </>
      );
    }
    return (
      <>
        {renderSummary(survey)}
        {canAnswer(survey) && !survey.has_responded && (
          <button className="kw-btn is-primary is-block" onClick={() => { setAnswers({}); setMissingIds([]); setAnswering(true); }}><PenLine />回答する</button>
        )}
        {canViewResults(survey) ? renderResults(survey) : (
          <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '28px 20px', gap: 8 }}>
            <span className={`kw-ic${survey.has_responded ? ' is-ok' : ''}`} style={{ width: 52, height: 52 }}>{survey.has_responded ? <Check /> : <Lock />}</span>
            <b>{survey.has_responded ? '回答済みです' : survey.is_active === false ? '受付は終了しました' : 'このアンケートは回答リンクから回答します'}</b>
            <span className="kw-sub" style={{ fontSize: 14 }}>結果は作成者と、作成者が選んだメンバーだけが見られます</span>
          </div>
        )}
      </>
    );
  };

  const respondBar = (survey: Survey) => (
    <div className="kw-actionbar" style={{ position: 'sticky', bottom: 0, zIndex: 2, background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)', paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' }}>
      {canViewResults(survey) && (
        <button className="kw-btn is-secondary" onClick={() => { if (answerDirty) askDiscard(() => setAnswering(false)); else setAnswering(false); }}>やめる</button>
      )}
      <button className="kw-btn is-primary" onClick={handleSubmitResponse} disabled={submittingResponse}>
        {submittingResponse ? (<><Loader2 className="animate-spin" />送信中...</>) : (<><Check />回答を送信</>)}
      </button>
    </div>
  );

  // ---- 作成フォーム ----
  const problems = showErrors ? createProblems() : [];
  const qCount = newSurveySections.reduce((n, s) => n + s.questions.length, 0);
  const renderCreate = () => {
    let qNo = 0;
    const multiSection = newSurveySections.length > 1;
    const iconBtn = (label: string, icon: React.ReactNode, onClick: () => void, opts: { disabled?: boolean; danger?: boolean } = {}) => (
      isPc ? (
        <button type="button" className="kw-btn is-text is-sm" style={{ padding: '0 8px', color: opts.danger ? 'var(--kw-ng)' : undefined }} disabled={opts.disabled} onClick={onClick}>{icon}{label}</button>
      ) : (
        <button type="button" className="kw-icon-btn is-bare" style={{ color: opts.danger ? 'var(--kw-ng)' : undefined, opacity: opts.disabled ? 0.35 : 1 }} aria-label={label} disabled={opts.disabled} onClick={onClick}>{icon}</button>
      )
    );
    const allQs = newSurveySections.flatMap(s => s.questions.map(q => q.id));
    return (
      <main className={`kw-body${isPc ? ' pc-sv-create' : ''}`} style={{ gap: 16 }}>
        {/* 基本と回答の設定 */}
        <div className="pc-sv-create-side" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="kw-card">
            <div className="kw-field">
              <label>アンケート名<span className="kw-req">必須</span></label>
              <input type="text" className="kw-input" value={newSurveyTitle} onChange={(e) => setNewSurveyTitle(e.target.value)} maxLength={200} placeholder="例:冬合宿の参加アンケート"
                style={showErrors && !newSurveyTitle.trim() ? { boxShadow: 'inset 0 0 0 2px var(--kw-ng)' } : undefined} />
            </div>
            <div className="kw-field">
              <label>説明</label>
              <textarea className="kw-input is-area" value={newSurveyDescription} onChange={(e) => setNewSurveyDescription(e.target.value)} maxLength={5000} rows={3} placeholder="回答する人への説明(任意)" />
            </div>
          </div>

          <div className="kw-sec">
            <div className="kw-sec-h"><h2>回答の設定</h2></div>
            <div className="kw-card" style={{ gap: 18 }}>
              <div className="kw-field">
                <div className="kw-label">名前</div>
                <div className="kw-seg">
                  <button type="button" className={!anonymous ? 'is-on' : ''} aria-pressed={!anonymous} onClick={() => setAnonymous(false)}>記名</button>
                  <button type="button" className={anonymous ? 'is-on' : ''} aria-pressed={anonymous} onClick={() => setAnonymous(true)}>匿名</button>
                </div>
                <div className="kw-hint">{anonymous ? '誰が答えたかは作成者にも分かりません。' : '回答者の名前が、作成者と結果を見られるメンバーに表示されます。'}作成後は変えられません。</div>
              </div>
              <div className="kw-field">
                <div className="kw-label">回答の方法</div>
                <div className="kw-seg">
                  <button type="button" className={allowAppResponse ? 'is-on' : ''} aria-pressed={allowAppResponse} onClick={() => setAllowAppResponse(true)}>アプリとリンク</button>
                  <button type="button" className={!allowAppResponse ? 'is-on' : ''} aria-pressed={!allowAppResponse} onClick={() => setAllowAppResponse(false)}>リンクだけ</button>
                </div>
                <div className="kw-hint">{allowAppResponse ? 'メンバーはアプリから回答でき、回答リンクを送った人も回答できます。' : 'アプリには回答ボタンを出さず、回答リンクからだけ受け付けます。'}</div>
              </div>
              <div className="kw-field">
                <div className="kw-label">表示するメンバー</div>
                <div className="kw-seg">
                  <button type="button" className={targetType === 'all' ? 'is-on' : ''} aria-pressed={targetType === 'all'} onClick={() => setTargetType('all')}>全員</button>
                  <button type="button" className={targetType === 'members' ? 'is-on' : ''} aria-pressed={targetType === 'members'} onClick={() => setTargetType('members')}>特定のメンバー</button>
                </div>
              </div>
              {targetType === 'members' && (
                <div className="kw-field">
                  <MemberSearchInput value={targetSearch.query} onChange={targetSearch.setQuery} style={{ marginBottom: 10 }} />
                  <div className="kw-group kw-scroll" style={{ maxHeight: '16rem', margin: 0, padding: 0, gap: 0, background: 'var(--kw-soft)' }}>
                    {organizationMembers.length === 0 ? (
                      <p className="kw-sub" style={{ textAlign: 'center', padding: 20 }}>メンバーがいません</p>
                    ) : organizationMembers.filter(targetSearch.matches).length === 0 ? (
                      <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
                    ) : organizationMembers.filter(targetSearch.matches).map(m => {
                      const checked = targetMemberIds.includes(m.id);
                      return (
                        <button key={m.id} type="button" role="checkbox" aria-checked={checked} className="kw-row" style={{ textAlign: 'left', width: '100%' }}
                          onClick={() => setTargetMemberIds(prev => (checked ? prev.filter(id => id !== m.id) : [...prev, m.id]))}>
                          <span className={`kw-check${checked ? ' is-on' : ''}`}>{checked && <Check />}</span>
                          <span className="kw-row-main"><b>{m.name}</b></span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="kw-hint" style={showErrors && targetMemberIds.length === 0 ? { color: 'var(--kw-ng)' } : undefined}>{targetMemberIds.length}人を選択中</div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 質問 */}
        <div className="pc-sv-create-main" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="kw-sec-h" style={{ padding: '0 4px' }}><h2>質問</h2><span className="kw-sub">{qCount}問</span></div>
          {newSurveySections.map((section, si) => (
            <div key={section.id} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {multiSection && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <input type="text" className="kw-input" style={{ flex: 1, minWidth: 0, fontWeight: 700 }} value={section.title}
                    onChange={(e) => patchSection(section.id, s => ({ ...s, title: e.target.value }))} maxLength={200}
                    placeholder={`見出し ${si + 1}(任意)`} aria-label="見出し" />
                  {iconBtn('見出しを削除', <Trash2 />, () => {
                    // 見出しを消しても質問は前の見出しへ移して残す
                    setNewSurveySections(prev => {
                      const idx = prev.findIndex(s => s.id === section.id);
                      if (idx < 0 || prev.length <= 1) return prev;
                      const target = idx === 0 ? 1 : idx - 1;
                      const next = prev.map(s => ({ ...s, questions: [...s.questions] }));
                      next[target].questions = idx === 0 ? [...section.questions, ...next[target].questions] : [...next[target].questions, ...section.questions];
                      return next.filter(s => s.id !== section.id);
                    });
                  }, { danger: true })}
                </div>
              )}
              {section.questions.map(question => {
                qNo += 1;
                const pos = allQs.indexOf(question.id);
                const qEmpty = showErrors && !question.question.trim();
                const optEmpty = showErrors && question.type !== 'text' && (question.options || []).filter(o => o.trim()).length === 0;
                return (
                  <div key={question.id} className="kw-card kw-swap" style={{ gap: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                      <span className="kw-pill is-info" style={{ marginRight: 4 }}>Q{qNo}</span>
                      <span style={{ flex: 1 }} />
                      {iconBtn('上へ', <ArrowUp />, () => moveQuestion(section.id, question.id, -1), { disabled: pos === 0 })}
                      {iconBtn('下へ', <ArrowDown />, () => moveQuestion(section.id, question.id, 1), { disabled: pos === allQs.length - 1 })}
                      {iconBtn('複製', <Copy />, () => duplicateQuestion(section.id, question.id))}
                      {iconBtn('削除', <Trash2 />, () => removeQuestion(section.id, question.id), { danger: true })}
                    </div>
                    <div className="kw-chips" role="radiogroup" aria-label="質問の種類">
                      {(['text', 'single', 'multiple'] as QuestionType[]).map(t => (
                        <button key={t} type="button" role="radio" aria-checked={question.type === t} className={`kw-chip${question.type === t ? ' is-on' : ''}`}
                          style={question.type === t ? { background: 'var(--kw-p-soft)', color: 'var(--kw-p)' } : undefined}
                          onClick={() => changeType(section.id, question.id, t)}>{TYPE_LABEL[t]}</button>
                      ))}
                    </div>
                    <input type="text" className="kw-input" value={question.question} maxLength={1000} placeholder="質問を入力"
                      style={qEmpty ? { boxShadow: 'inset 0 0 0 2px var(--kw-ng)' } : undefined}
                      onChange={(e) => patchQuestion(section.id, question.id, q => ({ ...q, question: e.target.value }))} />
                    {question.type !== 'text' && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {question.options?.map((option, oi) => (
                          <div key={oi} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <span className={question.type === 'single' ? 'kw-radio' : 'kw-check'} />
                            <input type="text" className="kw-input" style={{ flex: 1, minWidth: 0, height: 48, boxShadow: optEmpty && oi === 0 ? 'inset 0 0 0 2px var(--kw-ng)' : undefined }}
                              value={option} maxLength={500} placeholder={`選択肢 ${oi + 1}`}
                              onChange={(e) => patchQuestion(section.id, question.id, q => ({ ...q, options: q.options?.map((o, i) => (i === oi ? e.target.value : o)) }))}
                              onKeyDown={(e) => {
                                // Enter で次の選択肢へ (最後なら新しい選択肢を足す)
                                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                  e.preventDefault();
                                  const box = (e.currentTarget.closest('.kw-card') as HTMLElement | null);
                                  if (oi === (question.options?.length || 0) - 1) patchQuestion(section.id, question.id, q => ({ ...q, options: [...(q.options || []), ''] }));
                                  setTimeout(() => (box?.querySelectorAll<HTMLInputElement>('input[placeholder^="選択肢"]')[oi + 1])?.focus(), 0);
                                }
                              }} />
                            {(question.options?.length || 0) > 1 && (
                              <button type="button" className="kw-icon-btn is-bare" aria-label="選択肢を削除" onClick={() => patchQuestion(section.id, question.id, q => ({ ...q, options: q.options?.filter((_, i) => i !== oi) }))}><X /></button>
                            )}
                          </div>
                        ))}
                        <button type="button" className="kw-btn is-text is-sm" style={{ alignSelf: 'flex-start' }} onClick={() => patchQuestion(section.id, question.id, q => ({ ...q, options: [...(q.options || []), ''] }))}>
                          <Plus />選択肢を追加
                        </button>
                      </div>
                    )}
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, borderTop: '1px solid var(--kw-line)', paddingTop: 10 }}>
                      <span style={{ fontWeight: 600, fontSize: 14 }}>回答を必須にする</span>
                      <button type="button" role="switch" aria-checked={question.required} aria-label="回答を必須にする"
                        className={`kw-switch${question.required ? ' is-on' : ''}`}
                        onClick={() => patchQuestion(section.id, question.id, q => ({ ...q, required: !q.required }))} />
                    </div>
                  </div>
                );
              })}
              {/* 質問を追加 */}
              <div className="kw-card" style={{ gap: 10, padding: 14, background: section.questions.length === 0 ? undefined : 'transparent', boxShadow: 'none' }}>
                <span className="kw-sub" style={{ fontSize: 13 }}>{section.questions.length === 0 ? '質問の種類を選んで追加します' : '質問を追加'}</span>
                <div className="kw-chips">
                  {(['single', 'multiple', 'text'] as QuestionType[]).map(t => (
                    <button key={t} type="button" className="kw-chip" style={{ background: 'var(--kw-surface)', boxShadow: 'inset 0 0 0 1px var(--kw-line-strong)' }} onClick={() => addQuestion(section.id, t)}>
                      <Plus style={{ width: 16, height: 16 }} />{TYPE_LABEL[t]}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ))}
          <button type="button" className="kw-btn is-text is-sm" style={{ alignSelf: 'flex-start' }} onClick={() => setNewSurveySections(prev => [...prev, newSection()])}>
            <Plus />見出しで区切る
          </button>
          {problems.length > 0 && (
            <div className="kw-note" style={{ color: 'var(--kw-ng)', flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
              {problems.map(p => <span key={p}>・{p}</span>)}
            </div>
          )}
        </div>
      </main>
    );
  };

  // ---- 画面 ----
  if (loading) {
    return (
      <div className="kw" style={{ overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' }}>
        <div style={{ display: 'flex', justifyContent: 'center', padding: '64px 0' }}><Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} /></div>
      </div>
    );
  }

  const rootStyle: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };
  const animClass = dir === 'back' ? 'kw-back' : 'kw-enter';
  const pcSplit = isPc && view === 'list';

  // PC: 右側の中身
  const renderPcPane = () => {
    const s = selectedSurvey;
    if (!s) return createPortal(<div className="kw pc-pane is-empty">アンケートを選ぶと、ここに中身が出ます</div>, document.body);
    const actions = getActions(s);
    const respondMode = showRespondFor(s) && canAnswer(s);
    return createPortal(
      <div className="kw pc-pane" key={s.id} style={{ display: 'flex', flexDirection: 'column' }}>
        <div className="pc-pane-head">
          <button type="button" className="pc-acc-back" style={{ margin: 0 }} onClick={() => {
            const close = () => { setSelectedId(null); setAnswering(false); };
            if (answering && answerDirty) askDiscard(close); else close();
          }}><X />閉じる</button>
          <span style={{ flex: 1 }} />
          {isOwner(s) && s.is_active !== false && !s.is_shared && (
            <button type="button" className="kw-btn is-secondary is-sm" style={{ background: 'var(--kw-surface)' }} onClick={() => handleCopyShareLink(s)}>
              {copiedSurveyId === s.id ? <Check /> : <Share2 />}{copiedSurveyId === s.id ? 'コピーしました' : '回答リンクをコピー'}
            </button>
          )}
          {actions.filter(a => a.key !== 'link').length > 0 && (
            <PcMenuButton label="メニュー" className="kw-btn is-secondary is-sm" style={{ background: 'var(--kw-surface)' }}
              items={actions.filter(a => a.key !== 'link').map(a => ({ label: a.label, icon: a.icon, danger: a.danger, onSelect: a.run }))} />
          )}
        </div>
        <main className="kw-body" style={{ gap: 16, overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0, flex: 1 }}>
          <div className="kw-swap" key={`${s.id}-${respondMode ? 'r' : 'v'}`} style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 820, width: '100%', margin: '0 auto' }}>
            <h2 style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.4, overflowWrap: 'anywhere', padding: '0 4px' }}>{s.title}</h2>
            {renderDetailBody(s)}
          </div>
          {respondMode && <div style={{ maxWidth: 820, width: '100%', margin: '0 auto' }}>{respondBar(s)}</div>}
        </main>
      </div>,
      document.body,
    );
  };

  const headerTitle = view === 'create' ? 'アンケートを作成' : view === 'detail' ? (selectedSurvey?.title || 'アンケート') : 'アンケート';

  return (
    <div
      ref={scrollMemoryRef}
      key={`survey-${view}`}
      className={`kw ${animClass}${pcSplit ? ' pc-split' : ''}`}
      style={isPc ? (pcSplit ? { ...pcWide(rootStyle), margin: 0 } : pcWide(rootStyle, view === 'create' ? 1240 : 1240)) : rootStyle}
    >
      {pcSplit && renderPcPane()}
      {isPc ? (
        <PcPageHead title={headerTitle} backLabel="アンケート" onBack={view === 'list' ? undefined : handleBack}>
          {view === 'list' && <button className="kw-btn is-primary" onClick={startCreate}><Plus />アンケートを作成</button>}
          {view === 'create' && (
            <button className="kw-btn is-primary" onClick={handleCreateSurvey} disabled={isCreating}>
              {isCreating ? (<><Loader2 className="animate-spin" />作成中...</>) : (<><Check />作成する</>)}
            </button>
          )}
        </PcPageHead>
      ) : (
        <header className="kw-top is-sub">
          <button className="kw-icon-btn" aria-label="戻る" onClick={handleBack}><ChevronLeft /></button>
          <h1 className="kw-ellip">{headerTitle}</h1>
          {view === 'list' ? (
            <button className="kw-icon-btn" aria-label="作成" onClick={startCreate}><Plus /></button>
          ) : view === 'detail' && selectedSurvey && getActions(selectedSurvey).length > 0 ? (
            <button className="kw-icon-btn" aria-label="操作" onClick={() => setActionSurveyId(selectedSurvey.id)}><MoreHorizontal /></button>
          ) : (
            <span className="kw-top-space" />
          )}
        </header>
      )}

      {/* 一覧 */}
      {view === 'list' && (
        <main className="kw-body" style={{ gap: 14 }}>
          <div className="kw-search">
            <Search />
            <input type="text" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="アンケート名・説明・作成者" aria-label="アンケートを検索" />
            {query && <button type="button" className="kw-icon-btn is-bare" style={{ width: 32, height: 32 }} aria-label="検索を消す" onClick={() => setQuery('')}><X /></button>}
          </div>
          <div className="kw-chips is-white is-scroll" role="tablist" aria-label="絞り込み">
            {FILTERS.map(([key, label]) => (
              <button key={key} role="tab" aria-selected={filter === key} className={`kw-chip${filter === key ? ' is-on' : ''}`} onClick={() => setFilter(key)}>
                {label}
                {counts[key] > 0 && <span className="kw-num" style={{ fontSize: 12, opacity: 0.7 }}>{counts[key]}</span>}
              </button>
            ))}
          </div>

          {surveys.length === 0 ? (
            <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '40px 20px' }}>
              <span className="kw-ic is-p" style={{ width: 64, height: 64 }}><ClipboardList style={{ width: 30, height: 30 }} /></span>
              <p className="kw-sub">アンケートはまだありません</p>
              <button className="kw-btn is-primary" onClick={startCreate}>最初のアンケートを作成</button>
            </div>
          ) : filtered.length === 0 ? (
            <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '32px 20px' }}>
              <span className="kw-sub">該当するアンケートがありません</span>
            </div>
          ) : (
            <div className="kw-group kw-swap" key={filter}>
              {filtered.map(survey => {
                const selected = isPc && survey.id === selectedId;
                const todo = canAnswer(survey) && !survey.has_responded;
                return (
                  <div key={survey.id} className="kw-row" style={{ alignItems: 'center', paddingRight: 10, ...(selected ? { background: 'var(--kw-p-soft)', boxShadow: 'inset 3px 0 0 var(--kw-p)' } : {}) }}>
                    <button className="kw-row-main" style={{ textAlign: 'left', alignItems: 'stretch', minHeight: 44 }} aria-current={selected ? 'true' : undefined} onClick={() => openSurvey(survey)}>
                      <b style={{ overflowWrap: 'anywhere' }}>{survey.title}</b>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>{statusPills(survey)}</span>
                      <span style={{ fontSize: 13 }}>
                        <span style={{ whiteSpace: 'nowrap' }}>{survey.is_shared ? `${survey.source_organization_name}から共有` : survey.created_by_name}</span>
                        {' ・ '}<span className="kw-num" style={{ whiteSpace: 'nowrap' }}>{formatDate(survey.created_at)}</span>
                        {canViewResults(survey) && <>{' ・ '}<span style={{ whiteSpace: 'nowrap' }}>回答 <span className="kw-num">{survey.response_count}</span>件</span></>}
                      </span>
                    </button>
                    {todo && (
                      <button className="kw-btn is-tonal is-sm" style={{ height: 36, padding: '0 14px', flex: 'none' }} onClick={(e) => { e.stopPropagation(); openSurvey(survey, { answer: true }); }}>
                        回答する
                      </button>
                    )}
                    {!todo && <ChevronRight className="kw-chev" />}
                  </div>
                );
              })}
            </div>
          )}
        </main>
      )}

      {/* 作成 */}
      {view === 'create' && (
        <>
          {renderCreate()}
          {!isPc && (
            <div className="kw-actionbar" style={{ position: 'sticky', bottom: 0, zIndex: 2, background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)', paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' }}>
              <button className="kw-btn is-primary" onClick={handleCreateSurvey} disabled={isCreating}>
                {isCreating ? (<><Loader2 className="animate-spin" />作成中...</>) : (<><Check />アンケートを作成</>)}
              </button>
            </div>
          )}
        </>
      )}

      {/* 中身 (スマホ) */}
      {view === 'detail' && selectedSurvey && (
        <>
          <main className="kw-body" style={{ gap: 16 }}>
            <div className="kw-swap" key={answering ? 'r' : 'v'} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {renderDetailBody(selectedSurvey)}
            </div>
          </main>
          {showRespondFor(selectedSurvey) && canAnswer(selectedSurvey) && respondBar(selectedSurvey)}
        </>
      )}
      {view === 'detail' && !selectedSurvey && (
        <main className="kw-body"><div className="kw-card" style={{ alignItems: 'center', padding: 32 }}><span className="kw-sub">このアンケートは見つかりません</span></div></main>
      )}

      {/* スマホの「…」操作 */}
      {actionModal.render && actionSurvey && createPortal(
        <div className={`kw${actionModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={actionModal.requestClose} />
          <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 className="kw-ellip" style={{ flex: 1 }}>{actionSurvey.title}</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={actionModal.requestClose}><X /></button>
            </div>
            <div className="kw-group">
              {getActions(actionSurvey).map(a => (
                <button key={a.key} className="kw-row" style={{ textAlign: 'left', width: '100%', color: a.danger ? 'var(--kw-ng)' : undefined }}
                  onClick={() => { if (!a.keepOpen) actionModal.requestClose(); a.run(); }}>
                  {a.icon}
                  <span className="kw-row-main"><b>{a.label}</b></span>
                </button>
              ))}
            </div>
          </div>
        </div>, document.body)}

      {/* 結果を見られるメンバー */}
      {viewerModal.render && selectedSurvey && createPortal(
        <div className={`kw${viewerModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 60, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={viewerModal.requestClose} />
          <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 style={{ flex: 1 }}>結果を見られるメンバー</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={viewerModal.requestClose}><X /></button>
            </div>
            <span className="kw-sub" style={{ marginTop: -8, fontSize: 14 }}>作成者のほかに、結果を見られる人を選びます</span>
            <MemberSearchInput value={viewerSearch.query} onChange={viewerSearch.setQuery} style={{ flex: 'none' }} />
            <div className="kw-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {viewerLoading ? (
                <div style={{ display: 'flex', justifyContent: 'center', padding: '40px 0' }}><Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} /></div>
              ) : viewerMembers.length === 0 ? (
                <p className="kw-sub" style={{ textAlign: 'center', padding: '24px 0' }}>メンバーがいません</p>
              ) : (
                <div className="kw-group">
                  {viewerMembers.filter(viewerSearch.matches).length === 0
                    ? <div className="kw-row"><span className="kw-row-main"><span>該当するメンバーがいません</span></span></div>
                    : viewerMembers.filter(viewerSearch.matches).map(member => {
                      const checked = selectedViewers.includes(member.id);
                      return (
                        <button key={member.id} role="checkbox" aria-checked={checked} className="kw-row" style={{ textAlign: 'left', width: '100%' }}
                          onClick={() => setSelectedViewers(prev => (prev.includes(member.id) ? prev.filter(id => id !== member.id) : [...prev, member.id]))}>
                          <span className={`kw-check${checked ? ' is-on' : ''}`}>{checked && <Check />}</span>
                          {avatarOf(member.name, member.profileImageUrl)}
                          <span className="kw-row-main"><b>{member.name}</b></span>
                        </button>
                      );
                    })}
                </div>
              )}
            </div>
            <button className="kw-btn is-primary is-block" onClick={handleSaveViewers} disabled={viewerSaving}>
              {viewerSaving ? (<><Loader2 className="animate-spin" />保存中...</>) : (<><Check />保存({selectedViewers.length}人)</>)}
            </button>
          </div>
        </div>, document.body)}

      {/* コピーできなかったときのリンク表示 */}
      {linkModal.render && linkFallback && createPortal(
        <div className={`kw${linkModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 60, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={linkModal.requestClose} />
          <div className="kw-sheet" style={{ gap: 14, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 style={{ flex: 1 }}>回答リンク</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={linkModal.requestClose}><X /></button>
            </div>
            <span className="kw-sub" style={{ fontSize: 14 }}>自動でコピーできませんでした。下のリンクを長押し(PCでは選択)してコピーしてください。</span>
            <input className="kw-input" readOnly value={linkFallback} onFocus={(e) => e.currentTarget.select()} />
          </div>
        </div>, document.body)}

      <ConfirmDialog
        isOpen={!!confirmState}
        title={confirmState?.title || ''}
        message={confirmState?.message || ''}
        confirmText={confirmState?.confirmText}
        danger={confirmState?.danger}
        onConfirm={() => confirmState?.onConfirm()}
        onCancel={() => { confirmState?.onCancel?.(); setConfirmState(null); }}
      />
    </div>
  );
}
