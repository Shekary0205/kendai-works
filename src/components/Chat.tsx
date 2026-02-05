import React, { useState, useEffect, useRef, useCallback } from 'react';
import { ArrowLeft, Send, Plus, Users, Activity, X, File, Image as ImageIcon, Video, Download, Search, Loader2, UsersRound, Camera, User, Trash2, Check, Link2, Building2, Copy, CheckCircle2, Lock, UserPlus, UserMinus, Crown, Smile, MessageSquare, AtSign, CornerDownRight } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { useIOSPWA } from '../hooks/useIOSPWA';
import { UserProfile } from './UserProfile';

interface ReadInfo {
  id: string;
  name: string;
}

interface Reaction {
  emoji: string;
  users: { id: string; name: string }[];
}

interface Message {
  id: string;
  senderId: string;
  senderName: string;
  receiverId?: string;
  content: string;
  type: 'text' | 'file' | 'image' | 'video' | 'deleted';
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
  // メンション
  mentions?: string[];
  // スレッド返信
  replyToId?: string;
  replyToContent?: string;
  replyToSenderName?: string;
  replyCount?: number;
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
}

interface ChatProps {
  organizationName: string;
  organizationId: string;
  currentUserId: string;
  currentUserName: string;
  onBack: () => void;
}

type ChatTarget = { type: 'member'; data: Member } | { type: 'group'; data: Group } | { type: 'crossOrgMember'; data: Member } | null;

export function Chat({ organizationName, organizationId, currentUserId, currentUserName, onBack }: ChatProps) {
  const [members, setMembers] = useState<Member[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [organizationMembers, setOrganizationMembers] = useState<OrganizationMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedTarget, setSelectedTargetState] = useState<ChatTarget>(null);

  // チャット相手選択時にブラウザ履歴を更新
  const setSelectedTarget = (target: ChatTarget) => {
    setSelectedTargetState(target);
    if (target) {
      // チャット画面に遷移時に履歴を追加
      const url = new URL(window.location.href);
      url.searchParams.set('chatTarget', target.type === 'group' ? `group:${target.data.id}` : `member:${target.data.id}`);
      window.history.pushState({ chatTarget: target }, '', url.toString());
    }
  };

  // チャット相手選択を解除（履歴に追加しない内部用）
  const clearSelectedTarget = () => {
    setSelectedTargetState(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('chatTarget');
    window.history.replaceState({}, '', url.toString());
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
  const [activeTab, setActiveTab] = useState<'members' | 'groups' | 'crossOrg'>('members');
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
  const [showUserProfile, setShowUserProfile] = useState(false);
  const [selectedUserForProfile, setSelectedUserForProfile] = useState<{ id: string; name: string } | null>(null);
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
  const [crossOrgConversations, setCrossOrgConversations] = useState<Member[]>([]);
  // 管理者かどうか
  const [isAdmin, setIsAdmin] = useState(false);
  // URL復元が完了したかどうか
  const [initialRestoreDone, setInitialRestoreDone] = useState(false);
  // リアクション機能
  const [showReactionPicker, setShowReactionPicker] = useState<string | null>(null);
  const REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🎉'];
  // メンション機能
  const [showMentionList, setShowMentionList] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionCursorPosition, setMentionCursorPosition] = useState(0);
  // スレッド返信機能
  const [replyingTo, setReplyingTo] = useState<Message | null>(null);
  const [showThreadModal, setShowThreadModal] = useState(false);
  const [threadParentMessage, setThreadParentMessage] = useState<Message | null>(null);
  const [threadReplies, setThreadReplies] = useState<Message[]>([]);
  const [loadingThreadReplies, setLoadingThreadReplies] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const pollingRef = useRef<NodeJS.Timeout | null>(null);
  const supabase = createClient();
  const { isIOSPWA, viewportHeight, isMobile } = useIOSPWA();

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

  // ブラウザの戻る・進むボタンに対応
  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      if (event.state?.chatTarget) {
        // チャット相手が保存されている場合は復元
        setSelectedTargetState(event.state.chatTarget);
        setShowMemberList(false);
      } else {
        // チャット相手がない場合はURLから復元を試みる
        const restored = restoreChatTargetFromUrl();
        if (!restored) {
          setSelectedTargetState(null);
          setShowMemberList(true);
        }
      }
    };

    window.addEventListener('popstate', handlePopState);

    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [restoreChatTargetFromUrl]);

  // 会話一覧を取得
  const fetchConversations = useCallback(async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/conversations`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setMembers(result.conversations);
      }
    } catch (error) {
      console.error('Failed to fetch conversations:', error);
    }
  }, [organizationId]);

  // グループ一覧を取得
  const fetchGroups = useCallback(async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setGroups(result.groups);
      }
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

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/cross-org-chats/${organizationId}/conversations`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setCrossOrgConversations(result.conversations);
      }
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

  // 団体間チャットのメッセージを取得
  const fetchCrossOrgMessages = useCallback(async (partnerId: string) => {
    try {
      setMessagesLoading(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/cross-org-chats/${organizationId}/${partnerId}/messages`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setMessages(result.messages);
      }
    } catch (error) {
      console.error('Failed to fetch cross-org messages:', error);
    } finally {
      setMessagesLoading(false);
    }
  }, [organizationId]);

  // メッセージを取得（個人チャット）
  const fetchMessages = useCallback(async (partnerId: string) => {
    try {
      setMessagesLoading(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/${partnerId}/messages`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setMessages(result.messages);
      }
    } catch (error) {
      console.error('Failed to fetch messages:', error);
    } finally {
      setMessagesLoading(false);
    }
  }, [organizationId]);

  // グループメッセージを取得
  const fetchGroupMessages = useCallback(async (groupId: string) => {
    try {
      setMessagesLoading(true);
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${groupId}/messages`,
        {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
          },
        }
      );

      const result = await response.json();
      if (response.ok && result.success) {
        setMessages(result.messages);
      }
    } catch (error) {
      console.error('Failed to fetch group messages:', error);
    } finally {
      setMessagesLoading(false);
    }
  }, [organizationId]);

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
      restoreChatTargetFromUrl();
      setInitialRestoreDone(true);
    }
  }, [loading, members, groups, crossOrgConversations, initialRestoreDone, restoreChatTargetFromUrl]);

  // ターゲット選択時にメッセージを取得
  useEffect(() => {
    if (selectedTarget) {
      if (selectedTarget.type === 'member') {
        fetchMessages(selectedTarget.data.id);
        pollingRef.current = setInterval(() => {
          fetchMessages(selectedTarget.data.id);
        }, 3000);
      } else if (selectedTarget.type === 'group') {
        fetchGroupMessages(selectedTarget.data.id);
        pollingRef.current = setInterval(() => {
          fetchGroupMessages(selectedTarget.data.id);
        }, 3000);
      } else if (selectedTarget.type === 'crossOrgMember') {
        fetchCrossOrgMessages(selectedTarget.data.id);
        pollingRef.current = setInterval(() => {
          fetchCrossOrgMessages(selectedTarget.data.id);
        }, 3000);
      }
    }

    return () => {
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
      }
    };
  }, [selectedTarget, fetchMessages, fetchGroupMessages, fetchCrossOrgMessages]);

  // メッセージが更新されたらスクロール
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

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

  // リアクション追加・削除
  const handleReaction = async (messageId: string, emoji: string) => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session || !selectedTarget) return;

      let url: string;
      if (selectedTarget.type === 'group') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${selectedTarget.data.id}/messages/${messageId}/reactions`;
      } else if (selectedTarget.type === 'crossOrgMember') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/cross-org-chats/${organizationId}/${selectedTarget.data.id}/messages/${messageId}/reactions`;
      } else {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/${selectedTarget.data.id}/messages/${messageId}/reactions`;
      }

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
        // ローカルでリアクションを更新
        setMessages(prev => prev.map(msg => {
          if (msg.id === messageId) {
            return { ...msg, reactions: result.reactions };
          }
          return msg;
        }));
      }
    } catch (error) {
      console.error('Failed to add reaction:', error);
    }
    setShowReactionPicker(null);
  };

  // メンション候補のフィルタリング
  const filteredMentionMembers = groupMembers.filter(m =>
    m.name.toLowerCase().includes(mentionQuery.toLowerCase()) && m.id !== currentUserId
  );

  // メンション挿入
  const insertMention = (member: OrganizationMember) => {
    const input = messageInput;
    const beforeMention = input.slice(0, mentionCursorPosition - mentionQuery.length - 1);
    const afterMention = input.slice(mentionCursorPosition);
    setMessageInput(`${beforeMention}@${member.name} ${afterMention}`);
    setShowMentionList(false);
    setMentionQuery('');
    inputRef.current?.focus();
  };

  // 入力変更時のメンション検出
  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    const cursorPos = e.target.selectionStart || 0;
    setMessageInput(value);

    // @の後の文字を検出
    const textBeforeCursor = value.slice(0, cursorPos);
    const mentionMatch = textBeforeCursor.match(/@(\w*)$/);

    if (mentionMatch && selectedTarget?.type === 'group') {
      setMentionQuery(mentionMatch[1]);
      setMentionCursorPosition(cursorPos);
      setShowMentionList(true);
    } else {
      setShowMentionList(false);
      setMentionQuery('');
    }
  };

  // スレッドの返信を取得
  const fetchThreadReplies = async (parentMessageId: string) => {
    if (!selectedTarget) return;

    setLoadingThreadReplies(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      let url: string;
      if (selectedTarget.type === 'group') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${selectedTarget.data.id}/messages/${parentMessageId}/replies`;
      } else if (selectedTarget.type === 'crossOrgMember') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/cross-org-chats/${organizationId}/${selectedTarget.data.id}/messages/${parentMessageId}/replies`;
      } else {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/${selectedTarget.data.id}/messages/${parentMessageId}/replies`;
      }

      const response = await fetch(url, {
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
        },
      });

      const result = await response.json();
      if (response.ok && result.success) {
        setThreadReplies(result.replies);
      }
    } catch (error) {
      console.error('Failed to fetch thread replies:', error);
    } finally {
      setLoadingThreadReplies(false);
    }
  };

  // スレッドを開く
  const openThread = (message: Message) => {
    setThreadParentMessage(message);
    setShowThreadModal(true);
    fetchThreadReplies(message.id);
  };

  // メッセージ送信
  const handleSendMessage = async () => {
    if (!messageInput.trim() || !selectedTarget || sending) return;

    // メンションを抽出
    const mentionMatches = messageInput.match(/@(\S+)/g);
    const mentions = mentionMatches ? mentionMatches.map(m => m.slice(1)) : [];

    const tempMessage: Message = {
      id: `temp-${Date.now()}`,
      senderId: currentUserId,
      senderName: currentUserName,
      content: messageInput,
      type: 'text',
      timestamp: new Date().toISOString(),
      mentions: mentions.length > 0 ? mentions : undefined,
      replyToId: replyingTo?.id,
      replyToContent: replyingTo?.content,
      replyToSenderName: replyingTo?.senderName,
    };

    setMessages(prev => [...prev, tempMessage]);
    const inputContent = messageInput;
    setMessageInput('');
    setReplyingTo(null);
    setSending(true);

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

      let url: string;
      if (selectedTarget.type === 'group') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/groups/${selectedTarget.data.id}/messages`;
      } else if (selectedTarget.type === 'crossOrgMember') {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/cross-org-chats/${organizationId}/${selectedTarget.data.id}/messages`;
      } else {
        url = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/chats/${organizationId}/${selectedTarget.data.id}/messages`;
      }

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'text',
          content: inputContent,
          mentions: mentions.length > 0 ? mentions : undefined,
          replyToId: replyingTo?.id,
        }),
      });

      const result = await response.json();
      if (response.ok && result.success) {
        setMessages(prev => prev.map(msg =>
          msg.id === tempMessage.id ? result.message : msg
        ));
        // スレッドモーダルが開いていたら返信リストを更新
        if (showThreadModal && threadParentMessage && replyingTo?.id === threadParentMessage.id) {
          setThreadReplies(prev => [...prev, result.message]);
        }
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
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;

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

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: formData,
      });

      const result = await response.json();
      if (response.ok && result.success) {
        setMessages(prev => [...prev, result.message]);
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
        setMessages(prev => prev.map(msg =>
          selectedMessagesForDelete.has(msg.id)
            ? { ...msg, type: 'deleted' as const, content: '送信を取り消しました' }
            : msg
        ));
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

  const filteredMembers = members.filter(member =>
    member.name.toLowerCase().includes(searchQuery.toLowerCase())
  );

  const filteredGroups = groups.filter(group =>
    group.name.toLowerCase().includes(searchQuery.toLowerCase())
  );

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

  // メンバー/グループリストのレンダリング
  const renderList = () => (
    <>
      {/* タブ */}
      <div className="flex border-b border-gray-200">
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
        {connectedOrganizations.length > 0 && (
          <button
            onClick={() => setActiveTab('crossOrg')}
            className={`flex-1 py-3 text-sm font-medium transition-colors relative ${
              activeTab === 'crossOrg'
                ? 'text-blue-600 border-b-2 border-blue-600'
                : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            他団体
            {crossOrgConversations.reduce((sum, c) => sum + (c.unreadCount || 0), 0) > 0 && (
              <span className="ml-1 px-1.5 py-0.5 bg-red-500 text-white rounded-full text-xs">
                {crossOrgConversations.reduce((sum, c) => sum + (c.unreadCount || 0), 0)}
              </span>
            )}
          </button>
        )}
      </div>

      {/* 検索とグループ作成ボタン */}
      <div className="p-4 border-b border-gray-200">
        <div className={`relative ${activeTab === 'groups' ? 'mb-3' : ''}`}>
          <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4 text-gray-400" />
          <input
            type="text"
            placeholder={activeTab === 'members' ? 'メンバーを検索' : activeTab === 'groups' ? 'グループを検索' : '他団体メンバーを検索'}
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
        {activeTab === 'members' ? (
          filteredMembers.length === 0 ? (
            <div className="p-4 text-center text-gray-500">
              メンバーが見つかりません
            </div>
          ) : (
            filteredMembers.map((member) => (
              <button
                key={member.id}
                onClick={() => {
                  setSelectedTarget({ type: 'member', data: member });
                  setShowMemberList(false);
                }}
                className={`w-full p-4 flex items-center gap-3 hover:bg-gray-50 transition-colors border-b border-gray-100 ${
                  selectedTarget?.type === 'member' && selectedTarget.data.id === member.id ? 'bg-blue-50' : ''
                }`}
              >
                {member.profileImageUrl ? (
                  <img
                    src={member.profileImageUrl}
                    alt={member.name}
                    className="w-12 h-12 rounded-full object-cover flex-shrink-0"
                  />
                ) : (
                  <div className="w-12 h-12 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0">
                    <User className="w-6 h-6 text-white" />
                  </div>
                )}
                <div className="flex-1 text-left min-w-0">
                  <div className="flex items-center justify-between mb-1">
                    <p className="text-gray-900 truncate">{member.name}</p>
                    {(member.unreadCount ?? 0) > 0 && (
                      <span className="ml-2 px-2 py-0.5 bg-red-500 text-white rounded-full text-xs">
                        {member.unreadCount}
                      </span>
                    )}
                  </div>
                  <p className="text-gray-500 text-sm truncate">
                    {member.lastMessageType === 'image' ? '画像' :
                     member.lastMessageType === 'video' ? '動画' :
                     member.lastMessageType === 'file' ? 'ファイル' :
                     member.lastMessage || 'メッセージなし'}
                  </p>
                  {member.lastMessageTime && (
                    <p className="text-gray-400 text-xs mt-1">{formatTime(member.lastMessageTime)}</p>
                  )}
                </div>
              </button>
            ))
          )
        ) : activeTab === 'groups' ? (
          filteredGroups.length === 0 ? (
            <div className="p-4 text-center text-gray-500">
              グループが見つかりません
            </div>
          ) : (
            filteredGroups.map((group) => (
              <button
                key={group.id}
                onClick={() => {
                  setSelectedTarget({ type: 'group', data: group });
                  setShowMemberList(false);
                }}
                className={`w-full p-4 flex items-center gap-3 hover:bg-gray-50 transition-colors border-b border-gray-100 ${
                  selectedTarget?.type === 'group' && selectedTarget.data.id === group.id ? 'bg-blue-50' : ''
                }`}
              >
                {group.iconUrl ? (
                  <img
                    src={group.iconUrl}
                    alt={group.name}
                    className="w-12 h-12 rounded-full object-cover flex-shrink-0"
                  />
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
            ))
          )
        ) : (
          // 他団体タブ
          crossOrgConversations.filter(c => c.name.toLowerCase().includes(searchQuery.toLowerCase())).length === 0 ? (
            <div className="p-4 text-center text-gray-500">
              {crossOrgConversations.length === 0 ? (
                <>
                  <p className="mb-2">他団体との会話がありません</p>
                  <p className="text-xs">右上の団体選択ボタンから他団体のメンバーを選択してチャットを始めましょう</p>
                </>
              ) : (
                '該当するメンバーが見つかりません'
              )}
            </div>
          ) : (
            crossOrgConversations
              .filter(c => c.name.toLowerCase().includes(searchQuery.toLowerCase()))
              .map((member) => (
                <button
                  key={member.id}
                  onClick={() => {
                    setSelectedTarget({ type: 'crossOrgMember', data: member });
                    setShowMemberList(false);
                  }}
                  className={`w-full p-4 flex items-center gap-3 hover:bg-gray-50 transition-colors border-b border-gray-100 ${
                    selectedTarget?.type === 'crossOrgMember' && selectedTarget.data.id === member.id ? 'bg-blue-50' : ''
                  }`}
                >
                  {member.profileImageUrl ? (
                    <img
                      src={member.profileImageUrl}
                      alt={member.name}
                      className="w-12 h-12 rounded-full object-cover flex-shrink-0"
                    />
                  ) : (
                    <div className="w-12 h-12 bg-gradient-to-r from-purple-500 to-pink-600 rounded-full flex items-center justify-center flex-shrink-0">
                      <User className="w-6 h-6 text-white" />
                    </div>
                  )}
                  <div className="flex-1 text-left min-w-0">
                    <div className="flex items-center justify-between mb-1">
                      <div className="flex items-center gap-2 min-w-0">
                        <p className="text-gray-900 truncate">{member.name}</p>
                        <span className="px-1.5 py-0.5 bg-purple-100 text-purple-700 rounded text-xs flex-shrink-0">
                          {member.organizationName}
                        </span>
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
                       member.lastMessage || 'メッセージなし'}
                    </p>
                    {member.lastMessageTime && (
                      <p className="text-gray-400 text-xs mt-1">{formatTime(member.lastMessageTime)}</p>
                    )}
                  </div>
                </button>
              ))
          )
        )}
      </div>
    </>
  );

  return (
    <div className="fixed inset-0 bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50">
      {/* ヘッダー */}
      <div className="bg-white shadow-md">
        <div className="max-w-7xl mx-auto px-4 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <button
              onClick={onBack}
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
                <span className="absolute -top-1 -right-1 w-4 h-4 bg-blue-500 text-white text-xs rounded-full flex items-center justify-center">
                  {connectedOrganizations.length}
                </span>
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
        className="flex bg-white"
        style={{ height: (isIOSPWA || isMobile) ? `${viewportHeight - 73}px` : 'calc(100dvh - 73px)' }}
      >
        {/* メンバー/グループリスト（デスクトップ） */}
        <div className="hidden lg:flex w-80 border-r border-gray-200 flex-col flex-shrink-0">
          {renderList()}
        </div>

        {/* チャットエリア */}
        <div className="flex-1 flex flex-col min-w-0">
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

                        {/* 削除されたメッセージ */}
                        {message.type === 'deleted' && (
                          <div className="px-3 sm:px-4 py-2 rounded-2xl text-sm sm:text-base bg-gray-200 text-gray-500 italic">
                            <p>送信を取り消しました</p>
                          </div>
                        )}

                        {message.type === 'text' && (
                          <div className="relative group">
                            {/* 返信先の表示 */}
                            {message.replyToId && message.replyToContent && (
                              <div
                                onClick={() => {
                                  const parentMsg = messages.find(m => m.id === message.replyToId);
                                  if (parentMsg) openThread(parentMsg);
                                }}
                                className={`text-xs px-2 py-1 mb-1 rounded-lg cursor-pointer ${
                                  message.senderId === currentUserId
                                    ? 'bg-blue-400/30 text-blue-100'
                                    : 'bg-gray-100 text-gray-500'
                                }`}
                              >
                                <div className="flex items-center gap-1">
                                  <CornerDownRight className="w-3 h-3" />
                                  <span className="font-medium">{message.replyToSenderName}</span>
                                </div>
                                <p className="truncate">{message.replyToContent}</p>
                              </div>
                            )}
                            <div
                              className={`px-3 sm:px-4 py-2 rounded-2xl text-sm sm:text-base ${
                                message.senderId === currentUserId
                                  ? 'bg-gradient-to-r from-blue-500 to-indigo-600 text-white'
                                  : 'bg-white text-gray-900'
                              }`}
                            >
                              {/* メンションのハイライト表示 */}
                              <p className="break-words">
                                {message.content.split(/(@\S+)/g).map((part, i) =>
                                  part.startsWith('@') ? (
                                    <span key={i} className={`font-semibold ${message.senderId === currentUserId ? 'text-yellow-200' : 'text-blue-600'}`}>
                                      {part}
                                    </span>
                                  ) : (
                                    part
                                  )
                                )}
                              </p>
                            </div>
                            {/* アクションボタン（ホバー時に表示） */}
                            {message.type !== 'deleted' && !isDeleteMode && (
                              <div className={`absolute top-0 ${message.senderId === currentUserId ? 'left-0 -translate-x-full pr-1' : 'right-0 translate-x-full pl-1'} opacity-0 group-hover:opacity-100 transition-opacity flex items-center gap-0.5`}>
                                <button
                                  onClick={() => setShowReactionPicker(showReactionPicker === message.id ? null : message.id)}
                                  className="p-1 hover:bg-gray-100 rounded-full"
                                  title="リアクション"
                                >
                                  <Smile className="w-4 h-4 text-gray-500" />
                                </button>
                                <button
                                  onClick={() => setReplyingTo(message)}
                                  className="p-1 hover:bg-gray-100 rounded-full"
                                  title="返信"
                                >
                                  <CornerDownRight className="w-4 h-4 text-gray-500" />
                                </button>
                                {message.replyCount && message.replyCount > 0 && (
                                  <button
                                    onClick={() => openThread(message)}
                                    className="p-1 hover:bg-gray-100 rounded-full"
                                    title="スレッドを表示"
                                  >
                                    <MessageSquare className="w-4 h-4 text-gray-500" />
                                  </button>
                                )}
                              </div>
                            )}
                            {/* リアクションピッカー */}
                            {showReactionPicker === message.id && (
                              <div className={`absolute ${message.senderId === currentUserId ? 'right-0' : 'left-0'} top-full mt-1 z-10 bg-white rounded-full shadow-lg border border-gray-200 px-2 py-1 flex gap-1`}>
                                {REACTION_EMOJIS.map((emoji) => (
                                  <button
                                    key={emoji}
                                    onClick={() => handleReaction(message.id, emoji)}
                                    className="hover:bg-gray-100 rounded-full p-1 text-lg transition-transform hover:scale-125"
                                  >
                                    {emoji}
                                  </button>
                                ))}
                              </div>
                            )}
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

                        {/* リアクション表示 */}
                        {message.reactions && message.reactions.length > 0 && (
                          <div className={`flex flex-wrap gap-1 mt-1 ${message.senderId === currentUserId ? 'justify-end' : 'justify-start'}`}>
                            {message.reactions.map((reaction, idx) => (
                              <button
                                key={idx}
                                onClick={() => handleReaction(message.id, reaction.emoji)}
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs border transition-colors ${
                                  reaction.users.some(u => u.id === currentUserId)
                                    ? 'bg-blue-100 border-blue-300 text-blue-700'
                                    : 'bg-white border-gray-200 hover:bg-gray-50'
                                }`}
                                title={reaction.users.map(u => u.name).join(', ')}
                              >
                                <span>{reaction.emoji}</span>
                                <span>{reaction.users.length}</span>
                              </button>
                            ))}
                          </div>
                        )}

                        {/* スレッド返信数の表示 */}
                        {message.replyCount && message.replyCount > 0 && (
                          <button
                            onClick={() => openThread(message)}
                            className={`flex items-center gap-1 mt-1 px-2 py-0.5 text-xs text-blue-600 hover:text-blue-700 hover:underline ${message.senderId === currentUserId ? 'ml-auto' : ''}`}
                          >
                            <MessageSquare className="w-3 h-3" />
                            <span>{message.replyCount}件の返信</span>
                          </button>
                        )}

                        {/* 時刻と既読表示 */}
                        {message.type !== 'deleted' && (
                          <div className={`flex items-center gap-1.5 mt-1 px-2 ${message.senderId === currentUserId ? 'justify-end' : 'justify-start'}`}>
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
                <div className="flex items-end gap-2">
                  {/* 添付メニュー */}
                  <div className="relative">
                    <button
                      onClick={() => setShowAttachMenu(!showAttachMenu)}
                      disabled={uploading}
                      className={`p-2 rounded-lg transition-colors ${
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
                    {/* 返信先の表示 */}
                    {replyingTo && (
                      <div className="absolute bottom-full left-0 right-0 mb-1 bg-gray-100 rounded-lg px-3 py-2 flex items-center justify-between">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1 text-xs text-blue-600">
                            <CornerDownRight className="w-3 h-3" />
                            <span>{replyingTo.senderName}に返信</span>
                          </div>
                          <p className="text-xs text-gray-600 truncate">{replyingTo.content}</p>
                        </div>
                        <button
                          onClick={() => setReplyingTo(null)}
                          className="p-1 hover:bg-gray-200 rounded"
                        >
                          <X className="w-4 h-4 text-gray-500" />
                        </button>
                      </div>
                    )}
                    {/* メンション候補リスト */}
                    {showMentionList && filteredMentionMembers.length > 0 && selectedTarget?.type === 'group' && (
                      <div className="absolute bottom-full left-0 right-0 mb-1 bg-white rounded-lg shadow-lg border border-gray-200 max-h-40 overflow-y-auto">
                        {filteredMentionMembers.slice(0, 5).map((member) => (
                          <button
                            key={member.id}
                            onClick={() => insertMention(member)}
                            className="w-full flex items-center gap-2 px-3 py-2 hover:bg-gray-50 text-left"
                          >
                            <div className="w-6 h-6 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center">
                              <span className="text-white text-xs">{member.name[0]}</span>
                            </div>
                            <span className="text-sm text-gray-700">{member.name}</span>
                          </button>
                        ))}
                      </div>
                    )}
                    <input
                      ref={inputRef as React.RefObject<HTMLInputElement>}
                      type="text"
                      value={messageInput}
                      onChange={(e) => {
                        setMessageInput(e.target.value);
                        // メンション検出
                        const cursorPos = e.target.selectionStart || 0;
                        const textBeforeCursor = e.target.value.slice(0, cursorPos);
                        const mentionMatch = textBeforeCursor.match(/@(\S*)$/);
                        if (mentionMatch && selectedTarget?.type === 'group') {
                          setMentionQuery(mentionMatch[1]);
                          setMentionCursorPosition(cursorPos);
                          setShowMentionList(true);
                        } else {
                          setShowMentionList(false);
                          setMentionQuery('');
                        }
                      }}
                      onKeyPress={(e) => e.key === 'Enter' && !showMentionList && handleSendMessage()}
                      placeholder={selectedTarget?.type === 'group' ? "メッセージを入力... (@でメンション)" : "メッセージを入力..."}
                      disabled={sending || uploading}
                      className="w-full px-3 sm:px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-base disabled:opacity-50"
                    />
                  </div>
                  <button
                    onClick={handleSendMessage}
                    disabled={!messageInput.trim() || sending || uploading}
                    className="p-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all flex-shrink-0 disabled:opacity-50"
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
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-gray-500 p-4 lg:hidden">
              <Users className="w-16 h-16 text-gray-300 mb-4" />
              <p className="text-gray-700 mb-2">チャット相手を選択してください</p>
              <p className="text-gray-500 text-sm text-center mb-6">
                メンバーまたはグループを選択してください
              </p>
              <button
                onClick={() => setShowMemberList(true)}
                className="px-4 py-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all"
              >
                選択する
              </button>
            </div>
          )}

          {/* デスクトップでターゲット未選択時 */}
          {!selectedTarget && (
            <div className="hidden lg:flex flex-1 flex-col items-center justify-center text-gray-500 p-4">
              <Users className="w-16 h-16 text-gray-300 mb-4" />
              <p className="text-gray-700 mb-2">チャット相手を選択してください</p>
              <p className="text-gray-500 text-sm text-center">
                左のリストからメンバーまたはグループを選択してください
              </p>
            </div>
          )}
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

      {/* モバイル用メンバー/グループリスト */}
      {showMemberList && (
        <div className="fixed inset-0 bg-white z-50 lg:hidden flex flex-col">
          <div className="p-4 border-b border-gray-200 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <button
                onClick={() => setShowMemberList(false)}
                className="p-2 hover:bg-gray-100 rounded-lg"
              >
                <ArrowLeft className="w-5 h-5 text-gray-600" />
              </button>
              <h3 className="text-gray-900">チャット</h3>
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
                  <span className="absolute -top-1 -right-1 w-4 h-4 bg-blue-500 text-white text-xs rounded-full flex items-center justify-center">
                    {connectedOrganizations.length}
                  </span>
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
      )}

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
                <div className="border border-gray-300 rounded-lg p-3 max-h-48 overflow-y-auto">
                  {/* 自分の団体のメンバー */}
                  <p className="text-xs text-gray-500 mb-2 font-medium">{organizationName}</p>
                  {organizationMembers
                    .filter(m => m.id !== currentUserId)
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
          />
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full max-h-[80vh] overflow-hidden relative z-10">
            <div className="p-4 sm:p-6 border-b border-gray-200 flex items-center justify-between">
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
            <div className="p-4 sm:p-6 overflow-y-auto max-h-[calc(80vh-100px)]">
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
                            setShowGroupMembersModal(false);
                            setSelectedUserForProfile({ id: member.id, name: member.name });
                            setShowUserProfile(true);
                          }
                        }}
                        disabled={member.id === currentUserId}
                        className={`flex items-center gap-3 flex-1 min-w-0 text-left ${
                          member.id !== currentUserId ? 'hover:opacity-80 cursor-pointer' : 'cursor-default'
                        }`}
                      >
                        <div className="w-10 h-10 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0">
                          <User className="w-5 h-5 text-white" />
                        </div>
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
                        </div>
                      </button>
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

      {/* スレッドモーダル */}
      {showThreadModal && threadParentMessage && (
        <div className="fixed inset-0 flex items-center justify-center p-4 z-50">
          <div
            className="absolute inset-0 bg-black bg-opacity-50"
            onClick={() => {
              setShowThreadModal(false);
              setThreadParentMessage(null);
              setThreadReplies([]);
            }}
          />
          <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full relative z-10 max-h-[90vh] flex flex-col">
            {/* ヘッダー */}
            <div className="flex items-center gap-3 p-4 border-b">
              <MessageSquare className="w-5 h-5 text-blue-600" />
              <h3 className="text-lg font-semibold text-gray-900">スレッド</h3>
              <button
                onClick={() => {
                  setShowThreadModal(false);
                  setThreadParentMessage(null);
                  setThreadReplies([]);
                }}
                className="ml-auto p-2 hover:bg-gray-100 rounded-lg"
              >
                <X className="w-5 h-5 text-gray-500" />
              </button>
            </div>

            {/* 親メッセージ */}
            <div className="p-4 bg-gray-50 border-b">
              <div className="flex items-start gap-3">
                <div className="w-8 h-8 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0">
                  <span className="text-white text-sm">{threadParentMessage.senderName[0]}</span>
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-gray-900">{threadParentMessage.senderName}</span>
                    <span className="text-xs text-gray-500">{formatMessageTime(threadParentMessage.timestamp)}</span>
                  </div>
                  <p className="text-gray-700 mt-1 break-words">{threadParentMessage.content}</p>
                </div>
              </div>
            </div>

            {/* 返信一覧 */}
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {loadingThreadReplies ? (
                <div className="flex items-center justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
                </div>
              ) : threadReplies.length === 0 ? (
                <div className="text-center py-8 text-gray-500">
                  まだ返信はありません
                </div>
              ) : (
                threadReplies.map((reply) => (
                  <div key={reply.id} className="flex items-start gap-3">
                    <div className="w-7 h-7 bg-gradient-to-r from-blue-500 to-indigo-600 rounded-full flex items-center justify-center flex-shrink-0">
                      <span className="text-white text-xs">{reply.senderName[0]}</span>
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-gray-900 text-sm">{reply.senderName}</span>
                        <span className="text-xs text-gray-500">{formatMessageTime(reply.timestamp)}</span>
                      </div>
                      <p className="text-gray-700 text-sm mt-0.5 break-words">
                        {reply.content.split(/(@\S+)/g).map((part, i) =>
                          part.startsWith('@') ? (
                            <span key={i} className="font-semibold text-blue-600">{part}</span>
                          ) : (
                            part
                          )
                        )}
                      </p>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* 返信入力 */}
            <div className="p-4 border-t">
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={messageInput}
                  onChange={(e) => setMessageInput(e.target.value)}
                  onKeyPress={(e) => {
                    if (e.key === 'Enter' && messageInput.trim()) {
                      setReplyingTo(threadParentMessage);
                      handleSendMessage();
                    }
                  }}
                  placeholder="返信を入力..."
                  className="flex-1 px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-sm"
                />
                <button
                  onClick={() => {
                    if (messageInput.trim()) {
                      setReplyingTo(threadParentMessage);
                      handleSendMessage();
                    }
                  }}
                  disabled={!messageInput.trim() || sending}
                  className="p-2 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg disabled:opacity-50"
                >
                  <Send className="w-4 h-4" />
                </button>
              </div>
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
                          setActiveTab('crossOrg');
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
        <div className="fixed inset-0 flex items-center justify-center p-4" style={{ zIndex: 9999 }}>
          <div
            className="absolute inset-0 bg-black bg-opacity-50"
            onClick={() => {
              setShowAddMemberToGroupModal(false);
              setSelectedMembersToAdd([]);
            }}
          />
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full max-h-[80vh] flex flex-col relative" style={{ zIndex: 10000 }}>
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
              <div className="space-y-2">
                {organizationMembers
                  .filter(m => m.id !== currentUserId && !groupMembers.some(gm => gm.id === m.id))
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
                {organizationMembers.filter(m => m.id !== currentUserId && !groupMembers.some(gm => gm.id === m.id)).length === 0 && (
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
