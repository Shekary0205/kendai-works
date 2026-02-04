import React, { useState } from 'react';
import { Users, ChevronRight, LogOut, Shield } from 'lucide-react';
import { ConfirmDialog } from './ConfirmDialog';
import { useIOSPWA } from '../hooks/useIOSPWA';

interface Organization {
  id: string;
  name: string;
  role?: 'admin' | 'member';
}

interface OrganizationSelectorProps {
  userOrganizations: Organization[];
  onSelectOrganization: (organization: Organization) => void;
  onLogout: () => void;
  userName: string;
}

export function OrganizationSelector({
  userOrganizations,
  onSelectOrganization,
  onLogout,
  userName
}: OrganizationSelectorProps) {
  const [selectedOrg, setSelectedOrg] = useState<string | null>(null);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const { isIOSPWA, viewportHeight } = useIOSPWA();

  const handleSelectOrganization = (org: Organization) => {
    setSelectedOrg(org.id);
    // アニメーション後に遷移
    setTimeout(() => {
      onSelectOrganization(org);
    }, 200);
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

  return (
    <div
      className="bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50 flex items-center justify-center p-4"
      style={{ minHeight: isIOSPWA ? `${viewportHeight}px` : '100vh' }}
    >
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
