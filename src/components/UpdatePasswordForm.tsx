import React, { useState } from 'react';
import { Lock, CheckCircle } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { cleanupWebPushOnLogout, discardWebPushPendingLogout } from '../utils/pushNotification';

interface UpdatePasswordFormProps {
  onSwitchToLogin: () => void;
}

export function UpdatePasswordForm({ onSwitchToLogin }: UpdatePasswordFormProps) {
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isSuccess, setIsSuccess] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const handleChange = (field: string, value: string) => {
    if (field === 'password') {
      setPassword(value);
    } else if (field === 'confirmPassword') {
      setConfirmPassword(value);
    }
    if (errors[field]) {
      setErrors({ ...errors, [field]: '' });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrors({});

    const newErrors: Record<string, string> = {};

    if (password.length < 8) {
      newErrors.password = 'パスワードは8文字以上で入力してください';
    }

    if (password !== confirmPassword) {
      newErrors.confirmPassword = 'パスワードが一致しません';
    }

    if (Object.keys(newErrors).length > 0) {
      setErrors(newErrors);
      return;
    }

    setIsLoading(true);

    try {
      const supabase = createClient();
      const { error } = await supabase.auth.updateUser({ password });

      if (error) {
        console.error('Password update error:', error);
        setErrors({ submit: 'パスワードの更新に失敗しました: ' + error.message });
      } else {
        setIsSuccess(true);
        // この端末の Web Push 購読から自分の分を外してからサインアウトする（失敗してもログアウトは続ける）
        await cleanupWebPushOnLogout();
        const { error: signOutError } = await supabase.auth.signOut();
        if (signOutError) discardWebPushPendingLogout();
      }
    } catch (error) {
      console.error('Password update error:', error);
      setErrors({ submit: 'エラーが発生しました' });
    } finally {
      setIsLoading(false);
    }
  };

  const shell: React.CSSProperties = { background: 'transparent', overflow: 'visible', width: '100%', maxWidth: 480, margin: '0 auto' };

  if (isSuccess) {
    return (
      <div className="kw" style={shell}>
        <div className="kw-card" style={{ textAlign: 'center', alignItems: 'center' }}>
          <div className="kw-ic is-ok" style={{ width: 64, height: 64 }}>
            <CheckCircle style={{ width: 32, height: 32 }} />
          </div>
          <h2 style={{ fontSize: 22, fontWeight: 700 }}>パスワードを更新しました</h2>
          <p className="kw-sub">新しいパスワードでログインしてください</p>
          <button type="button" onClick={onSwitchToLogin} className="kw-btn is-primary is-block">
            ログイン画面へ
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="kw" style={shell}>
      <div className="kw-card">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <h2 style={{ fontSize: 22, fontWeight: 700 }}>新しいパスワードを設定</h2>
          <p className="kw-sub">新しいパスワードを入力してください（8文字以上）</p>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="kw-field">
            <label htmlFor="new-password">新しいパスワード</label>
            <div style={{ position: 'relative' }}>
              <div style={{ position: 'absolute', left: 16, top: 0, bottom: 0, display: 'flex', alignItems: 'center', pointerEvents: 'none', color: '#A3A9B5' }}>
                <Lock style={{ width: 20, height: 20 }} />
              </div>
              <input
                id="new-password"
                name="new-password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => handleChange('password', e.target.value)}
                className="kw-input"
                style={{ paddingLeft: 48, ...(errors.password ? { boxShadow: 'inset 0 0 0 2px var(--kw-ng)' } : null) }}
                placeholder="8文字以上"
                required
              />
            </div>
            {errors.password && (
              <div className="kw-hint" style={{ color: 'var(--kw-ng)' }}>{errors.password}</div>
            )}
          </div>
          <div className="kw-field">
            <label htmlFor="confirm-new-password">パスワード（確認）</label>
            <div style={{ position: 'relative' }}>
              <div style={{ position: 'absolute', left: 16, top: 0, bottom: 0, display: 'flex', alignItems: 'center', pointerEvents: 'none', color: '#A3A9B5' }}>
                <Lock style={{ width: 20, height: 20 }} />
              </div>
              <input
                id="confirm-new-password"
                name="confirm-new-password"
                type="password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => handleChange('confirmPassword', e.target.value)}
                className="kw-input"
                style={{ paddingLeft: 48, ...(errors.confirmPassword ? { boxShadow: 'inset 0 0 0 2px var(--kw-ng)' } : null) }}
                placeholder="パスワードを再入力"
                required
              />
            </div>
            {errors.confirmPassword && (
              <div className="kw-hint" style={{ color: 'var(--kw-ng)' }}>{errors.confirmPassword}</div>
            )}
          </div>

          {errors.submit && (
            <div className="kw-note" style={{ background: 'var(--kw-ng-soft)', color: 'var(--kw-ng)' }}>
              {errors.submit}
            </div>
          )}

          <button type="submit" disabled={isLoading} className="kw-btn is-primary is-block">
            {isLoading ? '更新中...' : 'パスワードを更新'}
          </button>
        </form>
      </div>
    </div>
  );
}
