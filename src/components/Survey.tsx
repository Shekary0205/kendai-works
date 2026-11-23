import React, { useState, useEffect, useRef, useCallback } from 'react';
import { ClipboardList, Plus, ArrowLeft, Loader2, X, ChevronRight, Check, BarChart3, Trash2, Edit3, Users, Share2, Building2, UserPlus, Calendar, Clock, ChevronLeft, Lock } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { useScrollMemory } from '../hooks/useScrollMemory';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { projectId } from '../utils/supabase/info';
import { getCached, writeCache, updateCachedData } from '../utils/dataCache';

interface ConnectedOrganization {
  id: string;
  name: string;
}

interface ShareMember {
  id: string;
  name: string;
  profileImageUrl?: string;
  organizationName?: string;
}

interface CrossOrgMemberGroup {
  organizationName: string;
  members: { id: string; name: string }[];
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
  crossOrgMemberGroups?: CrossOrgMemberGroup[];
}

interface SurveyQuestion {
  id: string;
  type: 'text' | 'single' | 'multiple';
  question: string;
  options?: string[];
  required: boolean;
}

interface SurveySection {
  id: string;
  title: string;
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
  schedule_slots?: string[];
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

export function Survey({ organizationName, organizationId, currentUserId, currentUserName, onBack, onSurveyResponded, onSurveyClosed, initialSurveyId, onInitialSurveyHandled, organizationMembers = [], crossOrgMemberGroups = [] }: SurveyProps) {
  // アンケート一覧のキャッシュURL（即時表示用）
  const surveyListUrl = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/surveys/${organizationId}`;
  // キャッシュがあれば即描画し、ローディングスピナーを出さない（裏で最新を取得）
  const [surveys, setSurveys] = useState<Survey[]>(() => getCached<Survey[]>(surveyListUrl)?.data ?? []);
  const [loading, setLoading] = useState(() => !getCached(surveyListUrl));
  const [viewState, setViewState] = useState<'list' | 'create' | 'respond' | 'results'>('list');
  const [selectedSurvey, setSelectedSurvey] = useState<Survey | null>(null);

  // スクロール位置を管理するためのスタック
  const scrollStackRef = useRef<{ view: string; scrollY: number }[]>([]);
  // 戻るボタン経由の view 変更で history.pushState をスキップするためのフラグ
  const popstateNavRef = useRef(false);

  // ビュー変更時にスクロール位置を保存 + 履歴に積む
  const setView = useCallback((newView: typeof viewState, saveScroll = true) => {
    if (saveScroll && viewState !== newView) {
      scrollStackRef.current.push({
        view: viewState,
        scrollY: window.scrollY,
      });
      // 戻るボタン経由でない、かつ list 以外への遷移なら history.pushState
      if (!popstateNavRef.current && newView !== 'list') {
        try {
          window.history.pushState(
            { ...(window.history.state || {}), surveyView: newView },
            '',
            window.location.href,
          );
        } catch {}
      }
      if (popstateNavRef.current) popstateNavRef.current = false;
    }
    setViewState(newView);
    if (saveScroll) {
      requestAnimationFrame(() => {
        window.scrollTo(0, 0);
      });
    }
  }, [viewState]);

  // 前の画面に戻る（スクロール位置を復元）
  const goBackWithScroll = useCallback(() => {
    const previous = scrollStackRef.current.pop();
    if (previous) {
      setViewState(previous.view as typeof viewState);
      requestAnimationFrame(() => {
        window.scrollTo(0, previous.scrollY);
      });
    } else {
      onBack();
    }
  }, [onBack]);

  // view変数を使用する部分のためにエイリアス
  const view = viewState;
  // 内部ビューごとにスクロール位置を保存／復元
  const scrollMemoryRef = useScrollMemory<HTMLDivElement>(viewState);

  // 戻るボタン: list 以外の view では popstate を捕捉して 1 段戻す
  useEffect(() => {
    if (view === 'list') {
      popstateNavRef.current = false;
      return;
    }
    const handler = () => {
      popstateNavRef.current = true;
      // スクロール復元付きで戻る (内部で setViewState を呼ぶため履歴は積まない)
      const previous = scrollStackRef.current.pop();
      if (previous) {
        setViewState(previous.view as typeof viewState);
        requestAnimationFrame(() => {
          window.scrollTo(0, previous.scrollY);
        });
      } else {
        // 戻る先がなければ list に戻す (selectedSurvey 等もクリア)
        setViewState('list');
        setSelectedSurvey(null);
      }
    };
    window.addEventListener('popstate', handler);
    return () => window.removeEventListener('popstate', handler);
  }, [view]);
  const [responses, setResponses] = useState<SurveyResponse[]>([]);
  const [responsesLoading, setResponsesLoading] = useState(false);
  // 回答一覧の表示モード: 質問ごとの集計 / 回答者ごと
  const [resultMode, setResultMode] = useState<'byQuestion' | 'byPerson'>('byQuestion');

  // アンケート作成用の状態
  const [newSurveyTitle, setNewSurveyTitle] = useState('');
  const [newSurveyDescription, setNewSurveyDescription] = useState('');
  const [newSurveySections, setNewSurveySections] = useState<SurveySection[]>([]);
  const [isCreating, setIsCreating] = useState(false);

  // 日程調整セクション用の状態（セクションIDごとに管理）
  const [scheduleCalendarMonths, setScheduleCalendarMonths] = useState<Record<string, Date>>({});
  const [scheduleSelectedDates, setScheduleSelectedDates] = useState<Record<string, string | null>>({});
  const [scheduleStartTimes, setScheduleStartTimes] = useState<Record<string, string>>({});
  const [scheduleEndTimes, setScheduleEndTimes] = useState<Record<string, string>>({});

  // アンケート回答用の状態
  const [answers, setAnswers] = useState<{ [questionId: string]: string | string[] }>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  // 公開回答リンクをコピーしたアンケートID（コピー済み表示用）
  const [copiedSurveyId, setCopiedSurveyId] = useState<string | null>(null);

  // 送信先選択用の状態
  const [targetType, setTargetType] = useState<'all' | 'orgs' | 'members'>('all');
  const [targetMemberIds, setTargetMemberIds] = useState<string[]>([]);
  const [showCrossOrgTarget, setShowCrossOrgTarget] = useState(false);
  // アプリ内回答を受け付けるか（作成時に選択）
  const [allowAppResponse, setAllowAppResponse] = useState(true);
  // 匿名で回答を集めるか（作成時のみ選択可能）
  const [anonymous, setAnonymous] = useState(false);
  // アプリ内回答の送信状態
  const [submittingResponse, setSubmittingResponse] = useState(false);

  // 外部団体共有用の状態
  const [connectedOrganizations, setConnectedOrganizations] = useState<ConnectedOrganization[]>([]);
  const [selectedSharedOrgs, setSelectedSharedOrgs] = useState<string[]>([]);
  const [loadingConnectedOrgs, setLoadingConnectedOrgs] = useState(false);

  // 回答閲覧者管理用の状態
  const [showViewerModal, setShowViewerModal] = useState(false);
  const viewerModal = useAnimatedModal(showViewerModal, () => setShowViewerModal(false));
  const [viewerMembers, setViewerMembers] = useState<ShareMember[]>([]);
  const [selectedViewers, setSelectedViewers] = useState<string[]>([]);
  const [viewerLoading, setViewerLoading] = useState(false);
  const [viewerSaving, setViewerSaving] = useState(false);

  const supabase = createClient();

  // アンケート一覧を取得
  const fetchSurveys = async () => {
    try {
      // キャッシュ表示済みの場合はスピナーを出さず、裏で最新を取得して差し替える
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(surveyListUrl, {
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
        },
      });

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

  useEffect(() => {
    fetchSurveys();
  }, [organizationId]);

  // 更新ボタン/プルダウン更新で再取得
  useEffect(() => {
    const onRefresh = () => fetchSurveys();
    window.addEventListener('appRefresh', onRefresh);
    return () => window.removeEventListener('appRefresh', onRefresh);
  }, [organizationId]);

  // ディープリンク: アプリ内回答は廃止したため、閲覧権限がある場合のみ結果を開く
  useEffect(() => {
    if (initialSurveyId && !loading && surveys.length > 0) {
      const targetSurvey = surveys.find(s => s.id === initialSurveyId);
      if (targetSurvey && (targetSurvey.created_by === currentUserId || (targetSurvey.result_viewers || []).includes(currentUserId))) {
        setSelectedSurvey(targetSurvey);
        fetchResponses(targetSurvey);
        setView('results');
      }
      onInitialSurveyHandled?.();
    }
  }, [initialSurveyId, loading, surveys]);

  // 回答閲覧者モーダルを開く
  const openViewerModal = async () => {
    setViewerLoading(true);
    setShowViewerModal(true);
    setSelectedViewers(selectedSurvey?.result_viewers || []);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const headers = { 'Authorization': `Bearer ${session.access_token}` };

      // 自団体メンバー取得
      const membersResponse = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/members`,
        { headers }
      );
      const membersResult = await membersResponse.json();
      const ownMembers: ShareMember[] = membersResponse.ok && membersResult.members
        ? membersResult.members
            .filter((m: any) => m.id !== currentUserId)
            .map((m: any) => ({ id: m.id, name: m.name, profileImageUrl: m.profileImageUrl }))
        : [];

      // 接続済み他団体の一覧取得
      let crossOrgMembers: ShareMember[] = [];
      try {
        const connResponse = await fetch(
          `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/connections`,
          { headers }
        );
        const connResult = await connResponse.json();
        if (connResponse.ok && connResult.success && connResult.connections) {
          // 各接続団体のメンバーを取得
          const fetchPromises = connResult.connections.map(async (conn: any) => {
            const res = await fetch(
              `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/connections/${conn.id}/members`,
              { headers }
            );
            const result = await res.json();
            if (res.ok && result.success && result.members) {
              return result.members
                .filter((m: any) => m.id !== currentUserId)
                .map((m: any) => ({
                  id: m.id,
                  name: m.name,
                  profileImageUrl: m.profileImageUrl,
                  organizationName: result.organizationName || conn.name,
                }));
            }
            return [];
          });
          const results = await Promise.all(fetchPromises);
          crossOrgMembers = results.flat();
        }
      } catch (e) {
        console.error('Failed to fetch cross-org members:', e);
      }

      setViewerMembers([...ownMembers, ...crossOrgMembers]);
    } catch (error) {
      console.error('Failed to fetch members:', error);
    } finally {
      setViewerLoading(false);
    }
  };

  // 回答閲覧者を保存
  const handleSaveViewers = async () => {
    if (!selectedSurvey || viewerSaving) return;
    setViewerSaving(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const surveyOrgId = selectedSurvey.is_shared && selectedSurvey.source_organization_id
        ? selectedSurvey.source_organization_id
        : organizationId;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/surveys/${surveyOrgId}/${selectedSurvey.id}/viewers`,
        {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ viewerIds: selectedViewers }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        // ローカルのsurveyデータも更新
        setSurveys(prev => prev.map(s =>
          s.id === selectedSurvey.id ? { ...s, result_viewers: selectedViewers } : s
        ));
        setSelectedSurvey(prev => prev ? { ...prev, result_viewers: selectedViewers } : null);
        setShowViewerModal(false);
        alert('閲覧者を更新しました');
      } else {
        alert(result.error || '更新に失敗しました');
      }
    } catch (error) {
      console.error('Failed to save viewers:', error);
      alert('更新に失敗しました');
    } finally {
      setViewerSaving(false);
    }
  };

  // 接続済み外部団体を取得
  const fetchConnectedOrganizations = async () => {
    try {
      setLoadingConnectedOrgs(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/connections`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.connections) {
        // 接続済み団体を取得（APIは id と name を返す）
        const connectedOrgs = result.connections.map((c: any) => ({
          id: c.id,
          name: c.name,
        }));
        setConnectedOrganizations(connectedOrgs);
      }
    } catch (error) {
      console.error('Failed to fetch connected organizations:', error);
    } finally {
      setLoadingConnectedOrgs(false);
    }
  };


  // クリップボードへコピー（フォールバック付き）
  const copyToClipboard = async (text: string): Promise<boolean> => {
    try { await navigator.clipboard.writeText(text); return true; } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.focus(); ta.select();
      const ok = document.execCommand('copy'); document.body.removeChild(ta); return ok;
    } catch { return false; }
  };

  // 公開回答リンク（調整さん風）を取得してコピー
  const handleCopyShareLink = async (survey: Survey) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { alert('ログインセッションが切れています'); return; }
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/surveys/${organizationId}/${survey.id}/share-link`,
        { method: 'POST', headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' } },
      );
      const r = await res.json();
      if (!res.ok || !r.success) { alert(r.error || 'リンクの生成に失敗しました'); return; }
      const url = `${window.location.origin}${window.location.pathname}?survey=${r.token}`;
      const ok = await copyToClipboard(url);
      if (ok) { setCopiedSurveyId(survey.id); setTimeout(() => setCopiedSurveyId(null), 2000); }
      else { window.prompt('以下のリンクをコピーしてください', url); }
    } catch (e) {
      console.error('[Survey] share-link error', e);
      alert('リンクの生成に失敗しました');
    }
  };

  // アンケートを作成
  const handleCreateSurvey = async () => {
    if (!newSurveyTitle.trim()) {
      alert('アンケート名を入力してください');
      return;
    }

    if (newSurveySections.length === 0) {
      alert('セクションを追加してください');
      return;
    }

    // バリデーション
    for (const section of newSurveySections) {
      if (section.type === 'schedule') {
        if (!section.schedule_slots || section.schedule_slots.length === 0) {
          alert(`「${section.title}」に日程候補を1つ以上追加してください`);
          return;
        }
      } else {
        if (section.questions.length === 0) {
          alert(`「${section.title}」に少なくとも1つの質問を追加してください`);
          return;
        }
      }
    }

    // 「特定のメンバー」は1人以上選ぶ (0人では作成者以外に表示されないため、サーバーでも受け付けない)
    if (targetType === 'members' && targetMemberIds.length === 0) {
      alert('表示するメンバーを1人以上選択してください');
      return;
    }

    const hasScheduleSection = newSurveySections.some(s => s.type === 'schedule');

    setIsCreating(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/surveys/${organizationId}`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            title: newSurveyTitle.trim(),
            description: newSurveyDescription.trim(),
            sections: newSurveySections,
            survey_type: hasScheduleSection ? 'schedule' : 'general',
            allowAppResponse,
            anonymous,
            targetType,
            targetMembers: targetType === 'members' ? targetMemberIds : [],
          }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        alert('アンケートを作成しました。一覧の共有ボタンから回答リンクをコピーできます。');
        resetCreateForm();
        setView('list');
        fetchSurveys();
      } else {
        alert(result.error || 'アンケートの作成に失敗しました');
      }
    } catch (error) {
      console.error('Failed to create survey:', error);
      alert('アンケートの作成に失敗しました');
    } finally {
      setIsCreating(false);
    }
  };


  // 回答一覧を取得
  const fetchResponses = async (survey: Survey) => {
    setResponsesLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      // 共有アンケートの場合は元の団体IDを使用
      const surveyOrgId = survey.is_shared && survey.source_organization_id
        ? survey.source_organization_id
        : organizationId;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/surveys/${surveyOrgId}/${survey.id}/responses`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setResponses(result.responses || []);
      }
    } catch (error) {
      console.error('Failed to fetch responses:', error);
    } finally {
      setResponsesLoading(false);
    }
  };

  // アプリ内でアンケートに回答する
  const handleStartRespond = (survey: Survey) => {
    setSelectedSurvey(survey);
    setAnswers({});
    setView('respond');
  };

  const handleSubmitResponse = async () => {
    if (!selectedSurvey) return;
    // 必須チェック（自由記述/単一/複数のみ。日程調整はリンク回答）
    for (const section of selectedSurvey.sections) {
      if (section.type === 'schedule') continue;
      for (const q of section.questions) {
        if (q.required) {
          const a = answers[q.id];
          const empty = a === undefined || a === '' || (Array.isArray(a) && a.length === 0);
          if (empty) { alert(`「${q.question}」は必須です`); return; }
        }
      }
    }
    setSubmittingResponse(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) { setSubmittingResponse(false); return; }
      const surveyOrgId = selectedSurvey.is_shared && selectedSurvey.source_organization_id
        ? selectedSurvey.source_organization_id
        : organizationId;
      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/surveys/${surveyOrgId}/${selectedSurvey.id}/respond`,
        {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ answers, respondentOrganizationId: organizationId }),
        }
      );
      const result = await response.json();
      if (!response.ok) { alert(result.error || '回答の送信に失敗しました'); setSubmittingResponse(false); return; }
      alert('回答を送信しました。ありがとうございました。');
      setAnswers({});
      onSurveyResponded?.(selectedSurvey.id);
      setSelectedSurvey(null);
      setView('list');
      fetchSurveys();
    } catch (e) {
      console.error('Submit response error:', e);
      alert('回答の送信に失敗しました');
      setSubmittingResponse(false);
    }
  };

  // アンケートを締め切る (作成者のみ)
  // is_active を false にし、以降の回答受付を停止する。
  const handleCloseSurvey = async (surveyId: string) => {
    if (!confirm('このアンケートを締め切りますか？\n締め切り後は新規回答を受け付けなくなります。\n（既に集まった回答や閲覧設定は維持されます）')) return;

    // 楽観的更新
    const previousSurveys = surveys;
    setSurveys(prev => prev.map(s =>
      s.id === surveyId ? { ...s, is_active: false, closed_at: new Date().toISOString() } : s
    ));
    if (selectedSurvey?.id === surveyId) {
      setSelectedSurvey(prev => prev ? { ...prev, is_active: false, closed_at: new Date().toISOString() } : prev);
    }

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/surveys/${organizationId}/${surveyId}/close`,
        {
          method: 'PATCH',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        // ロールバック
        setSurveys(previousSurveys);
        alert(result.error || 'アンケートの締め切りに失敗しました');
        return;
      }
      // ホーム画面の未読カウントを即時反映するため、Dashboard 側へ通知
      onSurveyClosed?.(surveyId);
    } catch (error) {
      console.error('Failed to close survey:', error);
      setSurveys(previousSurveys);
      alert('アンケートの締め切りに失敗しました');
    }
  };

  // アンケートを削除
  const handleDeleteSurvey = async (surveyId: string) => {
    if (!confirm('このアンケートを削除しますか？回答データもすべて削除されます。')) return;

    // 楽観的更新: 先にリストとキャッシュから削除して即座に反映する
    const previousSurveys = surveys;
    setSurveys(prev => prev.filter(s => s.id !== surveyId));
    updateCachedData<Survey[]>(surveyListUrl, (cur) => (cur || []).filter(s => s.id !== surveyId));
    if (selectedSurvey?.id === surveyId) {
      setSelectedSurvey(null);
      setView('list');
    }

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        setSurveys(previousSurveys);
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/surveys/${organizationId}/${surveyId}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      if (!response.ok) {
        // 失敗したらロールバック
        const result = await response.json().catch(() => ({}));
        setSurveys(previousSurveys);
        writeCache(surveyListUrl, previousSurveys);
        alert(result.error || 'アンケートの削除に失敗しました');
      }
    } catch (error) {
      console.error('Failed to delete survey:', error);
      setSurveys(previousSurveys);
      writeCache(surveyListUrl, previousSurveys);
      alert('アンケートの削除に失敗しました');
    }
  };

  // フォームをリセット
  const resetCreateForm = () => {
    setNewSurveyTitle('');
    setNewSurveyDescription('');
    setNewSurveySections([]);
    setSelectedSharedOrgs([]);
    setTargetType('all');
    setTargetMemberIds([]);
    setShowCrossOrgTarget(false);
    setAllowAppResponse(true);
    setAnonymous(false);
    setScheduleCalendarMonths({});
    setScheduleSelectedDates({});
    setScheduleStartTimes({});
    setScheduleEndTimes({});
  };

  // セクションを追加
  const addSection = () => {
    const newSection: SurveySection = {
      id: `section-${Date.now()}`,
      title: `セクション ${newSurveySections.length + 1}`,
      questions: [],
    };
    setNewSurveySections([...newSurveySections, newSection]);
  };

  // セクションを削除
  const removeSection = (sectionId: string) => {
    setNewSurveySections(newSurveySections.filter(s => s.id !== sectionId));
  };

  // セクションタイトルを更新
  const updateSectionTitle = (sectionId: string, title: string) => {
    setNewSurveySections(newSurveySections.map(s =>
      s.id === sectionId ? { ...s, title } : s
    ));
  };

  // 質問を追加
  const addQuestion = (sectionId: string, type: 'text' | 'single' | 'multiple') => {
    const newQuestion: SurveyQuestion = {
      id: `question-${Date.now()}`,
      type,
      question: '',
      options: type !== 'text' ? [''] : undefined,
      required: false,
    };

    setNewSurveySections(newSurveySections.map(s =>
      s.id === sectionId
        ? { ...s, questions: [...s.questions, newQuestion] }
        : s
    ));
  };

  // 質問を削除
  const removeQuestion = (sectionId: string, questionId: string) => {
    setNewSurveySections(newSurveySections.map(s =>
      s.id === sectionId
        ? { ...s, questions: s.questions.filter(q => q.id !== questionId) }
        : s
    ));
  };

  // 質問を更新
  const updateQuestion = (sectionId: string, questionId: string, updates: Partial<SurveyQuestion>) => {
    setNewSurveySections(newSurveySections.map(s =>
      s.id === sectionId
        ? {
            ...s,
            questions: s.questions.map(q =>
              q.id === questionId ? { ...q, ...updates } : q
            ),
          }
        : s
    ));
  };

  // 選択肢を追加
  const addOption = (sectionId: string, questionId: string) => {
    setNewSurveySections(newSurveySections.map(s =>
      s.id === sectionId
        ? {
            ...s,
            questions: s.questions.map(q =>
              q.id === questionId
                ? { ...q, options: [...(q.options || []), ''] }
                : q
            ),
          }
        : s
    ));
  };

  // 選択肢を更新
  const updateOption = (sectionId: string, questionId: string, optionIndex: number, value: string) => {
    setNewSurveySections(newSurveySections.map(s =>
      s.id === sectionId
        ? {
            ...s,
            questions: s.questions.map(q =>
              q.id === questionId
                ? {
                    ...q,
                    options: q.options?.map((opt, i) => i === optionIndex ? value : opt),
                  }
                : q
            ),
          }
        : s
    ));
  };

  // 選択肢を削除
  const removeOption = (sectionId: string, questionId: string, optionIndex: number) => {
    setNewSurveySections(newSurveySections.map(s =>
      s.id === sectionId
        ? {
            ...s,
            questions: s.questions.map(q =>
              q.id === questionId
                ? { ...q, options: q.options?.filter((_, i) => i !== optionIndex) }
                : q
            ),
          }
        : s
    ));
  };

  // 日程スロットのフォーマット（ISO文字列→表示用）
  const formatScheduleSlot = (slot: string) => {
    // slot format: "2026-03-29" or "2026-03-29T14:00" or "2026-03-29T14:00-16:00"
    const parts = slot.split('T');
    const datePart = parts[0];
    const timePart = parts[1];
    const d = new Date(datePart + 'T00:00:00');
    const dayNames = ['日', '月', '火', '水', '木', '金', '土'];
    const dateStr = `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}(${dayNames[d.getDay()]})`;
    if (timePart) {
      return `${dateStr} ${timePart.replace('-', '〜')}`;
    }
    return `${dateStr} 終日`;
  };

  // カレンダーの日付を生成
  const getCalendarDays = (monthDate: Date) => {
    const year = monthDate.getFullYear();
    const month = monthDate.getMonth();
    const firstDay = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const days: (number | null)[] = [];
    for (let i = 0; i < firstDay; i++) days.push(null);
    for (let i = 1; i <= daysInMonth; i++) days.push(i);
    return days;
  };

  // 日程調整セクションを追加
  // 注意: アンケート内の日程調整は回答手段が無い（アプリ内/公開リンクとも非対応）ため、作成画面からは呼ばない。
  // 日程調整は別機能「日程調整（schedule_polls）」を使う。既存アンケートの表示・集計用に型と処理だけ残している。
  const addScheduleSection = () => {
    const sectionId = `section-${Date.now()}`;
    const newSection: SurveySection = {
      id: sectionId,
      title: '日程調整',
      type: 'schedule',
      questions: [{
        id: `question-schedule-${Date.now()}`,
        type: 'text',
        question: '参加可能な日程',
        options: [],
        required: true,
      }],
      schedule_slots: [],
    };
    setNewSurveySections([...newSurveySections, newSection]);
    const now = new Date();
    setScheduleCalendarMonths(prev => ({ ...prev, [sectionId]: new Date(now.getFullYear(), now.getMonth(), 1) }));
  };

  // 日程スロットをセクションに追加
  const addSlotToSection = (sectionId: string, slot: string) => {
    setNewSurveySections(prev => prev.map(s => {
      if (s.id !== sectionId) return s;
      const slots = s.schedule_slots || [];
      if (slots.includes(slot)) return s;
      const newSlots = [...slots, slot].sort();
      return {
        ...s,
        schedule_slots: newSlots,
        questions: [{
          ...s.questions[0],
          options: newSlots.map(sl => formatScheduleSlot(sl)),
        }],
      };
    }));
  };

  // 日程スロットをセクションから削除
  const removeSlotFromSection = (sectionId: string, slot: string) => {
    setNewSurveySections(prev => prev.map(s => {
      if (s.id !== sectionId) return s;
      const newSlots = (s.schedule_slots || []).filter(sl => sl !== slot);
      return {
        ...s,
        schedule_slots: newSlots,
        questions: [{
          ...s.questions[0],
          options: newSlots.map(sl => formatScheduleSlot(sl)),
        }],
      };
    }));
  };

  // 日付フォーマット
  const formatDate = (dateString: string) => {
    const date = new Date(dateString);
    return date.toLocaleDateString('ja-JP', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  };

  // ローディング表示
  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
      </div>
    );
  }

  return (
    <div ref={scrollMemoryRef} key={`survey-${view}`} className="space-y-6 animate-view-enter">
      {/* ヘッダー */}
      <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
        <button
          onClick={() => {
            if (view === 'list') {
              onBack();
            } else {
              // 内部ビューからリストに戻る場合はスクロール位置を復元
              goBackWithScroll();
              if (view !== 'list') {
                setSelectedSurvey(null);
                setAnswers({});
                resetCreateForm();
              }
            }
          }}
          className="flex items-center gap-2 text-gray-600 hover:text-gray-900 mb-4 transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />
          {view === 'list' ? 'ダッシュボードに戻る' : 'アンケート一覧に戻る'}
        </button>
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-gray-900">
              {view === 'list' && 'アンケート'}
              {view === 'create' && 'アンケート作成'}
              {view === 'respond' && selectedSurvey?.title}
              {view === 'results' && `${selectedSurvey?.title} - 回答一覧`}
            </h2>
            <p className="text-gray-600 mt-1 text-sm sm:text-base">
              {view === 'list' && 'メンバーにアンケートを実施できます'}
              {view === 'create' && 'セクションと質問を追加してください'}
              {view === 'respond' && selectedSurvey?.description}
              {view === 'results' && `${responses.length}件の回答`}
            </p>
          </div>
          {view === 'results' && selectedSurvey?.created_by === currentUserId && (
            <button
              onClick={openViewerModal}
              className="flex items-center gap-1 px-3 py-2 bg-blue-50 text-blue-600 rounded-lg hover:bg-blue-100 transition-colors text-sm"
            >
              <UserPlus className="w-4 h-4" />
              回答共有
            </button>
          )}
          {view === 'list' && (
            <button
              onClick={() => setView('create')}
              className="flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md"
            >
              <Plus className="w-5 h-5" />
              <span className="hidden sm:inline">作成</span>
            </button>
          )}
        </div>
      </div>

      {/* アンケート一覧 */}
      {view === 'list' && (
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          {surveys.length === 0 ? (
            <div className="text-center py-12">
              <ClipboardList className="w-16 h-16 text-gray-300 mx-auto mb-4" />
              <p className="text-gray-500">アンケートはまだありません</p>
              <button
                onClick={() => setView('create')}
                className="mt-4 px-6 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all"
              >
                最初のアンケートを作成
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              {surveys.map(survey => (
                <div
                  key={survey.id}
                  className="border border-gray-200 rounded-xl p-4 hover:border-blue-300 transition-colors"
                >
                  <div className="flex items-start justify-between">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-gray-900 font-medium truncate">{survey.title}</h3>
                        {survey.survey_type === 'schedule' && (
                          <span className="px-2 py-0.5 bg-green-100 text-green-700 rounded-full text-xs flex items-center gap-1 flex-shrink-0">
                            <Calendar className="w-3 h-3" />
                            日程調整
                          </span>
                        )}
                        {survey.anonymous === true && (
                          <span className="px-2 py-0.5 bg-gray-800 text-white rounded-full text-xs flex-shrink-0">
                            匿名
                          </span>
                        )}
                        {survey.is_shared && (
                          <span className="px-2 py-0.5 bg-purple-100 text-purple-700 rounded-full text-xs flex items-center gap-1 flex-shrink-0">
                            <Share2 className="w-3 h-3" />
                            共有
                          </span>
                        )}
                        {survey.is_active === false && (
                          <span className="px-2 py-0.5 bg-gray-200 text-gray-700 rounded-full text-xs flex items-center gap-1 flex-shrink-0">
                            <Lock className="w-3 h-3" />
                            締め切り済み
                          </span>
                        )}
                      </div>
                      {survey.description && (
                        <p className="text-gray-500 text-sm mt-1 line-clamp-2">{survey.description}</p>
                      )}
                      <div className="flex items-center gap-4 mt-2 text-sm text-gray-500 flex-wrap">
                        {survey.is_shared ? (
                          <span className="text-purple-600">
                            {survey.source_organization_name}から共有
                          </span>
                        ) : (
                          <span>作成者: {survey.created_by_name}</span>
                        )}
                        <span>{formatDate(survey.created_at)}</span>
                        <span className="flex items-center gap-1">
                          <Users className="w-4 h-4" />
                          {survey.response_count}件の回答
                        </span>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 ml-4">
                      {survey.is_active === false && (
                        <span className="px-3 py-1 bg-gray-100 text-gray-500 rounded-lg text-sm flex items-center gap-1">
                          <Lock className="w-4 h-4" />
                          受付終了
                        </span>
                      )}
                      {/* アプリ内回答（受付中・一般アンケート・アプリ回答ON） */}
                      {survey.allow_app_response && survey.is_active !== false && survey.survey_type !== 'schedule' && (
                        survey.has_responded ? (
                          <span className="px-3 py-1.5 bg-green-50 text-green-700 rounded-lg text-sm flex items-center gap-1 flex-shrink-0">
                            <Check className="w-4 h-4" />
                            回答済み
                          </span>
                        ) : (
                          <button
                            onClick={(e) => { e.stopPropagation(); handleStartRespond(survey); }}
                            className="px-3 py-1.5 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg text-sm font-medium hover:from-blue-600 hover:to-indigo-700 transition-all flex items-center gap-1 flex-shrink-0"
                          >
                            <Edit3 className="w-4 h-4" />
                            回答する
                          </button>
                        )
                      )}
                      {(survey.created_by === currentUserId || (survey.result_viewers || []).includes(currentUserId)) && (
                        <button
                          onClick={() => {
                            setSelectedSurvey(survey);
                            fetchResponses(survey);
                            setView('results');
                          }}
                          className="p-2 text-gray-500 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                          title="回答一覧"
                        >
                          <BarChart3 className="w-5 h-5" />
                        </button>
                      )}
                      {/* 公開回答リンクのコピー（作成者のみ・調整さん風） */}
                      {survey.created_by === currentUserId && !survey.is_shared && (
                        <button
                          onClick={(e) => { e.stopPropagation(); handleCopyShareLink(survey); }}
                          className="p-2 text-gray-500 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors"
                          title={copiedSurveyId === survey.id ? 'コピーしました' : '回答リンクをコピー'}
                        >
                          {copiedSurveyId === survey.id ? <Check className="w-5 h-5" style={{ color: '#16a34a' }} /> : <Share2 className="w-5 h-5" />}
                        </button>
                      )}
                      {/* 締め切りボタン: 作成者かつまだ受付中の場合のみ表示 */}
                      {survey.created_by === currentUserId && survey.is_active !== false && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            handleCloseSurvey(survey.id);
                          }}
                          className="p-2 text-gray-500 hover:text-amber-600 hover:bg-amber-50 rounded-lg transition-colors"
                          title="締め切る"
                        >
                          <Lock className="w-5 h-5" />
                        </button>
                      )}
                      {survey.created_by === currentUserId && (
                        <button
                          onClick={() => handleDeleteSurvey(survey.id)}
                          className="p-2 text-gray-500 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                          title="削除"
                        >
                          <Trash2 className="w-5 h-5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* アンケート作成 */}
      {view === 'create' && (
        <div className="space-y-6">
          {/* 基本情報 */}
          <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
            <h3 className="text-gray-900 font-medium mb-4">基本情報</h3>
            <div className="space-y-4">
              <div>
                <label className="block text-gray-700 text-sm mb-2">
                  アンケート名 <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={newSurveyTitle}
                  onChange={(e) => setNewSurveyTitle(e.target.value)}
                  maxLength={200}
                  className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                  placeholder="例：活動満足度アンケート"
                />
              </div>
              <div>
                <label className="block text-gray-700 text-sm mb-2">説明</label>
                <textarea
                  value={newSurveyDescription}
                  onChange={(e) => setNewSurveyDescription(e.target.value)}
                  maxLength={5000}
                  className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent resize-none"
                  rows={3}
                  placeholder="アンケートの説明を入力（任意）"
                />
              </div>
            </div>
          </div>


          {/* セクション一覧 */}
          {newSurveySections.map((section) => (
            <div key={section.id} className={`bg-white rounded-2xl shadow-lg p-4 sm:p-6 ${section.type === 'schedule' ? 'border-l-4 border-green-500' : ''}`}>
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-2 flex-1 min-w-0">
                  {section.type === 'schedule' && <Calendar className="w-5 h-5 text-green-600 flex-shrink-0" />}
                  <input
                    type="text"
                    value={section.title}
                    onChange={(e) => updateSectionTitle(section.id, e.target.value)}
                    maxLength={200}
                    className="text-lg font-medium text-gray-900 bg-transparent border-b border-transparent hover:border-gray-300 focus:border-blue-500 focus:outline-none px-1 py-1 flex-1 min-w-0"
                  />
                </div>
                <button
                  onClick={() => removeSection(section.id)}
                  className="p-2 text-gray-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors flex-shrink-0"
                >
                  <Trash2 className="w-5 h-5" />
                </button>
              </div>

              {/* 日程調整セクション */}
              {section.type === 'schedule' ? (
                <div>
                  {/* カレンダー */}
                  {(() => {
                    const calMonth = scheduleCalendarMonths[section.id] || new Date(new Date().getFullYear(), new Date().getMonth(), 1);
                    const selDate = scheduleSelectedDates[section.id] || null;
                    const slots = section.schedule_slots || [];
                    return (
                      <>
                        <div className="border border-gray-200 rounded-xl p-3 mb-4">
                          <div className="flex items-center justify-between mb-3">
                            <button onClick={() => setScheduleCalendarMonths(p => ({ ...p, [section.id]: new Date(calMonth.getFullYear(), calMonth.getMonth() - 1, 1) }))} className="p-1 hover:bg-gray-100 rounded-lg transition-colors">
                              <ChevronLeft className="w-5 h-5 text-gray-600" />
                            </button>
                            <span className="font-medium text-gray-900">{calMonth.getFullYear()}年{calMonth.getMonth() + 1}月</span>
                            <button onClick={() => setScheduleCalendarMonths(p => ({ ...p, [section.id]: new Date(calMonth.getFullYear(), calMonth.getMonth() + 1, 1) }))} className="p-1 hover:bg-gray-100 rounded-lg transition-colors">
                              <ChevronRight className="w-5 h-5 text-gray-600" />
                            </button>
                          </div>
                          <div className="grid grid-cols-7 gap-1 text-center">
                            {['日', '月', '火', '水', '木', '金', '土'].map(d => (
                              <div key={d} className={`text-xs font-medium py-1 ${d === '日' ? 'text-red-500' : d === '土' ? 'text-blue-500' : 'text-gray-500'}`}>{d}</div>
                            ))}
                            {getCalendarDays(calMonth).map((day, idx) => {
                              if (day === null) return <div key={`empty-${idx}`} />;
                              const dateStr = `${calMonth.getFullYear()}-${String(calMonth.getMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
                              const isSelected = selDate === dateStr;
                              const hasSlots = slots.some(s => s.startsWith(dateStr));
                              const dayOfWeek = new Date(calMonth.getFullYear(), calMonth.getMonth(), day).getDay();
                              const today = new Date();
                              const isToday = today.getFullYear() === calMonth.getFullYear() && today.getMonth() === calMonth.getMonth() && today.getDate() === day;
                              const isPast = new Date(dateStr) < new Date(today.getFullYear(), today.getMonth(), today.getDate());
                              return (
                                <button
                                  key={day}
                                  onClick={() => setScheduleSelectedDates(p => ({ ...p, [section.id]: isSelected ? null : dateStr }))}
                                  disabled={isPast}
                                  className={`relative w-full aspect-square flex items-center justify-center rounded-lg text-sm transition-all
                                    ${isPast ? 'text-gray-300 cursor-not-allowed' : 'hover:bg-gray-100 cursor-pointer'}
                                    ${isSelected ? 'bg-green-500 text-white hover:bg-green-600' : ''}
                                    ${isToday && !isSelected ? 'ring-2 ring-green-400 ring-inset' : ''}
                                    ${dayOfWeek === 0 && !isSelected ? 'text-red-500' : ''}
                                    ${dayOfWeek === 6 && !isSelected ? 'text-blue-500' : ''}
                                  `}
                                >
                                  {day}
                                  {hasSlots && !isSelected && <span className="absolute bottom-0.5 left-1/2 -translate-x-1/2 w-1 h-1 bg-green-500 rounded-full" />}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {/* 選択した日付の時間追加 */}
                        {selDate && (
                          <div className="border border-green-200 bg-green-50 rounded-xl p-3 mb-4">
                            <p className="text-sm font-medium text-green-800 mb-2">
                              {formatScheduleSlot(selDate).replace(' 終日', '')} の候補を追加
                            </p>
                            <div className="flex items-center gap-2 mb-2 flex-wrap">
                              <div className="flex items-center gap-1">
                                <span className="text-xs text-gray-600">開始</span>
                                <select
                                  value={scheduleStartTimes[section.id] || ''}
                                  onChange={(e) => setScheduleStartTimes(p => ({ ...p, [section.id]: e.target.value }))}
                                  className="px-2 py-1.5 border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-transparent text-sm bg-white"
                                >
                                  <option value="">--:--</option>
                                  {Array.from({ length: 33 }, (_, i) => {
                                    const h = Math.floor(i / 2) + 8;
                                    const m = i % 2 === 0 ? '00' : '30';
                                    const val = `${String(h).padStart(2, '0')}:${m}`;
                                    return <option key={val} value={val}>{val}</option>;
                                  })}
                                </select>
                              </div>
                              <span className="text-gray-400">〜</span>
                              <div className="flex items-center gap-1">
                                <span className="text-xs text-gray-600">終了</span>
                                <select
                                  value={scheduleEndTimes[section.id] || ''}
                                  onChange={(e) => setScheduleEndTimes(p => ({ ...p, [section.id]: e.target.value }))}
                                  className="px-2 py-1.5 border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-transparent text-sm bg-white"
                                >
                                  <option value="">--:--</option>
                                  {Array.from({ length: 33 }, (_, i) => {
                                    const h = Math.floor(i / 2) + 8;
                                    const m = i % 2 === 0 ? '00' : '30';
                                    const val = `${String(h).padStart(2, '0')}:${m}`;
                                    return <option key={val} value={val}>{val}</option>;
                                  })}
                                </select>
                              </div>
                            </div>
                            <div className="flex gap-2">
                              <button
                                onClick={() => {
                                  const start = scheduleStartTimes[section.id];
                                  const end = scheduleEndTimes[section.id];
                                  if (start && end) {
                                    addSlotToSection(section.id, `${selDate}T${start}-${end}`);
                                  } else if (start) {
                                    addSlotToSection(section.id, `${selDate}T${start}`);
                                  }
                                  setScheduleStartTimes(p => ({ ...p, [section.id]: '' }));
                                  setScheduleEndTimes(p => ({ ...p, [section.id]: '' }));
                                }}
                                disabled={!scheduleStartTimes[section.id]}
                                className="flex-1 px-3 py-1.5 border border-green-300 text-green-700 rounded-lg text-sm hover:bg-green-100 disabled:opacity-50 transition-colors whitespace-nowrap"
                              >
                                時間指定で追加
                              </button>
                              <button
                                onClick={() => addSlotToSection(section.id, selDate)}
                                disabled={slots.includes(selDate)}
                                className="flex-1 px-3 py-1.5 border border-green-300 text-green-700 rounded-lg text-sm hover:bg-green-100 disabled:opacity-50 transition-colors"
                              >
                                終日で追加
                              </button>
                            </div>
                          </div>
                        )}

                        {/* 追加済みの候補日時 */}
                        {slots.length > 0 && (
                          <div>
                            <p className="text-sm font-medium text-gray-700 mb-2">候補日時（{slots.length}件）</p>
                            <div className="space-y-1.5">
                              {[...slots].sort().map((slot) => (
                                <div key={slot} className="flex items-center justify-between px-3 py-2 bg-gray-50 rounded-lg border border-gray-200">
                                  <div className="flex items-center gap-2">
                                    <Calendar className="w-4 h-4 text-green-600" />
                                    <span className="text-sm text-gray-800">{formatScheduleSlot(slot)}</span>
                                  </div>
                                  <button onClick={() => removeSlotFromSection(section.id, slot)} className="p-1 text-gray-400 hover:text-red-500 transition-colors">
                                    <X className="w-4 h-4" />
                                  </button>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </>
                    );
                  })()}
                </div>
              ) : (
                /* 通常セクション */
                <div className="space-y-4">
                  {section.questions.map((question, questionIndex) => (
                    <div key={question.id} className="border border-gray-200 rounded-lg p-4">
                      <div className="flex items-start gap-3">
                        <span className="text-gray-400 text-sm mt-2">Q{questionIndex + 1}</span>
                        <div className="flex-1">
                          <div className="flex items-center gap-2 mb-2">
                            <input
                              type="text"
                              value={question.question}
                              onChange={(e) => updateQuestion(section.id, question.id, { question: e.target.value })}
                              maxLength={1000}
                              className="flex-1 px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                              placeholder="質問を入力"
                            />
                            <button
                              onClick={() => removeQuestion(section.id, question.id)}
                              className="p-2 text-gray-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          </div>

                          <div className="flex items-center gap-4 mb-3">
                            <label className="flex items-center gap-2 text-sm">
                              <input
                                type="checkbox"
                                checked={question.required}
                                onChange={(e) => updateQuestion(section.id, question.id, { required: e.target.checked })}
                                className="rounded"
                              />
                              必須
                            </label>
                            <span className="text-sm text-gray-500">
                              {question.type === 'text' && '記述式'}
                              {question.type === 'single' && '単一選択'}
                              {question.type === 'multiple' && '複数選択'}
                            </span>
                          </div>

                          {/* 選択肢（単一/複数選択の場合） */}
                          {question.type !== 'text' && (
                            <div className="space-y-2 pl-4">
                              {question.options?.map((option, optionIndex) => (
                                <div key={optionIndex} className="flex items-center gap-2">
                                  <span className="w-6 h-6 flex items-center justify-center text-gray-400">
                                    {question.type === 'single' ? '○' : '☐'}
                                  </span>
                                  <input
                                    type="text"
                                    value={option}
                                    onChange={(e) => updateOption(section.id, question.id, optionIndex, e.target.value)}
                                    maxLength={500}
                                    className="flex-1 px-3 py-1 border border-gray-200 rounded focus:ring-2 focus:ring-blue-500 focus:border-transparent text-sm"
                                    placeholder={`選択肢 ${optionIndex + 1}`}
                                  />
                                  {question.options && question.options.length > 1 && (
                                    <button
                                      onClick={() => removeOption(section.id, question.id, optionIndex)}
                                      className="p-1 text-gray-400 hover:text-red-500"
                                    >
                                      <X className="w-4 h-4" />
                                    </button>
                                  )}
                                </div>
                              ))}
                              <button
                                onClick={() => addOption(section.id, question.id)}
                                className="flex items-center gap-1 text-blue-500 hover:text-blue-600 text-sm ml-6"
                              >
                                <Plus className="w-4 h-4" />
                                選択肢を追加
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}

                  {/* 質問追加ボタン */}
                  <div className="flex flex-wrap gap-2">
                    <button
                      onClick={() => addQuestion(section.id, 'text')}
                      className="px-3 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors text-sm flex items-center gap-1"
                    >
                      <Plus className="w-4 h-4" />
                      記述式
                    </button>
                    <button
                      onClick={() => addQuestion(section.id, 'single')}
                      className="px-3 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors text-sm flex items-center gap-1"
                    >
                      <Plus className="w-4 h-4" />
                      単一選択
                    </button>
                    <button
                      onClick={() => addQuestion(section.id, 'multiple')}
                      className="px-3 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors text-sm flex items-center gap-1"
                    >
                      <Plus className="w-4 h-4" />
                      複数選択
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}

          {/* セクション追加ボタン */}
          <button
            onClick={addSection}
            className="w-full px-6 py-3 border-2 border-dashed border-gray-300 text-gray-600 rounded-xl hover:border-blue-500 hover:text-blue-500 transition-colors flex items-center justify-center gap-2"
          >
            <Plus className="w-5 h-5" />
            セクションを追加
          </button>

          {/* 回答方法・表示先 */}
          <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex-1 pr-3">
                <p className="text-gray-900 font-medium text-sm">アプリ内から回答を受け付ける</p>
                <p className="text-gray-500 text-xs mt-1">
                  オンにすると、対象メンバーが KENDAI WORKS 上で直接回答できます（回答リンクは常に利用できます）。
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAllowAppResponse(v => !v)}
                className={`relative w-12 h-6 rounded-full transition-colors flex-shrink-0 ${allowAppResponse ? 'bg-blue-500' : 'bg-gray-300'}`}
              >
                <div className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full transition-transform ${allowAppResponse ? 'transform translate-x-6' : ''}`} />
              </button>
            </div>

            <div className="flex items-center justify-between">
              <div className="flex-1 pr-3">
                <p className="text-gray-900 font-medium text-sm">匿名で回答を集める</p>
                <p className="text-gray-500 text-xs mt-1">
                  オンにすると回答者の名前を保存せず、誰が回答したかは作成者にも表示されません（作成後は変更できません）。
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAnonymous(v => !v)}
                className={`relative w-12 h-6 rounded-full transition-colors flex-shrink-0 ${anonymous ? 'bg-blue-500' : 'bg-gray-300'}`}
              >
                <div className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full transition-transform ${anonymous ? 'transform translate-x-6' : ''}`} />
              </button>
            </div>

            <div>
              <p className="text-gray-900 font-medium text-sm mb-2">表示するメンバー</p>
              <div className="flex gap-2 mb-2">
                <button
                  type="button"
                  onClick={() => setTargetType('all')}
                  className={`flex-1 py-2 rounded-lg text-sm font-medium transition-colors ${targetType !== 'members' ? 'bg-blue-500 text-white' : 'bg-gray-100 text-gray-600'}`}
                >
                  全員
                </button>
                <button
                  type="button"
                  onClick={() => setTargetType('members')}
                  className={`flex-1 py-2 rounded-lg text-sm font-medium transition-colors ${targetType === 'members' ? 'bg-blue-500 text-white' : 'bg-gray-100 text-gray-600'}`}
                >
                  特定のメンバー
                </button>
              </div>
              {targetType === 'members' && (
                <>
                  <div className="border border-gray-200 rounded-lg overflow-y-auto divide-y divide-gray-100" style={{ maxHeight: '12rem' }}>
                    {organizationMembers.length === 0 ? (
                      <p className="text-gray-400 text-sm text-center py-4">メンバーがいません</p>
                    ) : organizationMembers.map(m => {
                      const checked = targetMemberIds.includes(m.id);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => setTargetMemberIds(prev => checked ? prev.filter(id => id !== m.id) : [...prev, m.id])}
                          className="w-full flex items-center gap-3 px-3 py-2 hover:bg-gray-50 text-left"
                        >
                          <div className={`w-5 h-5 rounded border-2 flex items-center justify-center flex-shrink-0 ${checked ? 'bg-blue-500 border-blue-500' : 'border-gray-300'}`}>
                            {checked && <Check className="w-3 h-3 text-white" />}
                          </div>
                          <span className="text-sm text-gray-800">{m.name}</span>
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-gray-400 text-xs mt-1">{targetMemberIds.length}人を選択中。選択したメンバーにのみ表示されます。</p>
                </>
              )}
            </div>
          </div>

          {/* 作成ボタン */}
          <div className="flex flex-col gap-3">
            <button
              onClick={handleCreateSurvey}
              disabled={isCreating || !newSurveyTitle.trim() || newSurveySections.length === 0}
              className="w-full px-6 py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-xl hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {isCreating ? (
                <>
                  <Loader2 className="w-5 h-5 animate-spin" />
                  作成中...
                </>
              ) : (
                <>
                  <Check className="w-5 h-5" />
                  アンケートを作成
                </>
              )}
            </button>
          </div>
        </div>
      )}


      {/* アプリ内回答フォーム */}
      {view === 'respond' && selectedSurvey && (
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <div className="space-y-6">
            {selectedSurvey.sections.filter(s => s.type !== 'schedule').map(section => (
              <div key={section.id}>
                {section.title && <h3 className="text-gray-900 font-bold mb-3">{section.title}</h3>}
                <div className="space-y-5">
                  {section.questions.map(q => (
                    <div key={q.id}>
                      <p className="text-gray-900 mb-2">
                        {q.question}
                        {q.required && <span className="text-red-500 ml-1">*</span>}
                      </p>
                      {q.type === 'text' && (
                        <textarea
                          value={(answers[q.id] as string) || ''}
                          onChange={(e) => setAnswers(prev => ({ ...prev, [q.id]: e.target.value }))}
                          maxLength={5000}
                          rows={3}
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none"
                          style={{ fontSize: '16px' }}
                          placeholder="回答を入力"
                        />
                      )}
                      {q.type === 'single' && (
                        <div className="space-y-2">
                          {(q.options || []).map(opt => (
                            <label key={opt} className="flex items-center gap-2 p-2 rounded-lg hover:bg-gray-50 cursor-pointer">
                              <input
                                type="radio"
                                name={q.id}
                                value={opt}
                                checked={answers[q.id] === opt}
                                onChange={() => setAnswers(prev => ({ ...prev, [q.id]: opt }))}
                                className="w-4 h-4"
                              />
                              <span className="text-gray-800">{opt}</span>
                            </label>
                          ))}
                        </div>
                      )}
                      {q.type === 'multiple' && (
                        <div className="space-y-2">
                          {(q.options || []).map(opt => {
                            const arr = (answers[q.id] as string[]) || [];
                            const checked = arr.includes(opt);
                            return (
                              <label key={opt} className="flex items-center gap-2 p-2 rounded-lg hover:bg-gray-50 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => setAnswers(prev => {
                                    const cur = (prev[q.id] as string[]) || [];
                                    return { ...prev, [q.id]: cur.includes(opt) ? cur.filter(o => o !== opt) : [...cur, opt] };
                                  })}
                                  className="w-4 h-4"
                                />
                                <span className="text-gray-800">{opt}</span>
                              </label>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))}

            {selectedSurvey.sections.some(s => s.type === 'schedule') && (
              <div className="p-3 bg-gray-50 border border-gray-200 rounded-lg">
                <p className="text-gray-600 text-sm">
                  日程調整セクションはアプリ内回答に対応していません。回答リンクからご回答ください。
                </p>
              </div>
            )}

            <p className="text-xs text-gray-500">
              {selectedSurvey.anonymous === true
                ? 'この回答は匿名で集計され、名前は保存されません'
                : '回答者の名前は作成者と閲覧者に表示されます'}
            </p>

            <button
              onClick={handleSubmitResponse}
              disabled={submittingResponse}
              className="w-full px-6 py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-xl hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {submittingResponse ? (
                <>
                  <Loader2 className="w-5 h-5 animate-spin" />
                  送信中...
                </>
              ) : (
                <>
                  <Check className="w-5 h-5" />
                  回答を送信
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {/* 回答一覧 */}
      {view === 'results' && selectedSurvey && (
        <div className="space-y-6">
          {responsesLoading ? (
            <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
              <div className="flex items-center justify-center py-12">
                <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
              </div>
            </div>
          ) : responses.length === 0 ? (
            <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
              <div className="text-center py-12">
                <BarChart3 className="w-16 h-16 text-gray-300 mx-auto mb-4" />
                <p className="text-gray-500">まだ回答がありません</p>
              </div>
            </div>
          ) : (
            <>
              {/* 日程調整セクションの集計結果 */}
              {selectedSurvey.sections.filter(s => s.type === 'schedule').map(section => {
                const question = section.questions[0];
                if (!question?.options || question.options.length === 0) return null;
                const slotStats: Record<string, { ok: string[]; maybe: string[]; ng: string[] }> = {};
                for (const opt of question.options) {
                  slotStats[opt] = { ok: [], maybe: [], ng: [] };
                }
                for (const resp of responses) {
                  const raw = resp.answers[question.id];
                  let parsed: Record<string, string> = {};
                  try {
                    if (typeof raw === 'string' && raw.startsWith('{')) parsed = JSON.parse(raw);
                  } catch {}
                  for (const opt of question.options!) {
                    const val = parsed[opt];
                    if (val === '○') slotStats[opt].ok.push(resp.user_name);
                    else if (val === '△') slotStats[opt].maybe.push(resp.user_name);
                    else slotStats[opt].ng.push(resp.user_name);
                  }
                }
                const sortedSlots = [...question.options].sort((a, b) => {
                  const diff = slotStats[b].ok.length - slotStats[a].ok.length;
                  if (diff !== 0) return diff;
                  return slotStats[b].maybe.length - slotStats[a].maybe.length;
                });
                const maxOk = Math.max(...sortedSlots.map(s => slotStats[s].ok.length));

                return (
                  <div key={section.id} className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
                    <div className="flex items-center gap-2 mb-4">
                      <Calendar className="w-5 h-5 text-green-600" />
                      <h3 className="text-gray-900 font-medium">{section.title}の集計結果</h3>
                      <span className="text-sm text-gray-500 ml-auto">{responses.length}人が回答</span>
                    </div>
                    <div className="space-y-3">
                      {sortedSlots.map((slot) => {
                        const stats = slotStats[slot];
                        const isBest = stats.ok.length === maxOk && maxOk > 0;
                        return (
                          <div key={slot} className={`border rounded-xl p-3 ${isBest ? 'border-green-400 bg-green-50' : 'border-gray-200'}`}>
                            <div className="flex items-center justify-between mb-2">
                              <div className="flex items-center gap-2">
                                {isBest && <span className="text-xs bg-green-500 text-white px-2 py-0.5 rounded-full font-medium">BEST</span>}
                                <span className="text-sm font-medium text-gray-900">{slot}</span>
                              </div>
                              <div className="flex items-center gap-2 text-xs">
                                <span className="text-green-600 font-medium">○{stats.ok.length}</span>
                                <span className="text-yellow-600 font-medium">△{stats.maybe.length}</span>
                                <span className="text-gray-400 font-medium">×{stats.ng.length}</span>
                              </div>
                            </div>
                            <div className="flex rounded-full h-2 overflow-hidden bg-gray-100">
                              {stats.ok.length > 0 && <div className="bg-green-500" style={{ width: `${(stats.ok.length / responses.length) * 100}%` }} />}
                              {stats.maybe.length > 0 && <div className="bg-yellow-400" style={{ width: `${(stats.maybe.length / responses.length) * 100}%` }} />}
                              {stats.ng.length > 0 && <div className="bg-gray-300" style={{ width: `${(stats.ng.length / responses.length) * 100}%` }} />}
                            </div>
                            <div className="mt-2 text-xs text-gray-500 space-y-0.5">
                              {stats.ok.length > 0 && <div><span className="text-green-600">○</span> {stats.ok.join(', ')}</div>}
                              {stats.maybe.length > 0 && <div><span className="text-yellow-600">△</span> {stats.maybe.join(', ')}</div>}
                              {stats.ng.length > 0 && <div><span className="text-gray-400">×</span> {stats.ng.join(', ')}</div>}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}

              {/* 通常セクション: 「質問ごと」集計 / 「回答者ごと」 の切替 */}
              {selectedSurvey.sections.some(s => s.type !== 'schedule') && (
                <>
                  {/* 表示モード切替 */}
                  <div className="bg-white rounded-2xl shadow-lg p-2 flex gap-2">
                    <button
                      onClick={() => setResultMode('byQuestion')}
                      className={`flex-1 py-2 rounded-lg text-sm font-medium transition-colors ${
                        resultMode === 'byQuestion' ? 'bg-blue-500 text-white' : 'text-gray-600 hover:bg-gray-100'
                      }`}
                    >
                      質問ごと
                    </button>
                    <button
                      onClick={() => setResultMode('byPerson')}
                      className={`flex-1 py-2 rounded-lg text-sm font-medium transition-colors ${
                        resultMode === 'byPerson' ? 'bg-blue-500 text-white' : 'text-gray-600 hover:bg-gray-100'
                      }`}
                    >
                      回答者ごと
                    </button>
                  </div>

                  {resultMode === 'byQuestion' ? (
                    /* 質問ごとの集計（Googleフォーム風） */
                    <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6 space-y-6">
                      {selectedSurvey.sections.filter(s => s.type !== 'schedule').map(section => (
                        <div key={section.id}>
                          <h4 className="text-sm font-medium text-gray-500 mb-3">{section.title}</h4>
                          <div className="space-y-5">
                            {section.questions.map(question => {
                              // 自由記述: 回答をすべて列挙
                              if (question.type === 'text') {
                                const texts = responses
                                  .map(r => r.answers[question.id])
                                  .filter((a): a is string => typeof a === 'string' && a.trim() !== '');
                                return (
                                  <div key={question.id} className="border border-gray-200 rounded-xl p-4">
                                    <p className="text-gray-900 font-medium">{question.question}</p>
                                    <p className="text-xs text-gray-400 mt-1 mb-3">{texts.length}件の回答</p>
                                    {texts.length === 0 ? (
                                      <p className="text-sm text-gray-400">回答なし</p>
                                    ) : (
                                      <div className="space-y-2">
                                        {texts.map((t, i) => (
                                          <div key={i} className="bg-gray-50 rounded-lg px-3 py-2 text-sm text-gray-800 break-words">{t}</div>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                );
                              }
                              // 単一選択 / 複数選択: 選択肢ごとの件数を集計
                              const opts = question.options || [];
                              const counts: Record<string, number> = {};
                              opts.forEach(o => { counts[o] = 0; });
                              let answeredCount = 0;
                              for (const r of responses) {
                                const a = r.answers[question.id];
                                if (question.type === 'multiple') {
                                  const arr = Array.isArray(a) ? a : (typeof a === 'string' && a ? [a] : []);
                                  if (arr.length > 0) answeredCount++;
                                  arr.forEach(v => { if (v in counts) counts[v]++; });
                                } else {
                                  const v = Array.isArray(a) ? a[0] : a;
                                  if (typeof v === 'string' && v) {
                                    answeredCount++;
                                    if (v in counts) counts[v]++;
                                  }
                                }
                              }
                              const denom = responses.length || 1;
                              return (
                                <div key={question.id} className="border border-gray-200 rounded-xl p-4">
                                  <p className="text-gray-900 font-medium">{question.question}</p>
                                  <p className="text-xs text-gray-400 mt-1 mb-3">
                                    {answeredCount}件の回答{question.type === 'multiple' ? '（複数選択可）' : ''}
                                  </p>
                                  <div className="space-y-3">
                                    {opts.map(opt => {
                                      const c = counts[opt];
                                      const pct = Math.round((c / denom) * 100);
                                      return (
                                        <div key={opt}>
                                          <div className="flex items-center justify-between text-sm mb-1">
                                            <span className="text-gray-700 break-words">{opt}</span>
                                            <span className="text-gray-500 flex-shrink-0 ml-2">{c}件 ({pct}%)</span>
                                          </div>
                                          <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                                            <div className="h-full bg-blue-500 rounded-full" style={{ width: `${pct}%` }} />
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                  /* 回答者ごと（従来の一覧表示） */
                  <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
                    <div className="space-y-6">
                      {responses.map((response) => (
                        <div key={response.id} className="border border-gray-200 rounded-xl p-4">
                        <div className="flex items-center justify-between mb-4">
                          <div className="flex items-center gap-3">
                            {response.user_avatar_url ? (
                              <img
                                src={response.user_avatar_url}
                                alt={response.user_name}
                                className="w-10 h-10 rounded-full object-cover"
                              />
                            ) : (
                              <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-blue-600 rounded-full flex items-center justify-center text-white font-medium">
                                {response.user_name.charAt(0).toUpperCase()}
                              </div>
                            )}
                            <div>
                              <span className="font-medium text-gray-900">{response.user_name}</span>
                              {response.organization_name && response.organization_id !== organizationId && (
                                <div className="flex items-center gap-1 text-sm text-purple-600">
                                  <Building2 className="w-3 h-3" />
                                  <span>{response.organization_name}</span>
                                </div>
                              )}
                            </div>
                          </div>
                          <span className="text-sm text-gray-500">{formatDate(response.submitted_at)}</span>
                        </div>

                        <div className="space-y-4">
                          {selectedSurvey.sections.filter(s => s.type !== 'schedule').map(section => (
                            <div key={section.id}>
                              <h4 className="text-sm font-medium text-gray-500 mb-2">{section.title}</h4>
                              {section.questions.map(question => {
                                const answer = response.answers[question.id];
                                return (
                                  <div key={question.id} className="mb-3">
                                    <p className="text-sm text-gray-600">{question.question}</p>
                                    <p className="text-gray-900 mt-1">
                                      {Array.isArray(answer) ? answer.join(', ') : answer || '(未回答)'}
                                    </p>
                                  </div>
                                );
                              })}
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
                  )}
                </>
              )}
            </>
          )}
        </div>
      )}
      {/* 回答閲覧者選択モーダル */}
      {viewerModal.render && selectedSurvey && (
        <div
          className={`fixed inset-0 bg-black/50 z-50 flex items-end sm:items-center justify-center ${viewerModal.closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}
          onClick={() => setShowViewerModal(false)}
          onTouchMove={(e) => e.preventDefault()}
        >
          <div
            className={`bg-white w-full sm:w-96 sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden ${viewerModal.closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}
            style={{ maxHeight: '70vh' }}
            onClick={(e) => e.stopPropagation()}
            onTouchMove={(e) => e.stopPropagation()}
          >
            {/* ヘッダー */}
            <div className="flex items-center justify-between p-4 border-b flex-shrink-0">
              <h3 className="font-medium text-gray-900">回答を共有するメンバー</h3>
              <button onClick={() => setShowViewerModal(false)}>
                <X className="w-5 h-5 text-gray-500" />
              </button>
            </div>

            {/* メンバーリスト */}
            <div
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
              style={{ WebkitOverflowScrolling: 'touch' }}
              onTouchMove={(e) => e.stopPropagation()}
            >
              {viewerLoading ? (
                <div className="flex items-center justify-center py-12">
                  <Loader2 className="w-6 h-6 text-blue-500 animate-spin" />
                </div>
              ) : viewerMembers.length === 0 ? (
                <p className="text-center text-gray-500 py-8 text-sm">メンバーがいません</p>
              ) : (() => {
                const ownMembers = viewerMembers.filter(m => !m.organizationName);
                const crossOrgMembers = viewerMembers.filter(m => m.organizationName);
                // 他団体メンバーを団体名でグループ化
                const crossOrgGroups: Record<string, ShareMember[]> = {};
                for (const m of crossOrgMembers) {
                  const orgName = m.organizationName!;
                  if (!crossOrgGroups[orgName]) crossOrgGroups[orgName] = [];
                  crossOrgGroups[orgName].push(m);
                }

                const renderMember = (member: ShareMember) => (
                  <button
                    key={member.id}
                    onClick={() => {
                      setSelectedViewers(prev =>
                        prev.includes(member.id)
                          ? prev.filter(id => id !== member.id)
                          : [...prev, member.id]
                      );
                    }}
                    className="w-full p-4 flex items-center gap-3 hover:bg-gray-50 active:bg-gray-100 border-b border-gray-100 transition-colors"
                  >
                    <div className={`w-5 h-5 rounded border-2 flex items-center justify-center flex-shrink-0 ${
                      selectedViewers.includes(member.id)
                        ? 'bg-blue-500 border-blue-500'
                        : 'border-gray-300'
                    }`}>
                      {selectedViewers.includes(member.id) && (
                        <Check className="w-3 h-3 text-white" />
                      )}
                    </div>
                    {member.profileImageUrl ? (
                      <img src={member.profileImageUrl} alt={member.name} className="w-10 h-10 rounded-full object-cover flex-shrink-0" />
                    ) : (
                      <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0">
                        <span className="text-white font-medium text-sm">{member.name.charAt(0)}</span>
                      </div>
                    )}
                    <span className="text-gray-900 text-sm flex-1 text-left">{member.name}</span>
                  </button>
                );

                return (
                  <>
                    {ownMembers.length > 0 && ownMembers.map(renderMember)}
                    {Object.entries(crossOrgGroups).map(([orgName, members]) => (
                      <div key={orgName}>
                        <div className="px-4 py-2 bg-gray-50 border-b border-gray-100 flex items-center gap-2">
                          <Building2 className="w-3.5 h-3.5 text-purple-500" />
                          <span className="text-xs font-medium text-purple-600">{orgName}</span>
                        </div>
                        {members.map(renderMember)}
                      </div>
                    ))}
                  </>
                );
              })()}
            </div>

            {/* 保存ボタン */}
            <div className="p-4 border-t flex-shrink-0">
              <button
                onClick={handleSaveViewers}
                disabled={viewerSaving}
                className="w-full py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-xl hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {viewerSaving ? (
                  <>
                    <Loader2 className="w-5 h-5 animate-spin" />
                    保存中...
                  </>
                ) : (
                  <>
                    <Check className="w-5 h-5" />
                    保存（{selectedViewers.length}人選択）
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
