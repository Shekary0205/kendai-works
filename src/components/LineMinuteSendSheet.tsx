import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, MessageCircle, X } from 'lucide-react';
import { authedFetch } from '../utils/authedFetch';
import { projectId } from '../utils/supabase/info';
import { kwToast } from '../utils/kwToast';
import { useAnimatedModal } from '../hooks/useAnimatedModal';

type Target = { key: string; label: string; group?: boolean; members: number; linked: number; already: number; toSend: number };

const API = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/line/minutes`;

/**
 * 議事録を LINE で知らせる送り先を選ぶシート。
 * 届くのは LINE と連携していて、議事録のお知らせをオンにしている人だけ。同じ人には二度送らない。
 */
export function LineMinuteSendSheet({ organizationId, minute, onClose }: {
  organizationId: string;
  minute: { id: string; title: string } | null;
  onClose: () => void;
}) {
  const modal = useAnimatedModal(!!minute, onClose);
  const [targets, setTargets] = useState<Target[] | null>(null);
  const [configured, setConfigured] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState('all');
  const [sending, setSending] = useState(false);
  const [shown, setShown] = useState(minute);
  if (minute && minute !== shown) setShown(minute);

  useEffect(() => {
    if (!minute) return;
    let alive = true;
    setTargets(null);
    setError('');
    setSelected('all');
    authedFetch(`${API}/${encodeURIComponent(organizationId)}/${minute.id}/targets`)
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (!alive) return;
        if (!res.ok) { setError(json?.error || '送り先を読み込めませんでした'); return; }
        setConfigured(!!json.configured);
        setTargets(json.targets || []);
      })
      .catch(() => { if (alive) setError('送り先を読み込めませんでした'); });
    return () => { alive = false; };
  }, [minute, organizationId]);

  if (!modal.render || !shown) return null;
  const current = targets?.find((t) => t.key === selected) || null;

  const send = async () => {
    if (!current || current.toSend === 0) return;
    setSending(true);
    try {
      const res = await authedFetch(`${API}/${encodeURIComponent(organizationId)}/${shown.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targets: [current.key] }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || '');
      if (json.group) {
        if (json.sent > 0) kwToast('LINEグループに知らせました');
        else kwToast('LINEグループに送れませんでした。今月の送信数の上限に達している可能性があります', 'error', 4000);
      } else if (json.failed > 0 && json.sent === 0) kwToast('LINEで送れませんでした。今月の送信数の上限に達している可能性があります', 'error', 4000);
      else if (json.failed > 0) kwToast(`${json.sent}人に送りました。${json.failed}人には送れませんでした`, 'error', 4000);
      else kwToast(`LINEで${json.sent}人に知らせました`);
      modal.requestClose();
    } catch (e: any) {
      kwToast(e?.message || 'LINEで送れませんでした', 'error');
    } finally {
      setSending(false);
    }
  };

  return createPortal(
    <div className={`kw${modal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 60, background: 'transparent' }}>
      <button className="kw-scrim" aria-label="閉じる" onClick={modal.requestClose} />
      <div className="kw-sheet" role="dialog" aria-label="LINEで知らせる" style={{ gap: 16, maxHeight: '90%', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
        <span className="kw-grab" />
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2>LINEで知らせる</h2>
            <span className="kw-sub kw-ellip" style={{ display: 'block' }}>{shown.title}</span>
          </div>
          <button className="kw-icon-btn" style={{ background: 'var(--kw-soft)' }} aria-label="閉じる" onClick={modal.requestClose}><X /></button>
        </div>
        <div className="kw-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {error ? (
            <div className="kw-note">{error}</div>
          ) : !targets ? (
            <div style={{ display: 'grid', placeItems: 'center', padding: 32, color: 'var(--kw-sub)' }}><Loader2 className="animate-spin" /></div>
          ) : (
            <>
              {!configured && <div className="kw-note">LINE連携は準備中です</div>}
              <div className="kw-label" style={{ padding: '0 4px' }}>送り先</div>
              <div className="kw-group" role="radiogroup" aria-label="送り先">
                {targets.map((t) => {
                  const on = selected === t.key;
                  return (
                    <button key={t.key} type="button" role="radio" aria-checked={on} className="kw-row" style={{ width: '100%', textAlign: 'left' }} onClick={() => setSelected(t.key)}>
                      <span className={`kw-radio${on ? ' is-on' : ''}`} />
                      <span className="kw-row-main">
                        <b>{t.label}</b>
                        <span>{t.group
                          ? (t.already > 0 ? 'このグループには送り済みです' : `グループの${t.members}人に届きます(送信数を${t.members}通使います)`)
                          : `${t.members}人のうち、LINEと連携している人 ${t.linked}人${t.already > 0 ? `(送り済み ${t.already}人)` : ''}`}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
              <p className="kw-sub" style={{ fontSize: 13, lineHeight: 1.7, padding: '0 4px' }}>
                題名・日付・内容の一部とアプリへのリンクが届きます。連携していない人には届きません。すでに送った人には送りません。LINEグループに送ると、グループの人数分が今月の送信数に数えられます。
              </p>
            </>
          )}
        </div>
        <button type="button" className="kw-btn is-primary is-block" disabled={!configured || !current || current.toSend === 0 || sending} onClick={send}>
          {sending ? <Loader2 className="animate-spin" /> : <MessageCircle />}
          {current
            ? (current.group
              ? (current.toSend > 0 ? `グループに送る(${current.toSend}通)` : '送り済みです')
              : (current.toSend > 0 ? `${current.toSend}人に送る` : '送れる人がいません'))
            : '送る'}
        </button>
      </div>
    </div>,
    document.body,
  );
}
