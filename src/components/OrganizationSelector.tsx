import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, Loader2, X } from 'lucide-react';
import { ConfirmDialog } from './ConfirmDialog';
import { OrgIcon } from './OrgIcon';
import { useIOSPWA } from '../hooks/useIOSPWA';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { createClient } from '../utils/supabase/client';
import { projectId } from '../utils/supabase/info';
import { kwToast } from '../utils/kwToast';

interface Organization {
  id: string;
  name: string;
  role?: 'admin' | 'member';
}

interface PendingJoin {
  organizationId: string;
  organizationName: string;
  requestedAt: string;
}

interface OrganizationSelectorProps {
  userOrganizations: Organization[];
  onSelectOrganization: (organization: Organization) => void | Promise<void>;
  onOrganizationCreated: (organization: Organization) => void;
  onLogout: () => void;
  userName: string;
  /** 承認待ちだった団体の申請が無くなった (承認された) ときに呼ぶ。所属団体の一覧を取り直す */
  onPendingResolved?: () => void | Promise<void>;
}

export function OrganizationSelector({
  userOrganizations,
  onSelectOrganization,
  onOrganizationCreated,
  onLogout,
  userName,
  onPendingResolved,
}: OrganizationSelectorProps) {
  const [selectedOrg, setSelectedOrg] = useState<string | null>(null);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newOrgName, setNewOrgName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [showJoinModal, setShowJoinModal] = useState(false);
  const [inviteCode, setInviteCode] = useState('');
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState('');

  const [transitioning, setTransitioning] = useState(false);
  const [transitioningOrgName, setTransitioningOrgName] = useState('');
  const { isIOSPWA, viewportHeight } = useIOSPWA();
  const supabase = createClient();
  const createModal = useAnimatedModal(showCreateModal, () => setShowCreateModal(false));
  const joinModal = useAnimatedModal(showJoinModal, () => setShowJoinModal(false));

  // 承認制の団体に申請して、管理者の承認を待っているもの
  const [pendingJoins, setPendingJoins] = useState<PendingJoin[]>([]);
  const [cancelTarget, setCancelTarget] = useState<PendingJoin | null>(null);
  const [cancelling, setCancelling] = useState(false);

  const loadPendingJoins = useCallback(async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/join-requests`,
        { headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      if (!res.ok) return;
      const json = await res.json();
      if (Array.isArray(json.requests)) setPendingJoins(json.requests);
    } catch (e) {
      console.warn('Load pending join requests failed:', e);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { loadPendingJoins(); }, [loadPendingJoins]);

  // 承認待ちがある間は、承認されたらすぐ団体が出るように 20 秒ごと・アプリに戻ったときに確かめる
  // (以前は団体選択画面を開いたときに一度取るだけで、アプリを開き直すまで承認が反映されなかった)
  const pendingIdsRef = React.useRef<Set<string>>(new Set());
  useEffect(() => {
    const prev = pendingIdsRef.current;
    const now = new Set(pendingJoins.map(p => p.organizationId));
    pendingIdsRef.current = now;
    const resolved = Array.from(prev).some(id => !now.has(id));
    if (resolved && onPendingResolved) onPendingResolved();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingJoins]);
  const hasPending = pendingJoins.length > 0;
  useEffect(() => {
    if (!hasPending) return;
    const onVisible = () => { if (document.visibilityState === 'visible') loadPendingJoins(); };
    const timer = window.setInterval(onVisible, 20000);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [hasPending, loadPendingJoins]);

  const handleCancelPending = async () => {
    if (!cancelTarget) return;
    setCancelling(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const res = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/users/join-requests/${encodeURIComponent(cancelTarget.organizationId)}`,
        { method: 'DELETE', headers: { 'Authorization': `Bearer ${session.access_token}` } }
      );
      if (res.ok) {
        pendingIdsRef.current.delete(cancelTarget.organizationId); // 取り下げは承認ではない
        setPendingJoins(list => list.filter(p => p.organizationId !== cancelTarget.organizationId));
        kwToast('参加の申請を取り下げました');
      } else {
        kwToast('取り下げに失敗しました', 'error');
      }
    } catch {
      kwToast('取り下げに失敗しました', 'error');
    } finally {
      setCancelling(false);
      setCancelTarget(null);
    }
  };

  const handleSelectOrganization = async (org: Organization) => {
    setSelectedOrg(org.id);
    setTransitioningOrgName(org.name);
    setTransitioning(true);
    // 親側（App.tsx）でデータをプリフェッチするため、awaitで待つ
    await onSelectOrganization(org);
    // 万が一ダッシュボード遷移後もこのコンポーネントが残っているケースに備えて
    setTransitioning(false);
  };

  const handleLogoutClick = () => {
    setShowLogoutConfirm(true);
  };

  const handleConfirmLogout = () => {
    setShowLogoutConfirm(false);
    onLogout();
  };

  const handleCancelLogout = () => {
    setShowLogoutConfirm(false);
  };

  const handleCreateOrganization = async () => {
    if (!newOrgName.trim()) {
      setCreateError('団体名を入力してください');
      return;
    }

    if (newOrgName.trim().length > 50) {
      setCreateError('団体名は50文字以内で入力してください');
      return;
    }

    setCreating(true);
    setCreateError('');

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        setCreateError('認証エラーが発生しました');
        setCreating(false);
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/create`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name: newOrgName.trim() }),
        }
      );

      const result = await response.json();

      if (response.ok && result.success) {
        setShowCreateModal(false);
        setNewOrgName('');
        onOrganizationCreated(result.organization);
      } else {
        setCreateError(result.error || '団体の作成に失敗しました');
      }
    } catch (error) {
      console.error('Create organization error:', error);
      setCreateError('団体の作成に失敗しました');
    } finally {
      setCreating(false);
    }
  };

  const handleJoinOrganization = async () => {
    const code = inviteCode.trim();
    if (!code) {
      setJoinError('招待コードを入力してください');
      return;
    }
    // 既に加入済みかチェック（同名/同IDの重複加入を避ける軽いガード）
    setJoining(true);
    setJoinError('');
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) {
        setJoinError('認証エラーが発生しました');
        setJoining(false);
        return;
      }

      const response = await fetch(
        `https://${projectId}.supabase.co/functions/v1/make-server-04680042/organizations/join`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ inviteCode: code }),
        }
      );

      const result = await response.json();

      if (response.ok && result.pending) {
        // 承認制の団体: 管理者の承認を待つ
        setShowJoinModal(false);
        setInviteCode('');
        kwToast(result.message || '参加を申請しました。管理者の承認をお待ちください', 'info', 4000);
        loadPendingJoins();
        return;
      }

      if (response.ok && result.success && result.organization) {
        // 既にリストにある場合は重複追加しない
        const already = userOrganizations.some(o => o.id === result.organization.id);
        setShowJoinModal(false);
        setInviteCode('');
        if (already) {
          setJoinError('');
          kwToast('すでにこの団体に参加しています');
          return;
        }
        onOrganizationCreated({
          id: result.organization.id,
          name: result.organization.name,
          role: 'member',
        });
      } else {
        setJoinError(result.error || '団体への参加に失敗しました');
      }
    } catch (error) {
      console.error('Join organization error:', error);
      setJoinError('団体への参加に失敗しました');
    } finally {
      setJoining(false);
    }
  };

  const errStyle: React.CSSProperties = { color: 'var(--kw-ng)', fontSize: 13, fontWeight: 600, padding: '0 4px' };

  return (
    <div
      className="kw"
      style={{
        minHeight: isIOSPWA ? `${viewportHeight}px` : '100dvh',
        overflow: 'visible',
        paddingTop: 'env(safe-area-inset-top, 0px)',
        paddingBottom: 'env(safe-area-inset-bottom, 0px)',
      }}
    >
      {/* 団体遷移時のロードオーバーレイ */}
      {transitioning && (
        <div
          style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'var(--kw-bg)', display: 'grid', placeItems: 'center', animation: 'kw-fade-in .2s ease both' }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, padding: '0 32px', textAlign: 'center' }}>
            <Loader2 className="animate-spin" style={{ width: 40, height: 40, color: 'var(--kw-p)' }} />
            <h2 style={{ fontSize: 20, fontWeight: 700 }}>{transitioningOrgName}</h2>
            <p className="kw-sub">データを読み込んでいます...</p>
            <p className="kw-sub">少々お待ちください</p>
          </div>
        </div>
      )}

      <header className="kw-top" style={{ justifyContent: 'flex-end', maxWidth: 480, width: '100%', margin: '0 auto' }}>
        <button className="kw-btn is-text is-sub" style={{ marginRight: 8 }} onClick={handleLogoutClick}>
          ログアウト
        </button>
      </header>

      <main className="kw-body" style={{ gap: 24, maxWidth: 480, width: '100%', margin: '0 auto' }}>
        <div style={{ padding: '0 4px' }}>
          <span className="kw-sub" style={{ fontSize: 14 }}>こんにちは、{userName}さん</span>
          <h1 className="kw-title">団体を選択</h1>
        </div>

        <div className="kw-sec">
          <div className="kw-sec-h"><h2>所属団体</h2></div>
          {userOrganizations.length === 0 ? (
            <div className="kw-card" style={{ alignItems: 'center', padding: '28px 20px' }}>
              <p className="kw-sub" style={{ fontSize: 15 }}>所属している団体がありません</p>
              <p className="kw-sub" style={{ fontSize: 13, textAlign: 'center' }}>
                下の「新しい団体を作成」から自分の団体を作るか、招待コードで参加してください
              </p>
            </div>
          ) : (
            <div className="kw-group">
              {userOrganizations.map((org) => (
                <button
                  key={org.id}
                  className="kw-row kw-press"
                  style={{ minHeight: 72, background: selectedOrg === org.id ? 'var(--kw-p-soft)' : undefined }}
                  onClick={() => handleSelectOrganization(org)}
                >
                  <OrgIcon organizationId={org.id} organizationName={org.name} style={{ width: 44, height: 44 }} />
                  <span className="kw-row-main">
                    <b className="kw-ellip" style={{ fontSize: 16 }}>{org.name}</b>
                  </span>
                  {org.role && (
                    <span className={`kw-pill${org.role === 'admin' ? ' is-info' : ''}`}>
                      {org.role === 'admin' ? '管理者' : 'メンバー'}
                    </span>
                  )}
                  <ChevronRight className="kw-chev" />
                </button>
              ))}
            </div>
          )}
        </div>

        {pendingJoins.length > 0 && (
          <div className="kw-sec">
            <div className="kw-sec-h"><h2>承認待ち</h2></div>
            <div className="kw-group">
              {pendingJoins.map((p) => (
                <div key={p.organizationId} className="kw-row" style={{ minHeight: 72 }}>
                  <span className="kw-avatar" style={{ width: 44, height: 44 }} aria-hidden="true">
                    {Array.from((p.organizationName || '').trim())[0] ?? ''}
                  </span>
                  <span className="kw-row-main">
                    <b className="kw-ellip" style={{ fontSize: 16 }}>{p.organizationName}</b>
                    <span className="kw-sub">管理者が承認すると使えるようになります</span>
                  </span>
                  <button className="kw-btn is-text is-sub" style={{ flex: 'none' }} onClick={() => setCancelTarget(p)}>
                    取り下げる
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </main>

      <div
        className="kw-actionbar"
        style={{
          flexDirection: 'column',
          position: 'sticky',
          bottom: 0,
          zIndex: 2,
          maxWidth: 480,
          width: '100%',
          margin: '0 auto',
          background: 'linear-gradient(to top, var(--kw-bg) 70%, transparent)',
        }}
      >
        <button
          className="kw-btn is-primary"
          style={{ flex: 'none' }}
          onClick={() => {
            setShowJoinModal(true);
            setInviteCode('');
            setJoinError('');
          }}
        >
          団体へ加入（招待コード）
        </button>
        <button
          className="kw-btn is-white"
          style={{ flex: 'none' }}
          onClick={() => {
            setShowCreateModal(true);
            setNewOrgName('');
            setCreateError('');
          }}
        >
          新しい団体を作成
        </button>
      </div>

      {/* 団体作成シート */}
      {createModal.render && createPortal(
        <div className={`kw${createModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={createModal.requestClose} disabled={creating} />
          <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 style={{ flex: 1 }}>新しい団体を作成</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={createModal.requestClose} disabled={creating}>
                <X />
              </button>
            </div>
            <div className="kw-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div className="kw-field">
                <div className="kw-label">団体名<span className="kw-req">必須</span></div>
                <input
                  type="text"
                  className="kw-input"
                  value={newOrgName}
                  onChange={(e) => {
                    setNewOrgName(e.target.value);
                    setCreateError('');
                  }}
                  placeholder="例: サークル名、会社名など"
                  disabled={creating}
                  maxLength={50}
                />
                <span className="kw-hint kw-num" style={{ textAlign: 'right' }}>{newOrgName.length} / 50</span>
              </div>
              {createError && <p style={errStyle}>{createError}</p>}
            </div>
            <button
              className="kw-btn is-primary is-block"
              onClick={handleCreateOrganization}
              disabled={creating || !newOrgName.trim()}
            >
              {creating ? (
                <>
                  <Loader2 className="animate-spin" />
                  作成中...
                </>
              ) : (
                '作成する'
              )}
            </button>
          </div>
        </div>,
        document.body
      )}

      {/* 団体へ加入シート */}
      {joinModal.render && createPortal(
        <div className={`kw${joinModal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'transparent' }}>
          <button className="kw-scrim" aria-label="閉じる" onClick={joinModal.requestClose} disabled={joining} />
          <div className="kw-sheet" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
            <span className="kw-grab" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <h2 style={{ flex: 1 }}>団体へ加入</h2>
              <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={joinModal.requestClose} disabled={joining}>
                <X />
              </button>
            </div>
            <div className="kw-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div className="kw-field">
                <div className="kw-label">招待コード<span className="kw-req">必須</span></div>
                <input
                  type="text"
                  className="kw-input"
                  style={{ letterSpacing: '0.15em', fontFamily: 'ui-monospace, monospace' }}
                  value={inviteCode}
                  onChange={(e) => {
                    setInviteCode(e.target.value.toUpperCase());
                    setJoinError('');
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !(e.nativeEvent as any).isComposing && inviteCode.trim() && !joining) {
                      e.preventDefault();
                      handleJoinOrganization();
                    }
                  }}
                  placeholder="例: ABC12345"
                  autoCapitalize="characters"
                  autoComplete="off"
                  disabled={joining}
                  maxLength={32}
                />
              </div>
              {joinError && <p style={errStyle}>{joinError}</p>}
            </div>
            <button
              className="kw-btn is-primary is-block"
              onClick={handleJoinOrganization}
              disabled={joining || !inviteCode.trim()}
            >
              {joining ? (
                <>
                  <Loader2 className="animate-spin" />
                  参加中...
                </>
              ) : (
                '参加する'
              )}
            </button>
          </div>
        </div>,
        document.body
      )}

      <ConfirmDialog
        isOpen={!!cancelTarget}
        title="申請を取り下げますか？"
        message={cancelTarget ? `${cancelTarget.organizationName}への参加の申請を取り下げます。もう一度参加するには、招待コードか招待リンクが必要です。` : ''}
        confirmText={cancelling ? '取り下げ中...' : '取り下げる'}
        cancelText="キャンセル"
        onConfirm={handleCancelPending}
        onCancel={() => { if (!cancelling) setCancelTarget(null); }}
      />

      <ConfirmDialog
        isOpen={showLogoutConfirm}
        title="ログアウト確認"
        message="ログアウトしますか？"
        confirmText="ログアウト"
        cancelText="キャンセル"
        onConfirm={handleConfirmLogout}
        onCancel={handleCancelLogout}
      />
    </div>
  );
}
