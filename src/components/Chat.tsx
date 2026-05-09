import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { ArrowLeft, Send, Plus, Users, Activity, X, File, Image as ImageIcon, Video, Download, Search, Loader2, UsersRound, Camera, User, Trash2, Check, Link2, Building2, Copy, CheckCircle2, Lock, UserPlus, UserMinus, Crown, Smile, Reply, CornerUpLeft, ClipboardList, ChevronRight, StickyNote, Paperclip, MessageCircle, Calendar } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { useIOSPWA } from '../hooks/useIOSPWA';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { useChatRealtime } from '../hooks/useChatRealtime';
import { authedFetch } from '../utils/authedFetch';
import { UserProfile } from './UserProfile';
import { fetchSWR, endpoints, getCached, prefetchChatMessages, updateCachedData } from '../utils/dataCache';
import { useMemberFilter } from './MemberFilterBar';

interface ReadInfo {
  id: string;
  name: string;
}

interface Reaction {
  emoji: string;
  userId: string;
  userName: string;
  profileImageUrl?: string;
}

interface Message {
  id: string;
  senderId: string;
  senderName: string;
  receiverId?: string;
  content: string;
  type: 'text' | 'file' | 'image' | 'video' | 'deleted' | 'survey_share' | 'note_share' | 'task_share';
  timestamp: string;
  fileUrl?: string;
  fileName?: string;
  fileSize?: number;
  isRead?: boolean;
  // グループチャット用の既読情報
  readBy?: ReadInfo[];
  readCount?: number;
  // リアクション
  reactions?: Reaction[];
  // リプライ
  replyToId?: string;
  replyToContent?: string;
  replyToSenderName?: string;
}

interface Member {
  id: string;
  name: string;
  busynessLevel: number;
  lastMessage?: string;
  lastMessageTime?: string;
  lastMessageType?: string;
  unreadCount?: number;
  profileImageUrl?: string;
  // 団体間チャット用
  organizationId?: string;
  organizationName?: string;
  isCrossOrg?: boolean;
}

interface ConnectedOrganization {
  id: string;
  name: string;
  connectedAt: string;
}

interface Group {
  id: string;
  name: string;
  iconUrl?: string;
  memberCount: number;
  lastMessage?: string;
  lastMessageTime?: string;
  lastMessageSender?: string;
}

interface SharedFile {
  id: string;
  name: string;
  type: 'file' | 'image' | 'video';
  size: number;
  uploadedBy: string;
  uploadedAt: string;
  url: string;
}

interface OrganizationMember {
  id: string;
  name: string;
  busynessLevel?: number;
  profileImageUrl?: string;
  organizationId?: string;
  organizationName?: string;
  role?: string;
  position?: string;
}

interface ChatProps {
  organizationName: string;
  organizationId: string;
  currentUserId: string;
  currentUserName: string;
  onBack: () => void;
  initialChatTargetId?: string; // 'member:ID' or 'group:ID' 形式
  onClearInitialTarget?: () => void;
  onMessagesRead?: () => void;
  onConversationChange?: (inConversation: boolean) => void;
  onNavigateToSurvey?: (surveyId: string) => void;
  onNavigateToTask?: (taskType: 'todo' | 'project', taskId: string, projectId?: string) => void;
}

type ChatTarget = { type: 'member'; data: Member } | { type: 'group'; data: Group } | { type: 'crossOrgMember'; data: Member } | null;

export function Chat({ organizationName, organizationId, currentUserId, currentUserName, onBack, initialChatTargetId, onClearInitialTarget, onMessagesRead, onConversationChange, onNavigateToSurvey, onNavigateToTask }: ChatProps) {
  // キャッシュから初期値を同期的に取得（ロード時間ゼロ化）
  const conversationsCache = getCached<any>(endpoints.chatConversations(organizationId));
  const groupsCache = getCached<any>(endpoints.chatGroups(organizationId));
  const crossOrgCache = getCached<any>(endpoints.crossOrgConversations(organizationId));
  const orgMembersCache = getCached<any>(endpoints.organizationMembers(organizationId));

  const initialConversations = conversationsCache?.data?.success && conversationsCache.data.conversations
    ? conversationsCache.data.conversations : [];
  const initialGroups = groupsCache?.data?.success && groupsCache.data.groups
    ? groupsCache.data.groups : [];
  const initialCrossOrg = crossOrgCache?.data?.success && crossOrgCache.data.conversations
    ? crossOrgCache.data.conversations : [];
  const initialOrgMembers = orgMembersCache?.data?.members
    ? orgMembersCache.data.members.map((m: any) => ({ id: m.id, name: m.name, role: m.role, position: m.position }))
    : [];

  const [members, setMembers] = useState<Member[]>(initialConversations);
  const [groups, setGroups] = useState<Group[]>(initialGroups);
  const [organizationMembers, setOrganizationMembers] = useState<OrganizationMember[]>(initialOrgMembers);

  // メンバー絞り込み（部門・役職）— グループ作成モーダル等で使用
  const groupFilter = useMemberFilter({
    organizationId,
    organizationName,
    members: organizationMembers,
  });
  // キャッシュ自体が存在すればloading=false（中身が空でも構わない）
  // → 「conversations取得済みだけど0件」のユーザーでもロード画面を出さない
  const hasCachedResponse = !!conversationsCache || !!groupsCache || !!crossOrgCache || !!orgMembersCache;
  const [loading, setLoading] = useState(!hasCachedResponse);
  const [selectedTarget, setSelectedTargetState] = useState<ChatTarget>(null);

  // selectedTargetの変化を監視してDashboardに通知（タブバー表示/非表示制御）
  // ※ popstate・restoreChatTargetFromUrl等どの経路でも確実に通知される
  useEffect(() => {
    onConversationChange?.(!!selectedTarget);
  }, [selectedTarget]);

  // チャット相手選択
  // 履歴管理は useBackButtonClose に任せ、ここでは URL のみ replaceState で更新
  // (shareable な URL のため。ブラウザ戻るは useBackButtonClose の popstate で処理)
  const setSelectedTarget = (target: ChatTarget) => {
    setSelectedTargetState(target);
    if (target) {
      const url = new URL(window.location.href);
      url.searchParams.set('chatTarget', target.type === 'group' ? `group:${target.data.id}` : `member:${target.data.id}`);
      // pushState ではなく replaceState で URL のみ更新
      // (履歴 push は useBackButtonClose 側が行う)
      window.history.replaceState(window.history.state, '', url.toString());
    }
  };

  // チャット相手選択を解除
  const clearSelectedTarget = () => {
    setSelectedTargetState(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('chatTarget');
    window.history.replaceState(window.history.state, '', url.toString());
  };

  const [messages, setMessages] = useState<Message[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [sharedFiles, setSharedFiles] = useState<SharedFile[]>([]);
  const [messageInput, setMessageInput] = useState('');
  const [showFilesModal, setShowFilesModal] = useState(false);
  const [showMemberList, setShowMemberList] = useState(true);
  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [showPreviewModal, setShowPreviewModal] = useState(false);
  const [previewMessage, setPreviewMessage] = useState<Message | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [activeTab, setActiveTab] = useState<'all' | 'members' | 'groups'>('all');
  const [showCreateGroupModal, setShowCreateGroupModal] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupIcon, setNewGroupIcon] = useState<File | null>(null);
  const [newGroupIconPreview, setNewGroupIconPreview] = useState<string | null>(null);
  const [selectedGroupMembers, setSelectedGroupMembers] = useState<string[]>([]);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [showGroupMembersModal, setShowGroupMembersModal] = useState(false);
  const [groupMembers, setGroupMembers] = useState<OrganizationMember[]>([]);
  const [loadingGroupMembers, setLoadingGroupMembers] = useState(false);
  const [showAddMemberToGroupModal, setShowAddMemberToGroupModal] = useState(false);
  const [selectedMembersToAdd, setSelectedMembersToAdd] = useState<string[]>([]);
  const [addingMembers, setAddingMembers] = useState(false);
  const [removingMember, setRemovingMember] = useState<string | null>(null);
  const [groupCreatorId, setGroupCreatorId] = useState<string | null>(null);
  const [isDeleteMode, setIsDeleteMode] = useState(false);
  const [selectedMessagesForDelete, setSelectedMessagesForDelete] = useState<Set<string>>(new Set());
  const [deleting, setDeleting] = useState(false);
  const [showReadByModal, setShowReadByModal] = useState(false);
  const [selectedMessageForReadBy, setSelectedMessageForReadBy] = useState<Message | null>(null);
  // リアクション機能
  const [showReactionPicker, setShowReactionPicker] = useState<string | null>(null);
  const [addingReaction, setAddingReaction] = useState(false);
  // リアクション詳細モーダル
  const [showReactionDetailModal, setShowReactionDetailModal] = useState(false);
  // メンション機能
  const [showMentionSuggestions, setShowMentionSuggestions] = useState(false);
  const [mentionSearchText, setMentionSearchText] = useState('');
  const [mentionCursorPosition, setMentionCursorPosition] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [selectedReactionEmoji, setSelectedReactionEmoji] = useState<string | null>(null);
  const [selectedReactionUsers, setSelectedReactionUsers] = useState<Array<{ userId: string; userName: string; profileImageUrl?: string }>>([]);
  // リプライ機能
  const [replyingTo, setReplyingTo] = useState<Message | null>(null);
  const messageRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [showUserProfile, setShowUserProfile] = useState(false);
  const [selectedUserForProfile, setSelectedUserForProfile] = useState<{ id: string; name: string } | null>(null);
  // ノート機能
  const [showNotesView, setShowNotesView] = useState(false);
  const [notesViewMode, setNotesViewMode] = useState<'list' | 'detail' | 'create'>('list');
  const [chatNotes, setChatNotes] = useState<any[]>([]);
  const [selectedNote, setSelectedNote] = useState<any | null>(null);
  const [noteComments, setNoteComments] = useState<any[]>([]);
  const [loadingNotes, setLoadingNotes] = useState(false);
  const [loadingComments, setLoadingComments] = useState(false);
  const [noteTitle, setNoteTitle] = useState('');
  const [noteDescription, setNoteDescription] = useState('');
  const [noteContent, setNoteContent] = useState('');
  const [noteFile, setNoteFile] = useState<File | null>(null);
  const [creatingNote, setCreatingNote] = useState(false);
  const [newNoteComment, setNewNoteComment] = useState('');
  const [sendingNoteComment, setSendingNoteComment] = useState(false);
  const [deletingNote, setDeletingNote] = useState(false);
  const noteCommentsEndRef = useRef<HTMLDivElement>(null);
  const pendingNoteIdRef = useRef<string | null>(null);
  // 団体間接続機能
  const [showConnectionModal, setShowConnectionModal] = useState(false);
  const [connectedOrganizations, setConnectedOrganizations] = useState<ConnectedOrganization[]>([]);
  const [connectionCode, setConnectionCode] = useState('');
  const [connectionCodeInput, setConnectionCodeInput] = useState('');
  const [generatingCode, setGeneratingCode] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [codeCopied, setCodeCopied] = useState(false);
  const [showOrgSelectModal, setShowOrgSelectModal] = useState(false);
  const [selectedConnectedOrg, setSelectedConnectedOrg] = useState<ConnectedOrganization | null>(null);
  const [connectedOrgMembers, setConnectedOrgMembers] = useState<OrganizationMember[]>([]);
  const [loadingConnectedOrgMembers, setLoadingConnectedOrgMembers] = useState(false);
  const [crossOrgConversations, setCrossOrgConversations] = useState<Member[]>(initialCrossOrg);
  // 管理者かどうか
  const [isAdmin, setIsAdmin] = useState(false);
  // URL復元が完了したかどうか
  const [initialRestoreDone, setInitialRestoreDone] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const pollingRef = useRef<NodeJS.Timeout | null>(null);
  const prevMessageCountRef = useRef<number>(0);
  const supabase = createClient();
  const { isIOSPWA, viewportHeight, isMobile } = useIOSPWA();

  // iOSがページ自体をスクロールするのを防止（コンテナが画面外に押し出されるのを防ぐ）
  // ※ scrollIntoViewは使用していないため、この処理でフリーズは発生しない
  useEffect(() => {
    if (window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
    const preventPageScroll = () => {
      if (window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
    };
    window.addEventListener('scroll', preventPageScroll);
    return () => window.removeEventListener('scroll', preventPageScroll);
  }, []);

  // キーボード表示時：メッセージを最下部にスクロール
  // ※ レイアウトの高さ調整はuseIOSPWA + Dashboard側で処理（visualViewport.heightで自動縮小）
  //    ここではスクロール位置の調整のみ行う
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;

    let prevHeight = viewport.height;

    const onResize = () => {
      const currentHeight = viewport.height;
      const active = document.activeElement;
      const isInputFocused = active && (
        active.tagName === 'INPUT' || active.tagName === 'TEXTAREA'
      );

      // キーボードが表示された（高さが減少 + 入力フォーカス中）→ メッセージを最下部にスクロール
      if (isInputFocused && currentHeight < prevHeight - 100) {
        const msgContainer = messagesEndRef.current?.parentElement;
        if (msgContainer) {
          setTimeout(() => {
            msgContainer.scrollTop = msgContainer.scrollHeight;
          }, 100);
        }
      }

      prevHeight = currentHeight;
    };

    viewport.addEventListener('resize', onResize);
    return () => viewport.removeEventListener('resize', onResize);
  }, []);

  // URLパラメータからチャット相手を復元する関数
  const restoreChatTargetFromUrl = useCallback(() => {
    const url = new URL(window.location.href);
    const chatTargetParam = url.searchParams.get('chatTarget');
    if (chatTargetParam) {
      const [type, id] = chatTargetParam.split(':');
      if (type === 'group') {
        const group = groups.find(g => g.id === id);
        if (group) {
          setSelectedTargetState({ type: 'group', data: group });
          setShowMemberList(false);
          return true;
        }
      } else if (type === 'member') {
        // まず通常のメンバーから検索
        const member = members.find(m => m.id === id);
        if (member) {
          setSelectedTargetState({ type: 'member', data: member });
          setShowMemberList(false);
          return true;
        }
        // 次に他団体メンバーから検索
        const crossOrgMember = crossOrgConversations.find(m => m.id === id);
        if (crossOrgMember) {
          setSelectedTargetState({ type: 'crossOrgMember', data: crossOrgMember });
          setShowMemberList(false);
          return true;
        }
      }
    }
    return false;
  }, [members, groups, crossOrgConversations]);

  // ブラウザ/システム戻るボタン対応
  // 会話を開いている時 (selectedTarget あり) に戻るを押すと相手選択画面に戻る
  useBackButtonClose(!!selectedTarget, () => {
    setSelectedTargetState(null);
    setShowMemberList(true);
    // URL からも chatTarget を削除
    const url = new URL(window.location.href);
    if (url.searchParams.has('chatTarget')) {
      url.searchParams.delete('chatTarget');
      window.history.replaceState(window.history.state, '', url.toString());
    }
  });

  // 会話一覧を取得
  const fetchConversations = useCallback(async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const init = { headers: { 'Authorization': `Bearer ${session.access_token}` } };
      const apply = (result: any) => {
        if (result?.success && result?.conversations) {
          setMembers(result.conversations);
          // ★会話一覧取得後、上位の会話のメッセージも並列プリフェッチ
          // これにより初回チャット画面アクセスもキャッシュヒット可能
          prefetchChatMessages(
            organizationId,
            session.access_token,
            result.conversations.slice(0, 10).map((c: any) => ({ type: 'member' as const, id: c.id }))
          );
        }
      };
      // キャッシュ即表示＋裏でリフレッシュ
      await fetchSWR<any>(
        endpoints.chatConversations(organizationId),
        init,
        { onCached: apply, onFresh: apply }
      ).then(apply).catch(() => {});
    } catch (error) {
      console.error('Failed to fetch conversations:', error);
    }
  }, [organizationId]);

  // グループ一覧を取得
  const fetchGroups = useCallback(async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const init = { headers: { 'Authorization': `Bearer ${session.access_token}` } };
      const apply = (result: any) => {
        if (result?.success && result?.groups) {
          setGroups(result.groups);
          // ★グループのメッセージも並列プリフェッチ
          prefetchChatMessages(
            organizationId,
            session.access_token,
            result.groups.slice(0, 10).map((g: any) => ({ type: 'group' as const, id: g.id }))
          );
        }
      };
      await fetchSWR<any>(
        endpoints.chatGroups(organizationId),
        init,
        { onCached: apply, onFresh: apply }
      ).then(apply).catch(() => {});
    } catch (error) {
      console.error('Failed to fetch groups:', error);
    }
  }, [organizationId]);

  // 組織メンバー一覧を取得
  const fetchOrganizationMembers = useCallback(async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/members`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.members) {
        setOrganizationMembers(result.members.map((m: { id: string; name: string }) => ({
          id: m.id,
          name: m.name,
        })));
        // 自分が管理者かチェック
        const myMembership = result.members.find((m: { id: string; role?: string }) => m.id === currentUserId);
        if (myMembership?.role === 'admin') {
          setIsAdmin(true);
        }
      }
    } catch (error) {
      console.error('Failed to fetch organization members:', error);
    }
  }, [organizationId, currentUserId]);

  // 接続済み団体一覧を取得
  const fetchConnectedOrganizations = useCallback(async () => {
    try {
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
      if (response.ok && result.success) {
        setConnectedOrganizations(result.connections);
      }
    } catch (error) {
      console.error('Failed to fetch connected organizations:', error);
    }
  }, [organizationId]);

  // 団体間チャットの会話一覧を取得
  const fetchCrossOrgConversations = useCallback(async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const init = { headers: { 'Authorization': `Bearer ${session.access_token}` } };
      const apply = (result: any) => {
        if (result?.success && result?.conversations) {
          setCrossOrgConversations(result.conversations);
          // ★クロスオーグ会話のメッセージも並列プリフェッチ
          prefetchChatMessages(
            organizationId,
            session.access_token,
            result.conversations.slice(0, 10).map((c: any) => ({ type: 'crossOrgMember' as const, id: c.id }))
          );
        }
      };
      await fetchSWR<any>(
        endpoints.crossOrgConversations(organizationId),
        init,
        { onCached: apply, onFresh: apply }
      ).then(apply).catch(() => {});
    } catch (error) {
      console.error('Failed to fetch cross-org conversations:', error);
    }
  }, [organizationId]);

  // 接続済み団体のメンバー一覧を取得
  const fetchConnectedOrgMembers = useCallback(async (targetOrgId: string) => {
    try {
      setLoadingConnectedOrgMembers(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/connections/${targetOrgId}/members`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setConnectedOrgMembers(result.members);
      }
    } catch (error) {
      console.error('Failed to fetch connected org members:', error);
    } finally {
      setLoadingConnectedOrgMembers(false);
    }
  }, [organizationId]);

  // 団体接続を解除
  const disconnectOrganization = async (targetOrgId: string) => {
    if (!confirm('この団体との接続を解除しますか？解除すると、この団体のメンバーとのチャットができなくなります。')) {
      return;
    }

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/connections/${targetOrgId}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        // 接続済み団体リストを更新
        setConnectedOrganizations(prev => prev.filter(org => org.id !== targetOrgId));
        // 該当団体との会話を削除
        setCrossOrgConversations(prev => prev.filter(conv => conv.organizationId !== targetOrgId));
      } else {
        alert(result.error || '接続解除に失敗しました');
      }
    } catch (error) {
      console.error('Failed to disconnect organization:', error);
      alert('接続解除中にエラーが発生しました');
    }
  };

  // 団体間チャットのメッセージを取得（キャッシュファースト）
  const fetchCrossOrgMessages = useCallback(async (partnerId: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/cross-org-chats/${organizationId}/${partnerId}/messages`;
      const init = { headers: { 'Authorization': `Bearer ${session.access_token}` } };
      const apply = (result: any) => {
        if (result?.success && result?.messages) {
          setMessages(result.messages);
          setMessagesLoading(false);
        }
      };

      // キャッシュがあれば即表示（loadingにしない）
      let hasCached = false;
      await fetchSWR<any>(url, init, {
        onCached: (r) => { hasCached = true; apply(r); },
        onFresh: apply,
      }).then(apply).catch(() => {
        if (!hasCached) setMessagesLoading(false);
      });
      if (!hasCached) setMessagesLoading(true);
    } catch (error) {
      console.error('Failed to fetch cross-org messages:', error);
      setMessagesLoading(false);
    }
  }, [organizationId]);

  // メッセージを取得（個人チャット、キャッシュファースト）
  const fetchMessages = useCallback(async (partnerId: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/${partnerId}/messages`;
      const init = { headers: { 'Authorization': `Bearer ${session.access_token}` } };
      const apply = (result: any) => {
        if (result?.success && result?.messages) {
          setMessages(result.messages);
          setMessagesLoading(false);
        }
      };

      let hasCached = false;
      await fetchSWR<any>(url, init, {
        onCached: (r) => { hasCached = true; apply(r); },
        onFresh: apply,
      }).then(apply).catch(() => {
        if (!hasCached) setMessagesLoading(false);
      });
      if (!hasCached) setMessagesLoading(true);
    } catch (error) {
      console.error('Failed to fetch messages:', error);
      setMessagesLoading(false);
    }
  }, [organizationId]);

  // グループメッセージを取得（キャッシュファースト）
  const fetchGroupMessages = useCallback(async (groupId: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${groupId}/messages`;
      const init = { headers: { 'Authorization': `Bearer ${session.access_token}` } };
      const apply = (result: any) => {
        if (result?.success && result?.messages) {
          setMessages(result.messages);
          setMessagesLoading(false);
        }
      };

      let hasCached = false;
      await fetchSWR<any>(url, init, {
        onCached: (r) => { hasCached = true; apply(r); },
        onFresh: apply,
      }).then(apply).catch(() => {
        if (!hasCached) setMessagesLoading(false);
      });
      if (!hasCached) setMessagesLoading(true);
    } catch (error) {
      console.error('Failed to fetch group messages:', error);
      setMessagesLoading(false);
    }
  }, [organizationId]);

  // ノート関連関数
  const getNoteTargetParams = useCallback(() => {
    if (!selectedTarget) return null;
    const t = selectedTarget.type === 'crossOrgMember' ? 'crossOrg' : selectedTarget.type;
    return { type: t, id: selectedTarget.data.id };
  }, [selectedTarget]);

  const fetchChatNotes = useCallback(async () => {
    const params = getNoteTargetParams();
    if (!params) return;
    setLoadingNotes(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/chat-notes/${organizationId}/${params.type}/${params.id}`, { headers: { 'Authorization': `Bearer ${session.access_token}` } });
      const result = await res.json();
      if (res.ok && result.success) setChatNotes(Array.isArray(result.notes) ? result.notes : []);
      else setChatNotes([]);
    } catch (e) { console.error('Fetch notes error:', e); setChatNotes([]); }
    finally { setLoadingNotes(false); }
  }, [organizationId, getNoteTargetParams]);

  const handleCreateNote = async () => {
    const params = getNoteTargetParams();
    if (!params || !noteTitle.trim()) return;
    setCreatingNote(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const headers: any = { 'Authorization': `Bearer ${session.access_token}` };
      let body: any;
      if (noteFile) {
        const formData = new FormData();
        formData.append('title', noteTitle.trim());
        formData.append('description', noteDescription.trim());
        formData.append('content', noteContent.trim());
        formData.append('file', noteFile);
        body = formData;
      } else {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify({ title: noteTitle.trim(), description: noteDescription.trim(), content: noteContent.trim() });
      }
      const res = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/chat-notes/${organizationId}/${params.type}/${params.id}`, { method: 'POST', headers, body });
      const result = await res.json();
      if (res.ok && result.success) {
        setNoteTitle(''); setNoteDescription(''); setNoteContent(''); setNoteFile(null);
        setNotesViewMode('list');
        fetchChatNotes();
      } else { alert(result.error || 'ノート作成に失敗しました'); }
    } catch (e) { console.error('Create note error:', e); alert('ノート作成に失敗しました'); }
    finally { setCreatingNote(false); }
  };

  const handleDeleteNote = async (noteId: string) => {
    const params = getNoteTargetParams();
    if (!params) return;
    if (!confirm('このノートを削除しますか？')) return;
    setDeletingNote(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/chat-notes/${organizationId}/${noteId}/${params.type}/${params.id}`, { method: 'DELETE', headers: { 'Authorization': `Bearer ${session.access_token}` } });
      if (res.ok) {
        setNotesViewMode('list');
        setSelectedNote(null);
        fetchChatNotes();
      }
    } catch (e) { console.error('Delete note error:', e); }
    finally { setDeletingNote(false); }
  };

  const fetchNoteComments = useCallback(async (noteId: string) => {
    setLoadingComments(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/chat-notes/${organizationId}/comments/${noteId}`, { headers: { 'Authorization': `Bearer ${session.access_token}` } });
      const result = await res.json();
      if (res.ok && result.success) setNoteComments(Array.isArray(result.comments) ? result.comments : []);
      else setNoteComments([]);
    } catch (e) { console.error('Fetch comments error:', e); setNoteComments([]); }
    finally { setLoadingComments(false); }
  }, [organizationId]);

  const handleSendNoteComment = async () => {
    if (!selectedNote || !newNoteComment.trim() || sendingNoteComment) return;
    setSendingNoteComment(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const params = getNoteTargetParams();
      const res = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/chat-notes/${organizationId}/comments/${selectedNote.id}`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: newNoteComment.trim(), chatTargetType: params?.type, chatTargetId: params?.id, noteTitle: selectedNote.title }),
      });
      const result = await res.json();
      if (res.ok && result.success) {
        setNoteComments(prev => [...prev, result.comment]);
        setNewNoteComment('');
        setTimeout(() => noteCommentsEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 100);
      }
    } catch (e) { console.error('Send comment error:', e); }
    finally { setSendingNoteComment(false); }
  };

  const handleDeleteNoteComment = async (commentId: string) => {
    if (!selectedNote) return;
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/chat-notes/${organizationId}/comments/${selectedNote.id}/${commentId}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${session.access_token}` },
      });
      setNoteComments(prev => prev.filter(c => c.id !== commentId));
    } catch (e) { console.error('Delete comment error:', e); }
  };

  // 共有ファイルを取得
  const fetchSharedFiles = useCallback(async (targetId: string, isGroup: boolean) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const url = isGroup
        ? `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${targetId}/files`
        : `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/${targetId}/files`;

      const response = await fetch(url, {
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
        },
      });

      const result = await response.json();
      if (response.ok && result.success) {
        setSharedFiles(result.files);
      }
    } catch (error) {
      console.error('Failed to fetch shared files:', error);
    }
  }, [organizationId]);

  // グループメンバーを取得
  const fetchGroupMembers = useCallback(async (groupId: string) => {
    try {
      setLoadingGroupMembers(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${groupId}/members`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setGroupMembers(result.members);
        setGroupCreatorId(result.createdBy);
      }
    } catch (error) {
      console.error('Failed to fetch group members:', error);
    } finally {
      setLoadingGroupMembers(false);
    }
  }, [organizationId]);

  // リアクション追加/削除（トグル）
  const REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '👏'];

  const toggleReaction = async (messageId: string, emoji: string, isGroup: boolean) => {
    try {
      setAddingReaction(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const targetId = selectedTarget?.data.id;
      if (!targetId) return;

      // 他団体メンバー宛のリアクションは cross-org-chats のエンドポイントへ
      const isCrossOrg = selectedTarget?.type === 'crossOrgMember';
      const url = isCrossOrg
        ? `https://${projectId}.supabase.co/functions/v1/make-server-04680042/cross-org-chats/${organizationId}/${targetId}/messages/${messageId}/reactions`
        : isGroup
        ? `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${targetId}/messages/${messageId}/reactions`
        : `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/${targetId}/messages/${messageId}/reactions`;

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ emoji }),
      });

      const result = await response.json();
      if (response.ok && result.success) {
        // メッセージ一覧を更新
        setMessages(prev => prev.map(msg => {
          if (msg.id === messageId) {
            return { ...msg, reactions: result.reactions };
          }
          return msg;
        }));
      }
      setShowReactionPicker(null);
    } catch (error) {
      console.error('Failed to toggle reaction:', error);
    } finally {
      setAddingReaction(false);
    }
  };

  // グループにメンバーを追加
  const addMembersToGroup = async (groupId: string, memberIds: string[]) => {
    try {
      setAddingMembers(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${groupId}/members`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ memberIds }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        // メンバー一覧を更新
        await fetchGroupMembers(groupId);
        // グループ一覧を更新（メンバー数が変わるため）
        await fetchGroups();
        setShowAddMemberToGroupModal(false);
        setSelectedMembersToAdd([]);
      } else {
        alert(result.error || 'メンバーの追加に失敗しました');
      }
    } catch (error) {
      console.error('Failed to add members to group:', error);
      alert('メンバーの追加中にエラーが発生しました');
    } finally {
      setAddingMembers(false);
    }
  };

  // グループからメンバーを削除
  const removeMemberFromGroup = async (groupId: string, memberId: string) => {
    if (!confirm('このメンバーをグループから削除しますか？')) {
      return;
    }

    try {
      setRemovingMember(memberId);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${groupId}/members/${memberId}`,
        {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        // メンバー一覧を更新
        await fetchGroupMembers(groupId);
        // グループ一覧を更新（メンバー数が変わるため）
        await fetchGroups();
      } else {
        alert(result.error || 'メンバーの削除に失敗しました');
      }
    } catch (error) {
      console.error('Failed to remove member from group:', error);
      alert('メンバーの削除中にエラーが発生しました');
    } finally {
      setRemovingMember(null);
    }
  };

  // 初期化
  useEffect(() => {
    const init = async () => {
      await Promise.all([
        fetchConversations(),
        fetchGroups(),
        fetchOrganizationMembers(),
        fetchConnectedOrganizations(),
        fetchCrossOrgConversations(),
      ]);
      setLoading(false);
    };
    init();
  }, [fetchConversations, fetchGroups, fetchOrganizationMembers, fetchConnectedOrganizations, fetchCrossOrgConversations]);

  // データ読み込み完了後にURLからチャット相手を復元（初回のみ）
  useEffect(() => {
    if (!loading && !initialRestoreDone && (members.length > 0 || groups.length > 0 || crossOrgConversations.length > 0)) {
      // プッシュ通知からのターゲットIDがある場合はそちらを優先
      if (initialChatTargetId) {
        const parts = initialChatTargetId.split(':');
        const [type, id] = parts;
        // :note:noteId が含まれている場合、ノート詳細に遷移
        const noteIndex = parts.indexOf('note');
        const pendingNoteId = noteIndex !== -1 && parts[noteIndex + 1] ? parts[noteIndex + 1] : null;
        let found = false;
        if (type === 'group') {
          const group = groups.find(g => g.id === id);
          if (group) {
            setSelectedTarget({ type: 'group', data: group });
            setShowMemberList(false);
            found = true;
          }
        } else if (type === 'member') {
          const member = members.find(m => m.id === id);
          if (member) {
            setSelectedTarget({ type: 'member', data: member });
            setShowMemberList(false);
            found = true;
          }
          if (!found) {
            const crossOrgMember = crossOrgConversations.find(m => m.id === id);
            if (crossOrgMember) {
              setSelectedTarget({ type: 'crossOrgMember', data: crossOrgMember });
              setShowMemberList(false);
              found = true;
            }
          }
        }
        // ノートIDが指定されている場合、refに保存してノートビューを開く
        // ノート取得は selectedTarget 確定後の専用useEffectで行う
        if (found && pendingNoteId) {
          pendingNoteIdRef.current = pendingNoteId;
          saveScrollPosition();
          setShowNotesView(true);
          setNotesViewMode('list');
          setLoadingNotes(true);
        }
        onClearInitialTarget?.();
      } else {
        restoreChatTargetFromUrl();
      }
      setInitialRestoreDone(true);
    }
  }, [loading, members, groups, crossOrgConversations, initialRestoreDone, restoreChatTargetFromUrl, initialChatTargetId, onClearInitialTarget]);

  // アプリ起動済みの場合: initialChatTargetIdの変更を監視してノート遷移を処理
  useEffect(() => {
    if (!initialRestoreDone || !initialChatTargetId) return;
    const parts = initialChatTargetId.split(':');
    const [type, id] = parts;
    const noteIndex = parts.indexOf('note');
    const pendingNoteId = noteIndex !== -1 && parts[noteIndex + 1] ? parts[noteIndex + 1] : null;

    // ターゲットを選択
    let found = false;
    if (type === 'group') {
      const group = groups.find(g => g.id === id);
      if (group) { setSelectedTarget({ type: 'group', data: group }); setShowMemberList(false); found = true; }
    } else if (type === 'member') {
      const member = members.find(m => m.id === id);
      if (member) { setSelectedTarget({ type: 'member', data: member }); setShowMemberList(false); found = true; }
      if (!found) {
        const crossOrgMember = crossOrgConversations.find(m => m.id === id);
        if (crossOrgMember) { setSelectedTarget({ type: 'crossOrgMember', data: crossOrgMember }); setShowMemberList(false); found = true; }
      }
    }

    if (found && pendingNoteId) {
      pendingNoteIdRef.current = pendingNoteId;
      saveScrollPosition();
      setShowNotesView(true);
      setNotesViewMode('list');
      setLoadingNotes(true);
    }
    onClearInitialTarget?.();
  }, [initialChatTargetId, initialRestoreDone, members, groups, crossOrgConversations]);

  // ===== Supabase Realtime: 1on1 / グループの新着メッセージ即時反映 =====
  // INSERT イベントを購読して、現在開いている会話のメッセージは「直接 append」、
  // 会話一覧 (プレビュー/未読) は fetch で更新する。
  // 直接 append により、楽観的 tempMessage の置換と Realtime 配信のレースで
  // メッセージが一瞬消える問題を回避する。dedup は id ベース。
  // クロス団体チャットは KV 管理のため Realtime 対象外 (ポーリング維持)。
  useChatRealtime({
    enabled: !loading,
    userId: currentUserId,
    groupIds: groups.map((g) => g.id),
    onDirectMessage: (row) => {
      // 会話一覧を更新 (プレビュー / 未読バッジ反映)
      fetchConversations();
      // 現在開いている 1on1 会話の片方なら、メッセージを直接 append
      if (
        selectedTarget?.type === 'member' &&
        (row.sender_id === selectedTarget.data.id || row.receiver_id === selectedTarget.data.id)
      ) {
        const incoming: Message = {
          id: row.id,
          senderId: row.sender_id,
          senderName: row.sender_id === currentUserId ? currentUserName : (selectedTarget.data.name || ''),
          content: row.content || '',
          type: (row.message_type as any) || 'text',
          timestamp: row.created_at,
          fileUrl: row.file_url || undefined,
          fileName: row.file_name || undefined,
          fileSize: row.file_size || undefined,
          replyToId: row.reply_to_id || undefined,
          replyToContent: row.reply_to_content || undefined,
          replyToSenderName: row.reply_to_sender_name || undefined,
          stampUrl: row.stamp_url || undefined,
        } as any;
        setMessages(prev => {
          if (prev.some(m => m.id === incoming.id)) return prev; // dedup
          return [...prev, incoming];
        });
      }
    },
    onGroupMessage: (row) => {
      fetchGroups();
      if (
        selectedTarget?.type === 'group' &&
        row.group_id === selectedTarget.data.id
      ) {
        const incoming: Message = {
          id: row.id,
          senderId: row.sender_id,
          senderName: row.sender_id === currentUserId ? currentUserName : '',
          content: row.content || '',
          type: (row.message_type as any) || 'text',
          timestamp: row.created_at,
          fileUrl: row.file_url || undefined,
          fileName: row.file_name || undefined,
          fileSize: row.file_size || undefined,
          replyToId: row.reply_to_id || undefined,
          replyToContent: row.reply_to_content || undefined,
          replyToSenderName: row.reply_to_sender_name || undefined,
          stampUrl: row.stamp_url || undefined,
        } as any;
        setMessages(prev => {
          if (prev.some(m => m.id === incoming.id)) return prev; // dedup
          return [...prev, incoming];
        });
      }
    },
  });

  // フォールバック polling: Realtime が切れた時 / クロス団体チャット用 / 取りこぼし対策
  // - Realtime が動いていれば実質出番はないため、サーバー負荷削減のため緩めに
  //   (15 秒ごと)
  // - visibilitychange / focus: タブやアプリがフォアグラウンドに戻った瞬間は
  //   即座に再取得 (Realtime 再接続の取りこぼしカバー)
  useEffect(() => {
    if (loading) return;

    const refreshAll = () => {
      fetchConversations();
      fetchGroups();
      fetchCrossOrgConversations();
    };

    // ポーリング撤廃: chat_messages / chat_group_messages は Realtime 配信対象。
    // crossOrg のみ KV ベースで Realtime 未対応のため 60 秒ごとに crossOrg だけ更新。
    // Realtime が来た瞬間に handler が fetchConversations を呼ぶので主要更新は即時。
    const crossOrgPolling = setInterval(() => {
      fetchCrossOrgConversations();
    }, 60000);

    const onVisible = () => {
      if (document.visibilityState === 'visible') refreshAll();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', refreshAll);

    // ヘッダー更新ボタンの appRefresh イベントで全リスト再取得
    window.addEventListener('appRefresh', refreshAll);

    return () => {
      clearInterval(crossOrgPolling);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', refreshAll);
      window.removeEventListener('appRefresh', refreshAll);
    };
  }, [loading, fetchConversations, fetchGroups, fetchCrossOrgConversations]);

  // ターゲット選択時にメッセージを取得
  useEffect(() => {
    if (selectedTarget) {
      // メッセージを開いたのでチャット通知を既読にする
      onMessagesRead?.();

      // ★楽観的更新: 開いた会話の未読バッジをその場で 0 にする
      // (サーバーの既読化 + 次回 fetchConversations を待たずにすぐ反映)
      if (selectedTarget.type === 'member') {
        const id = selectedTarget.data.id;
        setMembers(prev => prev.map(m =>
          m.id === id && (m.unreadCount ?? 0) > 0 ? { ...m, unreadCount: 0 } : m
        ));
      } else if (selectedTarget.type === 'crossOrgMember') {
        const id = selectedTarget.data.id;
        setCrossOrgConversations(prev => prev.map(m =>
          m.id === id && (m.unreadCount ?? 0) > 0 ? { ...m, unreadCount: 0 } : m
        ));
      }

      // ★前のターゲットのメッセージを即座にクリアして、誤表示を防ぐ
      // 新しいターゲットのキャッシュがあれば同期的に取得して即表示
      let url = '';
      if (selectedTarget.type === 'member') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/${selectedTarget.data.id}/messages`;
      } else if (selectedTarget.type === 'group') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${selectedTarget.data.id}/messages`;
      } else if (selectedTarget.type === 'crossOrgMember') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/cross-org-chats/${organizationId}/${selectedTarget.data.id}/messages`;
      }
      const cached = url ? getCached<any>(url) : null;
      if (cached?.data?.success && cached.data.messages) {
        setMessages(cached.data.messages);
        setMessagesLoading(false);
      } else {
        // キャッシュがない場合は空にしてloading状態に
        setMessages([]);
        setMessagesLoading(true);
      }

      // 1on1 / group は Realtime 完全対応のためポーリング撤廃。
      // crossOrgMember は KV ベースで Realtime 未対応のため 5 秒間隔で維持
      // (3 秒は Edge Function に過負荷だったため緩めに)
      if (selectedTarget.type === 'member') {
        fetchMessages(selectedTarget.data.id);
        // ポーリング無し: Realtime ハンドラが新着を直接 append
      } else if (selectedTarget.type === 'group') {
        fetchGroupMessages(selectedTarget.data.id);
        fetchGroupMembers(selectedTarget.data.id);
        // ポーリング無し: Realtime ハンドラが新着を直接 append
      } else if (selectedTarget.type === 'crossOrgMember') {
        fetchCrossOrgMessages(selectedTarget.data.id);
        // KV ベースのため Realtime 不可。Edge Function 負荷を考慮して 5 秒に緩和
        pollingRef.current = setInterval(() => {
          fetchCrossOrgMessages(selectedTarget.data.id);
        }, 5000);
      }
    } else {
      // ターゲットが解除されたらメッセージもクリア
      setMessages([]);
    }

    return () => {
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
      }
    };
  }, [selectedTarget, organizationId, fetchMessages, fetchGroupMessages, fetchGroupMembers, fetchCrossOrgMessages]);

  // チャット相手切替時に「初回ロード判定」をリセット
  const isFirstChatLoadRef = useRef(true);
  useEffect(() => {
    isFirstChatLoadRef.current = true;
    prevMessageCountRef.current = 0;
  }, [selectedTarget?.data?.id]);

  // メッセージスクロール制御
  // - 初回ロード: useLayoutEffect で paint 前に即時 scrollTop=scrollHeight
  //   (scroll アニメーション無し → 開いた瞬間から最新メッセージが見える)
  // - 新着メッセージ: scrollTo with smooth (滑らかにスクロール)
  // scrollIntoView は iOS で window scroll を誘発するため scrollTop / scrollTo 使用
  useLayoutEffect(() => {
    if (messages.length === 0) return;
    const msgContainer = messagesEndRef.current?.parentElement;
    if (!msgContainer) return;

    if (isFirstChatLoadRef.current) {
      // 初回 paint 前に最下部へ瞬時ジャンプ
      msgContainer.scrollTop = msgContainer.scrollHeight;
      isFirstChatLoadRef.current = false;
    } else if (messages.length > prevMessageCountRef.current) {
      // 既存スクロールを smooth で最下部へ (新着メッセージ)
      // useLayoutEffect 内で smooth は若干唐突になるので setTimeout で次フレームへ
      setTimeout(() => {
        msgContainer.scrollTo({ top: msgContainer.scrollHeight, behavior: 'smooth' });
      }, 0);
    }
    prevMessageCountRef.current = messages.length;
  }, [messages]);

  // ノートビューやプレビューモーダルから戻った時にスクロール位置を復元
  const savedScrollPositionRef = useRef<number | null>(null);
  const prevShowNotesViewRef = useRef(showNotesView);
  const prevShowPreviewModalRef = useRef(showPreviewModal);

  // スクロール位置を保存するヘルパー
  const saveScrollPosition = useCallback(() => {
    const msgContainer = messagesEndRef.current?.parentElement;
    if (msgContainer) {
      savedScrollPositionRef.current = msgContainer.scrollTop;
    }
  }, []);

  useEffect(() => {
    const wasShowingNotes = prevShowNotesViewRef.current;
    prevShowNotesViewRef.current = showNotesView;
    if (wasShowingNotes && !showNotesView && savedScrollPositionRef.current !== null) {
      // ノートビューから戻った：DOMが再生成されるため少し待ってから復元
      const savedPos = savedScrollPositionRef.current;
      const timeoutId = setTimeout(() => {
        const msgContainer = messagesEndRef.current?.parentElement;
        if (msgContainer) {
          msgContainer.scrollTop = savedPos;
        }
        savedScrollPositionRef.current = null;
      }, 150);
      return () => clearTimeout(timeoutId);
    }
  }, [showNotesView]);

  useEffect(() => {
    const wasShowingPreview = prevShowPreviewModalRef.current;
    prevShowPreviewModalRef.current = showPreviewModal;
    if (wasShowingPreview && !showPreviewModal && savedScrollPositionRef.current !== null) {
      // プレビューモーダルから戻った
      const savedPos = savedScrollPositionRef.current;
      const timeoutId = setTimeout(() => {
        const msgContainer = messagesEndRef.current?.parentElement;
        if (msgContainer) {
          msgContainer.scrollTop = savedPos;
        }
        savedScrollPositionRef.current = null;
      }, 100);
      return () => clearTimeout(timeoutId);
    }
  }, [showPreviewModal]);

  // プッシュ通知からのノート遷移: selectedTarget確定後にノートを取得して自動遷移
  useEffect(() => {
    if (!pendingNoteIdRef.current || !selectedTarget || !showNotesView) return;
    const noteId = pendingNoteIdRef.current;

    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) { setLoadingNotes(false); return; }
        const params = getNoteTargetParams();
        if (!params) { setLoadingNotes(false); return; }
        const res = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/chat-notes/${organizationId}/${params.type}/${params.id}`, { headers: { 'Authorization': `Bearer ${session.access_token}` } });
        const result = await res.json();
        if (res.ok && result.success) {
          const notes = Array.isArray(result.notes) ? result.notes : [];
          setChatNotes(notes);
          const targetNote = notes.find((n: any) => n.id === noteId);
          if (targetNote) {
            setSelectedNote(targetNote);
            setNotesViewMode('detail');
            fetchNoteComments(targetNote.id);
          }
          // ノートが見つからなければlistモードのまま（ノート一覧は表示される）
        }
      } catch (e) {
        console.error('Note navigation error:', e);
      } finally {
        setLoadingNotes(false);
        pendingNoteIdRef.current = null;
      }
    })();
  }, [selectedTarget, showNotesView, getNoteTargetParams, organizationId, fetchNoteComments]);

  const getBusynessLabel = (level: number) => {
    const labels = ['とても余裕', '余裕', '普通', '忙しい', 'とても忙しい'];
    return labels[level - 1] || '普通';
  };

  const getBusynessColor = (level: number) => {
    const colors = [
      'from-green-400 to-green-600',
      'from-blue-400 to-blue-600',
      'from-yellow-400 to-yellow-600',
      'from-orange-400 to-orange-600',
      'from-red-400 to-red-600',
    ];
    return colors[level - 1] || colors[2];
  };

  const formatTime = (timestamp: string) => {
    const date = new Date(timestamp);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) return 'たった今';
    if (diffMins < 60) return `${diffMins}分前`;
    if (diffHours < 24) return `${diffHours}時間前`;
    if (diffDays < 7) return `${diffDays}日前`;
    return date.toLocaleDateString('ja-JP');
  };

  const formatMessageTime = (timestamp: string) => {
    const date = new Date(timestamp);
    return date.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  };

  const formatFileSize = (bytes: number) => {
    if (!bytes) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  // メンション入力処理
  const handleMessageInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    const cursorPos = e.target.selectionStart || 0;
    setMessageInput(value);
    setMentionCursorPosition(cursorPos);

    // グループチャットの場合のみメンション機能を有効化
    if (selectedTarget?.type === 'group') {
      // カーソル位置から前方に@を探す
      const textBeforeCursor = value.substring(0, cursorPos);
      const lastAtIndex = textBeforeCursor.lastIndexOf('@');

      if (lastAtIndex !== -1) {
        // @の前がスペースまたは文頭であるかチェック
        const charBeforeAt = lastAtIndex > 0 ? textBeforeCursor[lastAtIndex - 1] : ' ';
        if (charBeforeAt === ' ' || lastAtIndex === 0) {
          const searchText = textBeforeCursor.substring(lastAtIndex + 1);
          // スペースが含まれていない場合のみ候補を表示
          if (!searchText.includes(' ')) {
            setMentionSearchText(searchText);
            setShowMentionSuggestions(true);
            return;
          }
        }
      }
    }
    setShowMentionSuggestions(false);
  };

  // メンション挿入
  const handleInsertMention = (member: OrganizationMember) => {
    const textBeforeCursor = messageInput.substring(0, mentionCursorPosition);
    const lastAtIndex = textBeforeCursor.lastIndexOf('@');
    const textAfterCursor = messageInput.substring(mentionCursorPosition);

    // @以降を置換
    const newText = textBeforeCursor.substring(0, lastAtIndex) + `@${member.name} ` + textAfterCursor;
    setMessageInput(newText);
    setShowMentionSuggestions(false);

    // 入力欄にフォーカスを戻す
    setTimeout(() => {
      inputRef.current?.focus();
    }, 0);
  };

  // メンションからユーザーIDを抽出
  const extractMentions = (content: string): string[] => {
    const mentionedUserIds: string[] = [];
    // @ユーザー名 の形式を検索
    const mentionRegex = /@([^\s@]+)/g;
    let match;
    while ((match = mentionRegex.exec(content)) !== null) {
      const mentionedName = match[1];
      // グループメンバーから該当する名前を検索
      const member = groupMembers.find(m => m.name === mentionedName);
      if (member && member.id !== currentUserId) {
        mentionedUserIds.push(member.id);
      }
    }
    return mentionedUserIds;
  };

  // メンションをハイライト表示するヘルパー関数
  const renderMessageWithMentions = (content: string, isOwnMessage: boolean) => {
    // まず改行で分割
    const lines = content.split('\n');

    const processLine = (line: string, lineIndex: number) => {
      const mentionRegex = /@([^\s@]+)/g;
      const parts: (string | JSX.Element)[] = [];
      let lastIndex = 0;
      let match;

      while ((match = mentionRegex.exec(line)) !== null) {
        // メンション前のテキスト
        if (match.index > lastIndex) {
          parts.push(line.substring(lastIndex, match.index));
        }
        // メンション部分
        const mentionText = match[0];
        const mentionName = match[1];
        const isMentionedMember = groupMembers.some(m => m.name === mentionName);
        // 自分がメンションされているかチェック
        const isMentioningMe = mentionName === currentUserName;

        if (isMentionedMember) {
          // 自分がメンションされている場合は赤色、それ以外は青色
          let mentionColorClass = '';
          if (isMentioningMe) {
            // 自分へのメンション: 赤色
            mentionColorClass = isOwnMessage ? 'text-red-300' : 'text-red-600';
          } else {
            // 他のメンバーへのメンション: 青色
            mentionColorClass = isOwnMessage ? 'text-cyan-200' : 'text-blue-600';
          }

          parts.push(
            <span
              key={`${lineIndex}-${match.index}`}
              className={`font-semibold ${mentionColorClass}`}
            >
              {mentionText}
            </span>
          );
        } else {
          parts.push(mentionText);
        }
        lastIndex = match.index + mentionText.length;
      }

      // 残りのテキスト
      if (lastIndex < line.length) {
        parts.push(line.substring(lastIndex));
      }

      return parts.length > 0 ? parts : [line];
    };

    // 各行を処理し、改行で結合
    return lines.map((line, index) => (
      <span key={index}>
        {processLine(line, index)}
        {index < lines.length - 1 && <br />}
      </span>
    ));
  };

  // メッセージ送信
  const handleSendMessage = async () => {
    if (!messageInput.trim() || !selectedTarget || sending) return;

    const tempMessage: Message = {
      id: `temp-${Date.now()}`,
      senderId: currentUserId,
      senderName: currentUserName,
      content: messageInput,
      type: 'text',
      timestamp: new Date().toISOString(),
      replyToId: replyingTo?.id,
      replyToContent: replyingTo?.type === 'text' ? replyingTo?.content :
                      replyingTo?.type === 'image' ? '📷 画像' :
                      replyingTo?.type === 'video' ? '🎥 動画' :
                      replyingTo?.type === 'file' ? '📎 ファイル' : undefined,
      replyToSenderName: replyingTo?.senderName,
    };

    setMessages(prev => [...prev, tempMessage]);
    const inputContent = messageInput;
    const replyInfo = replyingTo ? {
      replyToId: replyingTo.id,
      replyToContent: replyingTo.type === 'text' ? replyingTo.content :
                      replyingTo.type === 'image' ? '📷 画像' :
                      replyingTo.type === 'video' ? '🎥 動画' :
                      replyingTo.type === 'file' ? '📎 ファイル' : 'メッセージ',
      replyToSenderName: replyingTo.senderName,
    } : null;
    setMessageInput('');
    setReplyingTo(null);
    setSending(true);

    // textareaの高さをリセット
    if (inputRef.current) {
      inputRef.current.style.height = 'auto';
    }

    try {
      let url: string;
      if (selectedTarget.type === 'group') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${selectedTarget.data.id}/messages`;
      } else if (selectedTarget.type === 'crossOrgMember') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/cross-org-chats/${organizationId}/${selectedTarget.data.id}/messages`;
      } else {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/${selectedTarget.data.id}/messages`;
      }

      // authedFetch を使用: token 期限が近ければ事前 refresh、401 時は再試行
      const response = await authedFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'text',
          content: inputContent,
          ...(replyInfo && { replyToId: replyInfo.replyToId, replyToContent: replyInfo.replyToContent, replyToSenderName: replyInfo.replyToSenderName }),
        }),
      });

      const result = await response.json();
      if (response.ok && result.success) {
        // temp を取り除き、Realtime が既に同 id を追加していなければ正本を追加
        // これで Realtime 配信が応答より早くても遅くても、重複や一瞬の消失が
        // 起きなくなる
        setMessages(prev => {
          const withoutTemp = prev.filter(msg => msg.id !== tempMessage.id);
          if (withoutTemp.some(m => m.id === result.message.id)) {
            return withoutTemp;
          }
          return [...withoutTemp, result.message];
        });
      } else {
        setMessages(prev => prev.filter(msg => msg.id !== tempMessage.id));
        alert(result.error || 'メッセージの送信に失敗しました');
      }
    } catch (error) {
      console.error('Failed to send message:', error);
      setMessages(prev => prev.filter(msg => msg.id !== tempMessage.id));
      alert('メッセージの送信に失敗しました');
    } finally {
      setSending(false);
    }
  };

  // ファイル送信
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>, type: 'file' | 'image' | 'video') => {
    const file = e.target.files?.[0];
    if (!file || !selectedTarget) return;

    setShowAttachMenu(false);
    setUploading(true);

    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('type', type);

      let url: string;
      if (selectedTarget.type === 'group') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${selectedTarget.data.id}/messages`;
      } else if (selectedTarget.type === 'crossOrgMember') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/cross-org-chats/${organizationId}/${selectedTarget.data.id}/messages`;
      } else {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/${selectedTarget.data.id}/messages`;
      }

      // authedFetch を使用: token 期限が近ければ事前 refresh、401 時は再試行
      const response = await authedFetch(url, {
        method: 'POST',
        body: formData,
      });

      const result = await response.json();
      if (response.ok && result.success) {
        setMessages(prev => {
          if (prev.some(m => m.id === result.message.id)) return prev; // realtime 先回り済
          return [...prev, result.message];
        });
      } else {
        alert(result.error || 'ファイルの送信に失敗しました');
      }
    } catch (error) {
      console.error('Failed to upload file:', error);
      alert('ファイルの送信に失敗しました');
    } finally {
      setUploading(false);
    }
  };

  // ファイルダウンロード
  const handleDownloadFile = async (messageId: string, fileName: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      let url: string;
      if (selectedTarget?.type === 'group') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${selectedTarget.data.id}/files/${messageId}/download`;
      } else {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/files/${messageId}/download`;
      }

      const response = await fetch(url, {
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
        },
      });

      const result = await response.json();
      if (response.ok && result.success) {
        const fileResponse = await fetch(result.downloadUrl);
        const blob = await fileResponse.blob();
        const downloadUrl = window.URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = downloadUrl;
        link.download = result.fileName || fileName;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.URL.revokeObjectURL(downloadUrl);
      } else {
        alert(result.error || 'ダウンロードに失敗しました');
      }
    } catch (error) {
      console.error('Failed to download file:', error);
      alert('ダウンロードに失敗しました');
    }
  };

  // ファイルプレビューを開く
  const handleOpenPreview = async (message: Message) => {
    try {
      saveScrollPosition();
      setPreviewMessage(message);
      setShowPreviewModal(true);
      setPreviewLoading(true);
      setPreviewUrl(null);

      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      let url: string;
      if (selectedTarget?.type === 'group') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${selectedTarget.data.id}/files/${message.id}/download`;
      } else {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/files/${message.id}/download`;
      }

      const response = await fetch(url, {
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
        },
      });

      const result = await response.json();
      if (response.ok && result.success) {
        setPreviewUrl(result.downloadUrl);
      } else {
        alert(result.error || 'ファイルの読み込みに失敗しました');
        setShowPreviewModal(false);
      }
    } catch (error) {
      console.error('Failed to load preview:', error);
      alert('ファイルの読み込みに失敗しました');
      setShowPreviewModal(false);
    } finally {
      setPreviewLoading(false);
    }
  };

  // プレビューモーダルを閉じる
  const handleClosePreview = () => {
    setShowPreviewModal(false);
    setPreviewMessage(null);
    setPreviewUrl(null);
  };

  // プレビューからダウンロード
  const handleDownloadFromPreview = async () => {
    if (!previewMessage) return;
    await handleDownloadFile(previewMessage.id, previewMessage.fileName || 'file');
  };

  // グループアイコン選択
  const handleGroupIconSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      setNewGroupIcon(file);
      const reader = new FileReader();
      reader.onloadend = () => {
        setNewGroupIconPreview(reader.result as string);
      };
      reader.readAsDataURL(file);
    }
  };

  // グループ作成
  const handleCreateGroup = async () => {
    if (!newGroupName.trim() || selectedGroupMembers.length === 0) {
      alert('グループ名とメンバーを設定してください');
      return;
    }

    setCreatingGroup(true);

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const formData = new FormData();
      formData.append('name', newGroupName.trim());
      formData.append('memberIds', JSON.stringify(selectedGroupMembers));
      if (newGroupIcon) {
        formData.append('icon', newGroupIcon);
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
          body: formData,
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setShowCreateGroupModal(false);
        setNewGroupName('');
        setNewGroupIcon(null);
        setNewGroupIconPreview(null);
        setSelectedGroupMembers([]);
        await fetchGroups();
        alert('グループを作成しました');
      } else {
        alert(result.error || 'グループの作成に失敗しました');
      }
    } catch (error) {
      console.error('Failed to create group:', error);
      alert('グループの作成に失敗しました');
    } finally {
      setCreatingGroup(false);
    }
  };

  // 団体接続コード生成
  const handleGenerateConnectionCode = async () => {
    if (!isAdmin) {
      alert('管理者権限が必要です');
      return;
    }

    setGeneratingCode(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/connection-code`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setConnectionCode(result.connectionCode);
      } else {
        alert(result.error || '接続コードの生成に失敗しました');
      }
    } catch (error) {
      console.error('Failed to generate connection code:', error);
      alert('接続コードの生成に失敗しました');
    } finally {
      setGeneratingCode(false);
    }
  };

  // 団体接続
  const handleConnectOrganization = async () => {
    if (!connectionCodeInput.trim()) {
      alert('接続コードを入力してください');
      return;
    }

    if (!isAdmin) {
      alert('管理者権限が必要です');
      return;
    }

    setConnecting(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/${organizationId}/connect`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ connectionCode: connectionCodeInput.trim() }),
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        alert(result.message);
        setConnectionCodeInput('');
        setShowConnectionModal(false);
        await fetchConnectedOrganizations();
      } else {
        alert(result.error || '団体との接続に失敗しました');
      }
    } catch (error) {
      console.error('Failed to connect organization:', error);
      alert('団体との接続に失敗しました');
    } finally {
      setConnecting(false);
    }
  };

  // 接続コードをコピー
  const handleCopyConnectionCode = () => {
    navigator.clipboard.writeText(connectionCode);
    setCodeCopied(true);
    setTimeout(() => setCodeCopied(false), 2000);
  };

  // メッセージ削除モードの切り替え
  const toggleDeleteMode = () => {
    if (isDeleteMode) {
      setIsDeleteMode(false);
      setSelectedMessagesForDelete(new Set());
    } else {
      setIsDeleteMode(true);
    }
  };

  // 削除対象のメッセージを選択/選択解除
  const toggleMessageSelection = (messageId: string) => {
    const newSelected = new Set(selectedMessagesForDelete);
    if (newSelected.has(messageId)) {
      newSelected.delete(messageId);
    } else {
      newSelected.add(messageId);
    }
    setSelectedMessagesForDelete(newSelected);
  };

  // メッセージを削除
  const handleDeleteMessages = async () => {
    if (selectedMessagesForDelete.size === 0 || !selectedTarget || deleting) return;

    setDeleting(true);

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const messageIds = Array.from(selectedMessagesForDelete);
      const url = selectedTarget.type === 'group'
        ? `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${selectedTarget.data.id}/messages/delete`
        : `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/${selectedTarget.data.id}/messages/delete`;

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ messageIds }),
      });

      const result = await response.json();
      if (response.ok && result.success) {
        // 削除されたメッセージを「送信を取り消しました」に置き換え
        const deletedIds = new Set(messageIds);
        setMessages(prev => prev.map(msg =>
          deletedIds.has(msg.id)
            ? {
                ...msg,
                type: 'deleted' as const,
                content: '送信を取り消しました',
                fileUrl: undefined,
                fileName: undefined,
                fileSize: undefined,
              }
            : msg
        ));

        // ★キャッシュも同じ内容に更新する。
        //   これを忘れると、後で fetchSWR の onCached が古いキャッシュを返して
        //   一瞬「元のメッセージ」に戻ったように見える (取り消しが効かないバグの主因)。
        const cacheUrl = selectedTarget.type === 'group'
          ? `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${selectedTarget.data.id}/messages`
          : `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/${selectedTarget.data.id}/messages`;
        updateCachedData<any>(cacheUrl, (cached) => {
          if (!cached?.messages || !Array.isArray(cached.messages)) return cached;
          return {
            ...cached,
            messages: cached.messages.map((m: any) => deletedIds.has(m.id)
              ? {
                  ...m,
                  type: 'deleted',
                  content: '送信を取り消しました',
                  fileUrl: undefined,
                  fileName: undefined,
                  fileSize: undefined,
                }
              : m,
            ),
          };
        });

        // 会話一覧のプレビュー (最後のメッセージ) も更新
        fetchConversations();
        if (selectedTarget.type === 'group') fetchGroups();

        setIsDeleteMode(false);
        setSelectedMessagesForDelete(new Set());
      } else {
        alert(result.error || 'メッセージの削除に失敗しました');
      }
    } catch (error) {
      console.error('Failed to delete messages:', error);
      alert('メッセージの削除に失敗しました');
    } finally {
      setDeleting(false);
    }
  };

  // 会話履歴のあるメンバーと全団体メンバーをマージ（会話履歴がないメンバーも表示）
  const mergedMembers = useMemo(() => {
    const conversationMap = new Map(members.map(m => [m.id, m]));
    const allMembers: Member[] = [...members];
    // 会話履歴がない団体メンバーを追加
    for (const orgMember of organizationMembers) {
      if (orgMember.id !== currentUserId && !conversationMap.has(orgMember.id)) {
        allMembers.push({
          id: orgMember.id,
          name: orgMember.name,
          busynessLevel: orgMember.busynessLevel ?? 2,
          profileImageUrl: orgMember.profileImageUrl,
        });
      }
    }
    // 会話履歴があるメンバーを上に、ないメンバーを下に（履歴ありは最終メッセージ日時順）
    return allMembers.sort((a, b) => {
      if (a.lastMessageTime && !b.lastMessageTime) return -1;
      if (!a.lastMessageTime && b.lastMessageTime) return 1;
      if (a.lastMessageTime && b.lastMessageTime) {
        return new Date(b.lastMessageTime).getTime() - new Date(a.lastMessageTime).getTime();
      }
      return a.name.localeCompare(b.name, 'ja');
    });
  }, [members, organizationMembers, currentUserId]);

  // メンバータブ用：団体メンバー + トーク履歴のある他団体メンバー
  const membersTabList = useMemo(() => {
    const list: Member[] = [...mergedMembers];
    const existingIds = new Set(list.map(m => m.id));
    // トーク履歴があるか未読メッセージがある他団体メンバーを追加（重複除外）
    for (const crossOrg of crossOrgConversations) {
      if (!existingIds.has(crossOrg.id) && (crossOrg.lastMessage || (crossOrg.unreadCount && crossOrg.unreadCount > 0))) {
        list.push({
          ...crossOrg,
          isCrossOrg: true,
        });
        existingIds.add(crossOrg.id);
      }
    }
    // 最終メッセージ日時順（履歴ありを上、なしを下）
    return list.sort((a, b) => {
      if (a.lastMessageTime && !b.lastMessageTime) return -1;
      if (!a.lastMessageTime && b.lastMessageTime) return 1;
      if (a.lastMessageTime && b.lastMessageTime) {
        return new Date(b.lastMessageTime).getTime() - new Date(a.lastMessageTime).getTime();
      }
      return a.name.localeCompare(b.name, 'ja');
    });
  }, [mergedMembers, crossOrgConversations]);

  const filteredMembers = membersTabList.filter(member =>
    member.name.toLowerCase().includes(searchQuery.toLowerCase())
  );

  const filteredGroups = groups.filter(group =>
    group.name.toLowerCase().includes(searchQuery.toLowerCase())
  );

  // 全てタブ用：メンバー + グループ + 他団体をまとめて最終メッセージ日時順
  const filteredAll = useMemo(() => {
    const q = searchQuery.toLowerCase();
    type ListItem = { type: 'member' | 'crossOrgMember' | 'group'; data: Member | Group; sortTime: number };
    const items: ListItem[] = [];
    for (const m of membersTabList) {
      if (m.name.toLowerCase().includes(q)) {
        items.push({
          type: m.isCrossOrg ? 'crossOrgMember' : 'member',
          data: m,
          sortTime: m.lastMessageTime ? new Date(m.lastMessageTime).getTime() : 0,
        });
      }
    }
    for (const g of groups) {
      if (g.name.toLowerCase().includes(q)) {
        items.push({
          type: 'group',
          data: g,
          sortTime: g.lastMessageTime ? new Date(g.lastMessageTime).getTime() : 0,
        });
      }
    }
    // 他団体メンバー（membersTabListに既に含まれているのでスキップ）
    // トーク履歴のない他団体メンバーも全てタブには追加不要（団体選択から開始する導線）
    items.sort((a, b) => {
      if (a.sortTime && !b.sortTime) return -1;
      if (!a.sortTime && b.sortTime) return 1;
      return b.sortTime - a.sortTime;
    });
    return items;
  }, [membersTabList, groups, searchQuery]);

  if (loading) {
    return (
      <div className="fixed inset-0 bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50 flex items-center justify-center">
        <div className="text-center">
          <Loader2 className="w-8 h-8 animate-spin text-blue-600 mx-auto mb-2" />
          <p className="text-gray-600">読み込み中...</p>
        </div>
      </div>
    );
  }

  // メンバー行のレンダリング（共通）
  const renderMemberItem = (member: Member, isCrossOrg: boolean) => (
    <button
      key={`${isCrossOrg ? 'cross' : 'member'}-${member.id}`}
      onClick={() => {
        setSelectedTarget({ type: isCrossOrg ? 'crossOrgMember' : 'member', data: member });
        setShowMemberList(false);
      }}
      className={`w-full p-4 flex items-center gap-3 hover:bg-gray-50 transition-colors border-b border-gray-100 ${
        (isCrossOrg ? selectedTarget?.type === 'crossOrgMember' : selectedTarget?.type === 'member') && selectedTarget?.data.id === member.id ? 'bg-blue-50' : ''
      }`}
    >
      {member.profileImageUrl ? (
        <img src={member.profileImageUrl} alt={member.name} className="w-12 h-12 rounded-full object-cover flex-shrink-0" />
      ) : (
        <div className={`w-12 h-12 bg-gradient-to-r ${isCrossOrg ? 'from-purple-500 to-pink-600' : 'from-blue-500 to-indigo-600'} rounded-full flex items-center justify-center flex-shrink-0`}>
          <User className="w-6 h-6 text-white" />
        </div>
      )}
      <div className="flex-1 text-left min-w-0">
        <div className="flex items-center justify-between mb-1">
          <div className="flex items-center gap-2 min-w-0">
            <p className="text-gray-900 truncate">{member.name}</p>
            {isCrossOrg && member.organizationName && (
              <span className="px-1.5 py-0.5 bg-purple-100 text-purple-700 rounded text-xs flex-shrink-0">
                {member.organizationName}
              </span>
            )}
          </div>
          {(member.unreadCount ?? 0) > 0 && (
            <span className="ml-2 px-2 py-0.5 bg-red-500 text-white rounded-full text-xs flex-shrink-0">
              {member.unreadCount}
            </span>
          )}
        </div>
        <p className="text-gray-500 text-sm truncate">
          {member.lastMessageType === 'image' ? '画像' :
           member.lastMessageType === 'video' ? '動画' :
           member.lastMessageType === 'file' ? 'ファイル' :
           member.lastMessageType === 'survey_share' ? 'アンケートを共有' :
           member.lastMessageType === 'note_share' ? 'ノートを共有' :
           member.lastMessageType === 'task_share' ? '仕事の割り振り' :
           member.lastMessage || 'メッセージなし'}
        </p>
        {member.lastMessageTime && (
          <p className="text-gray-400 text-xs mt-1">{formatTime(member.lastMessageTime)}</p>
        )}
      </div>
    </button>
  );

  // グループ行のレンダリング（共通）
  const renderGroupItem = (group: Group) => (
    <button
      key={`group-${group.id}`}
      onClick={() => {
        setSelectedTarget({ type: 'group', data: group });
        setShowMemberList(false);
      }}
      className={`w-full p-4 flex items-center gap-3 hover:bg-gray-50 transition-colors border-b border-gray-100 ${
        selectedTarget?.type === 'group' && selectedTarget.data.id === group.id ? 'bg-blue-50' : ''
      }`}
    >
      {group.iconUrl ? (
        <img src={group.iconUrl} alt={group.name} className="w-12 h-12 rounded-full object-cover flex-shrink-0" />
      ) : (
        <div className="w-12 h-12 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0">
          <UsersRound className="w-6 h-6 text-white" />
        </div>
      )}
      <div className="flex-1 text-left min-w-0">
        <div className="flex items-center justify-between mb-1">
          <p className="text-gray-900 truncate">{group.name}</p>
          <span className="text-gray-400 text-xs">{group.memberCount}人</span>
        </div>
        <p className="text-gray-500 text-sm truncate">
          {group.lastMessageSender && `${group.lastMessageSender}: `}
          {group.lastMessage || 'メッセージなし'}
        </p>
        {group.lastMessageTime && (
          <p className="text-gray-400 text-xs mt-1">{formatTime(group.lastMessageTime)}</p>
        )}
      </div>
    </button>
  );

  // メンバー/グループリストのレンダリング
  const renderList = () => (
    <>
      {/* タブ */}
      <div className="flex border-b border-gray-200">
        <button
          onClick={() => setActiveTab('all')}
          className={`flex-1 py-3 text-sm font-medium transition-colors ${
            activeTab === 'all'
              ? 'text-blue-600 border-b-2 border-blue-600'
              : 'text-gray-500 hover:text-gray-700'
          }`}
        >
          全て
        </button>
        <button
          onClick={() => setActiveTab('members')}
          className={`flex-1 py-3 text-sm font-medium transition-colors ${
            activeTab === 'members'
              ? 'text-blue-600 border-b-2 border-blue-600'
              : 'text-gray-500 hover:text-gray-700'
          }`}
        >
          メンバー
        </button>
        <button
          onClick={() => setActiveTab('groups')}
          className={`flex-1 py-3 text-sm font-medium transition-colors ${
            activeTab === 'groups'
              ? 'text-blue-600 border-b-2 border-blue-600'
              : 'text-gray-500 hover:text-gray-700'
          }`}
        >
          グループ
        </button>
      </div>

      {/* 検索とグループ作成ボタン */}
      <div className="p-4 border-b border-gray-200">
        <div className={`relative ${activeTab === 'groups' ? 'mb-3' : ''}`}>
          <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4 text-gray-400" />
          <input
            type="text"
            placeholder={activeTab === 'all' ? '検索' : activeTab === 'members' ? 'メンバーを検索' : 'グループを検索'}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
          />
        </div>
        {activeTab === 'groups' && (
          <button
            onClick={() => setShowCreateGroupModal(true)}
            className="w-full py-2 px-4 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all flex items-center justify-center gap-2 text-sm"
          >
            <Plus className="w-4 h-4" />
            グループを作成
          </button>
        )}
      </div>

      {/* リスト */}
      <div className="flex-1 overflow-y-auto">
        {activeTab === 'all' ? (
          filteredAll.length === 0 ? (
            <div className="p-4 text-center text-gray-500">該当する結果がありません</div>
          ) : (
            filteredAll.map(item =>
              item.type === 'group'
                ? renderGroupItem(item.data as Group)
                : renderMemberItem(item.data as Member, item.type === 'crossOrgMember')
            )
          )
        ) : activeTab === 'members' ? (
          filteredMembers.length === 0 ? (
            <div className="p-4 text-center text-gray-500">メンバーが見つかりません</div>
          ) : (
            filteredMembers.map(member => renderMemberItem(member, !!member.isCrossOrg))
          )
        ) : (
          filteredGroups.length === 0 ? (
            <div className="p-4 text-center text-gray-500">グループが見つかりません</div>
          ) : (
            filteredGroups.map(group => renderGroupItem(group))
          )
        )}
      </div>
    </>
  );

  return (
    <div className="absolute inset-0 bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50 flex flex-col">
      {/* ヘッダー */}
      <div className="bg-white shadow-md">
        <div className="max-w-7xl mx-auto px-4 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <button
              onClick={() => {
                if (selectedTarget) {
                  // チャット画面からメンバーリストに戻る
                  clearSelectedTarget();
                  setShowMemberList(true);
                } else {
                  // メンバーリストからダッシュボードに戻る
                  onBack();
                }
              }}
              className="text-gray-600 hover:text-gray-900 transition-colors"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <div>
              <h2 className="text-gray-900">チャット</h2>
              <p className="text-gray-600 text-sm hidden sm:block">
                {organizationName}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {/* 団体選択ボタン */}
            {connectedOrganizations.length > 0 && (
              <button
                onClick={() => setShowOrgSelectModal(true)}
                className="p-2 rounded-lg hover:bg-gray-100 transition-colors relative"
                title="接続済み団体"
              >
                <Building2 className="w-5 h-5 text-gray-600" />
              </button>
            )}
            {/* 団体接続ボタン（管理者のみ） */}
            {isAdmin && (
              <button
                onClick={() => setShowConnectionModal(true)}
                className="p-2 rounded-lg hover:bg-gray-100 transition-colors"
                title="団体接続"
              >
                <Link2 className="w-5 h-5 text-gray-600" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* チャットエリア */}
      <div
        className="flex bg-white flex-1 min-h-0 overflow-hidden"
      >
        {/* メンバー/グループリスト（デスクトップ） */}
        <div className="hidden lg:flex w-80 border-r border-gray-200 flex-col flex-shrink-0">
          {renderList()}
        </div>

        {/* チャットエリア */}
        <div
          className={`flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden ${selectedTarget ? 'animate-view-fade' : ''}`}
          key={selectedTarget ? `${selectedTarget.type}-${selectedTarget.data.id}` : 'empty'}
        >
          {selectedTarget ? (
            <>
              {/* チャットヘッダー */}
              <div className="p-3 sm:p-4 border-b border-gray-200 flex items-center justify-between flex-shrink-0">
                <div className="flex items-center gap-2 sm:gap-3 min-w-0">
                  <button
                    onClick={() => setShowMemberList(true)}
                    className="lg:hidden p-2 hover:bg-gray-100 rounded-lg flex-shrink-0"
                  >
                    <Users className="w-5 h-5 text-gray-600" />
                  </button>
                  {selectedTarget.type === 'member' || selectedTarget.type === 'crossOrgMember' ? (
                    <>
                      <button
                        onClick={() => {
                          setSelectedUserForProfile({ id: selectedTarget.data.id, name: selectedTarget.data.name });
                          setShowUserProfile(true);
                        }}
                        className="flex-shrink-0 hover:opacity-80 transition-opacity"
                        title="プロフィールを表示"
                      >
                        {selectedTarget.data.profileImageUrl ? (
                          <img
                            src={selectedTarget.data.profileImageUrl}
                            alt={selectedTarget.data.name}
                            className="w-8 h-8 sm:w-10 sm:h-10 rounded-full object-cover"
                          />
                        ) : (
                          <div className={`w-8 h-8 sm:w-10 sm:h-10 bg-gradient-to-r ${selectedTarget.type === 'crossOrgMember' ? 'from-purple-500 to-pink-600' : 'from-blue-500 to-indigo-600'} rounded-full flex items-center justify-center`}>
                            <User className="w-4 h-4 sm:w-5 sm:h-5 text-white" />
                          </div>
                        )}
                      </button>
                      <button
                        onClick={() => {
                          setSelectedUserForProfile({ id: selectedTarget.data.id, name: selectedTarget.data.name });
                          setShowUserProfile(true);
                        }}
                        className="min-w-0 text-left hover:opacity-80 transition-opacity"
                        title="プロフィールを表示"
                      >
                        <div className="flex items-center gap-2">
                          <h3 className="text-gray-900 truncate text-sm sm:text-base">{selectedTarget.data.name}</h3>
                          {selectedTarget.type === 'crossOrgMember' && selectedTarget.data.organizationName && (
                            <span className="px-1.5 py-0.5 bg-purple-100 text-purple-700 rounded text-xs flex-shrink-0">
                              {selectedTarget.data.organizationName}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1 sm:gap-2 mt-0.5 sm:mt-1">
                          <Activity className="w-3 h-3 text-gray-500 flex-shrink-0" />
                          <span
                            className={`px-1.5 sm:px-2 py-0.5 bg-gradient-to-r ${getBusynessColor(
                              selectedTarget.data.busynessLevel
                            )} text-white rounded text-xs`}
                          >
                            {getBusynessLabel(selectedTarget.data.busynessLevel)}
                          </span>
                        </div>
                      </button>
                    </>
                  ) : selectedTarget.type === 'group' ? (
                    <>
                      <button
                        onClick={() => {
                          setShowGroupMembersModal(true);
                          fetchGroupMembers(selectedTarget.data.id);
                        }}
                        className="flex-shrink-0 hover:opacity-80 transition-opacity"
                        title="メンバーを表示"
                      >
                        {selectedTarget.data.iconUrl ? (
                          <img
                            src={selectedTarget.data.iconUrl}
                            alt={selectedTarget.data.name}
                            className="w-8 h-8 sm:w-10 sm:h-10 rounded-full object-cover"
                          />
                        ) : (
                          <div className="w-8 h-8 sm:w-10 sm:h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center">
                            <UsersRound className="w-4 h-4 sm:w-5 sm:h-5 text-white" />
                          </div>
                        )}
                      </button>
                      <div className="min-w-0">
                        <h3 className="text-gray-900 truncate text-sm sm:text-base">{selectedTarget.data.name}</h3>
                        <button
                          onClick={() => {
                            setShowGroupMembersModal(true);
                            fetchGroupMembers(selectedTarget.data.id);
                          }}
                          className="text-blue-500 text-xs hover:text-blue-600 hover:underline"
                        >
                          {selectedTarget.data.memberCount}人のメンバー
                        </button>
                      </div>
                    </>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => {
                      saveScrollPosition();
                      setShowNotesView(true);
                      setNotesViewMode('list');
                      fetchChatNotes();
                    }}
                    className="px-2 sm:px-3 py-1.5 sm:py-2 border-2 border-blue-500 text-blue-500 rounded-lg hover:bg-blue-50 transition-colors text-xs sm:text-sm flex items-center gap-1 sm:gap-2 flex-shrink-0"
                  >
                    <span>ノート</span>
                  </button>
                  <button
                    onClick={() => {
                      setShowFilesModal(true);
                      fetchSharedFiles(selectedTarget.data.id, selectedTarget.type === 'group');
                    }}
                    className="px-2 sm:px-3 py-1.5 sm:py-2 border-2 border-blue-500 text-blue-500 rounded-lg hover:bg-blue-50 transition-colors text-xs sm:text-sm flex items-center gap-1 sm:gap-2 flex-shrink-0"
                  >
                    <File className="w-3 h-3 sm:w-4 sm:h-4" />
                    <span className="hidden sm:inline">ファイル</span>
                  </button>
                  <button
                    onClick={toggleDeleteMode}
                    className={`px-2 sm:px-3 py-1.5 sm:py-2 border-2 rounded-lg transition-colors text-xs sm:text-sm flex items-center gap-1 sm:gap-2 flex-shrink-0 ${
                      isDeleteMode
                        ? 'border-red-500 text-red-500 bg-red-50'
                        : 'border-gray-400 text-gray-500 hover:bg-gray-50'
                    }`}
                  >
                    <Trash2 className="w-3 h-3 sm:w-4 sm:h-4" />
                    <span className="hidden sm:inline">{isDeleteMode ? 'キャンセル' : '取り消し'}</span>
                  </button>
                </div>
              </div>

              {showNotesView ? (
                <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
                  {/* ノート一覧 */}
                  {notesViewMode === 'list' && (
                    <div className="flex-1 flex flex-col min-h-0">
                      <div className="flex items-center justify-between px-4 py-3 border-b bg-white flex-shrink-0">
                        <button onClick={() => setShowNotesView(false)} className="flex items-center gap-1 text-gray-600 hover:text-gray-900">
                          <ArrowLeft className="w-5 h-5" />
                          <span className="text-sm">戻る</span>
                        </button>
                        <h3 className="font-bold text-gray-900">ノート</h3>
                        <button onClick={() => setNotesViewMode('create')} className="flex items-center gap-1 text-blue-600 hover:text-blue-700">
                          <Plus className="w-5 h-5" />
                          <span className="text-sm">新規</span>
                        </button>
                      </div>
                      <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-gray-50">
                        {loadingNotes ? (
                          <div className="flex items-center justify-center h-32">
                            <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
                          </div>
                        ) : chatNotes.length === 0 ? (
                          <div className="flex flex-col items-center justify-center h-32 text-gray-500">
                            <StickyNote className="w-10 h-10 text-gray-300 mb-2" />
                            <p className="text-sm">ノートはまだありません</p>
                          </div>
                        ) : (
                          chatNotes.map((note) => (
                            <div
                              key={note.id}
                              onClick={() => { setSelectedNote(note); setNotesViewMode('detail'); fetchNoteComments(note.id); }}
                              className="bg-white rounded-lg p-4 border border-gray-200 hover:border-blue-300 hover:shadow-sm transition-all cursor-pointer"
                            >
                              <h4 className="font-bold text-gray-900 mb-1">{note.title}</h4>
                              {note.description && <p className="text-gray-600 text-sm line-clamp-1 mb-2">{note.description}</p>}
                              <div className="flex items-center gap-3 text-xs text-gray-400">
                                <span className="flex items-center gap-1"><User className="w-3 h-3" />{note.created_by_name}</span>
                                <span className="flex items-center gap-1"><Calendar className="w-3 h-3" />{new Date(note.created_at).toLocaleDateString('ja-JP')}</span>
                                {note.fileName && <span className="flex items-center gap-1"><Paperclip className="w-3 h-3" />添付あり</span>}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}

                  {/* ノート作成 */}
                  {notesViewMode === 'create' && (
                    <div className="flex-1 flex flex-col min-h-0">
                      <div className="flex items-center justify-between px-4 py-3 border-b bg-white flex-shrink-0">
                        <button onClick={() => setNotesViewMode('list')} className="flex items-center gap-1 text-gray-600 hover:text-gray-900">
                          <ArrowLeft className="w-5 h-5" />
                          <span className="text-sm">戻る</span>
                        </button>
                        <h3 className="font-bold text-gray-900">ノートを作成</h3>
                        <div className="w-16" />
                      </div>
                      <div className="flex-1 overflow-y-auto p-4 space-y-4 bg-gray-50">
                        <div>
                          <label className="block text-sm font-medium text-gray-700 mb-1">タイトル <span className="text-red-500">*</span></label>
                          <input
                            type="text"
                            value={noteTitle}
                            onChange={(e) => setNoteTitle(e.target.value)}
                            placeholder="タイトルを入力"
                            className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                          />
                        </div>
                        <div>
                          <label className="block text-sm font-medium text-gray-700 mb-1">説明</label>
                          <input
                            type="text"
                            value={noteDescription}
                            onChange={(e) => setNoteDescription(e.target.value)}
                            placeholder="説明を入力"
                            className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                          />
                        </div>
                        <div>
                          <label className="block text-sm font-medium text-gray-700 mb-1">本文</label>
                          <textarea
                            value={noteContent}
                            onChange={(e) => setNoteContent(e.target.value)}
                            placeholder="本文を入力"
                            rows={6}
                            className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent resize-none"
                          />
                        </div>
                        <div>
                          <label className="block text-sm font-medium text-gray-700 mb-1">添付ファイル</label>
                          <div className="flex items-center gap-2">
                            <label className="flex items-center gap-2 px-4 py-2 border border-gray-300 rounded-lg cursor-pointer hover:bg-gray-50 transition-colors">
                              <Paperclip className="w-4 h-4 text-gray-500" />
                              <span className="text-sm text-gray-600">{noteFile ? noteFile.name : 'ファイルを選択'}</span>
                              <input type="file" onChange={(e) => setNoteFile(e.target.files?.[0] || null)} className="hidden" />
                            </label>
                            {noteFile && (
                              <button onClick={() => setNoteFile(null)} className="p-1 text-gray-400 hover:text-red-500">
                                <X className="w-4 h-4" />
                              </button>
                            )}
                          </div>
                        </div>
                        <button
                          onClick={handleCreateNote}
                          disabled={!noteTitle.trim() || creatingNote}
                          className="w-full py-3 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                        >
                          {creatingNote ? <><Loader2 className="w-4 h-4 animate-spin" />作成中...</> : 'ノートを作成'}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* ノート詳細 */}
                  {notesViewMode === 'detail' && selectedNote != null && (
                    <div className="flex-1 flex flex-col" style={{ minHeight: 0 }}>
                      <div className="flex items-center justify-between px-4 py-3 border-b bg-white" style={{ flexShrink: 0 }}>
                        <button onClick={() => { setNotesViewMode('list'); setSelectedNote(null); setNoteComments([]); }} className="flex items-center gap-1 text-gray-600 hover:text-gray-900">
                          <ArrowLeft className="w-5 h-5" />
                          <span className="text-sm">戻る</span>
                        </button>
                        <h3 className="font-bold text-gray-900 truncate" style={{ maxWidth: '60%' }}>{selectedNote.title || ''}</h3>
                        {selectedNote.created_by === currentUserId ? (
                          <button onClick={() => handleDeleteNote(selectedNote.id)} disabled={deletingNote} className="flex items-center gap-1 text-red-500 hover:text-red-600">
                            {deletingNote ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                          </button>
                        ) : (<div style={{ width: 32 }} />)}
                      </div>
                      <div className="flex-1 overflow-y-auto p-4 bg-gray-50" style={{ minHeight: 0 }}>
                        <div className="bg-white rounded-lg p-4 border border-gray-200 mb-4">
                          <h2 className="text-lg font-bold text-gray-900 mb-1">{selectedNote.title || ''}</h2>
                          {selectedNote.description ? <p className="text-gray-600 text-sm mb-3">{selectedNote.description}</p> : null}
                          {selectedNote.content ? <div className="text-gray-800 mb-4 text-sm leading-relaxed" style={{ whiteSpace: 'pre-wrap' }}>{selectedNote.content}</div> : null}
                          {selectedNote.fileUrl ? (
                            <a href={selectedNote.fileUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-2 px-3 py-2 bg-blue-50 text-blue-600 rounded-lg hover:bg-blue-100 transition-colors text-sm mb-3">
                              <Download className="w-4 h-4" />
                              <span>{selectedNote.fileName || '添付ファイル'}</span>
                            </a>
                          ) : null}
                          <div className="flex items-center gap-3 text-xs text-gray-400 pt-3 border-t">
                            <span className="flex items-center gap-1"><User className="w-3 h-3" /><span>{selectedNote.created_by_name || ''}</span></span>
                            <span className="flex items-center gap-1"><Calendar className="w-3 h-3" /><span>{selectedNote.created_at ? new Date(selectedNote.created_at).toLocaleString('ja-JP') : ''}</span></span>
                          </div>
                        </div>
                        <div>
                          <h4 className="flex items-center gap-2 text-sm font-bold text-gray-700 mb-3">
                            <MessageCircle className="w-4 h-4" /><span>コメント</span>
                          </h4>
                          {loadingComments ? (
                            <div className="flex items-center justify-center py-4">
                              <Loader2 className="w-5 h-5 animate-spin text-blue-600" />
                            </div>
                          ) : !Array.isArray(noteComments) || noteComments.length === 0 ? (
                            <p className="text-gray-400 text-sm text-center py-4">コメントはまだありません</p>
                          ) : (
                            <div className="space-y-3">
                              {noteComments.map((comment: any) => (
                                <div key={comment?.id || Math.random()} className="bg-white rounded-lg p-3 border border-gray-200">
                                  <div className="flex items-center justify-between mb-1">
                                    <div className="flex items-center gap-2">
                                      <span className="text-sm font-medium text-gray-900">{comment?.user_name || ''}</span>
                                      <span className="text-xs text-gray-400">{comment?.created_at ? new Date(comment.created_at).toLocaleString('ja-JP') : ''}</span>
                                    </div>
                                    {comment?.user_id === currentUserId && (
                                      <button onClick={() => handleDeleteNoteComment(comment.id)} className="p-1 text-gray-400 hover:text-red-500">
                                        <Trash2 className="w-3 h-3" />
                                      </button>
                                    )}
                                  </div>
                                  <p className="text-gray-700 text-sm" style={{ whiteSpace: 'pre-wrap' }}>{comment?.content || ''}</p>
                                </div>
                              ))}
                            </div>
                          )}
                          <div ref={noteCommentsEndRef} />
                        </div>
                      </div>
                      <div className="border-t p-3 bg-white" style={{ flexShrink: 0 }}>
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={newNoteComment}
                            onChange={(e) => setNewNoteComment(e.target.value)}
                            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSendNoteComment(); } }}
                            placeholder="コメントを入力..."
                            className="flex-1 px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-base"
                          />
                          <button
                            onClick={handleSendNoteComment}
                            disabled={!newNoteComment.trim() || sendingNoteComment}
                            className="w-10 h-10 flex items-center justify-center bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50 flex-shrink-0"
                          >
                            {sendingNoteComment ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
              <>
              {/* メッセージエリア */}
              <div className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-3 sm:space-y-4 bg-gray-50">
                {messagesLoading && messages.length === 0 ? (
                  <div className="flex items-center justify-center h-full">
                    <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
                  </div>
                ) : messages.length === 0 ? (
                  <div className="flex items-center justify-center h-full text-gray-500">
                    メッセージを送信してチャットを始めましょう
                  </div>
                ) : (
                  messages.map((message) => (
                    <div
                      key={message.id}
                      ref={(el) => {
                        if (el) messageRefs.current.set(message.id, el);
                      }}
                      className={`flex ${message.senderId === currentUserId ? 'justify-end' : 'justify-start'}`}
                    >
                      {/* 削除モードで自分のメッセージにチェックボックス表示 */}
                      {isDeleteMode && message.senderId === currentUserId && message.type !== 'deleted' && (
                        <button
                          onClick={() => toggleMessageSelection(message.id)}
                          className={`flex-shrink-0 w-6 h-6 rounded-full border-2 flex items-center justify-center mr-2 self-center transition-colors ${
                            selectedMessagesForDelete.has(message.id)
                              ? 'bg-red-500 border-red-500 text-white'
                              : 'border-gray-300 hover:border-red-400'
                          }`}
                        >
                          {selectedMessagesForDelete.has(message.id) && (
                            <Check className="w-4 h-4" />
                          )}
                        </button>
                      )}
                      <div className={`max-w-[85%] sm:max-w-xs md:max-w-md lg:max-w-lg ${message.senderId === currentUserId ? 'order-2' : 'order-1'}`}>
                        {/* グループチャットで自分以外のメッセージに送信者名を表示 */}
                        {selectedTarget.type === 'group' && message.senderId !== currentUserId && (
                          <p className="text-xs text-gray-500 mb-1 px-2">{message.senderName}</p>
                        )}

                        {/* リプライ元の表示 */}
                        {message.replyToId && message.replyToContent && (
                          <button
                            onClick={() => {
                              const replyElement = messageRefs.current.get(message.replyToId!);
                              if (replyElement) {
                                replyElement.scrollIntoView({ behavior: 'smooth', block: 'center' });
                                replyElement.classList.add('bg-yellow-100');
                                setTimeout(() => {
                                  replyElement.classList.remove('bg-yellow-100');
                                }, 1500);
                              }
                            }}
                            className="flex items-start gap-2 mb-1 px-3 py-2 rounded-2xl text-xs transition-colors bg-gray-200 hover:bg-gray-300 text-gray-700 border border-gray-300 shadow-sm max-w-full"
                          >
                            <CornerUpLeft className="w-3 h-3 flex-shrink-0 mt-0.5 text-gray-500" />
                            <div className="min-w-0 text-left overflow-hidden">
                              <p className="font-medium truncate text-gray-600">{message.replyToSenderName}</p>
                              <p className="text-gray-500 line-clamp-2">
                                {message.replyToContent.length > 50
                                  ? message.replyToContent.substring(0, 50) + '...'
                                  : message.replyToContent}
                              </p>
                            </div>
                          </button>
                        )}

                        {/* 削除されたメッセージ */}
                        {message.type === 'deleted' && (
                          <div className="px-3 sm:px-4 py-2 rounded-2xl text-sm sm:text-base bg-gray-200 text-gray-500 italic">
                            <p>送信を取り消しました</p>
                          </div>
                        )}

                        {message.type === 'text' && (
                          <div
                            className={`px-3 sm:px-4 py-2 rounded-2xl text-sm sm:text-base ${
                              message.senderId === currentUserId
                                ? 'bg-gradient-to-r from-blue-500 to-indigo-600 text-white'
                                : 'bg-white text-gray-900'
                            }`}
                          >
                            <p className="break-words whitespace-pre-wrap">
                              {selectedTarget?.type === 'group'
                                ? renderMessageWithMentions(message.content, message.senderId === currentUserId)
                                : message.content.split('\n').map((line, index, arr) => (
                                    <span key={index}>
                                      {line}
                                      {index < arr.length - 1 && <br />}
                                    </span>
                                  ))
                              }
                            </p>
                          </div>
                        )}

                        {message.type === 'image' && (
                          <div
                            onClick={() => handleOpenPreview(message)}
                            className="bg-white rounded-2xl overflow-hidden shadow-md cursor-pointer hover:shadow-lg transition-shadow"
                          >
                            <img src={message.fileUrl} alt={message.fileName} className="w-full max-h-64 object-cover" />
                            <div className="p-2 sm:p-3">
                              <div className="flex items-center gap-2">
                                <ImageIcon className="w-3 h-3 sm:w-4 sm:h-4 text-gray-500" />
                                <span className="text-gray-700 text-xs sm:text-sm truncate">{message.fileName}</span>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleDownloadFile(message.id, message.fileName || 'image');
                                  }}
                                  className="p-1 hover:bg-gray-100 rounded ml-auto"
                                >
                                  <Download className="w-4 h-4 text-gray-600" />
                                </button>
                              </div>
                              {message.fileSize && (
                                <p className="text-gray-500 text-xs mt-1">{formatFileSize(message.fileSize)}</p>
                              )}
                            </div>
                          </div>
                        )}

                        {message.type === 'file' && (
                          <div
                            onClick={() => handleOpenPreview(message)}
                            className="bg-white rounded-2xl p-3 sm:p-4 shadow-md cursor-pointer hover:shadow-lg transition-shadow"
                          >
                            <div className="flex items-center gap-2 sm:gap-3">
                              <div className="w-8 h-8 sm:w-10 sm:h-10 bg-blue-100 rounded-lg flex items-center justify-center flex-shrink-0">
                                <File className="w-4 h-4 sm:w-5 sm:h-5 text-blue-600" />
                              </div>
                              <div className="flex-1 min-w-0">
                                <p className="text-gray-900 truncate text-xs sm:text-sm">{message.fileName}</p>
                                {message.fileSize && (
                                  <p className="text-gray-500 text-xs">{formatFileSize(message.fileSize)}</p>
                                )}
                              </div>
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleDownloadFile(message.id, message.fileName || 'file');
                                }}
                                className="p-1.5 sm:p-2 hover:bg-gray-100 rounded-lg flex-shrink-0"
                              >
                                <Download className="w-3 h-3 sm:w-4 sm:h-4 text-gray-600" />
                              </button>
                            </div>
                          </div>
                        )}

                        {message.type === 'video' && (
                          <div
                            onClick={() => handleOpenPreview(message)}
                            className="bg-white rounded-2xl p-3 sm:p-4 shadow-md cursor-pointer hover:shadow-lg transition-shadow"
                          >
                            <div className="flex items-center gap-2 sm:gap-3">
                              <div className="w-8 h-8 sm:w-10 sm:h-10 bg-purple-100 rounded-lg flex items-center justify-center flex-shrink-0">
                                <Video className="w-4 h-4 sm:w-5 sm:h-5 text-purple-600" />
                              </div>
                              <div className="flex-1 min-w-0">
                                <p className="text-gray-900 truncate text-xs sm:text-sm">{message.fileName}</p>
                                {message.fileSize && (
                                  <p className="text-gray-500 text-xs">{formatFileSize(message.fileSize)}</p>
                                )}
                              </div>
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleDownloadFile(message.id, message.fileName || 'video');
                                }}
                                className="p-1.5 sm:p-2 hover:bg-gray-100 rounded-lg flex-shrink-0"
                              >
                                <Download className="w-3 h-3 sm:w-4 sm:h-4 text-gray-600" />
                              </button>
                            </div>
                          </div>
                        )}

                        {message.type === 'survey_share' && (() => {
                          let surveyData: { surveyId: string; surveyTitle: string; surveyDescription?: string; surveyCreatorName?: string } | null = null;
                          try { surveyData = JSON.parse(message.content); } catch {}
                          if (!surveyData) return null;
                          return (
                            <button
                              onClick={() => {
                                if (onNavigateToSurvey && surveyData) {
                                  onNavigateToSurvey(surveyData.surveyId);
                                }
                              }}
                              className="bg-white rounded-2xl p-4 shadow-md hover:shadow-lg transition-shadow text-left w-full max-w-xs"
                            >
                              <div className="flex items-center gap-2 mb-2">
                                <div className="w-8 h-8 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-lg flex items-center justify-center">
                                  <ClipboardList className="w-4 h-4 text-white" />
                                </div>
                                <span className="text-xs text-blue-600 font-medium">アンケート</span>
                              </div>
                              <p className="text-gray-900 font-medium text-sm truncate">{surveyData.surveyTitle}</p>
                              {surveyData.surveyDescription && (
                                <p className="text-gray-500 text-xs mt-1 line-clamp-2">{surveyData.surveyDescription}</p>
                              )}
                              <div className="flex items-center gap-1 mt-3 text-xs text-blue-500">
                                <span>タップして回答する</span>
                                <ChevronRight className="w-3 h-3" />
                              </div>
                            </button>
                          );
                        })()}

                        {message.type === 'task_share' && (() => {
                          let taskData: { taskId: string; todoId?: string | null; taskTitle: string; projectId: string; projectTitle: string; assigneeNames?: string[]; dueDate?: string | null } | null = null;
                          try { taskData = JSON.parse(message.content); } catch {}
                          if (!taskData) return null;
                          return (
                            <button
                              onClick={() => {
                                if (onNavigateToTask && taskData) {
                                  onNavigateToTask('project', taskData.taskId, taskData.projectId);
                                }
                              }}
                              className="bg-white rounded-2xl p-4 shadow-md hover:shadow-lg transition-shadow text-left w-full max-w-xs border-l-4 border-orange-500"
                            >
                              <div className="flex items-center gap-2 mb-2">
                                <div className="w-8 h-8 bg-gradient-to-r from-orange-500 to-amber-600 rounded-lg flex items-center justify-center">
                                  <ClipboardList className="w-4 h-4 text-white" />
                                </div>
                                <span className="text-xs text-orange-700 font-medium">仕事の割り振り</span>
                              </div>
                              <p className="text-gray-900 font-semibold text-sm truncate">{taskData.taskTitle}</p>
                              <p className="text-gray-500 text-xs mt-0.5 truncate">
                                <span className="inline-flex items-center gap-0.5"><span>📁</span>{taskData.projectTitle}</span>
                              </p>
                              {taskData.assigneeNames && taskData.assigneeNames.length > 0 && (
                                <p className="text-xs text-gray-600 mt-2 flex items-center gap-1">
                                  <User className="w-3 h-3 flex-shrink-0" />
                                  <span className="truncate">担当: {taskData.assigneeNames.join(', ')}</span>
                                </p>
                              )}
                              {taskData.dueDate && (
                                <p className="text-xs text-gray-500 mt-1 flex items-center gap-1">
                                  <span>⏰</span>
                                  <span>{taskData.dueDate}</span>
                                </p>
                              )}
                              <div className="flex items-center gap-1 mt-3 text-xs text-orange-600">
                                <span>タップしてタスクを開く</span>
                                <ChevronRight className="w-3 h-3" />
                              </div>
                            </button>
                          );
                        })()}

                        {message.type === 'note_share' && (() => {
                          let noteData: { noteId: string; noteTitle: string; noteDescription?: string; creatorName?: string; commenterName?: string; commentContent?: string; actionType?: string } | null = null;
                          try { noteData = JSON.parse(message.content); } catch {}
                          if (!noteData) return null;
                          const isComment = noteData.actionType === 'comment';
                          return (
                            <button
                              onClick={async () => {
                                if (!noteData) return;
                                saveScrollPosition();
                                setShowNotesView(true);
                                setNotesViewMode('detail');
                                // ノート一覧からノートを探す。なければfetchしてから探す
                                let targetNote = chatNotes.find(n => n.id === noteData!.noteId);
                                if (!targetNote) {
                                  await fetchChatNotes();
                                  // stateが更新されないので直接APIから取得
                                  const params = getNoteTargetParams();
                                  if (params) {
                                    try {
                                      const { data: { session } } = await supabase.auth.getSession();
                                      if (session) {
                                        const res = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-04680042/chat-notes/${organizationId}/${params.type}/${params.id}`, { headers: { 'Authorization': `Bearer ${session.access_token}` } });
                                        const result = await res.json();
                                        if (res.ok && result.success) {
                                          const notes = Array.isArray(result.notes) ? result.notes : [];
                                          setChatNotes(notes);
                                          targetNote = notes.find((n: any) => n.id === noteData!.noteId);
                                        }
                                      }
                                    } catch {}
                                  }
                                }
                                if (targetNote) {
                                  setSelectedNote(targetNote);
                                  fetchNoteComments(targetNote.id);
                                } else {
                                  // ノートが見つからない場合はリストを表示
                                  setNotesViewMode('list');
                                }
                              }}
                              className="bg-white rounded-2xl p-4 border border-gray-200 text-left w-full max-w-xs"
                            >
                              <div className="flex items-center gap-2 mb-2">
                                <div className="w-8 h-8 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-lg flex items-center justify-center">
                                  <StickyNote className="w-4 h-4 text-white" />
                                </div>
                                <span className="text-xs text-blue-600 font-medium">{isComment ? 'ノートにコメント' : 'ノート'}</span>
                              </div>
                              <p className="text-gray-900 font-medium text-sm truncate">{noteData.noteTitle}</p>
                              {isComment && noteData.commentContent && (
                                <p className="text-gray-500 text-xs mt-1 line-clamp-2">{noteData.commenterName}: {noteData.commentContent}</p>
                              )}
                              {!isComment && noteData.noteDescription && (
                                <p className="text-gray-500 text-xs mt-1 line-clamp-2">{noteData.noteDescription}</p>
                              )}
                              <div className="flex items-center gap-1 mt-3 text-xs text-blue-500">
                                <span>タップしてノートを見る</span>
                                <ChevronRight className="w-3 h-3" />
                              </div>
                            </button>
                          );
                        })()}

                        {/* リアクション表示 */}
                        {message.type !== 'deleted' && message.reactions && message.reactions.length > 0 && (
                          <div className={`flex flex-wrap gap-1 mt-1 px-2 ${message.senderId === currentUserId ? 'justify-end' : 'justify-start'}`}>
                            {(() => {
                              // 絵文字ごとにグループ化
                              const emojiGroups = message.reactions.reduce((acc, r) => {
                                if (!acc[r.emoji]) {
                                  acc[r.emoji] = [];
                                }
                                acc[r.emoji].push(r);
                                return acc;
                              }, {} as Record<string, typeof message.reactions>);

                              return Object.entries(emojiGroups).map(([emoji, users]) => (
                                <button
                                  key={emoji}
                                  onClick={(e) => {
                                    // リアクション詳細モーダルを表示
                                    e.stopPropagation();
                                    setSelectedReactionEmoji(emoji);
                                    setSelectedReactionUsers(users.map(u => ({
                                      userId: u.userId,
                                      userName: u.userName,
                                      profileImageUrl: u.profileImageUrl
                                    })));
                                    setShowReactionDetailModal(true);
                                  }}
                                  className={`flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-xs border transition-colors ${
                                    users.some(u => u.userId === currentUserId)
                                      ? 'bg-blue-100 border-blue-300 text-blue-700'
                                      : 'bg-gray-100 border-gray-200 text-gray-700 hover:bg-gray-200'
                                  }`}
                                  title={users.map(u => u.userName).join(', ')}
                                  disabled={addingReaction}
                                >
                                  <span>{emoji}</span>
                                  <span>{users.length}</span>
                                </button>
                              ));
                            })()}
                          </div>
                        )}

                        {/* 時刻と既読表示、リアクション・リプライボタン */}
                        {message.type !== 'deleted' && (
                          <div className={`flex items-center gap-1.5 mt-1 px-2 ${message.senderId === currentUserId ? 'justify-end' : 'justify-start'}`}>
                            {/* リアクション・リプライボタン（相手のメッセージの左側に表示） */}
                            {message.senderId !== currentUserId && (
                              <>
                                {/* リプライボタン */}
                                <button
                                  onClick={() => {
                                    setReplyingTo(message);
                                    inputRef.current?.focus();
                                  }}
                                  className="p-1 rounded-full hover:bg-gray-200 transition-colors"
                                  title="返信"
                                >
                                  <Reply className="w-3.5 h-3.5 text-gray-400" />
                                </button>
                                {/* リアクションボタン */}
                                <div className="relative">
                                  <button
                                    onClick={() => setShowReactionPicker(showReactionPicker === message.id ? null : message.id)}
                                    className="p-1 rounded-full hover:bg-gray-200 transition-colors"
                                    disabled={addingReaction}
                                  >
                                    <Smile className="w-3.5 h-3.5 text-gray-400" />
                                  </button>
                                  {showReactionPicker === message.id && (
                                    <div className="absolute bottom-full left-0 mb-1 bg-white rounded-lg shadow-lg border border-gray-200 p-1 flex gap-0.5 z-10">
                                      {REACTION_EMOJIS.map((emoji) => (
                                        <button
                                          key={emoji}
                                          onClick={() => toggleReaction(message.id, emoji, selectedTarget?.type === 'group')}
                                          className="w-7 h-7 flex items-center justify-center rounded hover:bg-gray-100 text-base transition-colors"
                                          disabled={addingReaction}
                                        >
                                          {emoji}
                                        </button>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              </>
                            )}
                            <p className="text-gray-500 text-xs">{formatMessageTime(message.timestamp)}</p>
                            {/* 自分が送信したメッセージの既読表示 */}
                            {message.senderId === currentUserId && (
                              <>
                                {selectedTarget.type === 'member' || selectedTarget.type === 'crossOrgMember' ? (
                                  // 個人チャット: 既読かどうか
                                  message.isRead && (
                                    <span className="text-blue-500 text-xs">既読</span>
                                  )
                                ) : (
                                  // グループチャット: 既読人数
                                  (message.readCount !== undefined && message.readCount > 0) && (
                                    <button
                                      onClick={() => {
                                        setSelectedMessageForReadBy(message);
                                        setShowReadByModal(true);
                                      }}
                                      className="text-blue-500 text-xs hover:text-blue-600 hover:underline"
                                    >
                                      既読 {message.readCount}
                                    </button>
                                  )
                                )}
                              </>
                            )}
                            {/* リアクション・リプライボタン（自分のメッセージの右側に表示） */}
                            {message.senderId === currentUserId && (
                              <>
                                <div className="relative">
                                  <button
                                    onClick={() => setShowReactionPicker(showReactionPicker === message.id ? null : message.id)}
                                    className="p-1 rounded-full hover:bg-gray-200 transition-colors"
                                    disabled={addingReaction}
                                  >
                                    <Smile className="w-3.5 h-3.5 text-gray-400" />
                                  </button>
                                  {showReactionPicker === message.id && (
                                    <div className="absolute bottom-full right-0 mb-1 bg-white rounded-lg shadow-lg border border-gray-200 p-1 flex gap-0.5 z-10">
                                      {REACTION_EMOJIS.map((emoji) => (
                                        <button
                                          key={emoji}
                                          onClick={() => toggleReaction(message.id, emoji, selectedTarget?.type === 'group')}
                                          className="w-7 h-7 flex items-center justify-center rounded hover:bg-gray-100 text-base transition-colors"
                                          disabled={addingReaction}
                                        >
                                          {emoji}
                                        </button>
                                    ))}
                                  </div>
                                )}
                                </div>
                                {/* リプライボタン */}
                                <button
                                  onClick={() => {
                                    setReplyingTo(message);
                                    inputRef.current?.focus();
                                  }}
                                  className="p-1 rounded-full hover:bg-gray-200 transition-colors"
                                  title="返信"
                                >
                                  <Reply className="w-3.5 h-3.5 text-gray-400" />
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  ))
                )}
                <div ref={messagesEndRef} />
              </div>

              {/* 入力エリア */}
              <div className="p-3 sm:p-4 border-t border-gray-200 bg-white flex-shrink-0">
                {/* リプライプレビュー */}
                {replyingTo && (
                  <div className="flex items-center gap-2 mb-2 px-3 py-2 bg-gray-100 rounded-lg border-l-4 border-blue-500">
                    <CornerUpLeft className="w-4 h-4 text-blue-500 flex-shrink-0" />
                    <div className="flex-1 min-w-0">
                      <p className="text-xs text-blue-600 font-medium">{replyingTo.senderName}に返信</p>
                      <p className="text-sm text-gray-600 truncate">
                        {replyingTo.type === 'text' ? replyingTo.content :
                         replyingTo.type === 'image' ? '📷 画像' :
                         replyingTo.type === 'video' ? '🎥 動画' :
                         replyingTo.type === 'file' ? '📎 ファイル' : 'メッセージ'}
                      </p>
                    </div>
                    <button
                      onClick={() => setReplyingTo(null)}
                      className="p-1 hover:bg-gray-200 rounded-full transition-colors"
                    >
                      <X className="w-4 h-4 text-gray-500" />
                    </button>
                  </div>
                )}
                {uploading && (
                  <div className="flex items-center gap-2 mb-2 text-blue-600">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span className="text-sm">ファイルをアップロード中...</span>
                  </div>
                )}
                {/* 削除モード時の確定ボタン */}
                {isDeleteMode ? (
                  <div className="flex items-center justify-between">
                    <p className="text-gray-600 text-sm">
                      {selectedMessagesForDelete.size}件のメッセージを選択中
                    </p>
                    <button
                      onClick={handleDeleteMessages}
                      disabled={selectedMessagesForDelete.size === 0 || deleting}
                      className="px-4 py-2 bg-red-500 text-white rounded-lg hover:bg-red-600 transition-colors disabled:opacity-50 flex items-center gap-2"
                    >
                      {deleting ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          削除中...
                        </>
                      ) : (
                        <>
                          <Trash2 className="w-4 h-4" />
                          取り消す
                        </>
                      )}
                    </button>
                  </div>
                ) : (
                <div className="flex items-center gap-2">
                  {/* 添付メニュー */}
                  <div className="relative flex-shrink-0">
                    <button
                      onClick={() => setShowAttachMenu(!showAttachMenu)}
                      disabled={uploading}
                      className={`w-10 h-10 flex items-center justify-center rounded-lg transition-colors ${
                        showAttachMenu ? 'bg-blue-100 text-blue-600' : 'hover:bg-gray-100 text-gray-600'
                      } disabled:opacity-50`}
                    >
                      <Plus className="w-5 h-5" />
                    </button>

                    {showAttachMenu && (
                      <>
                        <div
                          className="fixed inset-0 z-10"
                          onClick={() => setShowAttachMenu(false)}
                        />
                        <div className="absolute bottom-full left-0 mb-2 bg-white rounded-xl shadow-xl border border-gray-200 p-2 min-w-[180px] z-20">
                          <label className="flex items-center gap-3 px-3 py-2 hover:bg-gray-50 rounded-lg cursor-pointer transition-colors">
                            <div className="w-8 h-8 bg-blue-100 rounded-lg flex items-center justify-center">
                              <File className="w-4 h-4 text-blue-600" />
                            </div>
                            <span className="text-gray-700 text-sm">ファイル</span>
                            <input
                              type="file"
                              onChange={(e) => handleFileUpload(e, 'file')}
                              className="hidden"
                            />
                          </label>
                          <label className="flex items-center gap-3 px-3 py-2 hover:bg-gray-50 rounded-lg cursor-pointer transition-colors">
                            <div className="w-8 h-8 bg-green-100 rounded-lg flex items-center justify-center">
                              <ImageIcon className="w-4 h-4 text-green-600" />
                            </div>
                            <span className="text-gray-700 text-sm">写真</span>
                            <input
                              type="file"
                              accept="image/*"
                              onChange={(e) => handleFileUpload(e, 'image')}
                              className="hidden"
                            />
                          </label>
                          <label className="flex items-center gap-3 px-3 py-2 hover:bg-gray-50 rounded-lg cursor-pointer transition-colors">
                            <div className="w-8 h-8 bg-purple-100 rounded-lg flex items-center justify-center">
                              <Video className="w-4 h-4 text-purple-600" />
                            </div>
                            <span className="text-gray-700 text-sm">動画</span>
                            <input
                              type="file"
                              accept="video/*"
                              onChange={(e) => handleFileUpload(e, 'video')}
                              className="hidden"
                            />
                          </label>
                        </div>
                      </>
                    )}
                  </div>

                  <div className="flex-1 relative">
                    {/* メンション候補リスト */}
                    {showMentionSuggestions && selectedTarget?.type === 'group' && (
                      <div className="absolute bottom-full left-0 right-0 mb-2 bg-white rounded-xl shadow-xl border border-gray-200 max-h-48 overflow-y-auto z-20">
                        {groupMembers
                          .filter(member =>
                            member.id !== currentUserId &&
                            member.name.toLowerCase().includes(mentionSearchText.toLowerCase())
                          )
                          .map(member => (
                            <button
                              key={member.id}
                              onClick={() => handleInsertMention(member)}
                              className="w-full flex items-center gap-3 px-4 py-2 hover:bg-gray-50 transition-colors text-left"
                            >
                              {member.profileImageUrl ? (
                                <img
                                  src={member.profileImageUrl}
                                  alt={member.name}
                                  className="w-8 h-8 rounded-full object-cover flex-shrink-0"
                                />
                              ) : (
                                <div className="w-8 h-8 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0">
                                  <User className="w-4 h-4 text-white" />
                                </div>
                              )}
                              <span className="text-gray-900 text-sm">{member.name}</span>
                            </button>
                          ))}
                        {groupMembers.filter(member =>
                          member.id !== currentUserId &&
                          member.name.toLowerCase().includes(mentionSearchText.toLowerCase())
                        ).length === 0 && (
                          <div className="px-4 py-3 text-gray-500 text-sm text-center">
                            メンバーが見つかりません
                          </div>
                        )}
                      </div>
                    )}
                    <textarea
                      ref={inputRef}
                      value={messageInput}
                      onChange={handleMessageInputChange}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && showMentionSuggestions) {
                          setShowMentionSuggestions(false);
                        }
                        // 送信ショートカット (Enter 単独は改行)
                        // - Mac: ⌘ (Command) + Enter で送信
                        // - Windows / Linux: Alt + Enter で送信
                        // - モバイル: Enter は常に改行 (送信ボタン使用)
                        const isMobileDevice = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
                        const isMac = /Mac|iPhone|iPad|iPod/.test((navigator as any).platform || navigator.userAgent);
                        const sendComboPressed = isMac ? e.metaKey : e.altKey;
                        if (
                          e.key === 'Enter'
                          && sendComboPressed
                          && !showMentionSuggestions
                          && !isMobileDevice
                        ) {
                          e.preventDefault();
                          handleSendMessage();
                        }
                      }}
                      placeholder="メッセージを入力..."
                      disabled={sending || uploading}
                      rows={1}
                      // 入力に応じて高さを自動調整。max を超えたら内部スクロール
                      className="w-full px-3 sm:px-4 py-2.5 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-base disabled:opacity-50 resize-none overflow-y-auto"
                      style={{ minHeight: '40px', maxHeight: '240px' }}
                      onInput={(e) => {
                        const target = e.target as HTMLTextAreaElement;
                        const MAX_HEIGHT = 240;
                        target.style.height = 'auto';
                        target.style.height = Math.min(target.scrollHeight, MAX_HEIGHT) + 'px';
                        // 上限に達したら overflow を auto にして内部スクロールを有効化
                        target.style.overflowY = target.scrollHeight > MAX_HEIGHT ? 'auto' : 'hidden';
                      }}
                    />
                  </div>
                  <button
                    onClick={handleSendMessage}
                    disabled={!messageInput.trim() || sending || uploading}
                    className="w-10 h-10 flex items-center justify-center bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all flex-shrink-0 disabled:opacity-50"
                  >
                    {sending ? (
                      <Loader2 className="w-5 h-5 animate-spin" />
                    ) : (
                      <Send className="w-5 h-5" />
                    )}
                  </button>
                </div>
                )}
              </div>
              </>
              )}
            </>
          ) : (
            // モバイルで selectedTarget なし → メンバーリストオーバーレイが
            // 自動で覆うため、ここはプレースホルダなしの空コンテナにする。
            // (オーバーレイが「最上位ページ」として常に表示されるため)
            <div className="flex-1 lg:hidden" />
          )}

          {/* デスクトップでターゲット未選択時は何も表示しない
              (左ペインの相手選択が常に見えており、それが最上位の状態) */}
        </div>
      </div>

      {/* ファイル一覧モーダル */}
      {showFilesModal && (
        <div className="fixed inset-0 flex items-center justify-center p-4 z-50">
          <div
            className="absolute inset-0 bg-black bg-opacity-50"
            onClick={() => setShowFilesModal(false)}
          />
          <div className="bg-white rounded-2xl shadow-2xl max-w-2xl w-full max-h-[80vh] overflow-hidden relative z-10">
            <div className="p-4 sm:p-6 border-b border-gray-200 flex items-center justify-between">
              <h3 className="text-gray-900">共有ファイル一覧</h3>
              <button
                onClick={() => setShowFilesModal(false)}
                className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
              >
                <X className="w-5 h-5 text-gray-600" />
              </button>
            </div>
            <div className="p-4 sm:p-6 overflow-y-auto max-h-[calc(80vh-88px)]">
              {sharedFiles.length === 0 ? (
                <div className="text-center py-8 text-gray-500">
                  共有ファイルがありません
                </div>
              ) : (
                <div className="space-y-3">
                  {sharedFiles.map((file) => (
                    <div
                      key={file.id}
                      onClick={() => {
                        const messageForPreview: Message = {
                          id: file.id,
                          senderId: '',
                          senderName: file.uploadedBy,
                          content: '',
                          type: file.type,
                          timestamp: file.uploadedAt,
                          fileName: file.name,
                          fileUrl: file.url,
                          fileSize: file.size,
                        };
                        setShowFilesModal(false);
                        handleOpenPreview(messageForPreview);
                      }}
                      className="border-2 border-gray-200 rounded-lg p-3 sm:p-4 hover:border-blue-300 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center gap-3">
                        <div
                          className={`w-8 h-8 sm:w-10 sm:h-10 rounded-lg flex items-center justify-center flex-shrink-0 ${
                            file.type === 'image'
                              ? 'bg-green-100'
                              : file.type === 'video'
                              ? 'bg-purple-100'
                              : 'bg-blue-100'
                          }`}
                        >
                          {file.type === 'image' && <ImageIcon className="w-4 h-4 sm:w-5 sm:h-5 text-green-600" />}
                          {file.type === 'video' && <Video className="w-4 h-4 sm:w-5 sm:h-5 text-purple-600" />}
                          {file.type === 'file' && <File className="w-4 h-4 sm:w-5 sm:h-5 text-blue-600" />}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-gray-900 truncate text-sm sm:text-base">{file.name}</p>
                          <p className="text-gray-500 text-xs sm:text-sm">
                            {formatFileSize(file.size)} • {file.uploadedBy} • {formatTime(file.uploadedAt)}
                          </p>
                        </div>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDownloadFile(file.id, file.name);
                          }}
                          className="p-1.5 sm:p-2 hover:bg-gray-100 rounded-lg flex-shrink-0"
                        >
                          <Download className="w-4 h-4 sm:w-5 sm:h-5 text-gray-600" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* モバイル用メンバー/グループリスト
          チャット相手選択は「チャット機能の最上位ページ」のため戻る矢印なし。
          下部タブバーで他機能へ遷移する想定。
          表示/非表示は条件レンダリングではなく inline style で切替えることで、
          会話に入っても DOM とスクロール位置が保持される。 */}
      <div
        className="absolute inset-0 bg-white z-40 lg:hidden flex flex-col"
        style={!showMemberList ? { display: 'none' } : undefined}
      >
        <div className="p-4 border-b border-gray-200 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <h3 className="text-gray-900 font-bold">チャット</h3>
          </div>
          <div className="flex items-center gap-2">
            {/* 団体選択ボタン */}
            {connectedOrganizations.length > 0 && (
              <button
                onClick={() => setShowOrgSelectModal(true)}
                className="p-2 rounded-lg hover:bg-gray-100 transition-colors relative"
                title="接続済み団体"
              >
                <Building2 className="w-5 h-5 text-gray-600" />
              </button>
            )}
            {/* 団体接続ボタン（管理者のみ） */}
            {isAdmin && (
              <button
                onClick={() => setShowConnectionModal(true)}
                className="p-2 rounded-lg hover:bg-gray-100 transition-colors"
                title="団体接続"
              >
                <Link2 className="w-5 h-5 text-gray-600" />
              </button>
            )}
          </div>
        </div>
        {renderList()}
      </div>

      {/* グループ作成モーダル */}
      {showCreateGroupModal && (
        <div className="fixed inset-0 flex items-center justify-center p-4 z-50">
          <div
            className="absolute inset-0 bg-black bg-opacity-50"
            onClick={() => {
              setShowCreateGroupModal(false);
              setNewGroupName('');
              setNewGroupIcon(null);
              setNewGroupIconPreview(null);
              setSelectedGroupMembers([]);
            }}
          />
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full relative z-10 p-4 sm:p-6 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center gap-3 mb-6">
              <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
                <UsersRound className="w-5 h-5 text-white" />
              </div>
              <h3 className="text-gray-900 font-bold">グループを作成</h3>
            </div>

            <div className="space-y-4">
              {/* グループアイコン */}
              <div className="flex justify-center">
                <label className="cursor-pointer">
                  <div className="relative">
                    {newGroupIconPreview ? (
                      <img
                        src={newGroupIconPreview}
                        alt="グループアイコン"
                        className="w-24 h-24 rounded-full object-cover"
                      />
                    ) : (
                      <div className="w-24 h-24 bg-gray-200 rounded-full flex items-center justify-center">
                        <Camera className="w-8 h-8 text-gray-400" />
                      </div>
                    )}
                    <div className="absolute bottom-0 right-0 w-8 h-8 bg-blue-500 rounded-full flex items-center justify-center">
                      <Plus className="w-4 h-4 text-white" />
                    </div>
                  </div>
                  <input
                    type="file"
                    accept="image/*"
                    onChange={handleGroupIconSelect}
                    className="hidden"
                  />
                </label>
              </div>
              <p className="text-center text-gray-500 text-sm">アイコン画像を選択</p>

              {/* グループ名 */}
              <div>
                <label className="block text-gray-700 mb-2 text-sm font-medium">
                  グループ名 <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={newGroupName}
                  onChange={(e) => setNewGroupName(e.target.value)}
                  placeholder="グループ名を入力"
                  className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                />
              </div>

              {/* メンバー選択 */}
              <div>
                <label className="block text-gray-700 mb-2 text-sm font-medium">
                  参加メンバー <span className="text-red-500">*</span>
                </label>
                <groupFilter.FilterBar />
                <div className="border border-gray-300 rounded-lg p-3 max-h-48 overflow-y-auto">
                  {/* 自分の団体のメンバー */}
                  <p className="text-xs text-gray-500 mb-2 font-medium">{organizationName}</p>
                  {organizationMembers
                    .filter(m => m.id !== currentUserId)
                    .filter(groupFilter.filterMember)
                    .map((member) => (
                      <label
                        key={member.id}
                        className="flex items-center gap-3 p-2 hover:bg-gray-50 rounded-lg cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={selectedGroupMembers.includes(member.id)}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setSelectedGroupMembers([...selectedGroupMembers, member.id]);
                            } else {
                              setSelectedGroupMembers(selectedGroupMembers.filter(id => id !== member.id));
                            }
                          }}
                          className="w-4 h-4 text-blue-600 rounded focus:ring-blue-500"
                        />
                        <div className="w-8 h-8 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0">
                          <span className="text-white text-sm">{member.name[0]}</span>
                        </div>
                        <span className="text-gray-700 text-sm">{member.name}</span>
                      </label>
                    ))}

                  {/* 接続済み団体のメンバー */}
                  {connectedOrganizations.length > 0 && (
                    <div className="mt-4 pt-4 border-t border-gray-200">
                      <p className="text-xs text-gray-500 mb-2 font-medium flex items-center gap-1">
                        <Building2 className="w-3 h-3" />
                        接続済み団体からメンバーを追加
                      </p>
                      {connectedOrganizations.map((org) => (
                        <div key={org.id} className="mb-3">
                          <button
                            type="button"
                            onClick={async () => {
                              // この団体のメンバーを取得
                              await fetchConnectedOrgMembers(org.id);
                            }}
                            className="text-xs text-purple-600 hover:text-purple-800 flex items-center gap-1 mb-1"
                          >
                            <span className="px-1.5 py-0.5 bg-purple-100 rounded">{org.name}</span>
                            <span className="text-gray-400">のメンバーを表示</span>
                          </button>
                          {connectedOrgMembers.filter(m => m.organizationId === org.id).map((member) => (
                            <label
                              key={member.id}
                              className="flex items-center gap-3 p-2 hover:bg-purple-50 rounded-lg cursor-pointer ml-2"
                            >
                              <input
                                type="checkbox"
                                checked={selectedGroupMembers.includes(member.id)}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setSelectedGroupMembers([...selectedGroupMembers, member.id]);
                                  } else {
                                    setSelectedGroupMembers(selectedGroupMembers.filter(id => id !== member.id));
                                  }
                                }}
                                className="w-4 h-4 text-purple-600 rounded focus:ring-purple-500"
                              />
                              <div className="w-8 h-8 bg-gradient-to-r from-purple-500 to-pink-600 rounded-full flex items-center justify-center flex-shrink-0">
                                <span className="text-white text-sm">{member.name[0]}</span>
                              </div>
                              <span className="text-gray-700 text-sm">{member.name}</span>
                              <span className="text-xs text-purple-500 px-1 py-0.5 bg-purple-50 rounded">{org.name}</span>
                            </label>
                          ))}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                {selectedGroupMembers.length > 0 && (
                  <p className="text-sm text-gray-500 mt-1">
                    {selectedGroupMembers.length}人選択中（自分を含めて{selectedGroupMembers.length + 1}人）
                  </p>
                )}
              </div>

              {/* ボタン */}
              <div className="flex gap-3 pt-2">
                <button
                  onClick={handleCreateGroup}
                  disabled={creatingGroup || !newGroupName.trim() || selectedGroupMembers.length === 0}
                  className="flex-1 px-4 py-2.5 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 flex items-center justify-center gap-2 font-medium"
                >
                  {creatingGroup ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      作成中...
                    </>
                  ) : (
                    '作成'
                  )}
                </button>
                <button
                  onClick={() => {
                    setShowCreateGroupModal(false);
                    setNewGroupName('');
                    setNewGroupIcon(null);
                    setNewGroupIconPreview(null);
                    setSelectedGroupMembers([]);
                  }}
                  className="flex-1 px-4 py-2.5 border-2 border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors font-medium"
                >
                  キャンセル
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ファイルプレビューモーダル */}
      {showPreviewModal && previewMessage && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black bg-opacity-75" onClick={handleClosePreview} />
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl h-[90vh] relative z-10 flex flex-col">
            {/* ヘッダー */}
            <div className="flex items-center justify-between p-4 border-b border-gray-200">
              <div className="flex items-center gap-3">
                <div className={`w-10 h-10 rounded-lg flex items-center justify-center ${
                  previewMessage.type === 'image' ? 'bg-green-100' :
                  previewMessage.type === 'video' ? 'bg-purple-100' :
                  'bg-blue-100'
                }`}>
                  {previewMessage.type === 'image' && <ImageIcon className="w-5 h-5 text-green-600" />}
                  {previewMessage.type === 'video' && <Video className="w-5 h-5 text-purple-600" />}
                  {previewMessage.type === 'file' && <File className="w-5 h-5 text-blue-600" />}
                </div>
                <div>
                  <h3 className="font-bold text-gray-900">{previewMessage.fileName}</h3>
                  <p className="text-sm text-gray-500">
                    {previewMessage.fileSize ? formatFileSize(previewMessage.fileSize) : ''}
                    {previewMessage.senderName && ` • ${previewMessage.senderName}`}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={handleDownloadFromPreview}
                  className="inline-flex items-center gap-2 px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors"
                >
                  <Download className="w-4 h-4" />
                  ダウンロード
                </button>
                <button
                  onClick={handleClosePreview}
                  className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
                >
                  <X className="w-5 h-5 text-gray-600" />
                </button>
              </div>
            </div>

            {/* プレビューエリア */}
            <div className="flex-1 bg-gray-900 overflow-hidden flex items-center justify-center">
              {previewLoading ? (
                <div className="text-center">
                  <Loader2 className="w-10 h-10 animate-spin text-white mx-auto mb-3" />
                  <p className="text-white">読み込み中...</p>
                </div>
              ) : previewUrl ? (
                (() => {
                  const fileName = previewMessage.fileName?.toLowerCase() || '';
                  const isImageFile = previewMessage.type === 'image' ||
                    /\.(jpg|jpeg|png|gif|webp|bmp)$/i.test(fileName);
                  const isVideoFile = previewMessage.type === 'video' ||
                    /\.(mp4|webm|mov|avi)$/i.test(fileName);
                  const isPdfFile = fileName.endsWith('.pdf');

                  if (isImageFile) {
                    return (
                      <img
                        src={previewUrl}
                        alt={previewMessage.fileName}
                        className="max-w-full max-h-full object-contain"
                      />
                    );
                  }

                  if (isVideoFile) {
                    return (
                      <video
                        src={previewUrl}
                        controls
                        className="max-w-full max-h-full"
                      >
                        お使いのブラウザは動画再生に対応していません。
                      </video>
                    );
                  }

                  if (isPdfFile) {
                    return (
                      <iframe
                        src={previewUrl}
                        className="w-full h-full border-0 bg-white"
                        title={previewMessage.fileName}
                      />
                    );
                  }

                  return (
                    <div className="text-center text-white">
                      <File className="w-20 h-20 mx-auto mb-4 opacity-50" />
                      <p className="text-lg mb-2">{previewMessage.fileName}</p>
                      <p className="text-gray-400 mb-4">このファイル形式はプレビューできません</p>
                      <button
                        onClick={handleDownloadFromPreview}
                        className="inline-flex items-center gap-2 px-6 py-3 bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors"
                      >
                        <Download className="w-5 h-5" />
                        ダウンロードして開く
                      </button>
                    </div>
                  );
                })()
              ) : (
                <div className="text-center text-white">
                  <File className="w-16 h-16 mx-auto mb-3 opacity-50" />
                  <p>ファイルを読み込めませんでした</p>
                </div>
              )}
            </div>

            {/* フッター情報 */}
            <div className="p-4 border-t border-gray-200 bg-gray-50">
              <div className="flex flex-wrap items-center gap-4 text-sm text-gray-500">
                <span>送信者: {previewMessage.senderName}</span>
                <span>送信日時: {new Date(previewMessage.timestamp).toLocaleString('ja-JP')}</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* グループメンバー一覧モーダル */}
      {showGroupMembersModal && selectedTarget?.type === 'group' && (
        <div className="fixed inset-0 flex items-center justify-center p-4 z-50">
          <div
            className="absolute inset-0 bg-black bg-opacity-50"
            onClick={() => {
              if (!showAddMemberToGroupModal) {
                setShowGroupMembersModal(false);
              }
            }}
            onTouchMove={(e) => e.preventDefault()}
          />
          <div
            className="bg-white rounded-2xl shadow-2xl max-w-md w-full max-h-[80vh] overflow-hidden relative z-10 flex flex-col"
            onTouchMove={(e) => e.stopPropagation()}
          >
            <div className="p-4 sm:p-6 border-b border-gray-200 flex items-center justify-between flex-shrink-0">
              <div className="flex items-center gap-3">
                {selectedTarget.data.iconUrl ? (
                  <img
                    src={selectedTarget.data.iconUrl}
                    alt={selectedTarget.data.name}
                    className="w-10 h-10 rounded-full object-cover"
                  />
                ) : (
                  <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center">
                    <UsersRound className="w-5 h-5 text-white" />
                  </div>
                )}
                <div>
                  <h3 className="text-gray-900 font-bold">{selectedTarget.data.name}</h3>
                  <p className="text-gray-500 text-sm">{groupMembers.length}人のメンバー</p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setShowAddMemberToGroupModal(true)}
                  className="p-2 hover:bg-blue-50 rounded-lg transition-colors text-blue-600"
                  title="メンバーを追加"
                >
                  <UserPlus className="w-5 h-5" />
                </button>
                <button
                  onClick={() => setShowGroupMembersModal(false)}
                  className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
                >
                  <X className="w-5 h-5 text-gray-600" />
                </button>
              </div>
            </div>
            <div
              className="p-4 sm:p-6 overflow-y-auto min-h-0"
              style={{ maxHeight: 'calc(80vh - 100px)', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain' } as React.CSSProperties}
              onTouchMove={(e) => e.stopPropagation()}
            >
              {loadingGroupMembers ? (
                <div className="flex items-center justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
                </div>
              ) : groupMembers.length === 0 ? (
                <div className="text-center py-8 text-gray-500">
                  メンバーが見つかりません
                </div>
              ) : (
                <div className="space-y-3">
                  {groupMembers.map((member) => (
                    <div
                      key={member.id}
                      className="flex items-center gap-3 p-3 bg-gray-50 rounded-xl"
                    >
                      <button
                        onClick={() => {
                          if (member.id !== currentUserId) {
                            // メンションを挿入してモーダルを閉じる
                            setMessageInput(prev => prev + (prev && !prev.endsWith(' ') ? ' ' : '') + `@${member.name} `);
                            setShowGroupMembersModal(false);
                            setTimeout(() => {
                              inputRef.current?.focus();
                            }, 0);
                          }
                        }}
                        disabled={member.id === currentUserId}
                        className={`flex items-center gap-3 flex-1 min-w-0 text-left ${
                          member.id !== currentUserId ? 'hover:opacity-80 cursor-pointer' : 'cursor-default'
                        }`}
                      >
                        {member.profileImageUrl ? (
                          <img
                            src={member.profileImageUrl}
                            alt={member.name}
                            className="w-10 h-10 rounded-full object-cover flex-shrink-0"
                          />
                        ) : (
                          <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0">
                            <User className="w-5 h-5 text-white" />
                          </div>
                        )}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <p className="text-gray-900 font-medium truncate">{member.name}</p>
                            {member.id === groupCreatorId && (
                              <Crown className="w-4 h-4 text-yellow-500 flex-shrink-0" />
                            )}
                          </div>
                          {member.id === currentUserId && (
                            <p className="text-blue-500 text-xs">あなた</p>
                          )}
                          {member.id === groupCreatorId && member.id !== currentUserId && (
                            <p className="text-yellow-600 text-xs">グループ作成者</p>
                          )}
                          {member.organizationName && (
                            <p className="text-purple-600 text-xs flex items-center gap-1">
                              <Building2 className="w-3 h-3" />
                              {member.organizationName}
                            </p>
                          )}
                        </div>
                      </button>
                      {/* プロフィール表示ボタン（自分以外） */}
                      {member.id !== currentUserId && (
                        <button
                          onClick={() => {
                            setShowGroupMembersModal(false);
                            setSelectedUserForProfile({ id: member.id, name: member.name });
                            setShowUserProfile(true);
                          }}
                          className="p-2 hover:bg-gray-100 rounded-lg transition-colors text-gray-500 flex-shrink-0"
                          title="プロフィールを表示"
                        >
                          <User className="w-4 h-4" />
                        </button>
                      )}
                      {/* 削除ボタン（作成者と自分以外） */}
                      {member.id !== groupCreatorId && member.id !== currentUserId && (
                        <button
                          onClick={() => removeMemberFromGroup(selectedTarget.data.id, member.id)}
                          disabled={removingMember === member.id}
                          className="p-2 hover:bg-red-50 rounded-lg transition-colors text-red-500 flex-shrink-0"
                          title="メンバーを削除"
                        >
                          {removingMember === member.id ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <UserMinus className="w-4 h-4" />
                          )}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 既読者一覧モーダル */}
      {showReadByModal && selectedMessageForReadBy && (
        <div className="fixed inset-0 flex items-center justify-center p-4 z-50">
          <div
            className="absolute inset-0 bg-black bg-opacity-50"
            onClick={() => {
              setShowReadByModal(false);
              setSelectedMessageForReadBy(null);
            }}
          />
          <div className="bg-white rounded-2xl shadow-2xl max-w-sm w-full max-h-[70vh] overflow-hidden relative z-10">
            <div className="p-4 sm:p-5 border-b border-gray-200 flex items-center justify-between">
              <div>
                <h3 className="text-gray-900 font-bold">既読</h3>
                <p className="text-gray-500 text-sm">
                  {selectedMessageForReadBy.readCount || 0}人が既読
                </p>
              </div>
              <button
                onClick={() => {
                  setShowReadByModal(false);
                  setSelectedMessageForReadBy(null);
                }}
                className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
              >
                <X className="w-5 h-5 text-gray-600" />
              </button>
            </div>
            <div className="p-4 overflow-y-auto max-h-[calc(70vh-80px)]">
              {(!selectedMessageForReadBy.readBy || selectedMessageForReadBy.readBy.length === 0) ? (
                <div className="text-center py-6 text-gray-500">
                  まだ誰も既読していません
                </div>
              ) : (
                <div className="space-y-2">
                  {selectedMessageForReadBy.readBy.map((reader) => (
                    <div
                      key={reader.id}
                      className="flex items-center gap-3 p-3 bg-gray-50 rounded-xl"
                    >
                      <div className="w-9 h-9 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0">
                        <User className="w-4 h-4 text-white" />
                      </div>
                      <p className="text-gray-900 text-sm truncate">{reader.name}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* リアクション詳細モーダル */}
      {showReactionDetailModal && selectedReactionEmoji && (
        <div className="fixed inset-0 flex items-center justify-center p-4 z-50">
          <div
            className="absolute inset-0 bg-black bg-opacity-50"
            onClick={() => {
              setShowReactionDetailModal(false);
              setSelectedReactionEmoji(null);
              setSelectedReactionUsers([]);
            }}
          />
          <div className="bg-white rounded-2xl shadow-2xl max-w-sm w-full max-h-[70vh] overflow-hidden relative z-10">
            <div className="p-4 sm:p-5 border-b border-gray-200 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <span className="text-2xl">{selectedReactionEmoji}</span>
                <div>
                  <h3 className="text-gray-900 font-bold">リアクション</h3>
                  <p className="text-gray-500 text-sm">
                    {selectedReactionUsers.length}人がリアクション
                  </p>
                </div>
              </div>
              <button
                onClick={() => {
                  setShowReactionDetailModal(false);
                  setSelectedReactionEmoji(null);
                  setSelectedReactionUsers([]);
                }}
                className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
              >
                <X className="w-5 h-5 text-gray-600" />
              </button>
            </div>
            <div className="p-4 overflow-y-auto max-h-[calc(70vh-80px)]">
              {selectedReactionUsers.length === 0 ? (
                <div className="text-center py-6 text-gray-500">
                  リアクションがありません
                </div>
              ) : (
                <div className="space-y-2">
                  {selectedReactionUsers.map((user) => (
                    <div
                      key={user.userId}
                      className="flex items-center gap-3 p-3 bg-gray-50 rounded-xl"
                    >
                      {user.profileImageUrl ? (
                        <img
                          src={user.profileImageUrl}
                          alt={user.userName}
                          className="w-9 h-9 rounded-full object-cover flex-shrink-0"
                        />
                      ) : (
                        <div className="w-9 h-9 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0">
                          <User className="w-4 h-4 text-white" />
                        </div>
                      )}
                      <p className="text-gray-900 text-sm truncate">{user.userName}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ユーザープロフィールモーダル */}
      {showUserProfile && selectedUserForProfile && (
        <div className="fixed inset-0 z-50 flex flex-col bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50 overflow-y-auto">
          <div className="max-w-2xl mx-auto w-full p-4">
            <UserProfile
              userId={selectedUserForProfile.id}
              userName={selectedUserForProfile.name}
              onBack={() => {
                setShowUserProfile(false);
                setSelectedUserForProfile(null);
              }}
            />
          </div>
        </div>
      )}

      {/* 団体接続モーダル */}
      {showConnectionModal && (
        <div className="fixed inset-0 flex items-center justify-center p-4 z-50">
          <div
            className="absolute inset-0 bg-black bg-opacity-50"
            onClick={() => {
              setShowConnectionModal(false);
              setConnectionCode('');
              setConnectionCodeInput('');
            }}
          />
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full relative z-10 p-4 sm:p-6 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center gap-3 mb-6">
              <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl flex items-center justify-center">
                <Link2 className="w-5 h-5 text-white" />
              </div>
              <div>
                <h3 className="text-gray-900 font-bold">団体間接続</h3>
                <p className="text-gray-500 text-sm">他の団体とチャットできるようになります</p>
              </div>
            </div>

            {isAdmin ? (
              <div className="space-y-6">
                {/* 接続コード生成 */}
                <div className="border-2 border-gray-200 rounded-xl p-4">
                  <h4 className="text-gray-900 font-medium mb-2">接続コードを生成</h4>
                  <p className="text-gray-500 text-sm mb-4">他の団体に共有して、接続してもらいましょう</p>

                  {connectionCode ? (
                    <div className="space-y-3">
                      <div className="flex items-center gap-2 p-3 bg-gray-100 rounded-lg">
                        <code className="flex-1 font-mono text-lg text-gray-900">{connectionCode}</code>
                        <button
                          onClick={handleCopyConnectionCode}
                          className="p-2 hover:bg-gray-200 rounded-lg transition-colors"
                        >
                          {codeCopied ? (
                            <CheckCircle2 className="w-5 h-5 text-green-500" />
                          ) : (
                            <Copy className="w-5 h-5 text-gray-600" />
                          )}
                        </button>
                      </div>
                      <p className="text-xs text-gray-500">このコードは24時間有効です</p>
                    </div>
                  ) : (
                    <button
                      onClick={handleGenerateConnectionCode}
                      disabled={generatingCode}
                      className="w-full py-2 px-4 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
                    >
                      {generatingCode ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          生成中...
                        </>
                      ) : (
                        '接続コードを生成'
                      )}
                    </button>
                  )}
                </div>

                {/* 接続コード入力 */}
                <div className="border-2 border-gray-200 rounded-xl p-4">
                  <h4 className="text-gray-900 font-medium mb-2">接続コードを入力</h4>
                  <p className="text-gray-500 text-sm mb-4">他の団体から受け取った接続コードを入力</p>

                  <div className="space-y-3">
                    <input
                      type="text"
                      value={connectionCodeInput}
                      onChange={(e) => setConnectionCodeInput(e.target.value.toUpperCase())}
                      placeholder="接続コードを入力"
                      className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent font-mono text-center text-lg uppercase"
                      maxLength={10}
                    />
                    <button
                      onClick={handleConnectOrganization}
                      disabled={connecting || !connectionCodeInput.trim()}
                      className="w-full py-2 px-4 bg-gradient-to-r from-purple-500 to-pink-600 text-white rounded-lg hover:from-purple-600 hover:to-pink-700 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
                    >
                      {connecting ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          接続中...
                        </>
                      ) : (
                        '接続する'
                      )}
                    </button>
                  </div>
                </div>

                {/* 接続済み団体リスト */}
                {connectedOrganizations.length > 0 && (
                  <div>
                    <h4 className="text-gray-900 font-medium mb-3">接続済みの団体</h4>
                    <div className="space-y-2">
                      {connectedOrganizations.map((org) => (
                        <div key={org.id} className="flex items-center justify-between p-3 bg-gray-50 rounded-lg">
                          <div className="flex items-center gap-3">
                            <Building2 className="w-5 h-5 text-purple-500" />
                            <span className="text-gray-900">{org.name}</span>
                          </div>
                          <button
                            onClick={() => disconnectOrganization(org.id)}
                            className="px-3 py-1 text-xs text-red-600 border border-red-300 rounded-lg hover:bg-red-50 transition-colors"
                          >
                            解除
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="text-center py-8">
                <Lock className="w-12 h-12 text-gray-300 mx-auto mb-4" />
                <p className="text-gray-600">団体接続機能は管理者のみ利用できます</p>
              </div>
            )}

            <button
              onClick={() => {
                setShowConnectionModal(false);
                setConnectionCode('');
                setConnectionCodeInput('');
              }}
              className="w-full mt-6 py-2 px-4 border-2 border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
            >
              閉じる
            </button>
          </div>
        </div>
      )}

      {/* 団体選択モーダル */}
      {showOrgSelectModal && (
        <div className="fixed inset-0 flex items-center justify-center p-4 z-50">
          <div
            className="absolute inset-0 bg-black bg-opacity-50"
            onClick={() => {
              setShowOrgSelectModal(false);
              setSelectedConnectedOrg(null);
              setConnectedOrgMembers([]);
            }}
          />
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full relative z-10 max-h-[80vh] overflow-hidden flex flex-col">
            <div className="p-4 sm:p-6 border-b border-gray-200 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-gradient-to-r from-purple-500 to-pink-600 rounded-xl flex items-center justify-center">
                  <Building2 className="w-5 h-5 text-white" />
                </div>
                <div>
                  <h3 className="text-gray-900 font-bold">
                    {selectedConnectedOrg ? selectedConnectedOrg.name : '接続済み団体'}
                  </h3>
                  <p className="text-gray-500 text-sm">
                    {selectedConnectedOrg ? 'メンバーを選択してチャット' : '団体を選択'}
                  </p>
                </div>
              </div>
              <button
                onClick={() => {
                  if (selectedConnectedOrg) {
                    setSelectedConnectedOrg(null);
                    setConnectedOrgMembers([]);
                  } else {
                    setShowOrgSelectModal(false);
                  }
                }}
                className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
              >
                {selectedConnectedOrg ? <ArrowLeft className="w-5 h-5 text-gray-600" /> : <X className="w-5 h-5 text-gray-600" />}
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-6">
              {selectedConnectedOrg ? (
                // メンバー一覧
                loadingConnectedOrgMembers ? (
                  <div className="flex items-center justify-center py-8">
                    <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
                  </div>
                ) : connectedOrgMembers.length === 0 ? (
                  <div className="text-center py-8 text-gray-500">
                    メンバーが見つかりません
                  </div>
                ) : (
                  <div className="space-y-2">
                    {connectedOrgMembers.map((member) => (
                      <button
                        key={member.id}
                        onClick={() => {
                          setShowOrgSelectModal(false);
                          setSelectedConnectedOrg(null);
                          setConnectedOrgMembers([]);
                          setSelectedTarget({
                            type: 'crossOrgMember',
                            data: {
                              id: member.id,
                              name: member.name,
                              busynessLevel: member.busynessLevel || 3,
                              profileImageUrl: member.profileImageUrl,
                              organizationId: member.organizationId,
                              organizationName: member.organizationName,
                              isCrossOrg: true,
                            },
                          });
                          setShowMemberList(false);
                          setActiveTab('members');
                        }}
                        className="w-full flex items-center gap-3 p-3 bg-gray-50 rounded-xl hover:bg-gray-100 transition-colors text-left"
                      >
                        {member.profileImageUrl ? (
                          <img
                            src={member.profileImageUrl}
                            alt={member.name}
                            className="w-10 h-10 rounded-full object-cover flex-shrink-0"
                          />
                        ) : (
                          <div className="w-10 h-10 bg-gradient-to-r from-purple-500 to-pink-600 rounded-full flex items-center justify-center flex-shrink-0">
                            <User className="w-5 h-5 text-white" />
                          </div>
                        )}
                        <div className="flex-1 min-w-0">
                          <p className="text-gray-900 font-medium truncate">{member.name}</p>
                          {member.role && member.role !== 'member' && (
                            <div className="flex items-center gap-1 mt-0.5">
                              <Crown className="w-3 h-3 text-amber-500" />
                              <span className="px-1.5 py-0.5 bg-amber-100 text-amber-700 rounded text-xs font-medium">
                                {member.role === 'admin' ? '管理者' : member.role}
                              </span>
                            </div>
                          )}
                        </div>
                      </button>
                    ))}
                  </div>
                )
              ) : (
                // 団体一覧
                connectedOrganizations.length === 0 ? (
                  <div className="text-center py-8 text-gray-500">
                    <Building2 className="w-12 h-12 text-gray-300 mx-auto mb-4" />
                    <p className="mb-2">接続済みの団体がありません</p>
                    <p className="text-xs">団体接続ボタンから他の団体と接続しましょう</p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {connectedOrganizations.map((org) => (
                      <button
                        key={org.id}
                        onClick={() => {
                          setSelectedConnectedOrg(org);
                          fetchConnectedOrgMembers(org.id);
                        }}
                        className="w-full flex items-center gap-3 p-4 bg-gray-50 rounded-xl hover:bg-gray-100 transition-colors text-left"
                      >
                        <div className="w-12 h-12 bg-gradient-to-r from-purple-500 to-pink-600 rounded-full flex items-center justify-center flex-shrink-0">
                          <Building2 className="w-6 h-6 text-white" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-gray-900 font-medium truncate">{org.name}</p>
                          <p className="text-gray-500 text-sm">クリックしてメンバーを表示</p>
                        </div>
                      </button>
                    ))}
                  </div>
                )
              )}
            </div>
          </div>
        </div>
      )}

      {/* グループにメンバーを追加するモーダル - 最前面に表示するため最後に配置 */}
      {showAddMemberToGroupModal && selectedTarget?.type === 'group' && (
        <div className="fixed inset-0 flex items-center justify-center p-4 animate-modal-fade-in" style={{ zIndex: 9999 }}>
          <div
            className="absolute inset-0 bg-black bg-opacity-50"
            onClick={() => {
              setShowAddMemberToGroupModal(false);
              setSelectedMembersToAdd([]);
            }}
          />
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full max-h-[80vh] flex flex-col relative animate-modal-slide-up" style={{ zIndex: 10000 }}>
            <div className="p-4 sm:p-6 border-b border-gray-200 flex items-center justify-between flex-shrink-0">
              <div>
                <h3 className="text-gray-900 font-bold">メンバーを追加</h3>
                <p className="text-gray-500 text-sm">
                  {selectedMembersToAdd.length > 0
                    ? `${selectedMembersToAdd.length}人選択中`
                    : '追加するメンバーを選択'}
                </p>
              </div>
              <button
                onClick={() => {
                  setShowAddMemberToGroupModal(false);
                  setSelectedMembersToAdd([]);
                }}
                className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
              >
                <X className="w-5 h-5 text-gray-600" />
              </button>
            </div>
            <div className="p-4 sm:p-6 overflow-y-auto flex-1 min-h-0">
              <groupFilter.FilterBar />
              <div className="space-y-2">
                {organizationMembers
                  .filter(m => m.id !== currentUserId && !groupMembers.some(gm => gm.id === m.id))
                  .filter(groupFilter.filterMember)
                  .map((member) => (
                    <button
                      key={member.id}
                      onClick={() => {
                        if (selectedMembersToAdd.includes(member.id)) {
                          setSelectedMembersToAdd(prev => prev.filter(id => id !== member.id));
                        } else {
                          setSelectedMembersToAdd(prev => [...prev, member.id]);
                        }
                      }}
                      className={`w-full flex items-center gap-3 p-3 rounded-xl transition-colors ${
                        selectedMembersToAdd.includes(member.id)
                          ? 'bg-blue-50 border-2 border-blue-500'
                          : 'bg-gray-50 border-2 border-transparent hover:bg-gray-100'
                      }`}
                    >
                      {member.profileImageUrl ? (
                        <img
                          src={member.profileImageUrl}
                          alt={member.name}
                          className="w-10 h-10 rounded-full object-cover flex-shrink-0"
                        />
                      ) : (
                        <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0">
                          <User className="w-5 h-5 text-white" />
                        </div>
                      )}
                      <span className="text-gray-900 flex-1 text-left truncate">{member.name}</span>
                      {selectedMembersToAdd.includes(member.id) && (
                        <Check className="w-5 h-5 text-blue-500 flex-shrink-0" />
                      )}
                    </button>
                  ))}

                {/* 接続済み団体のメンバー */}
                {connectedOrganizations.length > 0 && (
                  <div className="mt-4 pt-4 border-t border-gray-200">
                    <p className="text-xs text-gray-500 mb-2 font-medium flex items-center gap-1">
                      <Building2 className="w-3 h-3" />
                      接続済み団体からメンバーを追加
                    </p>
                    {connectedOrganizations.map((org) => (
                      <div key={org.id} className="mb-3">
                        <button
                          type="button"
                          onClick={async () => {
                            await fetchConnectedOrgMembers(org.id);
                          }}
                          className="text-xs text-purple-600 hover:text-purple-800 flex items-center gap-1 mb-1"
                        >
                          <span className="px-1.5 py-0.5 bg-purple-100 rounded">{org.name}</span>
                          <span className="text-gray-400">のメンバーを表示</span>
                        </button>
                        {connectedOrgMembers
                          .filter(m => m.organizationId === org.id && !groupMembers.some(gm => gm.id === m.id))
                          .map((member) => (
                            <button
                              key={member.id}
                              onClick={() => {
                                if (selectedMembersToAdd.includes(member.id)) {
                                  setSelectedMembersToAdd(prev => prev.filter(id => id !== member.id));
                                } else {
                                  setSelectedMembersToAdd(prev => [...prev, member.id]);
                                }
                              }}
                              className={`w-full flex items-center gap-3 p-3 rounded-xl transition-colors ml-2 ${
                                selectedMembersToAdd.includes(member.id)
                                  ? 'bg-purple-50 border-2 border-purple-500'
                                  : 'bg-gray-50 border-2 border-transparent hover:bg-purple-50'
                              }`}
                            >
                              {member.profileImageUrl ? (
                                <img
                                  src={member.profileImageUrl}
                                  alt={member.name}
                                  className="w-10 h-10 rounded-full object-cover flex-shrink-0"
                                />
                              ) : (
                                <div className="w-10 h-10 bg-gradient-to-r from-purple-500 to-pink-600 rounded-full flex items-center justify-center flex-shrink-0">
                                  <User className="w-5 h-5 text-white" />
                                </div>
                              )}
                              <div className="flex-1 text-left min-w-0">
                                <span className="text-gray-900 truncate block">{member.name}</span>
                                <span className="text-xs text-purple-500 px-1 py-0.5 bg-purple-50 rounded">{org.name}</span>
                              </div>
                              {selectedMembersToAdd.includes(member.id) && (
                                <Check className="w-5 h-5 text-purple-500 flex-shrink-0" />
                              )}
                            </button>
                          ))}
                      </div>
                    ))}
                  </div>
                )}

                {organizationMembers.filter(m => m.id !== currentUserId && !groupMembers.some(gm => gm.id === m.id)).length === 0 && connectedOrganizations.length === 0 && (
                  <div className="text-center py-8 text-gray-500">
                    追加できるメンバーがいません
                  </div>
                )}
              </div>
            </div>
            <div className="p-4 border-t border-gray-200 flex-shrink-0">
              <button
                onClick={() => addMembersToGroup(selectedTarget.data.id, selectedMembersToAdd)}
                disabled={addingMembers || selectedMembersToAdd.length === 0}
                className="w-full py-3 px-4 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-xl hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {addingMembers ? (
                  <>
                    <Loader2 className="w-5 h-5 animate-spin" />
                    追加中...
                  </>
                ) : (
                  <>
                    <UserPlus className="w-5 h-5" />
                    {selectedMembersToAdd.length}人を追加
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
