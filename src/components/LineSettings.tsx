import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Copy, Link2Off, Loader2, MessageCircle, RefreshCw, UserPlus } from 'lucide-react';
import { authedFetch } from '../utils/authedFetch';
import { projectId } from '../utils/supabase/info';
import { kwToast } from '../utils/kwToast';
import { ConfirmDialog } from './ConfirmDialog';
import { isNativeApp } from '../utils/calendarExport';
import { writeCache } from '../utils/dataCache';
import { lineStatusEndpoint } from '../utils/profileSetup';

const API = `https://${projectId}.supabase.co/functions/v1/make-server-04680042/line`;

export type LinePrefs = {
  remind_day_before: boolean; remind_hour_before: boolean; minutes_enabled: boolean;
  approvals_enabled: boolean; join_requests_enabled: boolean; tasks_enabled: boolean;
};
type LineStatus = {
  configured: boolean;
  botName: string;
  friendUrl: string | null;
  linked: boolean;
  active: boolean;
  preferences: LinePrefs;
};
type LinkCode = { code: string; expiresAt: string; friendUrl: string; messageUrl: string };

async function call<T = any>(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET', body?: unknown): Promise<T> {
  const res = await authedFetch(`${API}${path}`, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
  return json as T;
}

// LINE のリンクは、アプリの中では端末に任せて LINE アプリで開く
async function openLine(url: string) {
  if (isNativeApp()) {
    try {
      const m: any = await import('@capacitor/browser');
      if (m?.Browser?.open) { await m.Browser.open({ url }); return; }
    } catch { /* 下へ */ }
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

// 設定の「LINEでできること」に並べる項目
const TALK_ROWS: Array<{ label: string; sub: string }> = [
  { label: '予定の確認', sub: 'チャット画面上で予定を確認することができます。' },
  { label: '未回答の日程調整', sub: '未回答の日程調整やアンケートを確認することができます。' },
  { label: '予定の登録', sub: 'チャット画面上から予定を登録することができます。' },
  { label: '予定のリマインド', sub: '参加予定のスケジュールが近づくと、リマインドが届きます。' },
  { label: '出席', sub: 'LINEのチャット画面から出席ボタンを押すことができます。' },
];

const PREF_ROWS: Array<{ key: keyof LinePrefs; label: string; sub: string }> = [
  { key: 'remind_day_before', label: '参加するイベントのリマインド', sub: '参加する予定の前日20時ごろに届きます' },
  { key: 'remind_hour_before', label: '予定の1時間前', sub: '参加する予定が始まる1時間前ごろに届きます' },
  { key: 'minutes_enabled', label: '議事録のお知らせ', sub: '議事録を登録した人がLINEで知らせたときに届きます' },
  { key: 'approvals_enabled', label: '支出伺いの承認依頼と結果', sub: '承認する人には承認の依頼が、申請した人には承認・却下・決算の結果が届きます' },
  { key: 'join_requests_enabled', label: '参加の申請', sub: '管理者に、団体への参加の申請が届いたことが届きます' },
  { key: 'tasks_enabled', label: 'タスクの期限', sub: '担当している案件のタスクの期限が明日のとき、前日20時ごろにまとめて届きます' },
];

const defaultBody: React.CSSProperties = { gap: 16, overflowY: 'auto', minHeight: 0, maxWidth: 672, width: '100%', margin: '0 auto' };

/**
 * 設定 > LINE連携。
 * 確認コードを LINE の公式アカウントに送ってもらい、本人の LINE と結びつける。届く種類もここで選ぶ。
 */
export function LineLinkSettings({ bodyStyle }: { bodyStyle?: React.CSSProperties }) {
  const [status, setStatus] = useState<LineStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<LinkCode | null>(null);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const linkedRef = useRef(false);

  const load = useCallback(async (quiet = false) => {
    try {
      const s = await call<LineStatus>('/status');
      setStatus(s);
      // ホームの「やること」(プロフィールの登録) が連携の状態をすぐ反映できるよう、端末の控えも書き換える
      writeCache(lineStatusEndpoint(), s);
      setLoadError(false);
      if (s.linked && !linkedRef.current && code) kwToast('LINEと連携しました');
      linkedRef.current = s.linked;
      if (s.linked) setCode(null);
      return s;
    } catch (e) {
      console.error('[LINE]', e);
      if (!quiet) setLoadError(true);
      return null;
    } finally {
      setLoading(false);
    }
  }, [code]);

  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // コードを出している間は、連携できたかを数秒ごとに確かめる
  useEffect(() => {
    if (!code) return;
    const t = window.setInterval(() => {
      if (new Date(code.expiresAt).getTime() < Date.now()) { setCode(null); return; }
      load(true);
    }, 4000);
    const onFocus = () => load(true);
    window.addEventListener('focus', onFocus);
    return () => { window.clearInterval(t); window.removeEventListener('focus', onFocus); };
  }, [code, load]);

  const issueCode = async () => {
    setBusy(true);
    try {
      setCode(await call<LinkCode>('/link-code', 'POST'));
    } catch (e: any) {
      kwToast(e?.message || '確認コードを出せませんでした', 'error');
    } finally {
      setBusy(false);
    }
  };

  const setPref = async (key: keyof LinePrefs, value: boolean) => {
    if (!status) return;
    const prev = status.preferences;
    setStatus({ ...status, preferences: { ...prev, [key]: value } });
    try {
      const r = await call<{ preferences: LinePrefs }>('/preferences', 'PUT', { [key]: value });
      setStatus((s) => (s ? { ...s, preferences: r.preferences } : s));
    } catch {
      setStatus((s) => (s ? { ...s, preferences: prev } : s));
      kwToast('設定を保存できませんでした', 'error');
    }
  };

  const unlink = async () => {
    setConfirmUnlink(false);
    setBusy(true);
    try {
      await call('/link', 'DELETE');
      linkedRef.current = false;
      await load();
      kwToast('LINEとの連携を解除しました');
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
        自分のLINEに、参加する予定のリマインドや議事録のお知らせが届きます。連携していなくても、アプリの通知はこれまでどおり届きます。
      </p>

      {loadError && <div className="kw-note">LINE連携の状態を読み込めませんでした</div>}

      {status && !status.configured && (
        <div className="kw-note">LINE連携は準備中です。使えるようになるまでお待ちください。</div>
      )}

      {status?.configured && !status.linked && (
        <>
          <section className="kw-sec">
            <div className="kw-sec-h"><h2>1. 公式アカウントを友だち追加</h2></div>
            <button type="button" className="kw-btn is-secondary" style={{ width: '100%' }} onClick={() => status.friendUrl && openLine(status.friendUrl)}>
              <UserPlus />{status.botName ? `「${status.botName}」を友だち追加` : '友だち追加'}
            </button>
          </section>

          <section className="kw-sec">
            <div className="kw-sec-h"><h2>2. 確認コードをLINEで送る</h2></div>
            {!code ? (
              <button type="button" className="kw-btn is-primary" style={{ width: '100%' }} disabled={busy} onClick={issueCode}>
                {busy ? <Loader2 className="animate-spin" /> : <MessageCircle />}確認コードを出す
              </button>
            ) : (
              <>
                <div className="kw-card" style={{ background: 'var(--kw-soft)', alignItems: 'center', gap: 6 }}>
                  <span className="kw-sub" style={{ fontSize: 13 }}>確認コード(10分で切れます)</span>
                  <b className="kw-num" style={{ fontSize: 34, letterSpacing: '0.18em' }}>{code.code}</b>
                </div>
                <button type="button" className="kw-btn is-primary" style={{ width: '100%' }} onClick={() => openLine(code.messageUrl)}>
                  <MessageCircle />LINEを開いてコードを送る
                </button>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" className="kw-btn is-tonal is-sm" style={{ flex: 1 }} onClick={async () => kwToast(await copyText(code.code) ? 'コードをコピーしました' : 'コピーできませんでした', 'info')}><Copy />コピー</button>
                  <button type="button" className="kw-btn is-tonal is-sm" style={{ flex: 1 }} disabled={busy} onClick={issueCode}><RefreshCw />出し直す</button>
                </div>
                <p className="kw-sub" style={{ fontSize: 13, lineHeight: 1.7, padding: '0 4px' }}>
                  LINEのトークにコードが入った状態で開くので、そのまま送信してください。連携できると、この画面が自動で切り替わります。
                </p>
              </>
            )}
          </section>
        </>
      )}

      {status?.configured && status.linked && (
        <>
          <div className="kw-group">
            <div className="kw-row">
              <span style={{ display: 'grid', placeItems: 'center', width: 24, flex: 'none', color: status.active ? 'var(--kw-ok)' : 'var(--kw-sub)' }}><CheckCircle2 style={{ width: 20, height: 20 }} /></span>
              <span className="kw-row-main">
                <b>{status.active ? 'LINEと連携しています' : 'LINEで公式アカウントがブロックされています'}</b>
                {!status.active && <span>LINEで友だちに戻すと、また届くようになります</span>}
              </span>
            </div>
          </div>

          <section className="kw-sec">
            <div className="kw-sec-h"><h2>LINEに届くもの</h2></div>
            <div className="kw-group">
              {PREF_ROWS.map((r) => {
                const on = !!status.preferences[r.key];
                return (
                  <div key={r.key} className="kw-row">
                    <span className="kw-row-main"><b>{r.label}</b><span>{r.sub}</span></span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={on}
                      aria-label={r.label}
                      className={`kw-switch${on ? ' is-on' : ''}`}
                      onClick={() => setPref(r.key, !on)}
                    />
                  </div>
                );
              })}
            </div>
          </section>

          <section className="kw-sec">
            <div className="kw-sec-h"><h2>LINEでできること</h2></div>
            <div className="kw-group">
              {TALK_ROWS.map((r) => (
                <div key={r.label} className="kw-row">
                  <span className="kw-row-main"><b>{r.label}</b><span>{r.sub}</span></span>
                </div>
              ))}
            </div>
          </section>

          <div className="kw-group">
            <button type="button" className="kw-row" style={{ width: '100%', textAlign: 'left', color: 'var(--kw-ng)' }} disabled={busy} onClick={() => setConfirmUnlink(true)}>
              <span style={{ display: 'grid', placeItems: 'center', width: 24, flex: 'none', color: 'var(--kw-ng)' }}><Link2Off style={{ width: 20, height: 20 }} /></span>
              <span className="kw-row-main"><b>連携を解除する</b></span>
            </button>
          </div>
        </>
      )}

      <ConfirmDialog
        isOpen={confirmUnlink}
        title="LINEとの連携を解除しますか？"
        message="LINEにお知らせが届かなくなります。アプリの通知はこれまでどおり届きます。"
        confirmText="解除する"
        danger
        onCancel={() => setConfirmUnlink(false)}
        onConfirm={unlink}
      />
    </main>
  );
}

type LineUsage = { configured: boolean; quota: number | null; used: number | null; orgSent: number; members: number; linked: number };

/** 管理者設定 > LINEの送信数 */
export function LineUsageSettings({ organizationId, bodyStyle }: { organizationId: string; bodyStyle?: React.CSSProperties }) {
  const [usage, setUsage] = useState<LineUsage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    let alive = true;
    call<LineUsage>(`/usage/${encodeURIComponent(organizationId)}`)
      .then((u) => { if (alive) setUsage(u); })
      .catch(() => { if (alive) setError(true); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [organizationId]);

  const body = bodyStyle || defaultBody;
  const ratio = usage?.quota && usage.used != null ? Math.min(1, usage.used / usage.quota) : null;

  return (
    <main className="kw-body" style={body}>
      {loading ? (
        <div style={{ display: 'grid', placeItems: 'center', padding: 40 }}><Loader2 className="animate-spin" style={{ width: 24, height: 24, color: 'var(--kw-sub)' }} /></div>
      ) : error || !usage ? (
        <div className="kw-note">送信数を読み込めませんでした</div>
      ) : (
        <>
          {!usage.configured && <div className="kw-note">LINE連携は準備中です</div>}
          <div className="kw-group">
            <div className="kw-row" style={{ flexWrap: 'wrap', rowGap: 10 }}>
              <span className="kw-row-main"><b>今月の送信数</b><span>アプリ全体の合計(上限はすべての団体で共有)</span></span>
              <span className="kw-num" style={{ fontSize: 15, fontWeight: 700 }}>
                {usage.used ?? '—'}{usage.quota != null ? ` / ${usage.quota}通` : '通'}
              </span>
              {ratio != null && (
                <span role="presentation" style={{ flexBasis: '100%', height: 8, borderRadius: 4, background: 'var(--kw-soft)', overflow: 'hidden' }}>
                  <span style={{ display: 'block', height: '100%', width: `${ratio * 100}%`, background: ratio >= 0.9 ? 'var(--kw-ng)' : 'var(--kw-p)' }} />
                </span>
              )}
            </div>
            <div className="kw-row">
              <span className="kw-row-main"><b>この団体から送った数</b><span>今月</span></span>
              <span className="kw-num" style={{ fontSize: 15, fontWeight: 700 }}>{usage.orgSent}通</span>
            </div>
            <div className="kw-row">
              <span className="kw-row-main"><b>LINEと連携しているメンバー</b></span>
              <span className="kw-num" style={{ fontSize: 15, fontWeight: 700 }}>{usage.linked} / {usage.members}人</span>
            </div>
          </div>
          <p className="kw-sub" style={{ fontSize: 13, lineHeight: 1.7, padding: '0 4px' }}>
            1人に1通送るごとに1通と数えます。上限に達すると、その月はLINEで送れなくなります(アプリの通知は届きます)。
          </p>
        </>
      )}
    </main>
  );
}

type LineGroup = { id: string; name: string; active: boolean; linkedAt: string; members: number | null; linkedByName?: string; canUnlink?: boolean };
type GroupCode = { code: string; expiresAt: string; configured: boolean };

/** 設定 > LINEグループ。公式アカウントを入れたグループを、確認コードで団体と結び付ける (団体のメンバーなら誰でも。外せるのは結び付けた人と管理者) */
export function LineGroupSettings({ organizationId, bodyStyle }: { organizationId: string; bodyStyle?: React.CSSProperties }) {
  const [groups, setGroups] = useState<LineGroup[] | null>(null);
  const [configured, setConfigured] = useState(true);
  const [error, setError] = useState(false);
  const [code, setCode] = useState<GroupCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<LineGroup | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await call<{ configured: boolean; groups: LineGroup[] }>(`/groups/${encodeURIComponent(organizationId)}`);
      setConfigured(r.configured);
      setGroups(r.groups || []);
      setError(false);
      return r.groups || [];
    } catch {
      setError(true);
      return null;
    }
  }, [organizationId]);

  useEffect(() => { load(); }, [load]);

  // コードを出している間は、結び付いたかを数秒おきに確かめる
  const countRef = useRef(0);
  useEffect(() => {
    if (!code) return;
    countRef.current = groups?.length ?? 0;
    const t = window.setInterval(async () => {
      if (new Date(code.expiresAt).getTime() < Date.now()) { setCode(null); return; }
      const list = await load();
      if (list && list.length > countRef.current) { setCode(null); kwToast('LINEグループを結び付けました'); }
    }, 4000);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, load]);

  const issueCode = async () => {
    setBusy(true);
    try {
      setCode(await call<GroupCode>(`/groups/${encodeURIComponent(organizationId)}/code`, 'POST'));
    } catch (e: any) {
      kwToast(e?.message || '確認コードを出せませんでした', 'error');
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const g = removing;
    setRemoving(null);
    if (!g) return;
    try {
      await call(`/groups/${encodeURIComponent(organizationId)}/${g.id}`, 'DELETE');
      kwToast('結び付けを外しました');
      load();
    } catch (e: any) {
      kwToast(e?.message || '結び付けを外せませんでした', 'error');
    }
  };

  const body = bodyStyle || defaultBody;

  return (
    <main className="kw-body" style={body}>
      {!configured && <div className="kw-note">LINE連携は準備中です</div>}

      <section className="kw-sec">
        <div className="kw-sec-h"><h2>結び付けたグループ</h2></div>
        {error ? (
          <div className="kw-note">グループを読み込めませんでした</div>
        ) : !groups ? (
          <div style={{ display: 'grid', placeItems: 'center', padding: 24 }}><Loader2 className="animate-spin" style={{ width: 24, height: 24, color: 'var(--kw-sub)' }} /></div>
        ) : groups.length === 0 ? (
          <p className="kw-sub" style={{ padding: '0 4px' }}>まだありません</p>
        ) : (
          <div className="kw-group">
            {groups.map((g) => (
              <div key={g.id} className="kw-row">
                <span className="kw-row-main">
                  <b className="kw-ellip">{g.name}</b>
                  <span>
                    {[!g.active ? '公式アカウントがグループにいません' : g.members != null ? `${g.members}人` : '', g.linkedByName ? `${g.linkedByName}さんが結び付け` : '']
                      .filter(Boolean).join(' ・ ')}
                  </span>
                </span>
                {g.canUnlink && <button type="button" className="kw-btn is-text is-sub" onClick={() => setRemoving(g)}><Link2Off />外す</button>}
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="kw-sec">
        <div className="kw-sec-h"><h2>グループを結び付ける</h2></div>
        <ol className="kw-sub" style={{ fontSize: 14, lineHeight: 1.8, paddingLeft: 22, margin: 0 }}>
          <li>LINEのグループに、KENDAI WORKS の公式アカウントを招待します。</li>
          <li>下のボタンで確認コードを出し、そのグループに送ります。</li>
        </ol>
        {!code ? (
          <button type="button" className="kw-btn is-primary" style={{ width: '100%' }} disabled={busy} onClick={issueCode}>
            {busy ? <Loader2 className="animate-spin" /> : <MessageCircle />}確認コードを出す
          </button>
        ) : (
          <>
            <div className="kw-card" style={{ background: 'var(--kw-soft)', alignItems: 'center', gap: 6 }}>
              <span className="kw-sub" style={{ fontSize: 13 }}>確認コード(10分で切れます)</span>
              <b className="kw-num" style={{ fontSize: 30, letterSpacing: '0.14em' }}>{code.code}</b>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="kw-btn is-tonal is-sm" style={{ flex: 1 }} onClick={async () => kwToast(await copyText(code.code) ? 'コードをコピーしました' : 'コピーできませんでした', 'info')}><Copy />コピー</button>
              <button type="button" className="kw-btn is-tonal is-sm" style={{ flex: 1 }} disabled={busy} onClick={issueCode}><RefreshCw />出し直す</button>
            </div>
          </>
        )}
        <p className="kw-sub" style={{ fontSize: 13, lineHeight: 1.7, padding: '0 4px' }}>
          結び付けたグループでは、次のことができます。
        </p>
        <ul className="kw-sub" style={{ fontSize: 13, lineHeight: 1.7, margin: 0, paddingLeft: 22, listStyle: 'disc' }}>
          <li>「@KENDAI WORKS イベント」と送ると、予定の登録フォームが開くボタンが届きます。</li>
          <li>予定の作成で「LINEグループに出席ボタンを送る」をオンにすると、予定が始まったときに出席ボタンが届きます。押した人の画面で出席が記録され、トークには何も書き込まれません。</li>
          <li>議事録の「LINEで知らせる」で、グループを選んでPDFのリンクを送れます。</li>
        </ul>
        <p className="kw-sub" style={{ fontSize: 13, lineHeight: 1.7, padding: '0 4px' }}>
          グループに送ると、グループの人数分が今月の送信数に数えられます(呼びかけへの返事は数えられません)。
        </p>
      </section>

      <ConfirmDialog
        isOpen={!!removing}
        title="グループとの結び付けを外しますか？"
        message="公式アカウントはそのグループから退出します。もう一度使うときは、招待し直して確認コードを送ってください。"
        confirmText="外す"
        danger
        onCancel={() => setRemoving(null)}
        onConfirm={remove}
      />
    </main>
  );
}
