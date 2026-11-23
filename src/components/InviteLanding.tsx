/**
 * 招待ランディング画面
 * - 加入リンク(?invite=...)を未ログインで開いたときに表示する。
 * - 「新規登録に一直線」で既存ユーザーが詰まる問題への対処。団体名を提示し、
 *   「ログインして参加」「新規登録して参加」を明示的に選ばせる。
 * - どちらの経路でも認証後に App.tsx の onAuthStateChange が pendingInviteToken を
 *   使って自動参加するため、選ぶだけで加入できる。
 */
import { Link as LinkIcon, LogIn, UserPlus } from 'lucide-react';

interface InviteLandingProps {
  organizationName: string;
  onLogin: () => void;
  onRegister: () => void;
}

export function InviteLanding({ organizationName, onLogin, onRegister }: InviteLandingProps) {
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

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <button type="button" onClick={onLogin} className="kw-btn is-primary is-block">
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
