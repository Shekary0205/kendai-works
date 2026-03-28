import React, { useState, useEffect, useRef, useCallback } from 'react';
import { ClipboardList, Plus, ArrowLeft, Loader2, X, ChevronRight, Check, BarChart3, Trash2, Edit3, Users, Share2, Building2, UserPlus, Calendar, Clock, ChevronLeft } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';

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

interface ShareGroup {
  id: string;
  name: string;
  iconUrl?: string;
  memberCount: number;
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
  questions: SurveyQuestion[];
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
  response_count: number;
  has_responded?: boolean;
  is_shared?: boolean;
  source_organization_id?: string;
  source_organization_name?: string;
  result_viewers?: string[];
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

export function Survey({ organizationName, organizationId, currentUserId, currentUserName, onBack, onSurveyResponded, initialSurveyId, onInitialSurveyHandled, organizationMembers = [], crossOrgMemberGroups = [] }: SurveyProps) {
  const [surveys, setSurveys] = useState<Survey[]>([]);
  const [loading, setLoading] = useState(true);
  const [viewState, setViewState] = useState<'list' | 'create' | 'respond' | 'results'>('list');
  const [selectedSurvey, setSelectedSurvey] = useState<Survey | null>(null);

  // スクロール位置を管理するためのスタック
  const scrollStackRef = useRef<{ view: string; scrollY: number }[]>([]);

  // ビュー変更時にスクロール位置を保存
  const setView = useCallback((newView: typeof viewState, saveScroll = true) => {
    if (saveScroll && viewState !== newView) {
      scrollStackRef.current.push({
        view: viewState,
        scrollY: window.scrollY,
      });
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
  const [responses, setResponses] = useState<SurveyResponse[]>([]);
  const [responsesLoading, setResponsesLoading] = useState(false);

  // アンケート作成用の状態
  const [surveyType, setSurveyType] = useState<'general' | 'schedule' | null>(null);
  const [newSurveyTitle, setNewSurveyTitle] = useState('');
  const [newSurveyDescription, setNewSurveyDescription] = useState('');
  const [newSurveySections, setNewSurveySections] = useState<SurveySection[]>([]);
  const [isCreating, setIsCreating] = useState(false);

  // 日程調整用の状態
  const [scheduleSlots, setScheduleSlots] = useState<string[]>([]);
  const [calendarMonth, setCalendarMonth] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });
  const [selectedCalendarDate, setSelectedCalendarDate] = useState<string | null>(null);
  const [slotTime, setSlotTime] = useState('');
  const [scheduleAllowMaybe, setScheduleAllowMaybe] = useState(true);

  // アンケート回答用の状態
  const [answers, setAnswers] = useState<{ [questionId: string]: string | string[] }>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  // 送信先選択用の状態
  const [targetType, setTargetType] = useState<'all' | 'orgs' | 'members'>('all');
  const [targetMemberIds, setTargetMemberIds] = useState<string[]>([]);
  const [showCrossOrgTarget, setShowCrossOrgTarget] = useState(false);

  // 外部団体共有用の状態
  const [connectedOrganizations, setConnectedOrganizations] = useState<ConnectedOrganization[]>([]);
  const [selectedSharedOrgs, setSelectedSharedOrgs] = useState<string[]>([]);
  const [loadingConnectedOrgs, setLoadingConnectedOrgs] = useState(false);

  // チャット共有用の状態
  const [showShareModal, setShowShareModal] = useState(false);
  const [sharingSurvey, setSharingSurvey] = useState<Survey | null>(null);
  const [shareMembers, setShareMembers] = useState<ShareMember[]>([]);
  const [shareGroups, setShareGroups] = useState<ShareGroup[]>([]);
  const [shareLoading, setShareLoading] = useState(false);
  const [shareSending, setShareSending] = useState(false);
  const [shareTab, setShareTab] = useState<'members' | 'groups'>('members');

  // 回答閲覧者管理用の状態
  const [showViewerModal, setShowViewerModal] = useState(false);
  const [viewerMembers, setViewerMembers] = useState<ShareMember[]>([]);
  const [selectedViewers, setSelectedViewers] = useState<string[]>([]);
  const [viewerLoading, setViewerLoading] = useState(false);
  const [viewerSaving, setViewerSaving] = useState(false);

  const supabase = createClient();

  // アンケート一覧を取得
  const fetchSurveys = async () => {
    try {
      setLoading(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/surveys/${organizationId}`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setSurveys(result.surveys || []);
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

  // ディープリンク: initialSurveyIdが指定された場合、そのアンケートの回答画面を開く
  useEffect(() => {
    if (initialSurveyId && !loading && surveys.length > 0) {
      const targetSurvey = surveys.find(s => s.id === initialSurveyId);
      if (targetSurvey) {
        setSelectedSurvey(targetSurvey);
        setView('respond');
      }
      onInitialSurveyHandled?.();
    }
  }, [initialSurveyId, loading, surveys]);

  // チャット共有先（メンバー・グループ）を取得
  const fetchShareTargets = async () => {
    setShareLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      // メンバー一覧を取得
      const membersResponse = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/members`,
        { headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      const membersResult = await membersResponse.json();
      if (membersResponse.ok && membersResult.members) {
        setShareMembers(
          membersResult.members
            .filter((m: any) => m.id !== currentUserId)
            .map((m: any) => ({ id: m.id, name: m.name, profileImageUrl: m.profileImageUrl }))
        );
      }

      // グループ一覧を取得
      const groupsResponse = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups`,
        { headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      const groupsResult = await groupsResponse.json();
      if (groupsResponse.ok && groupsResult.success) {
        setShareGroups(groupsResult.groups || []);
      }
    } catch (error) {
      console.error('Failed to fetch share targets:', error);
    } finally {
      setShareLoading(false);
    }
  };

  // アンケートをチャットに共有
  const handleShareToChat = async (targetType: 'member' | 'group', targetId: string, targetName: string) => {
    if (!sharingSurvey || shareSending) return;
    setShareSending(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const surveyPayload = JSON.stringify({
        surveyId: sharingSurvey.id,
        surveyTitle: sharingSurvey.title,
        surveyDescription: sharingSurvey.description || '',
        surveyCreatorName: sharingSurvey.created_by_name,
      });

      let url: string;
      if (targetType === 'group') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${targetId}/messages`;
      } else {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/${targetId}/messages`;
      }

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'survey_share',
          content: surveyPayload,
        }),
      });

      const result = await response.json();
      if (response.ok && result.success) {
        alert(`${targetName}にアンケートを共有しました`);
        setShowShareModal(false);
        setSharingSurvey(null);
      } else {
        alert(result.error || '共有に失敗しました');
      }
    } catch (error) {
      console.error('Failed to share survey:', error);
      alert('共有に失敗しました');
    } finally {
      setShareSending(false);
    }
  };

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

  // 作成画面に移動したときに接続済み団体を取得
  useEffect(() => {
    if (view === 'create') {
      fetchConnectedOrganizations();
      setSelectedSharedOrgs([]);
    }
  }, [view]);

  // アンケートを作成
  const handleCreateSurvey = async () => {
    if (!newSurveyTitle.trim()) {
      alert('タイトルを入力してください');
      return;
    }

    if (surveyType === 'schedule') {
      if (scheduleSlots.length === 0) {
        alert('日程候補を1つ以上追加してください');
        return;
      }
    } else {
      if (newSurveySections.length === 0) {
        alert('セクションを追加してください');
        return;
      }
      const hasEmptySection = newSurveySections.some(s => s.questions.length === 0);
      if (hasEmptySection) {
        alert('各セクションに少なくとも1つの質問を追加してください');
        return;
      }
    }

    if (targetType === 'members' && targetMemberIds.length === 0) {
      alert('送信先メンバーを1人以上選択してください');
      return;
    }

    if (targetType === 'orgs' && selectedSharedOrgs.length === 0) {
      alert('共有先の団体を1つ以上選択してください');
      return;
    }

    // 日程調整の場合、sectionsを自動生成
    let sectionsToSend = newSurveySections;
    if (surveyType === 'schedule') {
      const sortedSlots = [...scheduleSlots].sort();
      sectionsToSend = [{
        id: `section-schedule-${Date.now()}`,
        title: '参加可能な日程を選択してください',
        questions: [{
          id: `question-schedule-${Date.now()}`,
          type: scheduleAllowMaybe ? 'text' : 'multiple',
          question: '参加可能な日程',
          options: sortedSlots.map(slot => formatScheduleSlot(slot)),
          required: true,
        }],
      }];
    }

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
            sections: sectionsToSend,
            survey_type: surveyType || 'general',
            schedule_slots: surveyType === 'schedule' ? [...scheduleSlots].sort() : undefined,
            targetType,
            sharedOrganizations: targetType === 'orgs' ? selectedSharedOrgs : [],
            targetMembers: targetType === 'members' ? targetMemberIds : [],
          }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        const typeLabel = surveyType === 'schedule' ? '日程調整' : 'アンケート';
        const sharedMessage = targetType === 'orgs' && selectedSharedOrgs.length > 0
          ? `${typeLabel}を作成し、${selectedSharedOrgs.length}つの団体と共有しました`
          : targetType === 'members'
          ? `${typeLabel}を作成し、${targetMemberIds.length}名に送信しました`
          : `${typeLabel}を作成しました`;
        alert(sharedMessage);
        resetCreateForm();
        setView('list');
        fetchSurveys();
      } else {
        alert(result.error || '作成に失敗しました');
      }
    } catch (error) {
      console.error('Failed to create survey:', error);
      alert('作成に失敗しました');
    } finally {
      setIsCreating(false);
    }
  };

  // アンケートに回答
  const handleSubmitResponse = async () => {
    if (!selectedSurvey) return;

    // 必須質問のチェック
    for (const section of selectedSurvey.sections) {
      for (const question of section.questions) {
        if (question.required) {
          const answer = answers[question.id];
          if (!answer || (Array.isArray(answer) && answer.length === 0)) {
            alert(`「${question.question}」は必須項目です`);
            return;
          }
        }
      }
    }

    setIsSubmitting(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      // 共有アンケートの場合は元の団体IDを使用
      const surveyOrgId = selectedSurvey.is_shared && selectedSurvey.source_organization_id
        ? selectedSurvey.source_organization_id
        : organizationId;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/surveys/${surveyOrgId}/${selectedSurvey.id}/respond`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            answers,
            respondentOrganizationId: organizationId,
          }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        alert('回答を送信しました');
        onSurveyResponded?.(selectedSurvey.id);
        setView('list');
        setSelectedSurvey(null);
        setAnswers({});
        fetchSurveys();
      } else {
        alert(result.error || '回答の送信に失敗しました');
      }
    } catch (error) {
      console.error('Failed to submit response:', error);
      alert('回答の送信に失敗しました');
    } finally {
      setIsSubmitting(false);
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

  // アンケートを削除
  const handleDeleteSurvey = async (surveyId: string) => {
    if (!confirm('このアンケートを削除しますか？回答データもすべて削除されます。')) return;

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/surveys/${organizationId}/${surveyId}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      if (response.ok) {
        setSurveys(surveys.filter(s => s.id !== surveyId));
        if (selectedSurvey?.id === surveyId) {
          setSelectedSurvey(null);
          setView('list');
        }
      }
    } catch (error) {
      console.error('Failed to delete survey:', error);
    }
  };

  // フォームをリセット
  const resetCreateForm = () => {
    setSurveyType(null);
    setNewSurveyTitle('');
    setNewSurveyDescription('');
    setNewSurveySections([]);
    setSelectedSharedOrgs([]);
    setTargetType('all');
    setTargetMemberIds([]);
    setShowCrossOrgTarget(false);
    setScheduleSlots([]);
    setSelectedCalendarDate(null);
    setSlotTime('');
    setScheduleAllowMaybe(true);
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
    // slot format: "2026-03-29" or "2026-03-29T14:00"
    const parts = slot.split('T');
    const datePart = parts[0];
    const timePart = parts[1];
    const d = new Date(datePart + 'T00:00:00');
    const dayNames = ['日', '月', '火', '水', '木', '金', '土'];
    const dateStr = `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}(${dayNames[d.getDay()]})`;
    if (timePart) {
      return `${dateStr} ${timePart}`;
    }
    return `${dateStr} 終日`;
  };

  // カレンダーの日付を生成
  const getCalendarDays = () => {
    const year = calendarMonth.getFullYear();
    const month = calendarMonth.getMonth();
    const firstDay = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const days: (number | null)[] = [];
    for (let i = 0; i < firstDay; i++) days.push(null);
    for (let i = 1; i <= daysInMonth; i++) days.push(i);
    return days;
  };

  // 日程スロットを追加
  const addScheduleSlot = (dateStr: string, time?: string) => {
    const slot = time ? `${dateStr}T${time}` : dateStr;
    if (!scheduleSlots.includes(slot)) {
      setScheduleSlots([...scheduleSlots, slot]);
    }
  };

  // 日程スロットを削除
  const removeScheduleSlot = (slot: string) => {
    setScheduleSlots(scheduleSlots.filter(s => s !== slot));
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
    <div className="space-y-6">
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
              {view === 'create' && (!surveyType ? 'アンケート作成' : surveyType === 'schedule' ? '日程調整を作成' : 'アンケート作成')}
              {view === 'respond' && selectedSurvey?.title}
              {view === 'results' && `${selectedSurvey?.title} - ${selectedSurvey?.survey_type === 'schedule' ? '集計結果' : '回答一覧'}`}
            </h2>
            <p className="text-gray-600 mt-1 text-sm sm:text-base">
              {view === 'list' && 'メンバーにアンケートを実施できます'}
              {view === 'create' && (!surveyType ? '種類を選択してください' : surveyType === 'schedule' ? 'カレンダーから候補日時を追加してください' : 'セクションと質問を追加してください')}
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
                        {survey.is_shared && (
                          <span className="px-2 py-0.5 bg-purple-100 text-purple-700 rounded-full text-xs flex items-center gap-1 flex-shrink-0">
                            <Share2 className="w-3 h-3" />
                            共有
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
                      {survey.has_responded ? (
                        <span className="px-3 py-1 bg-green-100 text-green-700 rounded-lg text-sm flex items-center gap-1">
                          <Check className="w-4 h-4" />
                          回答済み
                        </span>
                      ) : (
                        <button
                          onClick={() => {
                            setSelectedSurvey(survey);
                            setView('respond');
                          }}
                          className="px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors text-sm"
                        >
                          回答する
                        </button>
                      )}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setSharingSurvey(survey);
                          setShowShareModal(true);
                          setShareTab('members');
                          fetchShareTargets();
                        }}
                        className="p-2 text-gray-500 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                        title="チャットで共有"
                      >
                        <Share2 className="w-5 h-5" />
                      </button>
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
      {view === 'create' && !surveyType && (
        <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
          <h3 className="text-gray-900 font-medium mb-6 text-center">アンケートの種類を選択</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <button
              onClick={() => setSurveyType('general')}
              className="flex flex-col items-center gap-3 p-6 border-2 border-gray-200 rounded-2xl hover:border-blue-500 hover:bg-blue-50 transition-all group"
            >
              <div className="w-16 h-16 bg-blue-100 rounded-2xl flex items-center justify-center group-hover:bg-blue-200 transition-colors">
                <ClipboardList className="w-8 h-8 text-blue-600" />
              </div>
              <div className="text-center">
                <p className="font-medium text-gray-900">一般アンケート</p>
                <p className="text-xs text-gray-500 mt-1">質問と選択肢を自由に設定</p>
              </div>
            </button>
            <button
              onClick={() => setSurveyType('schedule')}
              className="flex flex-col items-center gap-3 p-6 border-2 border-gray-200 rounded-2xl hover:border-green-500 hover:bg-green-50 transition-all group"
            >
              <div className="w-16 h-16 bg-green-100 rounded-2xl flex items-center justify-center group-hover:bg-green-200 transition-colors">
                <Calendar className="w-8 h-8 text-green-600" />
              </div>
              <div className="text-center">
                <p className="font-medium text-gray-900">日程調整</p>
                <p className="text-xs text-gray-500 mt-1">カレンダーから候補日時を選択</p>
              </div>
            </button>
          </div>
        </div>
      )}

      {view === 'create' && surveyType && (
        <div className="space-y-6">
          {/* 基本情報 */}
          <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
            <div className="flex items-center gap-2 mb-4">
              {surveyType === 'schedule' ? (
                <span className="px-2.5 py-1 bg-green-100 text-green-700 rounded-full text-xs font-medium flex items-center gap-1"><Calendar className="w-3 h-3" />日程調整</span>
              ) : (
                <span className="px-2.5 py-1 bg-blue-100 text-blue-700 rounded-full text-xs font-medium flex items-center gap-1"><ClipboardList className="w-3 h-3" />一般アンケート</span>
              )}
              <button onClick={() => { setSurveyType(null); resetCreateForm(); }} className="text-xs text-gray-500 hover:text-gray-700 underline ml-auto">種類を変更</button>
            </div>
            <div className="space-y-4">
              <div>
                <label className="block text-gray-700 text-sm mb-2">
                  {surveyType === 'schedule' ? 'タイトル' : 'アンケート名'} <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={newSurveyTitle}
                  onChange={(e) => setNewSurveyTitle(e.target.value)}
                  className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                  placeholder={surveyType === 'schedule' ? '例：第3回ミーティング日程調整' : '例：活動満足度アンケート'}
                />
              </div>
              <div>
                <label className="block text-gray-700 text-sm mb-2">説明</label>
                <textarea
                  value={newSurveyDescription}
                  onChange={(e) => setNewSurveyDescription(e.target.value)}
                  className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent resize-none"
                  rows={3}
                  placeholder={surveyType === 'schedule' ? '日程調整の説明を入力（任意）' : 'アンケートの説明を入力（任意）'}
                />
              </div>
            </div>
          </div>

          {/* 送信先 */}
          <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
            <div className="flex items-center gap-2 mb-4">
              <Users className="w-5 h-5 text-blue-600" />
              <h3 className="text-gray-900 font-medium">送信先</h3>
            </div>
            <div className="space-y-3">
              {/* ラジオボタン: 全メンバー */}
              <label className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${targetType === 'all' ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:border-blue-300'}`}>
                <input type="radio" name="targetType" checked={targetType === 'all'} onChange={() => { setTargetType('all'); setShowCrossOrgTarget(false); }} className="w-4 h-4 text-blue-600 focus:ring-blue-500" />
                <div>
                  <span className="text-gray-800 font-medium">全メンバーに送信</span>
                  <p className="text-gray-500 text-xs mt-0.5">団体内の全メンバーにアンケートが表示されます</p>
                </div>
              </label>

              {/* ラジオボタン: 接続済み他団体 */}
              <label className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${targetType === 'orgs' ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:border-blue-300'}`}>
                <input type="radio" name="targetType" checked={targetType === 'orgs'} onChange={() => { setTargetType('orgs'); setShowCrossOrgTarget(false); }} className="w-4 h-4 text-blue-600 focus:ring-blue-500" />
                <div>
                  <span className="text-gray-800 font-medium flex items-center gap-1"><Building2 className="w-4 h-4" />接続済み他団体に共有</span>
                  <p className="text-gray-500 text-xs mt-0.5">接続済みの外部団体にアンケートを共有します</p>
                </div>
              </label>

              {/* 他団体選択リスト */}
              {targetType === 'orgs' && (
                <div className="ml-7 space-y-2">
                  {loadingConnectedOrgs ? (
                    <div className="flex items-center justify-center py-4">
                      <Loader2 className="w-5 h-5 animate-spin text-gray-400" />
                    </div>
                  ) : connectedOrganizations.length === 0 ? (
                    <p className="text-gray-500 text-sm">接続済みの外部団体がありません</p>
                  ) : (
                    <>
                      <p className="text-gray-600 text-sm">共有する団体を選択してください</p>
                      {connectedOrganizations.map((org) => (
                        <label key={org.id} className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${selectedSharedOrgs.includes(org.id) ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:border-blue-300'}`}>
                          <input type="checkbox" checked={selectedSharedOrgs.includes(org.id)} onChange={(e) => { if (e.target.checked) { setSelectedSharedOrgs([...selectedSharedOrgs, org.id]); } else { setSelectedSharedOrgs(selectedSharedOrgs.filter(id => id !== org.id)); } }} className="w-4 h-4 text-blue-600 rounded focus:ring-blue-500" />
                          <Building2 className="w-5 h-5 text-gray-500" />
                          <span className="text-gray-800">{org.name}</span>
                        </label>
                      ))}
                      {selectedSharedOrgs.length > 0 && (
                        <p className="text-blue-600 text-sm">{selectedSharedOrgs.length}つの団体と共有します</p>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* ラジオボタン: メンバーを選択 */}
              <label className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${targetType === 'members' ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:border-blue-300'}`}>
                <input type="radio" name="targetType" checked={targetType === 'members'} onChange={() => setTargetType('members')} className="w-4 h-4 text-blue-600 focus:ring-blue-500" />
                <div>
                  <span className="text-gray-800 font-medium flex items-center gap-1"><UserPlus className="w-4 h-4" />メンバーを選択して送信</span>
                  <p className="text-gray-500 text-xs mt-0.5">特定のメンバーにのみアンケートを送信します</p>
                </div>
              </label>

              {/* メンバー選択リスト */}
              {targetType === 'members' && (
                <div className="ml-7 space-y-2">
                  {/* 自団体/他団体トグル */}
                  {crossOrgMemberGroups.length > 0 && (
                    <div className="flex gap-2">
                      <button type="button" onClick={() => setShowCrossOrgTarget(false)} className={`px-3 py-1 text-xs rounded-full transition-colors ${!showCrossOrgTarget ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600'}`}>自団体</button>
                      <button type="button" onClick={() => setShowCrossOrgTarget(true)} className={`px-3 py-1 text-xs rounded-full transition-colors flex items-center gap-1 ${showCrossOrgTarget ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600'}`}>
                        <Building2 className="w-3 h-3" />他団体
                      </button>
                    </div>
                  )}
                  <div className="border border-gray-300 rounded-lg p-3 max-h-48 overflow-y-auto">
                    {!showCrossOrgTarget ? (
                      organizationMembers.filter(m => m.id !== currentUserId).map((member) => (
                        <label key={member.id} className="flex items-center py-2 hover:bg-gray-50 cursor-pointer rounded px-2">
                          <input type="checkbox" checked={targetMemberIds.includes(member.id)} onChange={() => { if (targetMemberIds.includes(member.id)) { setTargetMemberIds(targetMemberIds.filter(id => id !== member.id)); } else { setTargetMemberIds([...targetMemberIds, member.id]); } }} className="w-4 h-4 text-blue-600 rounded focus:ring-2 focus:ring-blue-500" />
                          <span className="ml-3 text-gray-700 text-sm">{member.name}</span>
                        </label>
                      ))
                    ) : (
                      crossOrgMemberGroups.map((group) => (
                        <div key={group.organizationName}>
                          <div className="flex items-center gap-1.5 py-1.5 px-2 bg-gray-50 rounded -mx-1 mb-1">
                            <Building2 className="w-3 h-3 text-purple-500" />
                            <span className="text-xs font-medium text-purple-600">{group.organizationName}</span>
                          </div>
                          {group.members.filter(m => m.id !== currentUserId).map((member) => (
                            <label key={member.id} className="flex items-center py-2 hover:bg-gray-50 cursor-pointer rounded px-2">
                              <input type="checkbox" checked={targetMemberIds.includes(member.id)} onChange={() => { if (targetMemberIds.includes(member.id)) { setTargetMemberIds(targetMemberIds.filter(id => id !== member.id)); } else { setTargetMemberIds([...targetMemberIds, member.id]); } }} className="w-4 h-4 text-blue-600 rounded focus:ring-2 focus:ring-blue-500" />
                              <span className="ml-3 text-gray-700 text-sm">{member.name}</span>
                            </label>
                          ))}
                        </div>
                      ))
                    )}
                  </div>
                  {targetMemberIds.length > 0 && (
                    <p className="text-blue-600 text-sm">{targetMemberIds.length}名に送信します</p>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* 日程調整: カレンダー日時選択 */}
          {surveyType === 'schedule' && (
            <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
              <div className="flex items-center gap-2 mb-4">
                <Calendar className="w-5 h-5 text-green-600" />
                <h3 className="text-gray-900 font-medium">候補日時を選択</h3>
              </div>

              {/* カレンダー */}
              <div className="border border-gray-200 rounded-xl p-3 mb-4">
                <div className="flex items-center justify-between mb-3">
                  <button onClick={() => setCalendarMonth(new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() - 1, 1))} className="p-1 hover:bg-gray-100 rounded-lg transition-colors">
                    <ChevronLeft className="w-5 h-5 text-gray-600" />
                  </button>
                  <span className="font-medium text-gray-900">{calendarMonth.getFullYear()}年{calendarMonth.getMonth() + 1}月</span>
                  <button onClick={() => setCalendarMonth(new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() + 1, 1))} className="p-1 hover:bg-gray-100 rounded-lg transition-colors">
                    <ChevronRight className="w-5 h-5 text-gray-600" />
                  </button>
                </div>
                <div className="grid grid-cols-7 gap-1 text-center">
                  {['日', '月', '火', '水', '木', '金', '土'].map(d => (
                    <div key={d} className={`text-xs font-medium py-1 ${d === '日' ? 'text-red-500' : d === '土' ? 'text-blue-500' : 'text-gray-500'}`}>{d}</div>
                  ))}
                  {getCalendarDays().map((day, idx) => {
                    if (day === null) return <div key={`empty-${idx}`} />;
                    const dateStr = `${calendarMonth.getFullYear()}-${String(calendarMonth.getMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
                    const isSelected = selectedCalendarDate === dateStr;
                    const hasSlots = scheduleSlots.some(s => s.startsWith(dateStr));
                    const dayOfWeek = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth(), day).getDay();
                    const today = new Date();
                    const isToday = today.getFullYear() === calendarMonth.getFullYear() && today.getMonth() === calendarMonth.getMonth() && today.getDate() === day;
                    const isPast = new Date(dateStr) < new Date(today.getFullYear(), today.getMonth(), today.getDate());
                    return (
                      <button
                        key={day}
                        onClick={() => setSelectedCalendarDate(isSelected ? null : dateStr)}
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
                        {hasSlots && <span className="absolute bottom-0.5 left-1/2 -translate-x-1/2 w-1 h-1 bg-green-500 rounded-full" />}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 選択した日付の時間追加 */}
              {selectedCalendarDate && (
                <div className="border border-green-200 bg-green-50 rounded-xl p-3 mb-4">
                  <p className="text-sm font-medium text-green-800 mb-2">
                    {formatScheduleSlot(selectedCalendarDate).replace(' 終日', '')} の候補
                  </p>
                  <div className="flex items-center gap-2 mb-2">
                    <Clock className="w-4 h-4 text-green-600" />
                    <input
                      type="time"
                      value={slotTime}
                      onChange={(e) => setSlotTime(e.target.value)}
                      className="px-3 py-1.5 border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-transparent text-sm"
                    />
                    <button
                      onClick={() => {
                        if (slotTime) {
                          addScheduleSlot(selectedCalendarDate, slotTime);
                          setSlotTime('');
                        }
                      }}
                      disabled={!slotTime}
                      className="px-3 py-1.5 bg-green-600 text-white rounded-lg text-sm hover:bg-green-700 disabled:opacity-50 transition-colors"
                    >
                      時間を追加
                    </button>
                  </div>
                  <button
                    onClick={() => {
                      addScheduleSlot(selectedCalendarDate);
                    }}
                    disabled={scheduleSlots.includes(selectedCalendarDate)}
                    className="w-full px-3 py-1.5 border border-green-300 text-green-700 rounded-lg text-sm hover:bg-green-100 disabled:opacity-50 transition-colors"
                  >
                    終日で追加
                  </button>
                </div>
              )}

              {/* 追加済みの候補日時 */}
              {scheduleSlots.length > 0 && (
                <div>
                  <p className="text-sm font-medium text-gray-700 mb-2">候補日時（{scheduleSlots.length}件）</p>
                  <div className="space-y-1.5">
                    {[...scheduleSlots].sort().map((slot) => (
                      <div key={slot} className="flex items-center justify-between px-3 py-2 bg-gray-50 rounded-lg border border-gray-200">
                        <div className="flex items-center gap-2">
                          <Calendar className="w-4 h-4 text-green-600" />
                          <span className="text-sm text-gray-800">{formatScheduleSlot(slot)}</span>
                        </div>
                        <button onClick={() => removeScheduleSlot(slot)} className="p-1 text-gray-400 hover:text-red-500 transition-colors">
                          <X className="w-4 h-4" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* セクション一覧（一般アンケートのみ） */}
          {surveyType === 'general' && newSurveySections.map((section, sectionIndex) => (
            <div key={section.id} className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
              <div className="flex items-center justify-between mb-4">
                <input
                  type="text"
                  value={section.title}
                  onChange={(e) => updateSectionTitle(section.id, e.target.value)}
                  className="text-lg font-medium text-gray-900 bg-transparent border-b border-transparent hover:border-gray-300 focus:border-blue-500 focus:outline-none px-1 py-1"
                />
                <button
                  onClick={() => removeSection(section.id)}
                  className="p-2 text-gray-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                >
                  <Trash2 className="w-5 h-5" />
                </button>
              </div>

              {/* 質問一覧 */}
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
            </div>
          ))}

          {/* セクション追加・作成ボタン */}
          <div className="flex flex-col sm:flex-row gap-3">
            {surveyType === 'general' && (
              <button
                onClick={addSection}
                className="flex-1 px-6 py-3 border-2 border-dashed border-gray-300 text-gray-600 rounded-xl hover:border-blue-500 hover:text-blue-500 transition-colors flex items-center justify-center gap-2"
              >
                <Plus className="w-5 h-5" />
                セクションを追加
              </button>
            )}
            <button
              onClick={handleCreateSurvey}
              disabled={isCreating || !newSurveyTitle.trim() || (surveyType === 'general' ? newSurveySections.length === 0 : scheduleSlots.length === 0)}
              className={`flex-1 px-6 py-3 text-white rounded-xl transition-all shadow-md disabled:opacity-50 flex items-center justify-center gap-2 ${
                surveyType === 'schedule'
                  ? 'bg-gradient-to-r from-green-500 to-emerald-600 hover:from-green-600 hover:to-emerald-700'
                  : 'bg-gradient-to-r from-blue-500 to-indigo-600 hover:from-blue-600 hover:to-indigo-700'
              }`}
            >
              {isCreating ? (
                <>
                  <Loader2 className="w-5 h-5 animate-spin" />
                  作成中...
                </>
              ) : (
                <>
                  <Check className="w-5 h-5" />
                  {surveyType === 'schedule' ? '日程調整を作成' : 'アンケートを作成'}
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {/* アンケート回答 */}
      {view === 'respond' && selectedSurvey && (
        <div className="space-y-6">
          {/* 日程調整の回答 */}
          {selectedSurvey.survey_type === 'schedule' ? (
            <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
              <div className="flex items-center gap-2 mb-2">
                <Calendar className="w-5 h-5 text-green-600" />
                <h3 className="text-lg font-medium text-gray-900">参加可能な日程を選択</h3>
              </div>
              <p className="text-sm text-gray-500 mb-4">各候補日時について参加可否を選択してください</p>
              <div className="flex items-center gap-4 mb-4 text-xs text-gray-500">
                <span className="flex items-center gap-1"><span className="w-5 h-5 bg-green-500 rounded-full flex items-center justify-center text-white text-xs font-bold">○</span>参加可能</span>
                <span className="flex items-center gap-1"><span className="w-5 h-5 bg-yellow-400 rounded-full flex items-center justify-center text-white text-xs font-bold">△</span>未定</span>
                <span className="flex items-center gap-1"><span className="w-5 h-5 bg-gray-300 rounded-full flex items-center justify-center text-white text-xs font-bold">×</span>参加不可</span>
              </div>
              <div className="space-y-2">
                {(() => {
                  const question = selectedSurvey.sections[0]?.questions[0];
                  if (!question?.options) return null;
                  // answersにはJSON文字列で○△×を保存: { questionId: JSON.stringify({ option: '○'|'△'|'×', ... }) }
                  const scheduleAnswers: Record<string, string> = (() => {
                    try {
                      const raw = answers[question.id];
                      if (typeof raw === 'string' && raw.startsWith('{')) return JSON.parse(raw);
                      return {};
                    } catch { return {}; }
                  })();
                  return question.options.map((option, idx) => {
                    const val = scheduleAnswers[option] || '';
                    return (
                      <div key={idx} className="flex items-center justify-between p-3 border border-gray-200 rounded-lg">
                        <div className="flex items-center gap-2 flex-1 min-w-0">
                          <Calendar className="w-4 h-4 text-green-500 flex-shrink-0" />
                          <span className="text-sm text-gray-800 truncate">{option}</span>
                        </div>
                        <div className="flex items-center gap-1.5 flex-shrink-0">
                          <button
                            onClick={() => {
                              const newAns = { ...scheduleAnswers, [option]: '○' };
                              setAnswers({ ...answers, [question.id]: JSON.stringify(newAns) });
                            }}
                            className={`w-9 h-9 rounded-full flex items-center justify-center text-sm font-bold transition-all ${val === '○' ? 'bg-green-500 text-white ring-2 ring-green-300' : 'bg-gray-100 text-gray-400 hover:bg-green-100'}`}
                          >○</button>
                          <button
                            onClick={() => {
                              const newAns = { ...scheduleAnswers, [option]: '△' };
                              setAnswers({ ...answers, [question.id]: JSON.stringify(newAns) });
                            }}
                            className={`w-9 h-9 rounded-full flex items-center justify-center text-sm font-bold transition-all ${val === '△' ? 'bg-yellow-400 text-white ring-2 ring-yellow-300' : 'bg-gray-100 text-gray-400 hover:bg-yellow-100'}`}
                          >△</button>
                          <button
                            onClick={() => {
                              const newAns = { ...scheduleAnswers, [option]: '×' };
                              setAnswers({ ...answers, [question.id]: JSON.stringify(newAns) });
                            }}
                            className={`w-9 h-9 rounded-full flex items-center justify-center text-sm font-bold transition-all ${val === '×' ? 'bg-gray-400 text-white ring-2 ring-gray-300' : 'bg-gray-100 text-gray-400 hover:bg-gray-200'}`}
                          >×</button>
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>
            </div>
          ) : (
            /* 一般アンケートの回答 */
            selectedSurvey.sections.map((section, sectionIndex) => (
              <div key={section.id} className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
                <h3 className="text-lg font-medium text-gray-900 mb-4">{section.title}</h3>
                <div className="space-y-6">
                  {section.questions.map((question, questionIndex) => (
                    <div key={question.id}>
                      <label className="block text-gray-700 mb-2">
                        Q{questionIndex + 1}. {question.question}
                        {question.required && <span className="text-red-500 ml-1">*</span>}
                      </label>

                      {question.type === 'text' && (
                        <textarea
                          value={(answers[question.id] as string) || ''}
                          onChange={(e) => setAnswers({ ...answers, [question.id]: e.target.value })}
                          className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent resize-none"
                          rows={3}
                          placeholder="回答を入力"
                        />
                      )}

                      {question.type === 'single' && (
                        <div className="space-y-2">
                          {question.options?.map((option, optionIndex) => (
                            <label key={optionIndex} className="flex items-center gap-3 p-3 border border-gray-200 rounded-lg hover:bg-gray-50 cursor-pointer">
                              <input
                                type="radio"
                                name={question.id}
                                value={option}
                                checked={answers[question.id] === option}
                                onChange={(e) => setAnswers({ ...answers, [question.id]: e.target.value })}
                                className="w-4 h-4 text-blue-500"
                              />
                              <span className="text-gray-700">{option}</span>
                            </label>
                          ))}
                        </div>
                      )}

                      {question.type === 'multiple' && (
                        <div className="space-y-2">
                          {question.options?.map((option, optionIndex) => (
                            <label key={optionIndex} className="flex items-center gap-3 p-3 border border-gray-200 rounded-lg hover:bg-gray-50 cursor-pointer">
                              <input
                                type="checkbox"
                                value={option}
                                checked={(answers[question.id] as string[] || []).includes(option)}
                                onChange={(e) => {
                                  const currentAnswers = (answers[question.id] as string[]) || [];
                                  if (e.target.checked) {
                                    setAnswers({ ...answers, [question.id]: [...currentAnswers, option] });
                                  } else {
                                    setAnswers({ ...answers, [question.id]: currentAnswers.filter(a => a !== option) });
                                  }
                                }}
                                className="w-4 h-4 text-blue-500 rounded"
                              />
                              <span className="text-gray-700">{option}</span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))
          )}

          {/* 送信ボタン */}
          <button
            onClick={handleSubmitResponse}
            disabled={isSubmitting}
            className={`w-full px-6 py-3 text-white rounded-xl transition-all shadow-md disabled:opacity-50 flex items-center justify-center gap-2 ${
              selectedSurvey.survey_type === 'schedule'
                ? 'bg-gradient-to-r from-green-500 to-emerald-600 hover:from-green-600 hover:to-emerald-700'
                : 'bg-gradient-to-r from-blue-500 to-indigo-600 hover:from-blue-600 hover:to-indigo-700'
            }`}
          >
            {isSubmitting ? (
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
          ) : selectedSurvey.survey_type === 'schedule' ? (
            /* 日程調整の集計結果 */
            (() => {
              const question = selectedSurvey.sections[0]?.questions[0];
              if (!question?.options) return null;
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
                <>
                  <div className="bg-white rounded-2xl shadow-lg p-4 sm:p-6">
                    <div className="flex items-center gap-2 mb-4">
                      <Calendar className="w-5 h-5 text-green-600" />
                      <h3 className="text-gray-900 font-medium">日程調整の集計結果</h3>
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
                            {/* 参加者バー */}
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
                </>
              );
            })()
          ) : (
            /* 一般アンケートの回答一覧 */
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
                      {selectedSurvey.sections.map(section => (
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
        </div>
      )}
      {/* チャット共有モーダル */}
      {showShareModal && sharingSurvey && (
        <div
          className="fixed inset-0 bg-black/50 z-50 flex items-end sm:items-center justify-center"
          onClick={() => { setShowShareModal(false); setSharingSurvey(null); }}
          onTouchMove={(e) => e.preventDefault()}
        >
          <div
            className="bg-white w-full sm:w-96 sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden"
            style={{ maxHeight: '70vh' }}
            onClick={(e) => e.stopPropagation()}
            onTouchMove={(e) => e.stopPropagation()}
          >
            {/* ヘッダー */}
            <div className="flex items-center justify-between p-4 border-b flex-shrink-0">
              <h3 className="font-medium text-gray-900">チャットで共有</h3>
              <button onClick={() => { setShowShareModal(false); setSharingSurvey(null); }}>
                <X className="w-5 h-5 text-gray-500" />
              </button>
            </div>

            {/* アンケート情報 */}
            <div className="px-4 py-3 bg-gray-50 border-b flex-shrink-0">
              <div className="flex items-center gap-2 mb-1">
                <ClipboardList className="w-4 h-4 text-blue-500" />
                <span className="text-xs text-blue-600 font-medium">アンケート</span>
              </div>
              <p className="text-sm font-medium text-gray-900 truncate">{sharingSurvey.title}</p>
              {sharingSurvey.description && (
                <p className="text-xs text-gray-500 mt-1 line-clamp-1">{sharingSurvey.description}</p>
              )}
            </div>

            {/* タブ */}
            <div className="flex border-b flex-shrink-0">
              <button
                onClick={() => setShareTab('members')}
                className={`flex-1 py-3 text-sm font-medium transition-colors ${shareTab === 'members' ? 'text-blue-600 border-b-2 border-blue-600' : 'text-gray-500'}`}
              >
                メンバー
              </button>
              <button
                onClick={() => setShareTab('groups')}
                className={`flex-1 py-3 text-sm font-medium transition-colors ${shareTab === 'groups' ? 'text-blue-600 border-b-2 border-blue-600' : 'text-gray-500'}`}
              >
                グループ
              </button>
            </div>

            {/* 一覧 */}
            <div
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
              style={{ WebkitOverflowScrolling: 'touch' }}
              onTouchMove={(e) => e.stopPropagation()}
            >
              {shareLoading ? (
                <div className="flex items-center justify-center py-12">
                  <Loader2 className="w-6 h-6 text-blue-500 animate-spin" />
                </div>
              ) : shareTab === 'members' ? (
                shareMembers.length === 0 ? (
                  <p className="text-center text-gray-500 py-8 text-sm">メンバーがいません</p>
                ) : (
                  shareMembers.map(member => (
                    <button
                      key={member.id}
                      onClick={() => handleShareToChat('member', member.id, member.name)}
                      disabled={shareSending}
                      className="w-full p-4 flex items-center gap-3 hover:bg-gray-50 active:bg-gray-100 border-b border-gray-100 transition-colors disabled:opacity-50"
                    >
                      {member.profileImageUrl ? (
                        <img src={member.profileImageUrl} alt={member.name} className="w-10 h-10 rounded-full object-cover flex-shrink-0" />
                      ) : (
                        <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0">
                          <span className="text-white font-medium text-sm">{member.name.charAt(0)}</span>
                        </div>
                      )}
                      <span className="text-gray-900 text-sm flex-1 text-left">{member.name}</span>
                      <ChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
                    </button>
                  ))
                )
              ) : (
                shareGroups.length === 0 ? (
                  <p className="text-center text-gray-500 py-8 text-sm">グループがありません</p>
                ) : (
                  shareGroups.map(group => (
                    <button
                      key={group.id}
                      onClick={() => handleShareToChat('group', group.id, group.name)}
                      disabled={shareSending}
                      className="w-full p-4 flex items-center gap-3 hover:bg-gray-50 active:bg-gray-100 border-b border-gray-100 transition-colors disabled:opacity-50"
                    >
                      <div className="w-10 h-10 bg-gradient-to-r from-green-500 to-emerald-600 rounded-full flex items-center justify-center flex-shrink-0">
                        <Users className="w-5 h-5 text-white" />
                      </div>
                      <div className="text-left flex-1">
                        <span className="text-gray-900 text-sm block">{group.name}</span>
                        <span className="text-gray-400 text-xs">{group.memberCount}人</span>
                      </div>
                      <ChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />
                    </button>
                  ))
                )
              )}
            </div>
          </div>
        </div>
      )}

      {/* 回答閲覧者選択モーダル */}
      {showViewerModal && selectedSurvey && (
        <div
          className="fixed inset-0 bg-black/50 z-50 flex items-end sm:items-center justify-center"
          onClick={() => setShowViewerModal(false)}
          onTouchMove={(e) => e.preventDefault()}
        >
          <div
            className="bg-white w-full sm:w-96 sm:rounded-2xl rounded-t-2xl flex flex-col overflow-hidden"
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
