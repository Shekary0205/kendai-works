/**
 * 招待ランディング画面
 * - 加入リンク(?invite=...)を未ログインで開いたときに表示する。
 * - 「新規登録に一直線」で既存ユーザーが詰まる問題への対処。団体名を提示し、
 *   「ログインして参加」「新規登録して参加」を明示的に選ばせる。
 * - どちらの経路でも認証後に App.tsx の onAuthStateChange が pendingInviteToken を
 *   使って自動参加するため、選ぶだけで加入できる。
 */
import { ExternalLink, Link as LinkIcon, LogIn, UserPlus } from 'lucide-react';
import { buildInviteUrl, isLineInAppBrowser } from '../utils/inviteLink';

interface InviteLandingProps {
  organizationName: string;
  /** 招待のトークン (LINE の中で開いたとき、ふだんのブラウザで開き直すのに使う) */
  token?: string;
  onLogin: () => void;
  onRegister: () => void;
}

export function InviteLanding({ organizationName, token, onLogin, onRegister }: InviteLandingProps) {
  // LINE のトークから開くと LINE の中のブラウザになり、ふだんのブラウザやホーム画面のアプリとは
  // ログイン状態が別になる。ふだんのブラウザで開き直せるようにする
  const inLine = isLineInAppBrowser();
  const openInBrowser = () => {
    if (token) window.location.href = buildInviteUrl(token);
  };
  return (
    <div className="kw" style={{ background: 'transparent', overflow: 'visible', width: '100%', maxWidth: 480, margin: '0 auto' }}>
      <div className="kw-card">
        {/* 招待バナー */}
        <div className="kw-note is-info">
          <LinkIcon />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12, fontWeight: 600 }}>団体への招待</div>
            <div style={{ fontWeight: 700, wordBreak: 'break-word' }}>{organizationName}</div>
          </div>
        </div>

        {inLine && token && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <p className="kw-sub" style={{ fontSize: 14 }}>
              LINEの中で開いています。ふだんのブラウザで開くと、いつものログインのまま参加できます。
            </p>
            <button type="button" onClick={openInBrowser} className="kw-btn is-primary is-block">
              <ExternalLink />
              ふだんのブラウザで開く
            </button>
            <p className="kw-sub" style={{ fontSize: 12 }}>
              開かないときは、画面の「…」メニューから「ブラウザで開く」を選んでください。
            </p>
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <button type="button" onClick={onLogin} className={`kw-btn ${inLine && token ? 'is-secondary' : 'is-primary'} is-block`}>
            <LogIn />
            ログインして参加
          </button>
          <button type="button" onClick={onRegister} className="kw-btn is-secondary is-block">
            <UserPlus />
            新規登録して参加
          </button>
        </div>
      </div>
    </div>
  );
}
