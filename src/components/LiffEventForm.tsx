import React, { useEffect, useRef, useState } from 'react';
import { CalendarPlus, Check, CheckCircle, UserCheck } from 'lucide-react';
import { projectId, publicAnonKey } from '../utils/supabase/info';
import { fetchLineLoginConfig } from '../utils/lineLogin';
import { kwToast } from '../utils/kwToast';
import { LiffNotes } from './LiffNotes';

/**
 * LINE のトーク画面の上に開く予定の登録フォーム (LIFF, /liff/event)。
 * アプリのログインは使わず、LINE の ID トークンでサーバーが本人 (LINE 連携済みの人) を確かめる。
 * 登録した予定は、トークで「予定 12/5 18:00 練習」と送ったときと同じく、本人を参加者にする。
 *
 * ?a=attend&e=予定ID で開いたときは出席の画面になる (グループの出席ボタン)。押した人の画面にだけ結果を出し、
 * グループのトークには何も書き込まない。?o=団体ID は登録フォームの団体を選んでおく (グループの「イベント」)。
 * ?g=グループID は開いたグループ。出席ボタンを送る設定をオンにして、送り先にそのグループだけを選んでおく。
 * ?a=notes / note-new / note で開いたときは、グループのノート (LiffNotes) になる。
 * ?k=鍵 はグループの登録ボタンごとの鍵。そのボタンで登録できるのは1回だけで、使われたあとに開くと登録された予定名を出す。
 */

const API = `https://${projectId}.supabase.co/functions/v1/make-server-04680042`;
const LIFF_SDK = 'https://static.line-scdn.net/liff/edge/2/sdk.js';
export const LIFF_EVENT_PATH = '/liff/event';

export function isLiffEventPath(pathname: string): boolean {
  return pathname.replace(/\/+$/, '') === LIFF_EVENT_PATH;
}

type Liff = {
  init: (o: { liffId: string }) => Promise<void>;
  isLoggedIn: () => boolean;
  isInClient: () => boolean;
  login: (o?: { redirectUri?: string }) => void;
  getIDToken: () => string | null;
  closeWindow: () => void;
  openWindow: (o: { url: string; external?: boolean }) => void;
  getContext?: () => { type?: string } | null;
  sendMessages?: (messages: unknown[]) => Promise<void>;
};

const NOTE_MODES = ['notes', 'note-new', 'note'];

let sdkPromise: Promise<Liff> | null = null;
function loadLiffSdk(): Promise<Liff> {
  const w = window as unknown as { liff?: Liff };
  if (w.liff) return Promise.resolve(w.liff);
  if (!sdkPromise) {
    sdkPromise = new Promise<Liff>((resolve, reject) => {
      const s = document.createElement('script');
      s.src = LIFF_SDK;
      s.async = true;
      s.onload = () => (w.liff ? resolve(w.liff) : reject(new Error('liff missing')));
      s.onerror = () => { sdkPromise = null; reject(new Error('liff sdk load failed')); };
      document.head.appendChild(s);
    });
  }
  return sdkPromise;
}

// 日本時間の今日 (YYYY-MM-DD) と、次のちょうどの時刻
function jstNow() {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  return { date: d.toISOString().slice(0, 10), hour: d.getUTCHours() };
}
const pad = (n: number) => String(n).padStart(2, '0');
function addHour(t: string): string {
  const [h, m] = t.split(':').map(Number);
  return `${pad((h + 1) % 24)}:${pad(m || 0)}`;
}
function defaultTimes() {
  const { date, hour } = jstNow();
  const start = hour >= 23 ? '18:00' : `${pad(hour + 1)}:00`;
  return { date, start, end: addHour(start) };
}

type Org = { id: string; name: string };
type LineGroup = { id: string; name: string };
type Phase = 'loading' | 'ready' | 'done' | 'error' | 'attended' | 'notLinked' | 'used';
type UsedEvent = { title: string; date: string; startTime: string; endTime: string } | null;

async function postJson(path: string, body: unknown) {
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${publicAnonKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

export function LiffEventForm() {
  const liffRef = useRef<Liff | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [errorText, setErrorText] = useState('');
  const [orgs, setOrgs] = useState<Org[]>([]);
  const init = defaultTimes();
  const [orgId, setOrgId] = useState('');
  const [title, setTitle] = useState('');
  const [date, setDate] = useState(init.date);
  const [startTime, setStartTime] = useState(init.start);
  const [endTime, setEndTime] = useState(init.end);
  const [location, setLocation] = useState('');
  // 全員参加 (団体のメンバー全員を参加者にする)。オフなら登録した本人だけ
  const [everyone, setEveryone] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<{ title: string; date: string; startTime: string; endTime: string; org: string } | null>(null);
  const [attendMode, setAttendMode] = useState(() => new URLSearchParams(window.location.search).get('a') === 'attend');
  const [attendTitle, setAttendTitle] = useState('');
  // ノート (a=notes / note-new / note) で開いたとき
  const [noteStart, setNoteStart] = useState<{ a: string; g: string; n: string } | null>(null);
  const [liffId, setLiffId] = useState('');
  // 団体ごとの結び付けたLINEグループと、出席ボタンを送るかどうか・送り先
  const [groupsByOrg, setGroupsByOrg] = useState<Record<string, LineGroup[]>>({});
  const [fromGroup, setFromGroup] = useState('');
  const [groupAttend, setGroupAttend] = useState(false);
  const [groupPick, setGroupPick] = useState<string[]>([]);
  // グループの登録ボタン (1回限り) の鍵と、使われたときに登録された予定
  const [buttonKey, setButtonKey] = useState('');
  const [usedEvent, setUsedEvent] = useState<UsedEvent>(null);
  const lineGroups = groupsByOrg[orgId] || [];

  useEffect(() => {
    const prev = document.title;
    document.title = attendMode ? '出席 | KENDAI WORKS' : '予定を登録 | KENDAI WORKS';
    return () => { document.title = prev; };
  }, [attendMode]);

  useEffect(() => {
    let cancelled = false;
    const fail = (msg: string) => { if (!cancelled) { setErrorText(msg); setPhase('error'); } };
    (async () => {
      const config = await fetchLineLoginConfig();
      if (!config) return fail('読み込めませんでした。電波の良いところで、開き直してください。');
      if (!config.loginEnabled || !config.liffId) return fail('予定の登録フォームは準備中です。トークで「予定 12/5 18:00 練習」のように送ると登録できます。');
      let liff: Liff;
      try {
        liff = await loadLiffSdk();
        await liff.init({ liffId: config.liffId });
      } catch (e) {
        console.error('LIFF init error:', e);
        return fail('フォームを開けませんでした。LINEのトーク画面から開き直してください。');
      }
      liffRef.current = liff;
      setLiffId(config.liffId);
      // LINE の外 (普段のブラウザ) で開いたときは、LINE でログインしてから戻ってくる
      if (!liff.isLoggedIn()) { liff.login({ redirectUri: window.location.href }); return; }
      const idToken = liff.getIDToken();
      if (!idToken) return fail('LINEの確認ができませんでした。フォームを閉じて、開き直してください。');
      // LIFF の URL に付けた値は、init のあとで URL に入る
      const params = new URLSearchParams(window.location.search);
      const mode = params.get('a') || '';
      if (NOTE_MODES.includes(mode)) {
        setNoteStart({ a: mode, g: params.get('g') || '', n: params.get('n') || '' });
        return;
      }
      if (params.get('a') === 'attend') {
        setAttendMode(true);
        try {
          const r = await postJson('/line/liff/attend', { idToken, eventId: params.get('e') || '' });
          if (cancelled) return;
          if (r.status === 404 && r.data?.code === 'not_linked') { setPhase('notLinked'); return; }
          if (!r.ok || !r.data?.success) return fail(r.data?.message || r.data?.error || '出席を記録できませんでした。アプリから出席してください。');
          setAttendTitle(typeof r.data?.title === 'string' ? r.data.title : '');
          setPhase('attended');
        } catch {
          fail('通信できませんでした。電波の良いところで、もう一度お試しください。');
        }
        return;
      }
      try {
        const k = params.get('k') || '';
        setButtonKey(k);
        const r = await postJson('/line/liff/orgs', k ? { idToken, buttonKey: k } : { idToken });
        if (cancelled) return;
        if (r.data?.code === 'button_used') { setUsedEvent(r.data?.used || null); setPhase('used'); return; }
        if (!r.ok) return fail(r.data?.error || '団体を読み込めませんでした。');
        const list: Org[] = Array.isArray(r.data?.organizations) ? r.data.organizations : [];
        if (list.length === 0) return fail('団体に参加していないため、予定を登録できません。');
        if (cancelled) return;
        const groups: Record<string, LineGroup[]> = r.data?.lineGroups && typeof r.data.lineGroups === 'object' ? r.data.lineGroups : {};
        const wanted = params.get('o');
        const firstOrg = list.find((o) => o.id === wanted)?.id || list[0].id;
        const g = params.get('g') || '';
        setOrgs(list);
        setGroupsByOrg(groups);
        setFromGroup(g);
        setOrgId(firstOrg);
        applyGroupDefault(firstOrg, groups, g);
        setPhase('ready');
      } catch {
        fail('通信できませんでした。電波の良いところで、開き直してください。');
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // 開いたグループがその団体のものなら、送る設定をオンにしてそのグループだけを選ぶ。ほかはオフ
  function applyGroupDefault(org: string, groups: Record<string, LineGroup[]>, g: string) {
    const own = (groups[org] || []).some((x) => x.id === g);
    setGroupAttend(own);
    setGroupPick(own ? [g] : []);
  }

  const onOrgChange = (v: string) => {
    setOrgId(v);
    applyGroupDefault(v, groupsByOrg, fromGroup);
  };

  const toggleGroupAttend = () => {
    // オンにしたとき、選んだグループが無ければすべてを選ぶ
    if (!groupAttend && groupPick.length === 0) setGroupPick(lineGroups.map((g) => g.id));
    setGroupAttend(!groupAttend);
  };

  const toggleGroup = (id: string) => {
    const next = groupPick.includes(id) ? groupPick.filter((x) => x !== id) : [...groupPick, id];
    setGroupPick(next);
    if (next.length === 0) setGroupAttend(false);
  };

  const onStartChange = (v: string) => {
    // 開始を動かしたら、終了も同じだけ後ろにずらす (1時間の予定のまま)
    if (endTime === addHour(startTime) && v) setEndTime(addHour(v));
    setStartTime(v);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const liff = liffRef.current;
    if (!liff || saving) return;
    if (!title.trim()) { kwToast('名前を入力してください', 'error'); return; }
    if (!date || !startTime || !endTime) { kwToast('日付と時刻を入力してください', 'error'); return; }
    if (startTime === endTime) { kwToast('開始と終了が同じ時刻です', 'error'); return; }
    const idToken = liff.getIDToken();
    if (!idToken) { kwToast('LINEの確認ができませんでした。フォームを開き直してください。', 'error'); return; }
    setSaving(true);
    try {
      const r = await postJson('/line/liff/event', {
        idToken, organizationId: orgId, title: title.trim(), date, startTime, endTime, location: location.trim(), everyone,
        lineGroupAttend: groupAttend && groupPick.length > 0 && lineGroups.length > 0,
        lineGroupIds: groupAttend ? groupPick.filter((id) => lineGroups.some((g) => g.id === id)) : [],
        ...(buttonKey ? { buttonKey } : {}),
      });
      // 入力しているあいだに、ほかの人が同じボタンで登録した
      if (r.data?.code === 'button_used') { setUsedEvent(r.data?.used || null); setPhase('used'); return; }
      if (!r.ok) { kwToast(r.data?.error || '予定を登録できませんでした。', 'error', 5000); return; }
      setSaved({ title: title.trim(), date, startTime, endTime, org: orgs.find((o) => o.id === orgId)?.name || '' });
      setPhase('done');
    } catch {
      kwToast('通信できませんでした。電波の良いところで、もう一度お試しください。', 'error', 5000);
    } finally {
      setSaving(false);
    }
  };

  const again = () => {
    const t = defaultTimes();
    setTitle(''); setLocation(''); setEveryone(false); setDate(t.date); setStartTime(t.start); setEndTime(t.end);
    applyGroupDefault(orgId, groupsByOrg, fromGroup);
    setSaved(null); setPhase('ready');
  };

  const close = () => {
    const liff = liffRef.current;
    if (liff?.isInClient()) liff.closeWindow();
    else window.location.href = '/?tab=calendar';
  };

  // 出席できたら、チェックの動きを見せてから自動で閉じる (LINE の中で開いたときだけ)
  useEffect(() => {
    if (phase !== 'attended') return;
    const liff = liffRef.current;
    if (!liff?.isInClient()) return;
    const t = window.setTimeout(() => liff.closeWindow(), 1800);
    return () => window.clearTimeout(t);
  }, [phase]);

  const openApp = () => {
    const url = `${window.location.origin}/`;
    const liff = liffRef.current;
    if (liff?.isInClient()) liff.openWindow({ url, external: true });
    else window.location.href = url;
  };

  const dateLabel = (d: string) => {
    const [y, m, dd] = d.split('-').map(Number);
    const wd = '日月火水木金土'[new Date(Date.UTC(y, m - 1, dd)).getUTCDay()];
    return `${m}月${dd}日(${wd})`;
  };

  if (noteStart && liffRef.current) {
    return <LiffNotes liff={liffRef.current} liffId={liffId} start={noteStart} onClose={close} onOpenApp={openApp} />;
  }

  return (
    <div className="kw" data-app-shell="liff" style={{ minHeight: '100dvh', overflow: 'visible', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
      <main className="kw-body kw-enter" style={{ gap: 16, maxWidth: 560, width: '100%', margin: '0 auto', paddingTop: 20 }}>
        {phase === 'loading' && (
          <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: 32 }}>
            <div className="inline-block animate-spin rounded-full h-10 w-10 border-b-2" style={{ borderColor: 'var(--kw-p)' }} />
            <p className="kw-sub">読み込み中...</p>
          </div>
        )}

        {phase === 'error' && (
          <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: 32 }}>
            <span className="kw-ic" style={{ width: 56, height: 56 }}>{attendMode ? <UserCheck style={{ width: 26, height: 26 }} /> : <CalendarPlus style={{ width: 26, height: 26 }} />}</span>
            <p style={{ wordBreak: 'break-word' }}>{errorText}</p>
            <button type="button" className="kw-btn is-tonal" onClick={close}>閉じる</button>
          </div>
        )}

        {phase === 'attended' && (
          <div className="kw-card kw-attend-done" style={{ alignItems: 'center', textAlign: 'center', padding: '40px 24px' }} role="status">
            <svg className="kw-attend-check" viewBox="0 0 96 96" aria-hidden="true">
              <circle className="kw-attend-ring" cx="48" cy="48" r="44" />
              <path className="kw-attend-tick" d="M28 50 L42 64 L69 35" />
            </svg>
            <h2 className="kw-title" style={{ fontSize: 22 }}>出席しました</h2>
            {attendTitle && <span className="kw-sub" style={{ wordBreak: 'break-word' }}>{attendTitle}</span>}
            <button type="button" className="kw-btn is-tonal" onClick={close}>閉じる</button>
          </div>
        )}

        {phase === 'notLinked' && (
          <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: 32 }}>
            <span className="kw-ic" style={{ width: 56, height: 56 }}><UserCheck style={{ width: 26, height: 26 }} /></span>
            <h2 className="kw-title" style={{ fontSize: 20 }}>登録が必要です</h2>
            <p style={{ wordBreak: 'break-word', textAlign: 'left' }}>
              ここから出席するには、次の2つを済ませてください。
            </p>
            <ol style={{ textAlign: 'left', margin: 0, paddingLeft: 22, listStyle: 'decimal', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <li>KENDAI WORKS に登録して、団体に参加する</li>
              <li>アプリのメニューの「LINE連携」を済ませる</li>
            </ol>
            <p className="kw-sub" style={{ fontSize: 13 }}>済ませたあとは、このボタンを押すだけで出席できます。今回の出席は、アプリから記録できます。</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: '100%' }}>
              <button type="button" className="kw-btn is-primary is-block" onClick={openApp}>KENDAI WORKS を開く</button>
              <button type="button" className="kw-btn is-text" onClick={close}>閉じる</button>
            </div>
          </div>
        )}

        {phase === 'done' && saved && (
          <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: 32 }}>
            <span className="kw-ic is-ok" style={{ width: 56, height: 56 }}><CheckCircle style={{ width: 28, height: 28 }} /></span>
            <h2 className="kw-title" style={{ fontSize: 20 }}>予定を登録しました</h2>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontWeight: 700, wordBreak: 'break-word' }}>{saved.title}</span>
              <span className="kw-sub kw-num">{dateLabel(saved.date)} {saved.startTime}〜{saved.endTime}</span>
              {orgs.length > 1 && <span className="kw-sub">{saved.org}</span>}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: '100%' }}>
              <button type="button" className="kw-btn is-primary is-block" onClick={close}>閉じる</button>
              {/* グループの登録ボタンは1回限りなので、続けての登録は出さない */}
              {!buttonKey && <button type="button" className="kw-btn is-text" onClick={again}>続けて登録する</button>}
            </div>
          </div>
        )}

        {phase === 'used' && (
          <div className="kw-card" style={{ alignItems: 'center', textAlign: 'center', padding: 32 }} role="status">
            <span className="kw-ic" style={{ width: 56, height: 56 }}><CalendarPlus style={{ width: 26, height: 26 }} /></span>
            <h2 className="kw-title" style={{ fontSize: 20 }}>このボタンは使用済みです</h2>
            {usedEvent ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span className="kw-sub">登録されたイベント</span>
                <span style={{ fontWeight: 700, fontSize: 18, wordBreak: 'break-word' }}>{usedEvent.title}</span>
                {usedEvent.date && <span className="kw-sub kw-num">{dateLabel(usedEvent.date)} {usedEvent.startTime}〜{usedEvent.endTime}</span>}
              </div>
            ) : (
              <p className="kw-sub">ほかの人がこのボタンでイベントを登録しています。</p>
            )}
            <p className="kw-sub" style={{ fontSize: 13, textAlign: 'left' }}>
              このボタンはイベントの登録用で、参加の登録ではありません。別のイベントを登録するときは、グループでもう一度「@KENDAI WORKS イベント」と送ってください。
            </p>
            <button type="button" className="kw-btn is-tonal" onClick={close}>閉じる</button>
          </div>
        )}

        {phase === 'ready' && (
          <form className="kw-card" onSubmit={submit} style={{ gap: 16 }}>
            <h2 className="kw-title" style={{ fontSize: 20 }}>予定を登録</h2>

            {orgs.length > 1 && (
              <div className="kw-field">
                <label htmlFor="liff-org">団体</label>
                <select id="liff-org" className="kw-input" value={orgId} onChange={(e) => onOrgChange(e.target.value)}>
                  {orgs.map((o) => <option key={o.id} value={o.id}>{o.name || '団体'}</option>)}
                </select>
              </div>
            )}

            <div className="kw-field">
              <label htmlFor="liff-title">名前</label>
              <input id="liff-title" className="kw-input" value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} placeholder="例: 練習" required />
            </div>

            <div className="kw-field">
              <label htmlFor="liff-date">日付</label>
              <input id="liff-date" type="date" className="kw-input" value={date} onChange={(e) => setDate(e.target.value)} required />
            </div>

            <div style={{ display: 'flex', gap: 12 }}>
              <div className="kw-field" style={{ flex: 1, minWidth: 0 }}>
                <label htmlFor="liff-start">開始</label>
                <input id="liff-start" type="time" step={300} className="kw-input" value={startTime} onChange={(e) => onStartChange(e.target.value)} required />
              </div>
              <div className="kw-field" style={{ flex: 1, minWidth: 0 }}>
                <label htmlFor="liff-end">終了</label>
                <input id="liff-end" type="time" step={300} className="kw-input" value={endTime} onChange={(e) => setEndTime(e.target.value)} required />
              </div>
            </div>

            <div className="kw-field">
              <label htmlFor="liff-loc">場所 <span style={{ fontWeight: 400 }}>任意</span></label>
              <input id="liff-loc" className="kw-input" value={location} maxLength={100} onChange={(e) => setLocation(e.target.value)} placeholder="例: 部室" />
            </div>

            <div className="kw-form">
              <div className="kw-form-row">
                <label style={{ width: 'auto', flex: 1 }}>全員参加</label>
                <button type="button" className={`kw-switch${everyone ? ' is-on' : ''}`} aria-label="全員参加" aria-pressed={everyone} onClick={() => setEveryone(!everyone)} />
              </div>
            </div>

            {lineGroups.length > 0 && (
              <div className="kw-form">
                <div className="kw-form-row">
                  <label style={{ width: 'auto', flex: 1 }}>LINEグループに出席ボタンを送る</label>
                  <button type="button" className={`kw-switch${groupAttend ? ' is-on' : ''}`} aria-label="LINEグループに出席ボタンを送る" aria-pressed={groupAttend} onClick={toggleGroupAttend} />
                </div>
                {/* 送るグループを選ぶ (予定が始まったら選んだグループに出席ボタンが届く) */}
                {groupAttend && lineGroups.map((g) => {
                  const on = groupPick.includes(g.id);
                  return (
                    <button key={g.id} type="button" className="kw-form-row" style={{ width: '100%', textAlign: 'left', paddingLeft: 34, minHeight: 50, background: 'transparent', border: 0, color: 'inherit' }} aria-pressed={on} onClick={() => toggleGroup(g.id)}>
                      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 15 }}>{g.name}</span>
                      <span className={`kw-check${on ? ' is-on' : ''}`}>{on && <Check />}</span>
                    </button>
                  );
                })}
              </div>
            )}

            <p className="kw-sub" style={{ fontSize: 13 }}>{everyone ? '団体のメンバー全員が参加者になります。' : '登録すると、あなたが参加者になります。'}ほかの参加者の追加や説明は、アプリで行えます。</p>

            <button type="submit" className="kw-btn is-primary is-block" disabled={saving}>
              {saving ? '登録中...' : '登録する'}
            </button>
          </form>
        )}
      </main>
    </div>
  );
}
