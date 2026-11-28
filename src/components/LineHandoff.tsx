import React, { useEffect, useState } from 'react';
import { CheckCircle, Smartphone } from 'lucide-react';
import { createClient } from '../utils/supabase/client';
import { claimLineHandoff, clearPendingHandoff, completeLineLogin, readPendingHandoff, type LineHandoff } from '../utils/lineLogin';
import { kwToast } from '../utils/kwToast';

/**
 * ホーム画面のアプリから LINE でログインしたときの引き継ぎ (utils/lineLogin.ts の説明を参照)。
 *  - LineHandoffWaiting: ホーム画面のアプリ側。番号を出して、Safari で「はい」が押されるのを待つ
 *  - LineHandoffConfirm: Safari 側。番号を見比べて「はい」を押してもらう
 */

const overlay: React.CSSProperties = { position: 'fixed', inset: 0, zIndex: 60, display: 'grid', placeItems: 'center', padding: 20, background: 'var(--kw-bg)' };
const numStyle: React.CSSProperties = { fontSize: 56, fontWeight: 800, letterSpacing: 4, lineHeight: 1.1, color: 'var(--kw-p)' };

export function LineHandoffWaiting() {
  const [handoff, setHandoff] = useState<LineHandoff | null>(() => readPendingHandoff());

  useEffect(() => {
    // アプリに戻ってきたときに、待っている引き継ぎがあるか読み直す
    const re = () => setHandoff(readPendingHandoff());
    window.addEventListener('focus', re);
    document.addEventListener('visibilitychange', re);
    return () => { window.removeEventListener('focus', re); document.removeEventListener('visibilitychange', re); };
  }, []);

  useEffect(() => {
    if (!handoff) return;
    let stopped = false;
    let busy = false;
    const tick = async () => {
      if (stopped || busy || document.visibilityState === 'hidden') return;
      if (!readPendingHandoff()) { setHandoff(null); return; }
      busy = true;
      const r = await claimLineHandoff(handoff.id);
      busy = false;
      if (stopped || r === null) return;
      clearPendingHandoff();
      setHandoff(null);
      if (r === 'gone') { kwToast('LINEでのログインの有効期限が切れました。もう一度お試しください。', 'error', 5000); return; }
      const { error } = await createClient().auth.verifyOtp({ token_hash: r, type: 'magiclink' });
      if (error) kwToast('LINEでのログインに失敗しました。もう一度お試しください。', 'error', 5000);
    };
    tick();
    const t = window.setInterval(tick, 2000);
    return () => { stopped = true; window.clearInterval(t); };
  }, [handoff]);

  if (!handoff) return null;
  const cancel = () => { clearPendingHandoff(); setHandoff(null); };
  return (
    <div className="kw" style={overlay}>
      <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: 28, maxWidth: 400, width: '100%' }} role="status">
        <span className="kw-ic" style={{ width: 56, height: 56 }}><Smartphone style={{ width: 26, height: 26 }} /></span>
        <h2 className="kw-title" style={{ fontSize: 20 }}>Safariでログインを続けてください</h2>
        <p className="kw-sub" style={{ lineHeight: 1.7 }}>Safariに出る番号が、下の番号と同じなら「はい」を押してください。そのあとこのアプリに戻ると、ログインが済んでいます。</p>
        <div style={numStyle} aria-label={`番号 ${handoff.num}`}>{handoff.num}</div>
        <p className="kw-sub" style={{ fontSize: 13 }}>確かめています...</p>
        <button type="button" className="kw-btn is-text" onClick={cancel}>やめる</button>
      </div>
    </div>
  );
}

export function LineHandoffConfirm({ num, search, onDone }: { num: string; search: string; onDone: () => void }) {
  const [phase, setPhase] = useState<'ask' | 'sending' | 'done'>('ask');
  const yes = async () => {
    setPhase('sending');
    const r = await completeLineLogin(search, true);
    if ('handedOff' in r) { setPhase('done'); return; }
    kwToast(('message' in r && r.message) || 'LINEでのログインに失敗しました。もう一度お試しください。', 'error', 6000);
    onDone();
  };
  return (
    <div className="kw" style={overlay}>
      <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: 28, maxWidth: 400, width: '100%' }}>
        {phase === 'done' ? (
          <>
            <span className="kw-ic is-ok" style={{ width: 56, height: 56 }}><CheckCircle style={{ width: 28, height: 28 }} /></span>
            <h2 className="kw-title" style={{ fontSize: 20 }}>ログインできました</h2>
            <p className="kw-sub" style={{ lineHeight: 1.7 }}>ホーム画面の KENDAI WORKS に戻ってください。このページは閉じてかまいません。</p>
          </>
        ) : (
          <>
            <span className="kw-ic" style={{ width: 56, height: 56 }}><Smartphone style={{ width: 26, height: 26 }} /></span>
            <h2 className="kw-title" style={{ fontSize: 20 }}>ホーム画面のアプリでログインしますか</h2>
            <div style={numStyle} aria-label={`番号 ${num}`}>{num}</div>
            <p className="kw-sub" style={{ lineHeight: 1.7 }}>ホーム画面の KENDAI WORKS に出ている番号と同じときだけ「はい」を押してください。自分で「LINEでログイン」を押していないときは「いいえ」を押してください。</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: '100%' }}>
              <button type="button" className="kw-btn is-primary is-block" disabled={phase === 'sending'} onClick={yes}>{phase === 'sending' ? '確かめています...' : 'はい'}</button>
              <button type="button" className="kw-btn is-text" disabled={phase === 'sending'} onClick={onDone}>いいえ</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
