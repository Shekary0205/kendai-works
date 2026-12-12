import React, { useEffect, useState } from 'react';
import { CheckCircle2, Link2Off, Loader2 } from 'lucide-react';
import { kwToast } from '../utils/kwToast';
import { ConfirmDialog } from './ConfirmDialog';
import { fetchAppleLink, linkApple, LoginCanceled, unlinkApple, type AppleLinkStatus } from '../utils/nativeLogin';

const defaultBody: React.CSSProperties = { gap: 16, overflowY: 'auto', minHeight: 0, maxWidth: 672, width: '100%', margin: '0 auto' };

/**
 * 設定 > Appleと連携 (iOS アプリだけ)。
 * 連携すると、ログイン画面の「Appleでサインイン」で、メールとパスワードを入れずにログインできる。
 */
export function AppleLinkSettings({ bodyStyle }: { bodyStyle?: React.CSSProperties }) {
  const [status, setStatus] = useState<AppleLinkStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmUnlink, setConfirmUnlink] = useState(false);

  const load = async () => {
    try {
      setStatus(await fetchAppleLink());
      setLoadError(false);
    } catch (e) {
      console.error('[Apple]', e);
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, []);

  const link = async () => {
    setBusy(true);
    try {
      await linkApple();
      await load();
      kwToast('Appleと連携しました');
    } catch (e) {
      if (!(e instanceof LoginCanceled)) kwToast((e as Error)?.message || '連携できませんでした', 'error', 7000);
    } finally {
      setBusy(false);
    }
  };

  const unlink = async () => {
    setConfirmUnlink(false);
    setBusy(true);
    try {
      await unlinkApple();
      await load();
      kwToast('Appleとの連携を解除しました');
    } catch {
      kwToast('解除できませんでした。時間をおいてもう一度お試しください', 'error');
    } finally {
      setBusy(false);
    }
  };

  const body = bodyStyle || defaultBody;

  if (loading) {
    return (
      <main className="kw-body" style={body}>
        <div style={{ display: 'grid', placeItems: 'center', padding: 40 }}><Loader2 className="animate-spin" style={{ width: 24, height: 24, color: 'var(--kw-sub)' }} /></div>
      </main>
    );
  }

  return (
    <main className="kw-body" style={body}>
      <p className="kw-sub" style={{ fontSize: 15, lineHeight: 1.7, padding: '0 4px' }}>
        連携すると、次からログイン画面の「Appleでサインイン」で、メールアドレスとパスワードを入れずにログインできます。
      </p>

      {loadError && <div className="kw-note">連携の状態を読み込めませんでした</div>}

      {status && !status.linked && (
        <button type="button" className="kw-btn is-block kw-apple-login" disabled={busy} onClick={link}>
          {busy ? <Loader2 className="animate-spin" /> : null}Appleと連携する
        </button>
      )}

      {status?.linked && (
        <>
          <div className="kw-group">
            <div className="kw-row">
              <span style={{ display: 'grid', placeItems: 'center', width: 24, flex: 'none', color: 'var(--kw-ok)' }}><CheckCircle2 style={{ width: 20, height: 20 }} /></span>
              <span className="kw-row-main">
                <b>Appleと連携しています</b>
                {status.email && <span style={{ overflowWrap: 'anywhere' }}>{status.email}</span>}
              </span>
            </div>
          </div>
          <div className="kw-group">
            <button type="button" className="kw-row" style={{ width: '100%', textAlign: 'left', color: 'var(--kw-ng)' }} disabled={busy} onClick={() => setConfirmUnlink(true)}>
              <span style={{ display: 'grid', placeItems: 'center', width: 24, flex: 'none', color: 'var(--kw-ng)' }}><Link2Off style={{ width: 20, height: 20 }} /></span>
              <span className="kw-row-main"><b>連携を解除する</b></span>
            </button>
          </div>
          <p className="kw-sub" style={{ fontSize: 13, lineHeight: 1.7, padding: '0 4px' }}>
            解除しても、メールアドレスとパスワードでのログインはこれまでどおり使えます。iPhoneの「設定」の Apple ID の「Appleでサインイン」からも、このアプリの利用を止められます。
          </p>
        </>
      )}

      <ConfirmDialog
        isOpen={confirmUnlink}
        title="Appleとの連携を解除しますか？"
        message="「Appleでサインイン」でログインできなくなります。メールアドレスとパスワードでのログインは使えます。"
        confirmText="解除する"
        danger
        onCancel={() => setConfirmUnlink(false)}
        onConfirm={unlink}
      />
    </main>
  );
}
