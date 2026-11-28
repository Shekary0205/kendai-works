/**
 * ログイン前の画面の部品
 * - AuthWelcome: 開いてすぐの画面。「新規登録」と「ログイン」の大きなボタン2つだけを置く
 *   (はじめての人が新規登録をすぐ見つけられるように。ログインの入力は次の画面 = LoginForm)
 * - AuthBrand: 大学ロゴと「KENDAI WORKS」(スマホのみ。PC では左の AuthSide に出す)
 * - AuthSide: PC (幅1024px以上) の左側。ロゴと名前を中央に置く
 * 見た目は src/styles/auth.css
 */
import { useState } from 'react';
import { UserPlus, LogIn } from 'lucide-react';
import logoImage from 'figma:asset/338bfdeb86299bc349401f922f97a4d9c57b8c84.png';
import { LegalDocumentModal, LegalDocType } from './LegalDocumentModal';

export function AuthBrand() {
  return (
    <div className="kw-auth-brand">
      <img src={logoImage} alt="KENDAI WORKS Logo" />
      <h1>KENDAI WORKS</h1>
    </div>
  );
}

export function AuthSide() {
  return (
    <aside className="kw-auth-side" aria-hidden="true">
      <div className="kw-auth-side-in">
        <img src={logoImage} alt="" />
        <div className="kw-auth-side-name">KENDAI WORKS</div>
      </div>
    </aside>
  );
}

interface AuthWelcomeProps {
  onRegister: () => void;
  onLogin: () => void;
}

export function AuthWelcome({ onRegister, onLogin }: AuthWelcomeProps) {
  const [openDoc, setOpenDoc] = useState<LegalDocType | null>(null);
  return (
    <div className="kw kw-auth-welcome">
      {/* 上: ロゴ (ボタンのすぐ上に寄せる) / 中央: ボタン2つ / 下: 規約のリンク。上と下を同じ高さにしてボタンを画面の真ん中に置く */}
      <div className="kw-auth-welcome-top">
        <AuthBrand />
        <h2 className="kw-auth-hello">ようこそ</h2>
      </div>
      <div className="kw-auth-choices">
        <button type="button" onClick={onRegister} className="kw-btn is-primary is-block kw-auth-choice">
          <UserPlus />
          <span><b>新規登録</b><small>はじめての方はこちら</small></span>
        </button>
        <button type="button" onClick={onLogin} className="kw-btn is-white is-block kw-auth-choice">
          <LogIn />
          <span><b>ログイン</b><small>アカウントをお持ちの方</small></span>
        </button>
      </div>

      {/* 利用規約・プライバシーポリシー */}
      <div className="kw-auth-welcome-bottom">
        <div className="kw-auth-legal">
          <button type="button" onClick={() => setOpenDoc('terms')} className="kw-btn is-text is-sub">利用規約</button>
          <span className="kw-sub">・</span>
          <button type="button" onClick={() => setOpenDoc('privacy')} className="kw-btn is-text is-sub">プライバシーポリシー</button>
        </div>
      </div>

      {openDoc && <LegalDocumentModal type={openDoc} onClose={() => setOpenDoc(null)} />}
    </div>
  );
}
