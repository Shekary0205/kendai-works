import React, { useState } from 'react';
import { Mail, ArrowLeft, CheckCircle } from 'lucide-react';
import { createClient } from '../utils/supabase/client';

interface PasswordResetFormProps {
  onSwitchToLogin: () => void;
}

export function PasswordResetForm({ onSwitchToLogin }: PasswordResetFormProps) {
  const [email, setEmail] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [emailSent, setEmailSent] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    
    try {
      const supabase = createClient();
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: window.location.origin,
      });

      if (error) {
        console.error('Password reset error:', error);
        alert('パスワードリセットメールの送信に失敗しました: ' + error.message);
      } else {
        setEmailSent(true);
      }
    } catch (error) {
      console.error('Password reset error:', error);
      alert('エラーが発生しました');
    } finally {
      setIsLoading(false);
    }
  };

  if (emailSent) {
    return (
      <div>
        <div className="text-center mb-6">
          <h2 className="text-gray-900 mb-2">メールを送信しまし���</h2>
          <p className="text-gray-600">
            パスワードリセットの手順をご確認ください
          </p>
        </div>

        <div className="bg-white rounded-2xl shadow-xl p-8">
          <div className="text-center">
            <div className="inline-flex items-center justify-center w-16 h-16 bg-green-100 rounded-full mb-4">
              <CheckCircle className="w-8 h-8 text-green-600" />
            </div>
            <p className="text-gray-700 mb-6">
              <span className="block mb-2">{email}</span>
              宛にパスワードリセット用のリンクを送信しました。
            </p>
            <p className="text-gray-600 mb-6">
              メールに記載されているリンクをクリックして、新しいパスワードを設定してください。
            </p>
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 mb-6">
              <p className="text-blue-800">
                <span className="block mb-1">メールが届かない場合：</span>
                <span className="block">• 迷惑メールフォルダをご確認ください</span>
                <span className="block">• メールアドレスが正しいかご確認ください</span>
              </p>
            </div>
            <button
              onClick={onSwitchToLogin}
              className="w-full bg-gradient-to-r from-blue-500 to-indigo-600 text-white py-3 rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg"
            >
              ログイン画面に戻る
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="text-center mb-6">
        <h2 className="text-gray-900 mb-2">パスワードリセット</h2>
        <p className="text-gray-600">
          登録したメールアドレスを入力してください
        </p>
      </div>

      <div className="bg-white rounded-2xl shadow-xl p-8">
        <button
          onClick={onSwitchToLogin}
          className="flex items-center text-gray-600 hover:text-gray-900 transition-colors mb-6"
        >
          <ArrowLeft className="w-4 h-4 mr-2" />
          ログイン画面に戻る
        </button>

        <form onSubmit={handleSubmit} className="space-y-5">
          <div>
            <label htmlFor="reset-email" className="block text-gray-700 mb-2">
              メールアドレス
            </label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <Mail className="h-5 w-5 text-gray-400" />
              </div>
              <input
                id="reset-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="block w-full pl-10 pr-3 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all"
                placeholder="student@example.com"
                required
              />
            </div>
          </div>

          <div className="bg-gray-50 border border-gray-200 rounded-lg p-4">
            <p className="text-gray-700">
              入力されたメールアドレス宛にパスワードリセット用のリンクを送信します。
            </p>
          </div>

          <button
            type="submit"
            disabled={isLoading}
            className="w-full bg-gradient-to-r from-blue-500 to-indigo-600 text-white py-3 rounded-lg hover:from-blue-600 hover:to-indigo-700 transition-all shadow-md hover:shadow-lg disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isLoading ? '送信中...' : 'リセットリンクを送信'}
          </button>
        </form>
      </div>
    </div>
  );
}