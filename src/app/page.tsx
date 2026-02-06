'use client';

import React, { useState, useEffect } from 'react';
import { createClient } from '../utils/supabase/client';
import { LoginForm } from '../components/LoginForm';
import { RegistrationForm } from '../components/RegistrationForm';
import { PasswordResetForm } from '../components/PasswordResetForm';
import { OrganizationSelector } from '../components/OrganizationSelector';
import { Dashboard } from '../components/Dashboard';
import { Calendar, MessageCircle, Users } from 'lucide-react';
import logoImage from 'figma:asset/338bfdeb86299bc349401f922f97a4d9c57b8c84.png';

type ScreenType = 'login' | 'register' | 'passwordReset' | 'organizationSelector' | 'dashboard';

interface UserData {
  name: string;
  email: string;
  organizations: string[];
  id: string;
}

export default function Page() {
  const [currentScreen, setCurrentScreen] = useState<ScreenType>('login');
  const [userData, setUserData] = useState<UserData | null>(null);
  const [selectedOrganization, setSelectedOrganization] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const supabase = createClient();

  useEffect(() => {
    // セッションの確認
    const checkSession = async () => {
      const { data: { session } } = await supabase.auth.getSession();
      
      if (session?.user) {
        // ユーザー情報を取得
        const userMetadata = session.user.user_metadata;
        const mockUserData: UserData = {
          id: session.user.id,
          name: userMetadata.name || session.user.email?.split('@')[0] || 'ユーザー',
          email: session.user.email || '',
          organizations: userMetadata.organizations || ['学友会執行部'],
        };
        setUserData(mockUserData);
        setCurrentScreen('organizationSelector');
      }
      setLoading(false);
    };

    checkSession();

    // 認証状態の変更を監視
    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (event === 'SIGNED_IN' && session?.user) {
        const userMetadata = session.user.user_metadata;
        const mockUserData: UserData = {
          id: session.user.id,
          name: userMetadata.name || session.user.email?.split('@')[0] || 'ユーザー',
          email: session.user.email || '',
          organizations: userMetadata.organizations || ['学友会執行部'],
        };
        setUserData(mockUserData);
        setCurrentScreen('organizationSelector');
      } else if (event === 'SIGNED_OUT') {
        setUserData(null);
        setSelectedOrganization(null);
        setCurrentScreen('login');
      }
    });

    return () => {
      subscription.unsubscribe();
    };
  }, []);

  const handleLogin = async (email: string, password: string) => {
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      console.error('Login error:', error.message);
      
      // より詳細なエラーメッセージを表示
      let errorMessage = 'ログインに失敗しました';
      
      if (error.message.includes('Invalid login credentials')) {
        errorMessage = '❌ メールアドレスまたはパスワードが間違っています。\n\n💡 まだアカウントをお持ちでない場合は、「新規登録」ボタンから登録してください。';
      } else if (error.message.includes('Email not confirmed')) {
        errorMessage = 'メールアドレスが確認されていません。確認メールをご確認ください。';
      } else {
        errorMessage = `ログインに失敗しました: ${error.message}`;
      }
      
      alert(errorMessage);
      return;
    }

    // 認証状態の変更はonAuthStateChangeで処理される
  };

  const handleSelectOrganization = (organization: string) => {
    setSelectedOrganization(organization);
    setCurrentScreen('dashboard');
  };

  const handleLogout = async () => {
    await supabase.auth.signOut();
    // サインアウト後の処理はonAuthStateChangeで処理される
  };

  const handleBackToOrganizationSelector = () => {
    setSelectedOrganization(null);
    setCurrentScreen('organizationSelector');
  };

  const handleOrganizationCreated = (org: { id: string; name: string; role?: 'admin' | 'member' }) => {
    if (userData) {
      // 組織リストに追加
      setUserData({
        ...userData,
        organizations: [...userData.organizations, org],
      });
      // 作成した団体を選択してダッシュボードに移動
      handleSelectOrganization(org.name);
    }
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

  // ログイン前の画面
  if (!userData) {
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
        onOrganizationCreated={handleOrganizationCreated}
        onLogout={handleLogout}
        userName={userData.name}
      />
    );
  }

  // ダッシュボード画面
  if (currentScreen === 'dashboard' && selectedOrganization) {
    return (
      <Dashboard
        organizationName={selectedOrganization}
        userName={userData.name}
        onBackToOrganizationSelector={handleBackToOrganizationSelector}
        onLogout={handleLogout}
        onPasswordReset={handlePasswordReset}
      />
    );
  }

  return null;
}