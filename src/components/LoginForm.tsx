import React, { useEffect, useState } from 'react';
import { Mail, Lock, Link, ChevronLeft } from 'lucide-react';
import { fetchLineLoginConfig, isNativeAppShell, isStandaloneApp, startLineLogin } from '../utils/lineLogin';
import { kwToast } from '../utils/kwToast';
import { canUseAppleSignIn, canUseNativeLineLogin, LoginCanceled, loginWithApple, loginWithLineNative } from '../utils/nativeLogin';
import { createClient } from '../utils/supabase/client';

// ログイン画面を読み込んだ時点で LINE ログインの設定を読み始める
fetchLineLoginConfig();

interface LoginFormProps {
  // はじめの画面 (新規登録 / ログインの2択) へ戻る
  onBack?: () => void;
  onSwitchToRegister: () => void;
  onSwitchToPasswordReset: () => void;
  onLogin: (email: string, password: string) => void;
  // 加入リンク経由のとき、参加先団体を表示する（招待が保持されている安心材料）
  inviteLinkData?: { organizationName: string };
}

export function LoginForm({ onBack, onSwitchToRegister, onSwitchToPasswordReset, onLogin, inviteLinkData }: LoginFormProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  // LINE でログイン。設定はサーバーから読むが、読み終わるのを待たずに最初から出しておく
  // (読んだ結果、使えない設定だったときだけ隠す)
  // ホーム画面に追加したアプリ (PWA) と Android アプリでは出さない
  // (LINE から戻る先が別のアプリやブラウザに切り替わり、ログインを終えられないため)。
  // iOS アプリは LINE の公式の部品 (LINE SDK) で LINE アプリを開くので出す (部品が入った版だけ)
  const nativeLine = canUseNativeLineLogin();
  const [lineHidden, setLineHidden] = useState(() => !nativeLine && (isStandaloneApp() || isNativeAppShell()));
  const [lineStarting, setLineStarting] = useState(false);
  // Appleでサインイン (iOS アプリだけ。Apple の決まりで、LINE でログインを出すなら並べて出す)
  const showApple = canUseAppleSignIn();
  const [appleStarting, setAppleStarting] = useState(false);
  // 連携済みの人にサーバーが返した使い捨てのトークンでログインする (以降は通常のログインと同じく App の onAuthStateChange に任せる)
  const finishWithToken = async (tokenHash: string, label: string) => {
    const { error } = await createClient().auth.verifyOtp({ token_hash: tokenHash, type: 'magiclink' });
    if (error) {
      console.error(`${label} login verifyOtp error:`, error);
      kwToast(`${label}でのログインに失敗しました。もう一度お試しください。`, 'error', 5000);
      return false;
    }
    return true;
  };
  const onAppleLogin = async () => {
    setAppleStarting(true);
    try {
      const r = await loginWithApple();
      if ('tokenHash' in r) { if (await finishWithToken(r.tokenHash, 'Apple')) return; }
      else kwToast(r.message, 'error', 7000);
    } catch (e) {
      if (!(e instanceof LoginCanceled)) kwToast((e as Error)?.message || 'Appleでのサインインに失敗しました', 'error', 6000);
    }
    setAppleStarting(false);
  };
  useEffect(() => {
    let alive = true;
    fetchLineLoginConfig().then((c) => { if (alive && c && !(c.loginEnabled && c.channelId)) setLineHidden(true); });
    return () => { alive = false; };
  }, []);
  const onLineLogin = async () => {
    setLineStarting(true);
    const c = await fetchLineLoginConfig();
    if (!c?.loginEnabled || !c.channelId) {
      setLineStarting(false);
      kwToast(c ? 'LINEでのログインは準備中です' : '通信できませんでした。電波の良いところで、もう一度お試しください。', 'error');
      return;
    }
    if (nativeLine) {
      try {
        const r = await loginWithLineNative(c.channelId);
        if ('tokenHash' in r) { if (await finishWithToken(r.tokenHash, 'LINE')) return; }
        else kwToast(r.message, 'error', 7000);
      } catch (e) {
        if (!(e instanceof LoginCanceled)) kwToast('LINEでのログインに失敗しました。もう一度お試しください。', 'error', 6000);
      }
      setLineStarting(false);
      return;
    }
    startLineLogin(c);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    await onLogin(email, password);
    setIsLoading(false);
  };

  const iconBox: React.CSSProperties = { position: 'absolute', left: 16, top: 0, bottom: 0, display: 'flex', alignItems: 'center', pointerEvents: 'none', color: '#A3A9B5' };
  const inputPad: React.CSSProperties = { paddingLeft: 48 };

  return (
    <div className="kw" style={{ background: 'transparent', overflow: 'visible', gap: 8 }}>
      {/* 上のバー: 戻る と 画面名 */}
      <div className="kw-top is-sub" style={{ padding: '0 0 6px', minHeight: 52 }}>
        {onBack
          ? <button type="button" className="kw-icon-btn" onClick={onBack} aria-label="戻る"><ChevronLeft /></button>
          : <span className="kw-top-space" />}
        <h1>ログイン</h1>
        <span className="kw-top-space" />
      </div>
      <div className="kw-card">

        {/* 加入リンク経由: 参加先団体バナー（招待は保持されている） */}
        {inviteLinkData && (
          <div className="kw-note is-info" style={{ alignItems: 'center' }}>
            <Link />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 12, fontWeight: 600 }}>この団体に参加します</div>
              <div style={{ fontWeight: 700, wordBreak: 'break-word' }}>{inviteLinkData.organizationName}</div>
            </div>
          </div>
        )}

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* メールアドレス入力 */}
          <div className="kw-field">
            <label htmlFor="email">メールアドレス</label>
            <div style={{ position: 'relative' }}>
              <div style={iconBox}><Mail style={{ width: 20, height: 20 }} /></div>
              <input
                id="email"
                name="email"
                type="email"
                // パスワード管理 (iPhone のキーチェーン / Google パスワードマネージャー等) に
                // 「このサイトのユーザー名」と分かるように指定する
                autoComplete="username"
                inputMode="email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="kw-input"
                style={inputPad}
                placeholder="student@example.com"
                required
              />
            </div>
          </div>

          {/* パスワード入力 */}
          <div className="kw-field">
            <label htmlFor="password">パスワード</label>
            <div style={{ position: 'relative' }}>
              <div style={iconBox}><Lock style={{ width: 20, height: 20 }} /></div>
              <input
                id="password"
                name="password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="kw-input"
                style={inputPad}
                placeholder="••••••••"
                required
              />
            </div>
          </div>

          {/* パスワードを忘れた場合 */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: -8 }}>
            <button type="button" onClick={onSwitchToPasswordReset} className="kw-btn is-text">
              パスワードを忘れた場合
            </button>
          </div>

          {/* ログインボタン */}
          <button type="submit" disabled={isLoading} className="kw-btn is-primary is-block">
            {isLoading ? 'ログイン中...' : 'ログイン'}
          </button>
        </form>

        {/* Apple / LINE でログイン (設定で連携を済ませた人だけ使える) */}
        {(showApple || !lineHidden) && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="kw-sub" style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 13 }}>
              <span style={{ flex: 1, height: 1, background: 'var(--kw-line)' }} />
              または
              <span style={{ flex: 1, height: 1, background: 'var(--kw-line)' }} />
            </div>
            {showApple && (
              <button
                type="button"
                className="kw-btn is-block kw-apple-login"
                disabled={appleStarting || lineStarting}
                onClick={onAppleLogin}
              >
                <AppleMark />
                {appleStarting ? 'サインインしています...' : 'Appleでサインイン'}
              </button>
            )}
            {!lineHidden && <button
              type="button"
              className="kw-btn is-block kw-line-login"
              disabled={lineStarting || appleStarting}
              onClick={onLineLogin}
            >
              <LineMark />
              {lineStarting ? 'LINEを開いています...' : 'LINEでログイン'}
            </button>}
          </div>
        )}

      </div>

      {/* はじめての方 (間違えてログインを押した人のため) */}
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', marginTop: 4 }}>
        <span className="kw-sub">はじめての方は</span>
        <button type="button" onClick={onSwitchToRegister} className="kw-btn is-text">
          新規登録
        </button>
      </div>
    </div>
  );
}

// LINE の吹き出しの印 (ボタン用の簡単な形)
function LineMark() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" style={{ flex: 'none' }}>
      <path fill="currentColor" d="M12 3C6.48 3 2 6.6 2 11.05c0 3.98 3.55 7.32 8.35 7.95.33.07.77.22.88.5.1.26.07.66.03.92l-.14.85c-.04.25-.2.98.86.53 1.06-.45 5.73-3.37 7.82-5.78C21.3 14.44 22 12.83 22 11.05 22 6.6 17.52 3 12 3z" />
    </svg>
  );
}

// Apple のロゴ (Apple の決まりどおり、黒地に白のロゴと「Appleでサインイン」)
function AppleMark() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" style={{ flex: 'none' }}>
      <path fill="currentColor" d="M16.37 12.66c-.02-2.3 1.88-3.41 1.97-3.46-1.07-1.57-2.74-1.78-3.33-1.8-1.42-.14-2.77.83-3.49.83-.72 0-1.83-.81-3.01-.79-1.55.02-2.98.9-3.78 2.29-1.61 2.8-.41 6.94 1.16 9.21.77 1.11 1.68 2.36 2.88 2.31 1.16-.05 1.59-.75 2.99-.75 1.39 0 1.79.75 3.01.72 1.24-.02 2.03-1.13 2.79-2.25.88-1.29 1.24-2.54 1.26-2.6-.03-.01-2.42-.93-2.45-3.71zM14.08 5.9c.64-.77 1.07-1.85.95-2.92-.92.04-2.03.61-2.69 1.38-.59.68-1.11 1.78-.97 2.83 1.02.08 2.07-.52 2.71-1.29z" />
    </svg>
  );
}
