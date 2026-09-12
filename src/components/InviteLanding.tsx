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
    <div className="bg-white rounded-2xl shadow-lg p-6">
      <div className="space-y-4">
        {/* 招待バナー */}
        <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-blue-100 rounded-full flex items-center justify-center flex-shrink-0">
              <LinkIcon className="w-5 h-5 text-blue-600" />
            </div>
            <div className="min-w-0">
              <p className="text-sm text-blue-600 font-medium">団体への招待</p>
              <p className="text-blue-900 font-bold break-words">{organizationName}</p>
            </div>
          </div>
        </div>

        <p className="text-gray-700 text-sm text-center">
          この団体に招待されています。参加するにはログインまたは新規登録してください。
        </p>

        <div className="space-y-3">
          <button
            type="button"
            onClick={onLogin}
            className="w-full flex items-center justify-center gap-2 py-3 rounded-lg font-bold text-white"
            style={{ background: 'linear-gradient(to right, var(--color-blue-500), var(--color-indigo-600))' }}
          >
            <LogIn className="w-5 h-5" />
            ログインして参加
          </button>
          <button
            type="button"
            onClick={onRegister}
            className="w-full flex items-center justify-center gap-2 py-3 rounded-lg font-bold border-2 border-blue-200 text-blue-700 bg-white hover:bg-blue-50"
          >
            <UserPlus className="w-5 h-5" />
            新規登録して参加
          </button>
        </div>

        <p className="text-center text-xs text-gray-400">
          すでにアカウントをお持ちの方は「ログイン」、初めての方は「新規登録」を選んでください。
        </p>
      </div>
    </div>
  );
}
