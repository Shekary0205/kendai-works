import React, { useEffect, useState } from 'react';
import { Mail, Lock, Link } from 'lucide-react';
import { LegalDocumentModal, LegalDocType } from './LegalDocumentModal';
import { fetchLineLoginConfig, startLineLogin } from '../utils/lineLogin';
import { kwToast } from '../utils/kwToast';

// ログイン画面を読み込んだ時点で LINE ログインの設定を読み始める
fetchLineLoginConfig();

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
  // LINE でログイン。設定はサーバーから読むが、読み終わるのを待たずに最初から出しておく
  // (読んだ結果、使えない設定だったときだけ隠す)
  const [lineHidden, setLineHidden] = useState(false);
  const [lineStarting, setLineStarting] = useState(false);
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
    <div className="kw" style={{ background: 'transparent', overflow: 'visible', width: '100%', maxWidth: 480, margin: '0 auto' }}>
      <div className="kw-card">
        <h2 style={{ fontSize: 22, fontWeight: 700 }}>ログイン</h2>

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

        {/* LINE でログイン (LINE 連携を済ませた人だけ使える) */}
        {!lineHidden && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="kw-sub" style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 13 }}>
              <span style={{ flex: 1, height: 1, background: 'var(--kw-line)' }} />
              または
              <span style={{ flex: 1, height: 1, background: 'var(--kw-line)' }} />
            </div>
            <button
              type="button"
              className="kw-btn is-block kw-line-login"
              disabled={lineStarting}
              onClick={onLineLogin}
            >
              <LineMark />
              {lineStarting ? 'LINEを開いています...' : 'LINEでログイン'}
            </button>
          </div>
        )}

        {/* 新規登録リンク */}
        <div style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
          <span className="kw-sub">アカウントをお持ちでない方は</span>
          <button type="button" onClick={onSwitchToRegister} className="kw-btn is-text">
            新規登録
          </button>
        </div>
      </div>

      {/* 利用規約・プライバシーポリシー */}
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 4, marginTop: 8 }}>
        <button type="button" onClick={() => setOpenDoc('terms')} className="kw-btn is-text is-sub">
          利用規約
        </button>
        <span className="kw-sub">・</span>
        <button type="button" onClick={() => setOpenDoc('privacy')} className="kw-btn is-text is-sub">
          プライバシーポリシー
        </button>
      </div>

      {openDoc && (
        <LegalDocumentModal type={openDoc} onClose={() => setOpenDoc(null)} />
      )}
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
