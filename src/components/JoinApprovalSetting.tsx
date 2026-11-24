import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { kwToast } from '../utils/kwToast';
import { fetchJoinSettings, saveJoinSettings } from '../utils/joinRequests';

/**
 * 管理者設定の「参加の承認」。オンにすると、招待コード・招待リンクで参加しようとした人は承認待ちになる。
 * 既定はオフ (いまどおり即参加)。
 */
export function JoinApprovalSetting({ organizationId }: { organizationId: string }) {
  const [on, setOn] = useState<boolean | null>(null);
  const [pending, setPending] = useState(0);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    let alive = true;
    setOn(null);
    setLoadError(false);
    fetchJoinSettings(organizationId)
      .then(s => { if (alive) { setOn(s.approvalRequired); setPending(s.pendingCount); } })
      .catch(() => { if (alive) setLoadError(true); });
    return () => { alive = false; };
  }, [organizationId]);

  const toggle = async () => {
    if (on === null || saving) return;
    const next = !on;
    setSaving(true);
    try {
      await saveJoinSettings(organizationId, next);
      setOn(next);
      kwToast(next ? '参加に承認が必要になりました' : '招待ですぐ参加できるようにしました');
    } catch (e: any) {
      kwToast(e?.message || '設定の保存に失敗しました', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="kw-sec">
      <div className="kw-sec-h"><h2>参加の承認</h2></div>
      <div className="kw-group">
        <div className="kw-row" style={{ minHeight: 64 }}>
          <span className="kw-row-main">
            <b>参加に管理者の承認を必要にする</b>
            <span>{on ? '招待で参加しようとした人は「承認待ち」になります' : '招待コード・招待リンクですぐ参加できます'}</span>
          </span>
          {(on === null && !loadError) || saving ? <Loader2 className="animate-spin" style={{ width: 18, height: 18, color: 'var(--kw-sub)' }} /> : null}
          <button
            type="button"
            role="switch"
            aria-checked={!!on}
            aria-label="参加に管理者の承認を必要にする"
            className={`kw-switch${on ? ' is-on' : ''}`}
            onClick={toggle}
            disabled={on === null || saving}
            style={{ opacity: on === null || saving ? 0.5 : 1 }}
          />
        </div>
      </div>
      {loadError && <div className="kw-note">設定を読み込めませんでした。時間をおいて開き直してください。</div>}
      {on !== null && (
        <p className="kw-sub" style={{ fontSize: 13, padding: '0 4px' }}>
          承認待ちの人はメンバー管理の上に表示され、そこで承認・見送りができます。
          {pending > 0 && <b style={{ color: 'var(--kw-text)' }}>{` いま${pending}人が承認待ちです。`}</b>}
          {!on && pending > 0 && ' オフにしても、承認待ちの人はそのまま残ります。'}
        </p>
      )}
    </section>
  );
}
