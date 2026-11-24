import React, { useEffect, useState } from 'react';
import { CalendarPlus, Copy, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { authedFetch } from '../utils/authedFetch';
import { projectId } from '../utils/supabase/info';
import { kwToast } from '../utils/kwToast';
import { ConfirmDialog } from './ConfirmDialog';
import { calendarFeedUrls, type CalendarFeed } from '../utils/calendarFeed';
import { isNativeApp } from '../utils/calendarExport';

const API = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/calendar-feed/settings`;

async function call(method: 'GET' | 'POST' | 'DELETE', body?: unknown): Promise<CalendarFeed | null> {
  const res = await authedFetch(API, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
  return (json?.feed ?? null) as CalendarFeed | null;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* 下へ */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

async function openExternal(url: string) {
  if (isNativeApp()) {
    // webcal:// はアプリの中のブラウザでは開けないので、端末に任せる
    if (url.startsWith('webcal:')) { window.location.href = url; return; }
    try {
      const m: any = await import('@capacitor/browser');
      if (m?.Browser?.open) { await m.Browser.open({ url }); return; }
    } catch { /* 下へ */ }
  }
  if (url.startsWith('webcal:')) window.location.href = url;
  else window.open(url, '_blank', 'noopener,noreferrer');
}

function formatFetched(iso: string | null): string {
  if (!iso) return 'まだありません';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'まだありません';
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 設定 > カレンダーで購読。
 * 人ごとの秘密のURLを作り、端末のカレンダーに登録してもらう。予定の追加・変更・削除が自動で反映される。
 */
export function CalendarFeedSettings() {
  const [feed, setFeed] = useState<CalendarFeed | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [confirm, setConfirm] = useState<'regenerate' | 'stop' | null>(null);

  useEffect(() => {
    let alive = true;
    call('GET')
      .then(f => { if (alive) setFeed(f); })
      .catch(e => { console.error('[CalendarFeed]', e); if (alive) setLoadError(true); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []);

  const run = async (fn: () => Promise<CalendarFeed | null>, done?: string) => {
    setBusy(true);
    try {
      setFeed(await fn());
      if (done) kwToast(done);
    } catch (e) {
      console.error('[CalendarFeed]', e);
      kwToast('うまくいきませんでした。時間をおいてもう一度お試しください', 'error');
    } finally {
      setBusy(false);
    }
  };

  const urls = feed ? calendarFeedUrls(feed.token) : null;
  const body: React.CSSProperties = { gap: 16, overflowY: 'auto', minHeight: 0, maxWidth: 672, width: '100%', margin: '0 auto' };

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
        所属する団体のスケジュールを、スマホやパソコンのカレンダーにまとめて表示します。予定の追加・変更・削除も自動で反映されます。
      </p>

      {loadError && <div className="kw-note">購読の状態を読み込めませんでした</div>}

      {!feed || !urls ? (
        <button type="button" className="kw-btn is-primary" disabled={busy || loadError} onClick={() => run(() => call('POST', {}))}>
          {busy ? <Loader2 className="animate-spin" /> : <CalendarPlus />}購読用のURLを作る
        </button>
      ) : (
        <>
          <section className="kw-sec">
            <div className="kw-sec-h"><h2>カレンダーに登録</h2></div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <button type="button" className="kw-btn is-secondary" style={{ width: '100%' }} onClick={() => openExternal(urls.google)}>Googleカレンダーに登録</button>
              <button type="button" className="kw-btn is-secondary" style={{ width: '100%' }} onClick={() => openExternal(urls.webcal)}>iPhone・Macのカレンダーに登録</button>
            </div>
            <p className="kw-sub" style={{ fontSize: 13, lineHeight: 1.7, padding: '0 4px' }}>
              Googleカレンダーのスマホアプリからは登録できません。ブラウザで開いたGoogleカレンダーに登録すると、スマホにも表示されます。反映はGoogleで数時間〜1日ほど遅れます。
            </p>
          </section>

          <section className="kw-sec">
            <div className="kw-sec-h"><h2>購読用のURL</h2></div>
            <div className="kw-group">
              <div className="kw-row">
                <span className="kw-row-main"><span style={{ overflowWrap: 'anywhere', color: 'var(--kw-text)', fontSize: 13 }}>{urls.https}</span></span>
                <button type="button" className="kw-btn is-tonal is-sm" style={{ flex: 'none' }} onClick={async () => kwToast(await copyText(urls.https) ? 'URLをコピーしました' : 'コピーできませんでした', 'info')}><Copy />コピー</button>
              </div>
            </div>
            <p className="kw-sub" style={{ fontSize: 13, lineHeight: 1.7, padding: '0 4px' }}>
              このURLを知っている人は予定を見られます。人に教えないでください。Outlookなどでは「URLから追加」にこのURLを貼り付けます。
            </p>
          </section>

          <div className="kw-group">
            <div className="kw-row">
              <span className="kw-row-main"><b>参加する予定だけ</b><span>参加者に入っている予定と、自分が作った予定だけを表示</span></span>
              <button
                type="button"
                role="switch"
                aria-checked={feed.onlyParticipating}
                aria-label="参加する予定だけ"
                className={`kw-switch${feed.onlyParticipating ? ' is-on' : ''}`}
                disabled={busy}
                onClick={() => run(() => call('POST', { onlyParticipating: !feed.onlyParticipating }))}
                style={{ opacity: busy ? 0.5 : 1 }}
              />
            </div>
            <div className="kw-row">
              <span className="kw-row-main"><b>カレンダーの最後の読み込み</b></span>
              <span className="kw-sub" style={{ fontSize: 14 }}>{formatFetched(feed.lastFetchedAt)}</span>
            </div>
          </div>

          <div className="kw-group">
            <button type="button" className="kw-row" style={{ width: '100%', textAlign: 'left' }} disabled={busy} onClick={() => setConfirm('regenerate')}>
              <span style={{ display: 'grid', placeItems: 'center', width: 24, flex: 'none', color: 'var(--kw-sub)' }}><RefreshCw style={{ width: 20, height: 20 }} /></span>
              <span className="kw-row-main"><b>URLを作り直す</b></span>
            </button>
            <button type="button" className="kw-row" style={{ width: '100%', textAlign: 'left', color: 'var(--kw-ng)' }} disabled={busy} onClick={() => setConfirm('stop')}>
              <span style={{ display: 'grid', placeItems: 'center', width: 24, flex: 'none', color: 'var(--kw-ng)' }}><Trash2 style={{ width: 20, height: 20 }} /></span>
              <span className="kw-row-main"><b>購読をやめる</b></span>
            </button>
          </div>
        </>
      )}

      <ConfirmDialog
        isOpen={confirm === 'regenerate'}
        title="URLを作り直しますか？"
        message="今のURLは使えなくなります。登録済みのカレンダーには、新しいURLで登録し直してください。"
        confirmText="作り直す"
        danger
        onCancel={() => setConfirm(null)}
        onConfirm={() => { setConfirm(null); run(() => call('POST', { regenerate: true }), '新しいURLを作りました'); }}
      />
      <ConfirmDialog
        isOpen={confirm === 'stop'}
        title="購読をやめますか？"
        message="URLが使えなくなり、登録済みのカレンダーには予定が届かなくなります。カレンダー側の登録は各自で削除してください。"
        confirmText="やめる"
        danger
        onCancel={() => setConfirm(null)}
        onConfirm={() => { setConfirm(null); run(() => call('DELETE'), '購読をやめました'); }}
      />
    </main>
  );
}
