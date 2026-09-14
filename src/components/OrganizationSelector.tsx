import React, { useState } from 'react';
import { Users, ChevronRight, LogOut, Shield, Plus, Loader2, X, Ticket } from 'lucide-react';
import { ConfirmDialog } from './ConfirmDialog';
import { useIOSPWA } from '../hooks/useIOSPWA';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';

interface Organization {
  id: string;
  name: string;
  role?: 'admin' | 'member';
}

interface OrganizationSelectorProps {
  userOrganizations: Organization[];
  onSelectOrganization: (organization: Organization) => void | Promise<void>;
  onOrganizationCreated: (organization: Organization) => void;
  onLogout: () => void;
  userName: string;
}

export function OrganizationSelector({
  userOrganizations,
  onSelectOrganization,
  onOrganizationCreated,
  onLogout,
  userName
}: OrganizationSelectorProps) {
  const [selectedOrg, setSelectedOrg] = useState<string | null>(null);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newOrgName, setNewOrgName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [showJoinModal, setShowJoinModal] = useState(false);
  const [joinClosing, setJoinClosing] = useState(false);
  const [inviteCode, setInviteCode] = useState('');
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState('');

  // 閉じるアニメーション後にアンマウントする
  const closeJoinModal = () => {
    if (joining || joinClosing) return;
    setJoinClosing(true);
    setTimeout(() => {
      setShowJoinModal(false);
      setJoinClosing(false);
    }, 230);
  };
  const [transitioning, setTransitioning] = useState(false);
  const [transitioningOrgName, setTransitioningOrgName] = useState('');
  const { isIOSPWA, viewportHeight } = useIOSPWA();
  const supabase = createClient();
  useBackButtonClose(showCreateModal, () => { if (!creating) setShowCreateModal(false); });
  useBackButtonClose(showJoinModal, () => setShowJoinModal(false));
  useBackButtonClose(showLogoutConfirm, () => setShowLogoutConfirm(false));

  const handleSelectOrganization = async (org: Organization) => {
    setSelectedOrg(org.id);
    setTransitioningOrgName(org.name);
    setTransitioning(true);
    // 親側（App.tsx）でデータをプリフェッチするため、awaitで待つ
    await onSelectOrganization(org);
    // 万が一ダッシュボード遷移後もこのコンポーネントが残っているケースに備えて
    setTransitioning(false);
  };

  const handleLogoutClick = () => {
    setShowLogoutConfirm(true);
  };

  const handleConfirmLogout = () => {
    setShowLogoutConfirm(false);
    onLogout();
  };

  const handleCancelLogout = () => {
    setShowLogoutConfirm(false);
  };

  const handleCreateOrganization = async () => {
    if (!newOrgName.trim()) {
      setCreateError('団体名を入力してください');
      return;
    }

    if (newOrgName.trim().length > 50) {
      setCreateError('団体名は50文字以内で入力してください');
      return;
    }

    setCreating(true);
    setCreateError('');

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        setCreateError('認証エラーが発生しました');
        setCreating(false);
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/create`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name: newOrgName.trim() }),
        }
      );

      const result = await response.json();

      if (response.ok && result.success) {
        setShowCreateModal(false);
        setNewOrgName('');
        onOrganizationCreated(result.organization);
      } else {
        setCreateError(result.error || '団体の作成に失敗しました');
      }
    } catch (error) {
      console.error('Create organization error:', error);
      setCreateError('団体の作成に失敗しました');
    } finally {
      setCreating(false);
    }
  };

  const handleJoinOrganization = async () => {
    const code = inviteCode.trim();
    if (!code) {
      setJoinError('招待コードを入力してください');
      return;
    }
    // 既に加入済みかチェック（同名/同IDの重複加入を避ける軽いガード）
    setJoining(true);
    setJoinError('');
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        setJoinError('認証エラーが発生しました');
        setJoining(false);
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/join`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ inviteCode: code }),
        }
      );

      const result = await response.json();

      if (response.ok && result.success && result.organization) {
        // 既にリストにある場合は重複追加しない
        const already = userOrganizations.some(o => o.id === result.organization.id);
        setShowJoinModal(false);
        setInviteCode('');
        if (already) {
          setJoinError('');
          alert('すでにこの団体に参加しています');
          return;
        }
        onOrganizationCreated({
          id: result.organization.id,
          name: result.organization.name,
          role: 'member',
        });
      } else {
        setJoinError(result.error || '団体への参加に失敗しました');
      }
    } catch (error) {
      console.error('Join organization error:', error);
      setJoinError('団体への参加に失敗しました');
    } finally {
      setJoining(false);
    }
  };

  return (
    <div
      data-app-shell="auth" className="bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50 flex items-center justify-center p-4 relative"
      style={{ minHeight: isIOSPWA ? `${viewportHeight}px` : '100vh' }}
    >
      {/* 団体遷移時のロードオーバーレイ */}
      {transitioning && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{
            // 着せ替えテーマに追従させる (団体ごとにテーマが変わるため、ここで既定の青が挟まると浮く)
            background: 'linear-gradient(135deg, var(--color-blue-50) 0%, var(--color-indigo-50) 50%, var(--color-purple-50) 100%)',
            backdropFilter: 'blur(8px)',
            WebkitBackdropFilter: 'blur(8px)',
            animation: 'fadeIn 0.2s ease-out',
          }}
        >
          <div className="text-center px-8">
            {/* スピナー */}
            <div className="relative inline-flex items-center justify-center mb-6">
              <div
                className="w-20 h-20 rounded-full border-4 border-blue-200"
                style={{
                  borderTopColor: 'var(--color-blue-500)',
                  animation: 'spin 1s linear infinite',
                }}
              />
              <div className="absolute inset-0 flex items-center justify-center">
                <div className="w-12 h-12 bg-gradient-to-br from-blue-500 to-indigo-600 rounded-2xl flex items-center justify-center shadow-lg">
                  <Users className="w-6 h-6 text-white" />
                </div>
              </div>
            </div>

            {/* テキスト */}
            <h2 className="text-gray-900 font-semibold mb-2 text-lg">{transitioningOrgName}</h2>
            <p className="text-gray-600 text-sm mb-1">データを読み込んでいます...</p>
            <p className="text-gray-400 text-xs">少々お待ちください</p>

            {/* プログレスドット */}
            <div className="flex items-center justify-center gap-1.5 mt-6">
              <div className="w-2 h-2 bg-blue-500 rounded-full" style={{ animation: 'pulse-dot 1.4s ease-in-out infinite' }} />
              <div className="w-2 h-2 bg-blue-500 rounded-full" style={{ animation: 'pulse-dot 1.4s ease-in-out 0.2s infinite' }} />
              <div className="w-2 h-2 bg-blue-500 rounded-full" style={{ animation: 'pulse-dot 1.4s ease-in-out 0.4s infinite' }} />
            </div>

            <style>{`
              @keyframes pulse-dot {
                0%, 60%, 100% { opacity: 0.3; transform: scale(0.85); }
                30% { opacity: 1; transform: scale(1.1); }
              }
              @keyframes fadeIn {
                from { opacity: 0; }
                to { opacity: 1; }
              }
              @keyframes spin {
                to { transform: rotate(360deg); }
              }
            `}</style>
          </div>
        </div>
      )}

      <div className="w-full max-w-md">
        {/* ヘッダー */}
        <div className="text-center mb-8">
          <div className="inline-flex items-center justify-center w-16 h-16 bg-gradient-to-br from-blue-500 to-indigo-600 rounded-2xl mb-4 shadow-lg">
            <Users className="w-8 h-8 text-white" />
          </div>
          <h1 className="text-gray-900 mb-2">団体を選択</h1>
          <p className="text-gray-600">
            こんにちは、{userName}さん
          </p>
        </div>

        {/* 団体選択カード */}
        <div className="bg-white rounded-2xl shadow-xl p-6 mb-4">
          <h2 className="text-gray-900 mb-4">所属団体</h2>
          {userOrganizations.length === 0 ? (
            <p className="text-gray-500 text-center py-4">
              所属している団体がありません。<br />
              招待コードを使用して団体に参加してください。
            </p>
          ) : (
            <div className="space-y-3">
              {userOrganizations.map((org) => (
                <button
                  key={org.id}
                  onClick={() => handleSelectOrganization(org)}
                  className={`w-full flex items-center justify-between p-4 rounded-xl border-2 transition-all ${
                    selectedOrg === org.id
                      ? 'border-indigo-600 bg-indigo-50'
                      : 'border-gray-200 hover:border-indigo-300 hover:bg-gray-50'
                  }`}
                >
                  <div className="flex items-center">
                    <div className="w-10 h-10 bg-gradient-to-br from-blue-500 to-indigo-600 rounded-lg flex items-center justify-center mr-3">
                      <Users className="w-5 h-5 text-white" />
                    </div>
                    <div className="text-left">
                      <span className="text-gray-900 block">{org.name}</span>
                      {org.role && (
                        <span className={`text-xs flex items-center gap-1 ${
                          org.role === 'admin' ? 'text-indigo-600' : 'text-gray-500'
                        }`}>
                          {org.role === 'admin' && <Shield className="w-3 h-3" />}
                          {org.role === 'admin' ? '管理者' : 'メンバー'}
                        </span>
                      )}
                    </div>
                  </div>
                  <ChevronRight className="w-5 h-5 text-gray-400" />
                </button>
              ))}
            </div>
          )}

          {/* 団体へ加入ボタン（招待コード） */}
          <button
            onClick={() => {
              setJoinClosing(false);
              setShowJoinModal(true);
              setInviteCode('');
              setJoinError('');
            }}
            className="w-full flex items-center justify-center gap-2 p-4 mt-4 rounded-xl bg-gradient-to-r from-blue-500 to-indigo-600 text-white hover:from-blue-600 hover:to-indigo-700 transition-all shadow-sm"
          >
            <Ticket className="w-5 h-5" />
            団体へ加入（招待コード）
          </button>

          {/* 団体作成ボタン */}
          <button
            onClick={() => {
              setShowCreateModal(true);
              setNewOrgName('');
              setCreateError('');
            }}
            className="w-full flex items-center justify-center gap-2 p-4 rounded-xl border-2 border-dashed border-gray-300 text-gray-600 hover:border-indigo-400 hover:text-indigo-600 hover:bg-indigo-50 transition-all"
            style={{ marginTop: '0.75rem' }}
          >
            <Plus className="w-5 h-5" />
            新しい団体を作成
          </button>
        </div>

        {/* ログアウトボタン */}
        <button
          onClick={handleLogoutClick}
          className="w-full flex items-center justify-center text-gray-600 hover:text-gray-900 transition-colors py-3"
        >
          <LogOut className="w-4 h-4 mr-2" />
          ログアウト
        </button>
      </div>

      {/* 団体作成モーダル */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="absolute inset-0 bg-black bg-opacity-50 animate-modal-fade-in"
            onClick={() => !creating && setShowCreateModal(false)}
          />
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full relative z-10 p-6 animate-modal-slide-up">
            <div className="flex items-center justify-between mb-6">
              <h3 className="text-lg font-bold text-gray-900">新しい団体を作成</h3>
              <button
                onClick={() => !creating && setShowCreateModal(false)}
                className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
                disabled={creating}
              >
                <X className="w-5 h-5 text-gray-600" />
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <label className="block text-gray-700 mb-2">団体名 *</label>
                <input
                  type="text"
                  value={newOrgName}
                  onChange={(e) => {
                    setNewOrgName(e.target.value);
                    setCreateError('');
                  }}
                  placeholder="例: サークル名、会社名など"
                  className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  disabled={creating}
                  maxLength={50}
                />
                <p className="text-xs text-gray-500 mt-1">
                  {newOrgName.length}/50文字
                </p>
              </div>

              {createError && (
                <p className="text-red-500 text-sm">{createError}</p>
              )}

              <div className="bg-blue-50 rounded-lg p-4">
                <p className="text-sm text-blue-700">
                  <strong>ヒント:</strong> 団体を作成すると、あなたは自動的に管理者になります。
                  招待コードを発行してメンバーを招待できます。
                </p>
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  onClick={() => setShowCreateModal(false)}
                  className="flex-1 px-4 py-3 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
                  disabled={creating}
                >
                  キャンセル
                </button>
                <button
                  onClick={handleCreateOrganization}
                  disabled={creating || !newOrgName.trim()}
                  className="flex-1 px-4 py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {creating ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      作成中...
                    </>
                  ) : (
                    '作成する'
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 団体へ加入モーダル */}
      {showJoinModal && (
        <div className={`fixed inset-0 z-50 flex items-center justify-center p-4 ${joinClosing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}`}>
          <div
            className="absolute inset-0"
            style={{
              backgroundColor: 'rgba(0, 0, 0, 0.4)',
              backdropFilter: 'blur(8px)',
              WebkitBackdropFilter: 'blur(8px)',
            }}
            onClick={closeJoinModal}
          />
          <div className={`bg-white rounded-2xl shadow-2xl max-w-md w-full relative z-10 p-6 ${joinClosing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}`}>
            <div className="flex items-center justify-between mb-6">
              <h3 className="text-lg font-bold text-gray-900 flex items-center gap-2">
                <Ticket className="w-5 h-5 text-indigo-600" />
                団体へ加入
              </h3>
              <button
                onClick={closeJoinModal}
                className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
                disabled={joining}
              >
                <X className="w-5 h-5 text-gray-600" />
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <label className="block text-gray-700 mb-2">招待コード *</label>
                <input
                  type="text"
                  value={inviteCode}
                  onChange={(e) => {
                    setInviteCode(e.target.value.toUpperCase());
                    setJoinError('');
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !(e.nativeEvent as any).isComposing && inviteCode.trim() && !joining) {
                      e.preventDefault();
                      handleJoinOrganization();
                    }
                  }}
                  placeholder="例: ABC12345"
                  autoCapitalize="characters"
                  autoComplete="off"
                  className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 tracking-widest font-mono"
                  disabled={joining}
                  maxLength={32}
                />
              </div>

              {joinError && (
                <p className="text-red-500 text-sm">{joinError}</p>
              )}

              <div className="bg-blue-50 rounded-lg p-4">
                <p className="text-sm text-blue-700">
                  <strong>ヒント:</strong> 招待コードは加入したい団体の管理者から受け取ってください。
                </p>
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  onClick={closeJoinModal}
                  className="flex-1 px-4 py-3 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
                  disabled={joining}
                >
                  キャンセル
                </button>
                <button
                  onClick={handleJoinOrganization}
                  disabled={joining || !inviteCode.trim()}
                  className="flex-1 px-4 py-3 bg-gradient-to-r from-blue-500 to-indigo-600 text-white rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {joining ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      参加中...
                    </>
                  ) : (
                    '参加する'
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        isOpen={showLogoutConfirm}
        title="ログアウト確認"
        message="ログアウトしますか？"
        confirmText="ログアウト"
        cancelText="キャンセル"
        onConfirm={handleConfirmLogout}
        onCancel={handleCancelLogout}
      />
    </div>
  );
}
