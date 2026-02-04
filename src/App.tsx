import React, { useState, useEffect, useRef } from 'react';
import { createClient } from './utils/supabase/client';
import { LoginForm } from './components/LoginForm';
import { RegistrationForm } from './components/RegistrationForm';
import { PasswordResetForm } from './components/PasswordResetForm';
import { UpdatePasswordForm } from './components/UpdatePasswordForm';
import { OrganizationSelector } from './components/OrganizationSelector';
import { Dashboard } from './components/Dashboard';
import { Calendar, MessageCircle, Users } from 'lucide-react';
import logoImage from 'figma:asset/338bfdeb86299bc349401f922f97a4d9c57b8c84.png';
import { projectId } from './utils/supabase/info';

type ScreenType = 'login' | 'register' | 'passwordReset' | 'updatePassword' | 'organizationSelector' | 'dashboard';

interface Organization {
  id: string;
  name: string;
  role?: 'admin' | 'member';
}

interface UserData {
  name: string;
  email: string;
  organizations: Organization[];
  id: string;
}

export default function App() {
  const [currentScreen, setCurrentScreen] = useState<ScreenType>('login');
  const [userData, setUserData] = useState<UserData | null>(null);
  const [selectedOrganization, setSelectedOrganization] = useState<Organization | null>(() => {
    // localStorageから団体情報を復元
    const saved = localStorage.getItem('selectedOrganization');
    if (saved) {
      try {
        return JSON.parse(saved);
      } catch {
        return null;
      }
    }
    return null;
  });
  const [loading, setLoading] = useState(true);
  const [isRecoveryMode, setIsRecoveryMode] = useState(false);
  const supabase = createClient();

  // userDataの現在の値を参照するためのref（onAuthStateChange内で使用）
  const userDataRef = useRef<UserData | null>(null);
  userDataRef.current = userData;

  useEffect(() => {
    // URLからエラーパラメータを検出（期限切れリンクなど）
    const checkForErrors = () => {
      const params = new URLSearchParams(window.location.search);
      const hashParams = new URLSearchParams(window.location.hash.replace('#', ''));

      const error = params.get('error') || hashParams.get('error');
      const errorCode = params.get('error_code') || hashParams.get('error_code');

      if (error === 'access_denied' && errorCode === 'otp_expired') {
        alert('リセットリンクの有効期限が切れています。再度パスワードリセットを行ってください。');
        window.history.replaceState(null, '', window.location.pathname);
        return true;
      }
      return false;
    };

    // URLからリカバリートークンを検出（ハッシュまたはクエリパラメータ）
    const checkForRecoveryToken = () => {
      const hash = window.location.hash;
      const search = window.location.search;

      // ハッシュフラグメントまたはクエリパラメータにリカバリータイプがあるかチェック
      const isRecoveryFromHash = hash && hash.includes('type=recovery');
      const isRecoveryFromQuery = search && search.includes('type=recovery');

      return isRecoveryFromHash || isRecoveryFromQuery;
    };

    // セッションの確認
    const checkSession = async () => {
      // まずエラーをチェック
      if (checkForErrors()) {
        setLoading(false);
        return;
      }

      // リカバリートークンが検出された場合
      const hasRecoveryToken = checkForRecoveryToken();

      if (hasRecoveryToken) {
        // リカバリーモードをセット
        setIsRecoveryMode(true);
        setCurrentScreen('updatePassword');
        setLoading(false);
        // URLのハッシュをクリア（見た目を綺麗に）
        window.history.replaceState(null, '', window.location.pathname);
        return;
      }

      const { data: { session } } = await supabase.auth.getSession();

      if (session?.user) {
        // ユーザー情報を取得
        const userMetadata = session.user.user_metadata;

        // APIから所属団体を取得
        let organizations: Organization[] = [];
        try {
          const response = await fetch(
            `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/organizations`,
            {
              headers: {
                'Authorization': `Bearer ${session.access_token}`,
              },
            }
          );
          const result = await response.json();
          if (response.ok && result.organizations) {
            organizations = result.organizations;
          }
        } catch (error) {
          console.error('Failed to fetch organizations:', error);
          // フォールバック: user_metadataから取得
          const metaOrgs = userMetadata.organizations || [];
          organizations = metaOrgs.map((org: string) => ({ id: org, name: org }));
        }

        const currentUserData: UserData = {
          id: session.user.id,
          name: userMetadata.name || session.user.email?.split('@')[0] || 'ユーザー',
          email: session.user.email || '',
          organizations,
        };
        setUserData(currentUserData);

        // 保存された団体情報があり、現在も所属していればダッシュボードへ
        const savedOrg = localStorage.getItem('selectedOrganization');
        if (savedOrg) {
          try {
            const parsedOrg = JSON.parse(savedOrg);
            const stillMember = organizations.some((org: Organization) => org.id === parsedOrg.id);
            if (stillMember) {
              setSelectedOrganization(parsedOrg);
              setCurrentScreen('dashboard');
            } else {
              // 所属していない団体なのでクリア
              localStorage.removeItem('selectedOrganization');
              setCurrentScreen('organizationSelector');
            }
          } catch {
            localStorage.removeItem('selectedOrganization');
            setCurrentScreen('organizationSelector');
          }
        } else {
          setCurrentScreen('organizationSelector');
        }
      }
      setLoading(false);
    };

    checkSession();

    // 認証状態の変更を監視
    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (event, session) => {
      // パスワードリカバリーイベントを検出
      if (event === 'PASSWORD_RECOVERY') {
        setIsRecoveryMode(true);
        setCurrentScreen('updatePassword');
        return;
      }

      // リカバリーモード中はSIGNED_INを無視
      if (isRecoveryMode && event === 'SIGNED_IN') {
        return;
      }

      if (event === 'SIGNED_IN' && session?.user) {
        // 既にユーザーデータがある場合（バックグラウンドから復帰時など）はスキップ
        // これにより、ダッシュボード表示中に団体選択画面に戻されることを防ぐ
        if (userDataRef.current) {
          return;
        }

        const userMetadata = session.user.user_metadata;

        // APIから所属団体を取得
        let organizations: Organization[] = [];
        try {
          const response = await fetch(
            `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/organizations`,
            {
              headers: {
                'Authorization': `Bearer ${session.access_token}`,
              },
            }
          );
          const result = await response.json();
          if (response.ok && result.organizations) {
            organizations = result.organizations;
          }
        } catch (error) {
          console.error('Failed to fetch organizations:', error);
          const metaOrgs = userMetadata.organizations || [];
          organizations = metaOrgs.map((org: string) => ({ id: org, name: org }));
        }

        const currentUserData: UserData = {
          id: session.user.id,
          name: userMetadata.name || session.user.email?.split('@')[0] || 'ユーザー',
          email: session.user.email || '',
          organizations,
        };
        setUserData(currentUserData);

        // 保存された団体情報があればダッシュボードへ、なければ団体選択画面へ
        const savedOrg = localStorage.getItem('selectedOrganization');
        if (savedOrg) {
          try {
            const parsedOrg = JSON.parse(savedOrg);
            const stillMember = organizations.some((org: Organization) => org.id === parsedOrg.id);
            if (stillMember) {
              setSelectedOrganization(parsedOrg);
              setCurrentScreen('dashboard');
              return;
            }
          } catch {
            // パースエラーの場合は団体選択画面へ
          }
        }
        setCurrentScreen('organizationSelector');
      } else if (event === 'SIGNED_OUT') {
        setUserData(null);
        setSelectedOrganization(null);
        localStorage.removeItem('selectedOrganization');
        setCurrentScreen('login');
        setIsRecoveryMode(false);
      }
    });

    return () => {
      subscription.unsubscribe();
    };
  }, [isRecoveryMode]);

  const handleLogin = async (email: string, password: string) => {
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      console.error('Login error:', error.message);
      alert('ログインに失敗しました: ' + error.message);
      return;
    }

    // 認証状態の変更はonAuthStateChangeで処理される
  };

  const handleSelectOrganization = (organization: Organization) => {
    setSelectedOrganization(organization);
    localStorage.setItem('selectedOrganization', JSON.stringify(organization));
    setCurrentScreen('dashboard');
  };

  const handleOrganizationJoined = (org: Organization) => {
    if (userData) {
      setUserData({
        ...userData,
        organizations: [...userData.organizations, org],
      });
    }
  };

  const handleLogout = async () => {
    await supabase.auth.signOut();
    // サインアウト後の処理はonAuthStateChangeで処理される
  };

  const handleBackToOrganizationSelector = () => {
    setSelectedOrganization(null);
    localStorage.removeItem('selectedOrganization');
    setCurrentScreen('organizationSelector');
  };

  const handlePasswordReset = () => {
    setCurrentScreen('passwordReset');
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50 flex items-center justify-center">
        <div className="text-center">
          <div className="inline-block animate-spin rounded-full h-12 w-12 border-b-2 border-indigo-600"></div>
          <p className="mt-4 text-gray-600">読み込み中...</p>
        </div>
      </div>
    );
  }

  // ログイン前の画面（パスワード更新画面は一時セッション中でも表示）
  if (!userData || currentScreen === 'updatePassword') {
    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-50 via-indigo-50 to-purple-50 flex items-center justify-center p-4">
        <div className="w-full max-w-md">
          {/* ロゴとタイトル */}
          <div className="text-center mb-8">
            <div className="inline-flex items-center justify-center mb-2">
              <img src={logoImage} alt="KENDAI WORKS Logo" className="h-20" />
            </div>
            <h1 className="text-gray-900 mb-2">KENDAI WORKS</h1>
            <p className="text-gray-600">
              学生団体のためのスケジュール管理・メッセンジャー
            </p>
          </div>

          {/* フォームの切り替え */}
          {currentScreen === 'login' && (
            <LoginForm 
              onSwitchToRegister={() => setCurrentScreen('register')}
              onSwitchToPasswordReset={() => setCurrentScreen('passwordReset')}
              onLogin={handleLogin}
            />
          )}
          {currentScreen === 'register' && (
            <RegistrationForm onSwitchToLogin={() => setCurrentScreen('login')} />
          )}
          {currentScreen === 'passwordReset' && (
            <PasswordResetForm onSwitchToLogin={() => setCurrentScreen('login')} />
          )}
          {currentScreen === 'updatePassword' && (
            <UpdatePasswordForm onSwitchToLogin={() => setCurrentScreen('login')} />
          )}

          {/* 機能紹介 */}
          {currentScreen === 'login' && (
            <div className="mt-8 grid grid-cols-3 gap-4">
              <div className="text-center">
                <div className="inline-flex items-center justify-center w-12 h-12 bg-white rounded-xl shadow-md mb-2">
                  <Calendar className="w-6 h-6 text-blue-500" />
                </div>
                <p className="text-gray-700">スケジュール管理</p>
              </div>
              <div className="text-center">
                <div className="inline-flex items-center justify-center w-12 h-12 bg-white rounded-xl shadow-md mb-2">
                  <MessageCircle className="w-6 h-6 text-indigo-500" />
                </div>
                <p className="text-gray-700">チャット</p>
              </div>
              <div className="text-center">
                <div className="inline-flex items-center justify-center w-12 h-12 bg-white rounded-xl shadow-md mb-2">
                  <Users className="w-6 h-6 text-purple-500" />
                </div>
                <p className="text-gray-700">団体管理</p>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // 団体選択画面
  if (currentScreen === 'organizationSelector') {
    return (
      <OrganizationSelector
        userOrganizations={userData.organizations}
        onSelectOrganization={handleSelectOrganization}
        onLogout={handleLogout}
        userName={userData.name}
      />
    );
  }

  // ダッシュボード画面
  if (currentScreen === 'dashboard' && selectedOrganization) {
    return (
      <Dashboard
        organizationName={selectedOrganization.name}
        organizationId={selectedOrganization.id}
        userName={userData.name}
        userId={userData.id}
        onBackToOrganizationSelector={handleBackToOrganizationSelector}
        onLogout={handleLogout}
        onPasswordReset={handlePasswordReset}
        onOrganizationJoined={handleOrganizationJoined}
      />
    );
  }

  return null;
}
