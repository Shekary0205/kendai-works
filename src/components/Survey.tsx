import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { ClipboardList, Plus, Loader2, X, ChevronRight, Check, BarChart3, Trash2, Share2, Building2, UserPlus, Calendar, ChevronLeft, Lock, MoreHorizontal } from 'lucide-react';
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

  // 「…」の操作シート (対象のアンケートID)
  const [actionSurveyId, setActionSurveyId] = useState<string | null>(null);
  const actionModal = useAnimatedModal(actionSurveyId !== null, () => setActionSurveyId(null));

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

  // 画面の土台 (Dashboard 側が灰色の背景・スクロール・safe-area を持つ)
  const rootStyle: React.CSSProperties = { overflow: 'visible', minHeight: '100%', maxWidth: 672, margin: '0 auto', background: 'transparent' };
  const barStyle: React.CSSProperties = {
    position: 'sticky', bottom: 0, zIndex: 2,
    background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)',
    paddingBottom: 'calc(16px + env(safe-area-inset-bottom, 0px))',
  };
  const dateInputStyle: React.CSSProperties = { WebkitAppearance: 'none', appearance: 'none', minWidth: 0 };
  const soft: React.CSSProperties = { background: 'var(--kw-soft)' };

  // ローディング表示
  if (loading) {
    return (
      <div className="kw" style={rootStyle}>
        <div style={{ display: 'flex', justifyContent: 'center', padding: '64px 0' }}>
          <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
        </div>
      </div>
    );
  }

  const handleBack = () => {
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
  };

  const openResults = (survey: Survey) => {
    setSelectedSurvey(survey);
    fetchResponses(survey);
    setView('results');
  };

  const canViewResults = (survey: Survey) =>
    survey.created_by === currentUserId || (survey.result_viewers || []).includes(currentUserId);

  const actionSurvey = surveys.find(s => s.id === actionSurveyId) || null;

  // 「…」シートに並べる操作 (一覧の各行ごと)
  const getActions = (survey: Survey) => {
    const list: { key: string; label: string; icon: React.ReactNode; danger?: boolean; keepOpen?: boolean; run: () => void }[] = [];
    if (survey.created_by === currentUserId && !survey.is_shared) {
      list.push({
        key: 'link',
        label: copiedSurveyId === survey.id ? 'コピーしました' : '回答リンクをコピー',
        icon: copiedSurveyId === survey.id ? <Check /> : <Share2 />,
        keepOpen: true,
        run: () => handleCopyShareLink(survey),
      });
    }
    if (survey.created_by === currentUserId && survey.is_active !== false) {
      list.push({ key: 'close', label: '締め切る', icon: <Lock />, run: () => handleCloseSurvey(survey.id) });
    }
    if (survey.created_by === currentUserId) {
      list.push({ key: 'delete', label: '削除', icon: <Trash2 />, danger: true, run: () => handleDeleteSurvey(survey.id) });
    }
    return list;
  };

  const headerTitle =
    view === 'list' ? 'アンケート'
    : view === 'create' ? 'アンケート作成'
    : view === 'respond' ? (selectedSurvey?.title || '回答')
    : '回答一覧';

  const optionRow = (kind: 'radio' | 'check', checked: boolean, label: string, onClick: () => void) => (
    <button
      key={label}
      type="button"
      role={kind === 'radio' ? 'radio' : 'checkbox'}
      aria-checked={checked}
      onClick={onClick}
      className="kw-press"
      style={{ ...soft, display: 'flex', alignItems: 'center', gap: 12, minHeight: 52, padding: '8px 16px', borderRadius: 16, textAlign: 'left', width: '100%' }}
    >
      {kind === 'radio'
        ? <span className={`kw-radio${checked ? ' is-on' : ''}`} />
        : <span className={`kw-check${checked ? ' is-on' : ''}`}>{checked && <Check />}</span>}
      <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{label}</span>
    </button>
  );

  const avatarOf = (name: string, url?: string) => url ? (
    <img src={url} alt={name} style={{ width: 40, height: 40, borderRadius: '50%', objectFit: 'cover', flex: 'none' }} />
  ) : (
    <span className="kw-avatar">{name.charAt(0).toUpperCase()}</span>
  );

  return (
    <div ref={scrollMemoryRef} key={`survey-${view}`} className="kw kw-enter" style={rootStyle}>
      <header className="kw-top is-sub">
        <button className="kw-icon-btn" aria-label="戻る" onClick={handleBack}><ChevronLeft /></button>
        <h1 className="kw-ellip">{headerTitle}</h1>
        {view === 'list' ? (
          <button className="kw-icon-btn" aria-label="作成" onClick={() => setView('create')}><Plus /></button>
        ) : view === 'results' && selectedSurvey?.created_by === currentUserId ? (
          <button className="kw-icon-btn" aria-label="回答共有" onClick={openViewerModal}><UserPlus /></button>
        ) : (
          <span className="kw-top-space" />
        )}
      </header>

      {/* アンケート一覧 */}
      {view === 'list' && (
        <main className="kw-body" style={{ gap: 16 }}>
          {surveys.length === 0 ? (
            <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '40px 20px' }}>
              <span className="kw-ic is-p" style={{ width: 64, height: 64 }}><ClipboardList style={{ width: 30, height: 30 }} /></span>
              <p className="kw-sub">アンケートはまだありません</p>
              <button className="kw-btn is-primary" onClick={() => setView('create')}>最初のアンケートを作成</button>
            </div>
          ) : (
            <div className="kw-group">
              {surveys.map(survey => {
                const canView = canViewResults(survey);
                const actions = getActions(survey);
                const canAnswer = survey.allow_app_response && survey.is_active !== false && survey.survey_type !== 'schedule';
                const mainInner = (
                  <>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <b className="kw-ellip" style={{ maxWidth: '100%' }}>{survey.title}</b>
                      {survey.survey_type === 'schedule' && <span className="kw-pill is-ok">日程調整</span>}
                      {survey.anonymous === true && <span className="kw-pill">匿名</span>}
                      {survey.is_shared && <span className="kw-pill is-info">共有</span>}
                      {survey.is_active === false && <span className="kw-pill">締め切り済み</span>}
                    </div>
                    {survey.description && <span className="kw-ellip">{survey.description}</span>}
                    <span>
                      {survey.is_shared ? `${survey.source_organization_name}から共有` : `作成者: ${survey.created_by_name}`}
                      {' ・ '}{formatDate(survey.created_at)}{' ・ '}
                      <span className="kw-num">{survey.response_count}</span>件の回答
                    </span>
                  </>
                );
                return (
                  <div key={survey.id} className="kw-row" style={{ alignItems: 'center', paddingRight: 10 }}>
                    {canView ? (
                      <button
                        className="kw-row-main"
                        style={{ textAlign: 'left', alignItems: 'stretch', minHeight: 44 }}
                        onClick={() => openResults(survey)}
                        aria-label={`${survey.title} 回答一覧`}
                      >
                        {mainInner}
                      </button>
                    ) : (
                      <div className="kw-row-main">{mainInner}</div>
                    )}
                    {survey.is_active === false && !canView && <span className="kw-pill">受付終了</span>}
                    {canAnswer && (
                      survey.has_responded ? (
                        <span className="kw-pill is-ok">回答済み</span>
                      ) : (
                        <button className="kw-btn is-tonal is-sm" style={{ height: 36, padding: '0 14px', flex: 'none' }} onClick={(e) => { e.stopPropagation(); handleStartRespond(survey); }}>
                          回答する
                        </button>
                      )
                    )}
                    {canView && actions.length === 0 && <ChevronRight className="kw-chev" />}
                    {actions.length === 1 && (
                      <button
                        className="kw-icon-btn"
                        style={{ ...soft, color: actions[0].danger ? 'var(--kw-ng)' : undefined }}
                        aria-label={actions[0].label}
                        onClick={(e) => { e.stopPropagation(); actions[0].run(); }}
                      >
                        {actions[0].icon}
                      </button>
                    )}
                    {actions.length > 1 && (
                      <button
                        className="kw-icon-btn"
                        style={soft}
                        aria-label="操作"
                        onClick={(e) => { e.stopPropagation(); setActionSurveyId(survey.id); }}
                      >
                        <MoreHorizontal />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </main>
      )}

      {/* アンケート作成 */}
      {view === 'create' && (
        <>
          <main className="kw-body" style={{ gap: 16 }}>
            {/* 基本情報 */}
            <div className="kw-card">
              <div className="kw-field">
                <label>アンケート名<span className="kw-req">必須</span></label>
                <input
                  type="text"
                  className="kw-input"
                  value={newSurveyTitle}
                  onChange={(e) => setNewSurveyTitle(e.target.value)}
                  maxLength={200}
                  placeholder="例：活動満足度アンケート"
                />
              </div>
              <div className="kw-field">
                <label>説明</label>
                <textarea
                  className="kw-input is-area"
                  value={newSurveyDescription}
                  onChange={(e) => setNewSurveyDescription(e.target.value)}
                  maxLength={5000}
                  rows={3}
                  placeholder="アンケートの説明を入力（任意）"
                />
              </div>
            </div>

            {/* セクション一覧 */}
            {newSurveySections.map((section) => (
              <div key={section.id} className="kw-card">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {section.type === 'schedule' && <Calendar style={{ color: 'var(--kw-ok)' }} />}
                  <input
                    type="text"
                    className="kw-input"
                    style={{ flex: 1, minWidth: 0, fontWeight: 700 }}
                    value={section.title}
                    onChange={(e) => updateSectionTitle(section.id, e.target.value)}
                    maxLength={200}
                    aria-label="セクション名"
                  />
                  <button className="kw-icon-btn" style={{ ...soft, color: 'var(--kw-ng)' }} aria-label="セクションを削除" onClick={() => removeSection(section.id)}>
                    <Trash2 />
                  </button>
                </div>

                {section.type === 'schedule' ? (
                  (() => {
                    const calMonth = scheduleCalendarMonths[section.id] || new Date(new Date().getFullYear(), new Date().getMonth(), 1);
                    const selDate = scheduleSelectedDates[section.id] || null;
                    const slots = section.schedule_slots || [];
                    const timeOptions = Array.from({ length: 33 }, (_, i) => {
                      const h = Math.floor(i / 2) + 8;
                      const m = i % 2 === 0 ? '00' : '30';
                      return `${String(h).padStart(2, '0')}:${m}`;
                    });
                    return (
                      <>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                          <button className="kw-icon-btn" style={soft} aria-label="前の月" onClick={() => setScheduleCalendarMonths(p => ({ ...p, [section.id]: new Date(calMonth.getFullYear(), calMonth.getMonth() - 1, 1) }))}>
                            <ChevronLeft />
                          </button>
                          <b className="kw-num">{calMonth.getFullYear()}年{calMonth.getMonth() + 1}月</b>
                          <button className="kw-icon-btn" style={soft} aria-label="次の月" onClick={() => setScheduleCalendarMonths(p => ({ ...p, [section.id]: new Date(calMonth.getFullYear(), calMonth.getMonth() + 1, 1) }))}>
                            <ChevronRight />
                          </button>
                        </div>
                        <div className="kw-cal">
                          {['日', '月', '火', '水', '木', '金', '土'].map(d => (
                            <span key={d} className="is-head">{d}</span>
                          ))}
                          {getCalendarDays(calMonth).map((day, idx) => {
                            if (day === null) return <span key={`empty-${idx}`} />;
                            const dateStr = `${calMonth.getFullYear()}-${String(calMonth.getMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
                            const isSelected = selDate === dateStr;
                            const hasSlots = slots.some(sl => sl.startsWith(dateStr));
                            const dayOfWeek = new Date(calMonth.getFullYear(), calMonth.getMonth(), day).getDay();
                            const today = new Date();
                            const isToday = today.getFullYear() === calMonth.getFullYear() && today.getMonth() === calMonth.getMonth() && today.getDate() === day;
                            const isPast = new Date(dateStr) < new Date(today.getFullYear(), today.getMonth(), today.getDate());
                            const cls = [
                              isPast ? 'is-out' : '',
                              isSelected ? 'is-sel' : '',
                              isToday ? 'is-today' : '',
                              dayOfWeek === 0 && !isSelected && !isToday ? 'is-sun' : '',
                              dayOfWeek === 6 && !isSelected && !isToday ? 'is-sat' : '',
                              hasSlots ? 'has-ev' : '',
                            ].filter(Boolean).join(' ');
                            return (
                              <button
                                key={day}
                                className={cls}
                                disabled={isPast}
                                style={isPast ? { opacity: 0.4 } : undefined}
                                onClick={() => setScheduleSelectedDates(p => ({ ...p, [section.id]: isSelected ? null : dateStr }))}
                              >
                                {day}
                              </button>
                            );
                          })}
                        </div>

                        {/* 選択した日付の時間追加 */}
                        {selDate && (
                          <div style={{ ...soft, borderRadius: 16, padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
                            <b>{formatScheduleSlot(selDate).replace(' 終日', '')} の候補を追加</b>
                            <div className="kw-form" style={{ background: 'var(--kw-surface)' }}>
                              <div className="kw-form-row">
                                <label>開始</label>
                                <select value={scheduleStartTimes[section.id] || ''} onChange={(e) => setScheduleStartTimes(p => ({ ...p, [section.id]: e.target.value }))}>
                                  <option value="">--:--</option>
                                  {timeOptions.map(val => <option key={val} value={val}>{val}</option>)}
                                </select>
                              </div>
                              <div className="kw-form-row">
                                <label>終了</label>
                                <select value={scheduleEndTimes[section.id] || ''} onChange={(e) => setScheduleEndTimes(p => ({ ...p, [section.id]: e.target.value }))}>
                                  <option value="">--:--</option>
                                  {timeOptions.map(val => <option key={val} value={val}>{val}</option>)}
                                </select>
                              </div>
                            </div>
                            <div style={{ display: 'flex', gap: 8 }}>
                              <button
                                className="kw-btn is-white is-sm"
                                style={{ flex: 1, padding: '0 8px' }}
                                disabled={!scheduleStartTimes[section.id]}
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
                              >
                                時間指定で追加
                              </button>
                              <button
                                className="kw-btn is-white is-sm"
                                style={{ flex: 1, padding: '0 8px' }}
                                disabled={slots.includes(selDate)}
                                onClick={() => addSlotToSection(section.id, selDate)}
                              >
                                終日で追加
                              </button>
                            </div>
                          </div>
                        )}

                        {/* 追加済みの候補日時 */}
                        {slots.length > 0 && (
                          <div className="kw-field">
                            <div className="kw-label">候補日時（{slots.length}件）</div>
                            <div className="kw-group" style={soft}>
                              {[...slots].sort().map((slot) => (
                                <div key={slot} className="kw-row" style={{ minHeight: 52 }}>
                                  <Calendar style={{ color: 'var(--kw-ok)', width: 20, height: 20 }} />
                                  <div className="kw-row-main"><b>{formatScheduleSlot(slot)}</b></div>
                                  <button className="kw-icon-btn is-bare" aria-label="候補を削除" onClick={() => removeSlotFromSection(section.id, slot)}>
                                    <X />
                                  </button>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </>
                    );
                  })()
                ) : (
                  /* 通常セクション */
                  <>
                    {section.questions.map((question, questionIndex) => (
                      <div key={question.id} style={{ ...soft, borderRadius: 16, padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span className="kw-pill is-info">Q{questionIndex + 1}</span>
                          <span className="kw-sub" style={{ flex: 1 }}>
                            {question.type === 'text' && '記述式'}
                            {question.type === 'single' && '単一選択'}
                            {question.type === 'multiple' && '複数選択'}
                          </span>
                          <button className="kw-icon-btn is-bare" aria-label="質問を削除" onClick={() => removeQuestion(section.id, question.id)}>
                            <X />
                          </button>
                        </div>
                        <input
                          type="text"
                          className="kw-input"
                          style={{ background: 'var(--kw-surface)' }}
                          value={question.question}
                          onChange={(e) => updateQuestion(section.id, question.id, { question: e.target.value })}
                          maxLength={1000}
                          placeholder="質問を入力"
                        />
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                          <span style={{ fontWeight: 600, fontSize: 14 }}>必須</span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={question.required}
                            aria-label="必須"
                            className={`kw-switch${question.required ? ' is-on' : ''}`}
                            onClick={() => updateQuestion(section.id, question.id, { required: !question.required })}
                          />
                        </div>

                        {/* 選択肢（単一/複数選択の場合） */}
                        {question.type !== 'text' && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                            {question.options?.map((option, optionIndex) => (
                              <div key={optionIndex} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <span className={question.type === 'single' ? 'kw-radio' : 'kw-check'} />
                                <input
                                  type="text"
                                  className="kw-input"
                                  style={{ flex: 1, minWidth: 0, height: 48, background: 'var(--kw-surface)' }}
                                  value={option}
                                  onChange={(e) => updateOption(section.id, question.id, optionIndex, e.target.value)}
                                  maxLength={500}
                                  placeholder={`選択肢 ${optionIndex + 1}`}
                                />
                                {question.options && question.options.length > 1 && (
                                  <button className="kw-icon-btn is-bare" aria-label="選択肢を削除" onClick={() => removeOption(section.id, question.id, optionIndex)}>
                                    <X />
                                  </button>
                                )}
                              </div>
                            ))}
                            <button className="kw-btn is-text" style={{ alignSelf: 'flex-start' }} onClick={() => addOption(section.id, question.id)}>
                              <Plus />選択肢を追加
                            </button>
                          </div>
                        )}
                      </div>
                    ))}

                    {/* 質問追加ボタン */}
                    <div className="kw-chips">
                      <button className="kw-chip" onClick={() => addQuestion(section.id, 'text')}><Plus style={{ width: 16, height: 16 }} />記述式</button>
                      <button className="kw-chip" onClick={() => addQuestion(section.id, 'single')}><Plus style={{ width: 16, height: 16 }} />単一選択</button>
                      <button className="kw-chip" onClick={() => addQuestion(section.id, 'multiple')}><Plus style={{ width: 16, height: 16 }} />複数選択</button>
                    </div>
                  </>
                )}
              </div>
            ))}

            {/* セクション追加ボタン */}
            <button className="kw-btn is-white is-block" onClick={addSection}>
              <Plus />セクションを追加
            </button>

            {/* 回答方法・表示先 */}
            <div className="kw-group">
              <div className="kw-row">
                <div className="kw-row-main"><b>アプリ内から回答を受け付ける</b></div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={allowAppResponse}
                  aria-label="アプリ内から回答を受け付ける"
                  className={`kw-switch${allowAppResponse ? ' is-on' : ''}`}
                  onClick={() => setAllowAppResponse(v => !v)}
                />
              </div>
              <div className="kw-row">
                <div className="kw-row-main">
                  <b>匿名で回答を集める</b>
                  <span>作成後は変更できません</span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={anonymous}
                  aria-label="匿名で回答を集める"
                  className={`kw-switch${anonymous ? ' is-on' : ''}`}
                  onClick={() => setAnonymous(v => !v)}
                />
              </div>
            </div>

            <div className="kw-field">
              <div className="kw-label">表示するメンバー</div>
              <div className="kw-seg">
                <button type="button" className={targetType !== 'members' ? 'is-on' : ''} onClick={() => setTargetType('all')}>全員</button>
                <button type="button" className={targetType === 'members' ? 'is-on' : ''} onClick={() => setTargetType('members')}>特定のメンバー</button>
              </div>
            </div>
            {targetType === 'members' && (
              <div className="kw-field">
                <div className="kw-group kw-scroll" style={{ maxHeight: '16rem', margin: 0, padding: 0, gap: 0 }}>
                  {organizationMembers.length === 0 ? (
                    <p className="kw-sub" style={{ textAlign: 'center', padding: 20 }}>メンバーがいません</p>
                  ) : organizationMembers.map(m => {
                    const checked = targetMemberIds.includes(m.id);
                    return (
                      <button
                        key={m.id}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        className="kw-row"
                        style={{ textAlign: 'left', width: '100%' }}
                        onClick={() => setTargetMemberIds(prev => checked ? prev.filter(id => id !== m.id) : [...prev, m.id])}
                      >
                        <span className={`kw-check${checked ? ' is-on' : ''}`}>{checked && <Check />}</span>
                        <span className="kw-row-main"><b>{m.name}</b></span>
                      </button>
                    );
                  })}
                </div>
                <div className="kw-hint">{targetMemberIds.length}人を選択中</div>
              </div>
            )}
          </main>

          <div className="kw-actionbar" style={barStyle}>
            <button
              className="kw-btn is-primary"
              onClick={handleCreateSurvey}
              disabled={isCreating || !newSurveyTitle.trim() || newSurveySections.length === 0}
            >
              {isCreating ? (<><Loader2 className="animate-spin" />作成中...</>) : (<><Check />アンケートを作成</>)}
            </button>
          </div>
        </>
      )}

      {/* アプリ内回答フォーム */}
      {view === 'respond' && selectedSurvey && (
        <>
          <main className="kw-body" style={{ gap: 16 }}>
            {selectedSurvey.description && <p className="kw-sub" style={{ padding: '0 4px', whiteSpace: 'pre-wrap' }}>{selectedSurvey.description}</p>}

            {selectedSurvey.sections.filter(s => s.type !== 'schedule').map(section => (
              <div key={section.id} className="kw-sec">
                {section.title && <div className="kw-sec-h"><h2>{section.title}</h2></div>}
                {section.questions.map(q => (
                  <div key={q.id} className="kw-card" style={{ gap: 12 }}>
                    <div style={{ fontWeight: 600 }}>
                      {q.question}
                      {q.required && <span className="kw-req">必須</span>}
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
                          optionRow('radio', answers[q.id] === opt, opt, () => setAnswers(prev => ({ ...prev, [q.id]: opt })))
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
                  </div>
                ))}
              </div>
            ))}

            {selectedSurvey.sections.some(s => s.type === 'schedule') && (
              <div className="kw-note"><Lock />日程調整は回答リンクからご回答ください</div>
            )}

            <div className="kw-note is-info">
              {selectedSurvey.anonymous === true
                ? 'この回答は匿名で集計されます'
                : '回答者の名前は作成者と閲覧者に表示されます'}
            </div>
          </main>

          <div className="kw-actionbar" style={barStyle}>
            <button className="kw-btn is-primary" onClick={handleSubmitResponse} disabled={submittingResponse}>
              {submittingResponse ? (<><Loader2 className="animate-spin" />送信中...</>) : (<><Check />回答を送信</>)}
            </button>
          </div>
        </>
      )}

      {/* 回答一覧 */}
      {view === 'results' && selectedSurvey && (
        <main className="kw-body" style={{ gap: 16 }}>
          <div style={{ padding: '0 4px' }}>
            <b className="kw-ellip" style={{ display: 'block' }}>{selectedSurvey.title}</b>
            <span className="kw-sub"><span className="kw-num">{responses.length}</span>件の回答</span>
          </div>

          {responsesLoading ? (
            <div style={{ display: 'flex', justifyContent: 'center', padding: '48px 0' }}>
              <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
            </div>
          ) : responses.length === 0 ? (
            <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: '40px 20px' }}>
              <span className="kw-ic" style={{ width: 64, height: 64 }}><BarChart3 style={{ width: 30, height: 30 }} /></span>
              <p className="kw-sub">まだ回答がありません</p>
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
                  <div key={section.id} className="kw-sec">
                    <div className="kw-sec-h">
                      <h2>{section.title}の集計結果</h2>
                      <span className="kw-sub"><span className="kw-num">{responses.length}</span>人が回答</span>
                    </div>
                    {sortedSlots.map((slot) => {
                      const stats = slotStats[slot];
                      const isBest = stats.ok.length === maxOk && maxOk > 0;
                      return (
                        <div key={slot} className="kw-card" style={{ gap: 10, padding: 16 }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                              {isBest && <span className="kw-pill is-ok">BEST</span>}
                              <b>{slot}</b>
                            </div>
                            <span className="kw-num" style={{ fontSize: 13, fontWeight: 700, flex: 'none' }}>
                              <span style={{ color: 'var(--kw-ok)' }}>○{stats.ok.length}</span>{' '}
                              <span style={{ color: 'var(--kw-wait)' }}>△{stats.maybe.length}</span>{' '}
                              <span className="kw-sub">×{stats.ng.length}</span>
                            </span>
                          </div>
                          <div className="kw-bar" style={{ display: 'flex' }}>
                            {stats.ok.length > 0 && <i style={{ width: `${(stats.ok.length / responses.length) * 100}%`, background: 'var(--kw-ok)', borderRadius: 0 }} />}
                            {stats.maybe.length > 0 && <i style={{ width: `${(stats.maybe.length / responses.length) * 100}%`, background: '#F0A13A', borderRadius: 0 }} />}
                            {stats.ng.length > 0 && <i style={{ width: `${(stats.ng.length / responses.length) * 100}%`, background: '#C6CBD4', borderRadius: 0 }} />}
                          </div>
                          <div className="kw-sub" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                            {stats.ok.length > 0 && <div>○ {stats.ok.join(', ')}</div>}
                            {stats.maybe.length > 0 && <div>△ {stats.maybe.join(', ')}</div>}
                            {stats.ng.length > 0 && <div>× {stats.ng.join(', ')}</div>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })}

              {/* 通常セクション: 「質問ごと」集計 / 「回答者ごと」 の切替 */}
              {selectedSurvey.sections.some(s => s.type !== 'schedule') && (
                <>
                  <div className="kw-seg">
                    <button className={resultMode === 'byQuestion' ? 'is-on' : ''} onClick={() => setResultMode('byQuestion')}>質問ごと</button>
                    <button className={resultMode === 'byPerson' ? 'is-on' : ''} onClick={() => setResultMode('byPerson')}>回答者ごと</button>
                  </div>

                  {resultMode === 'byQuestion' ? (
                    <div key="byQuestion" className="kw-swap" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                      {selectedSurvey.sections.filter(s => s.type !== 'schedule').map(section => (
                        <div key={section.id} className="kw-sec">
                          {section.title && <div className="kw-sec-h"><h2>{section.title}</h2></div>}
                          {section.questions.map(question => {
                            // 自由記述: 回答をすべて列挙
                            if (question.type === 'text') {
                              const texts = responses
                                .map(r => r.answers[question.id])
                                .filter((a): a is string => typeof a === 'string' && a.trim() !== '');
                              return (
                                <div key={question.id} className="kw-card" style={{ gap: 12 }}>
                                  <div>
                                    <b>{question.question}</b>
                                    <div className="kw-sub"><span className="kw-num">{texts.length}</span>件の回答</div>
                                  </div>
                                  {texts.length === 0 ? (
                                    <p className="kw-sub">回答なし</p>
                                  ) : (
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                      {texts.map((t, i) => (
                                        <div key={i} style={{ ...soft, borderRadius: 14, padding: '10px 14px', wordBreak: 'break-word', whiteSpace: 'pre-wrap' }}>{t}</div>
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
                              <div key={question.id} className="kw-card" style={{ gap: 14 }}>
                                <div>
                                  <b>{question.question}</b>
                                  <div className="kw-sub">
                                    <span className="kw-num">{answeredCount}</span>件の回答{question.type === 'multiple' ? '（複数選択可）' : ''}
                                  </div>
                                </div>
                                {opts.map(opt => {
                                  const c = counts[opt];
                                  const width = Math.round((c / denom) * 100);
                                  return (
                                    <div key={opt} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
                                        <span style={{ wordBreak: 'break-word' }}>{opt}</span>
                                        <span className="kw-sub kw-num" style={{ flex: 'none' }}>{c}件 ({denom}人中)</span>
                                      </div>
                                      <div className="kw-bar"><i style={{ width: `${width}%` }} /></div>
                                    </div>
                                  );
                                })}
                              </div>
                            );
                          })}
                        </div>
                      ))}
                    </div>
                  ) : (
                    /* 回答者ごと */
                    <div key="byPerson" className="kw-swap" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                      {responses.map((response) => (
                        <div key={response.id} className="kw-card">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                            {avatarOf(response.user_name, response.user_avatar_url)}
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <b className="kw-ellip" style={{ display: 'block' }}>{response.user_name}</b>
                              {response.organization_name && response.organization_id !== organizationId && (
                                <span className="kw-sub kw-ellip" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                  <Building2 style={{ width: 14, height: 14 }} />{response.organization_name}
                                </span>
                              )}
                            </div>
                            <span className="kw-sub" style={{ flex: 'none' }}>{formatDate(response.submitted_at)}</span>
                          </div>

                          {selectedSurvey.sections.filter(s => s.type !== 'schedule').map(section => (
                            <div key={section.id} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                              {section.title && <div className="kw-label" style={{ padding: 0 }}>{section.title}</div>}
                              {section.questions.map(question => {
                                const answer = response.answers[question.id];
                                return (
                                  <div key={question.id}>
                                    <div className="kw-sub">{question.question}</div>
                                    <div style={{ wordBreak: 'break-word', whiteSpace: 'pre-wrap' }}>
                                      {Array.isArray(answer) ? answer.join(', ') : answer || '(未回答)'}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </main>
      )}

      {/* 一覧の「…」操作シート */}
      {actionModal.render && actionSurvey && createPortal(
        <div className={`kw${actionModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={actionModal.requestClose} />
          <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 className="kw-ellip" style={{ flex: 1 }}>{actionSurvey.title}</h2>
              <button className="kw-icon-btn" style={soft} aria-label="閉じる" onClick={actionModal.requestClose}><X /></button>
            </div>
            <div className="kw-group">
              {getActions(actionSurvey).map(a => (
                <button
                  key={a.key}
                  className="kw-row"
                  style={{ textAlign: 'left', width: '100%', color: a.danger ? 'var(--kw-ng)' : undefined }}
                  onClick={() => {
                    if (!a.keepOpen) actionModal.requestClose();
                    a.run();
                  }}
                >
                  {a.icon}
                  <span className="kw-row-main"><b>{a.label}</b></span>
                </button>
              ))}
            </div>
          </div>
        </div>, document.body)}

      {/* 回答閲覧者選択モーダル */}
      {viewerModal.render && selectedSurvey && createPortal(
        <div className={`kw${viewerModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={viewerModal.requestClose} />
          <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 style={{ flex: 1 }}>回答を共有するメンバー</h2>
              <button className="kw-icon-btn" style={soft} aria-label="閉じる" onClick={viewerModal.requestClose}><X /></button>
            </div>

            <div className="kw-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {viewerLoading ? (
                <div style={{ display: 'flex', justifyContent: 'center', padding: '40px 0' }}>
                  <Loader2 className="animate-spin" style={{ color: 'var(--kw-p)' }} />
                </div>
              ) : viewerMembers.length === 0 ? (
                <p className="kw-sub" style={{ textAlign: 'center', padding: '24px 0' }}>メンバーがいません</p>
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

                const renderMember = (member: ShareMember) => {
                  const checked = selectedViewers.includes(member.id);
                  return (
                    <button
                      key={member.id}
                      role="checkbox"
                      aria-checked={checked}
                      className="kw-row"
                      style={{ textAlign: 'left', width: '100%' }}
                      onClick={() => {
                        setSelectedViewers(prev =>
                          prev.includes(member.id)
                            ? prev.filter(id => id !== member.id)
                            : [...prev, member.id]
                        );
                      }}
                    >
                      <span className={`kw-check${checked ? ' is-on' : ''}`}>{checked && <Check />}</span>
                      {avatarOf(member.name, member.profileImageUrl)}
                      <span className="kw-row-main"><b>{member.name}</b></span>
                    </button>
                  );
                };

                return (
                  <>
                    {ownMembers.length > 0 && <div className="kw-group">{ownMembers.map(renderMember)}</div>}
                    {Object.entries(crossOrgGroups).map(([orgName, members]) => (
                      <div key={orgName} className="kw-field">
                        <div className="kw-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <Building2 style={{ width: 14, height: 14 }} />{orgName}
                        </div>
                        <div className="kw-group">{members.map(renderMember)}</div>
                      </div>
                    ))}
                  </>
                );
              })()}
            </div>

            <button className="kw-btn is-primary is-block" onClick={handleSaveViewers} disabled={viewerSaving}>
              {viewerSaving ? (<><Loader2 className="animate-spin" />保存中...</>) : (<><Check />保存（{selectedViewers.length}人選択）</>)}
            </button>
          </div>
        </div>, document.body)}
    </div>
  );
}
