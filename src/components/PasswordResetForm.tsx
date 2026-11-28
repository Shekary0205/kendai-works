import React, { useState } from 'react';
import { Mail, ArrowLeft, CheckCircle } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { authEmailErrorMessage } from '../utils/authEmailError';

interface PasswordResetFormProps {
  onSwitchToLogin: () => void;
  /** 招待リンクから来ている (再設定のメールは別のブラウザで開くことが多く、招待は引き継げない) */
  hasInvite?: boolean;
}

export function PasswordResetForm({ onSwitchToLogin, hasInvite }: PasswordResetFormProps) {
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
        alert(authEmailErrorMessage(error, 'パスワード再設定メールの送信'));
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

  const shell: React.CSSProperties = { background: 'transparent', overflow: 'visible', width: '100%', maxWidth: 480, margin: '0 auto' };

  if (emailSent) {
    return (
      <div className="kw" style={shell}>
        <div className="kw-card" style={{ textAlign: 'center', alignItems: 'center' }}>
          <div className="kw-ic is-ok" style={{ width: 64, height: 64 }}>
            <CheckCircle style={{ width: 32, height: 32 }} />
          </div>
          <h2 style={{ fontSize: 22, fontWeight: 700 }}>メールを送信しました</h2>
          <p className="kw-sub" style={{ fontSize: 15, wordBreak: 'break-all' }}>{email}</p>
          <p className="kw-sub">メールのリンクから新しいパスワードを設定してください</p>
          {hasInvite && (
            <p className="kw-sub" style={{ fontSize: 14 }}>
              新しいパスワードを設定したら、招待リンクをもう一度開いて「ログインして参加」を選んでください。
            </p>
          )}
          <button type="button" onClick={onSwitchToLogin} className="kw-btn is-primary is-block">
            ログイン画面に戻る
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="kw" style={shell}>
      <div className="kw-card">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <h2 style={{ fontSize: 22, fontWeight: 700 }}>パスワードリセット</h2>
          <p className="kw-sub">登録したメールアドレスを入力してください</p>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="kw-field">
            <label htmlFor="reset-email">メールアドレス</label>
            <div style={{ position: 'relative' }}>
              <div style={{ position: 'absolute', left: 16, top: 0, bottom: 0, display: 'flex', alignItems: 'center', pointerEvents: 'none', color: '#A3A9B5' }}>
                <Mail style={{ width: 20, height: 20 }} />
              </div>
              <input
                id="reset-email"
                name="email"
                type="email"
                autoComplete="username"
                inputMode="email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="kw-input"
                style={{ paddingLeft: 48 }}
                placeholder="student@example.com"
                required
              />
            </div>
          </div>

          <button type="submit" disabled={isLoading} className="kw-btn is-primary is-block">
            {isLoading ? '送信中...' : 'リセットリンクを送信'}
          </button>
        </form>

        <button type="button" onClick={onSwitchToLogin} className="kw-btn is-text is-sub" style={{ alignSelf: 'center' }}>
          <ArrowLeft />
          ログイン画面に戻る
        </button>
      </div>
    </div>
  );
}
