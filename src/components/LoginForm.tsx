import React, { useState } from 'react';
import { Mail, Lock, Calendar, MessageCircle, Users, Link } from 'lucide-react';
import { LegalDocumentModal, LegalDocType } from './LegalDocumentModal';

interface LoginFormProps {
  onSwitchToRegister: () => void;
  onSwitchToPasswordReset: () => void;
  onLogin: (email: string, password: string) => void;
  // 加入リンク経由のとき、参加先団体を表示する（招待が保持されている安心材料）
  inviteLinkData?: { organizationName: string };
}

export function LoginForm({ onSwitchToRegister, onSwitchToPasswordReset, onLogin, inviteLinkData }: LoginFormProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  // 利用規約・プライバシーポリシーの表示
  const [openDoc, setOpenDoc] = useState<LegalDocType | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    await onLogin(email, password);
    setIsLoading(false);
  };

  return (
    <div className="bg-white rounded-2xl shadow-xl p-8">
      <h2 className="text-gray-900 mb-6">ログイン</h2>

      {/* 加入リンク経由: 参加先団体バナー（招待は保持されている） */}
      {inviteLinkData && (
        <div className="bg-blue-50 border border-blue-200 rounded-lg p-4" style={{ marginBottom: '1.25rem' }}>
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-blue-100 rounded-full flex items-center justify-center flex-shrink-0">
              <Link className="w-5 h-5 text-blue-600" />
            </div>
            <div className="min-w-0">
              <p className="text-sm text-blue-600 font-medium">この団体に参加します</p>
              <p className="text-blue-900 font-bold break-words">{inviteLinkData.organizationName}</p>
            </div>
          </div>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-5">
        {/* メールアドレス入力 */}
        <div>
          <label htmlFor="email" className="block text-gray-700 mb-2">
            メールアドレス
          </label>
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
              <Mail className="h-5 w-5 text-gray-400" />
            </div>
            <input
              id="email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="block w-full pl-10 pr-3 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all"
              placeholder="student@example.com"
              required
            />
          </div>
        </div>

        {/* パスワード入力 */}
        <div>
          <label htmlFor="password" className="block text-gray-700 mb-2">
            パスワード
          </label>
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
              <Lock className="h-5 w-5 text-gray-400" />
            </div>
            <input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="block w-full pl-10 pr-3 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all"
              placeholder="••••••••"
              required
            />
          </div>
        </div>

        {/* パスワードを忘れた場合 */}
        <div className="flex items-center justify-end">
          <button
            type="button"
            onClick={onSwitchToPasswordReset}
            className="text-indigo-600 hover:text-indigo-700 transition-colors"
          >
            パスワードを忘れた場合
          </button>
        </div>

        {/* ログインボタン */}
        <button
          type="submit"
          disabled={isLoading}
          className="w-full bg-gradient-to-r from-blue-500 to-indigo-600 text-white py-3 rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {isLoading ? 'ログイン中...' : 'ログイン'}
        </button>
      </form>

      {/* 区切り線 */}
      <div className="relative my-6">
        <div className="absolute inset-0 flex items-center">
          <div className="w-full border-t border-gray-300"></div>
        </div>
        <div className="relative flex justify-center">
          <span className="px-4 bg-white text-gray-500">または</span>
        </div>
      </div>

      {/* 新規登録リンク */}
      <div className="text-center">
        <p className="text-gray-600">
          アカウントをお持ちでない方は{' '}
          <button
            onClick={onSwitchToRegister}
            className="text-indigo-600 hover:text-indigo-700 transition-colors"
          >
            新規登録
          </button>
        </p>
      </div>

      {/* 利用規約・プライバシーポリシー */}
      <div className="mt-6 text-center text-sm text-gray-500">
        <button
          type="button"
          onClick={() => setOpenDoc('terms')}
          className="hover:text-gray-700 underline transition-colors"
        >
          利用規約
        </button>
        <span className="mx-2">・</span>
        <button
          type="button"
          onClick={() => setOpenDoc('privacy')}
          className="hover:text-gray-700 underline transition-colors"
        >
          プライバシーポリシー
        </button>
      </div>

      {openDoc && (
        <LegalDocumentModal type={openDoc} onClose={() => setOpenDoc(null)} />
      )}
    </div>
  );
}