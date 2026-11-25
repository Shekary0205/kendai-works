/**
 * 時刻を選ぶ窓と、時刻の欄（日程調整・スケジュールなどで共用）。
 * 端末ごとに見た目が変わるブラウザ標準の時刻入力の代わりに、
 * 0〜23時と5分きざみの分を並べて、1回ずつ押して選ぶ。
 * 始まりと終わりの組は、窓の上の切り替えで行き来でき、終わりは「長さで決める」でも選べる。
 * スマホは下から、PC(幅1024px以上)は画面の中央に出る（.kw-sheet の共通の見た目）。
 */
import { useEffect, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { useAnimatedModal } from '../hooks/useAnimatedModal';

export type TimeTab = 'start' | 'end';

const pad2 = (n: number) => String(n).padStart(2, '0');

/** "9:05" / "09:05" / "09:05:00" → { h, m }。空や不正なら null */
export function parseTime(v: string | null | undefined): { h: number; m: number } | null {
  const mt = /^(\d{1,2}):(\d{2})/.exec(v || '');
  if (!mt) return null;
  const h = Number(mt[1]), m = Number(mt[2]);
  if (h > 23 || m > 59) return null;
  return { h, m };
}
export const formatTime = (h: number, m: number) => `${pad2(h)}:${pad2(m)}`;
const toMin = (v: string) => { const t = parseTime(v); return t ? t.h * 60 + t.m : null; };
const fromMin = (n: number) => { const x = ((n % 1440) + 1440) % 1440; return formatTime(Math.floor(x / 60), x % 60); };
/** 画面に出す形（先頭の0を付けない 9:05） */
export const showTime = (v: string) => { const t = parseTime(v); return t ? `${t.h}:${pad2(t.m)}` : ''; };

const DURATIONS: [number, string][] = [[30, '30分'], [60, '1時間'], [90, '1時間半'], [120, '2時間'], [180, '3時間']];
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MINUTES = Array.from({ length: 12 }, (_, i) => i * 5);

type SheetProps = {
  open: boolean;
  onClose: () => void;
  /** 窓の見出し */
  title?: string;
  /** true なら始まりと終わりの組。false なら1つの時刻（start だけを使う） */
  range?: boolean;
  start: string;
  end?: string;
  /** 開いたときに選んでいる側 */
  initialTab?: TimeTab;
  /** 決定したとき。窓はこの部品が閉じる */
  onDone: (start: string, end: string) => void;
  /** 空にできる時刻なら true（左のボタンが「時刻を消す」になる。終わりに「決めない」が出る） */
  clearable?: boolean;
  startLabel?: string;
  endLabel?: string;
  zIndex?: number;
  /** 終わりが始まりより後の日 (複数日の予定)。「長さで決める」と「翌日」の注記を出さない */
  endOnLaterDay?: boolean;
};

export function TimePickerSheet({
  open, onClose, title = '時刻を選ぶ', range = false, start, end = '', initialTab = 'start', onDone,
  clearable = false, startLabel = '始まり', endLabel = '終わり', zIndex = 70, endOnLaterDay = false,
}: SheetProps) {
  const modal = useAnimatedModal(open, onClose);
  const [s, setS] = useState(start);
  const [e, setE] = useState(end);
  const [tab, setTab] = useState<TimeTab>(initialTab);

  // 開くたびに今の値から始める
  useEffect(() => {
    if (!open) return;
    setS(start);
    setE(end);
    setTab(range ? initialTab : 'start');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!modal.render) return null;

  const onEnd = range && tab === 'end';
  const value = onEnd ? e : s;
  const cur = parseTime(value);

  // 始まりを変えたら、終わりは長さを保ったまま一緒に動かす
  const setStartValue = (next: string) => {
    if (range && !endOnLaterDay) {
      const a = toMin(s), b = toMin(e), n = toMin(next);
      if (a !== null && b !== null && n !== null) {
        let d = b - a; if (d <= 0) d += 1440;
        setE(fromMin(n + d));
      }
    }
    setS(next);
  };
  const setValue = (next: string) => (onEnd ? setE(next) : setStartValue(next));

  const pickHour = (h: number) => {
    const m = cur ? cur.m : 0;
    setValue(formatTime(h, m));
  };
  const pickMinute = (m: number) => {
    let h = cur?.h;
    if (h === undefined) {
      // 時がまだ無いときは、終わりなら始まりの1時間後、それ以外は9時から
      const a = parseTime(s);
      h = onEnd && a ? (a.h + 1) % 24 : 9;
    }
    setValue(formatTime(h, m));
  };

  const startMin = toMin(s), endMin = toMin(e);
  let dur: number | null = null;
  if (startMin !== null && endMin !== null) { dur = endMin - startMin; if (dur <= 0) dur += 1440; }

  const close = modal.requestClose;
  const finish = () => { onDone(s, range ? e : ''); close(); };
  const primary = range && tab === 'start'
    ? { label: `次へ（${endLabel}）`, run: () => setTab('end') }
    : { label: '決定', run: finish };

  const cell: CSSProperties = { height: 44, padding: 0, justifyContent: 'center', fontSize: 16, fontVariantNumeric: 'tabular-nums', minWidth: 0 };
  const grid: CSSProperties = { display: 'grid', gridTemplateColumns: 'repeat(6, minmax(0, 1fr))', gap: 8 };
  const lbl: CSSProperties = { fontSize: 13, fontWeight: 600, color: 'var(--kw-sub)', margin: '0 0 -6px' };

  return createPortal(
    <div className={`kw${modal.closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex, background: 'transparent' }}>
      <button className="kw-scrim" aria-label="閉じる" onClick={close} />
      <div className="kw-sheet kw-time-sheet" role="dialog" aria-label={title}
        style={{ gap: 14, maxHeight: '92%', overflowY: 'auto', overscrollBehavior: 'contain', paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))' }}>
        <span className="kw-grab" />
        <h2>{title}</h2>
        {range && (
          <div className="kw-seg" role="tablist" aria-label="どちらの時刻か" style={{ flex: 'none' }}>
            <button type="button" role="tab" aria-selected={tab === 'start'} className={tab === 'start' ? 'is-on' : ''} onClick={() => setTab('start')} style={{ height: 44 }}>
              <span>{startLabel}<span className="kw-num" style={{ marginLeft: 8 }}>{showTime(s) || '—'}</span></span>
            </button>
            <button type="button" role="tab" aria-selected={tab === 'end'} className={tab === 'end' ? 'is-on' : ''} onClick={() => setTab('end')} style={{ height: 44 }}>
              <span>{endLabel}<span className="kw-num" style={{ marginLeft: 8 }}>{showTime(e) || '—'}</span></span>
            </button>
          </div>
        )}
        {!range && (
          <div className="kw-num" aria-live="polite" style={{ fontSize: 34, fontWeight: 700, lineHeight: 1.2, textAlign: 'center', color: s ? undefined : 'var(--kw-ph)' }}>{showTime(s) || '—'}</div>
        )}
        {onEnd && !endOnLaterDay && (startMin !== null || clearable) && (
          <>
            <p style={lbl}>長さで決める</p>
            <div className="kw-chips" style={{ gap: 6 }}>
              {startMin !== null && DURATIONS.map(([min, label]) => (
                <button key={min} type="button" className={`kw-chip${dur === min ? ' is-on' : ''}`} style={{ height: 36, padding: '0 12px', fontSize: 13 }}
                  aria-pressed={dur === min} onClick={() => setE(fromMin(startMin + min))}>{label}</button>
              ))}
              {clearable && (
                <button type="button" className={`kw-chip${!e ? ' is-on' : ''}`} style={{ height: 36, padding: '0 12px', fontSize: 13 }}
                  aria-pressed={!e} onClick={() => setE('')}>決めない</button>
              )}
            </div>
          </>
        )}
        <p style={lbl}>時</p>
        <div style={grid} role="group" aria-label="時">
          {HOURS.map(h => (
            <button key={h} type="button" className={`kw-chip${cur?.h === h ? ' is-on' : ''}`} aria-pressed={cur?.h === h} aria-label={`${h}時`}
              style={{ ...cell, color: cur?.h === h ? undefined : h < 6 ? 'var(--kw-mute)' : undefined }} onClick={() => pickHour(h)}>{h}</button>
          ))}
        </div>
        <p style={lbl}>分</p>
        <div style={grid} role="group" aria-label="分">
          {MINUTES.map(m => (
            <button key={m} type="button" className={`kw-chip${cur?.m === m ? ' is-on' : ''}`} aria-pressed={cur?.m === m} aria-label={`${m}分`}
              style={cell} onClick={() => pickMinute(m)}>{pad2(m)}</button>
          ))}
        </div>
        {onEnd && !endOnLaterDay && startMin !== null && endMin !== null && endMin <= startMin && (
          <p className="kw-sub" style={{ margin: '-4px 4px 0' }}>{endMin === startMin ? `${startLabel}と同じ時刻です` : `${endLabel}が${startLabel}より前です（翌日の${showTime(e)}）`}</p>
        )}
        <div style={{ display: 'flex', gap: 10, flex: 'none', marginTop: 4 }}>
          {clearable
            ? <button type="button" className="kw-btn is-secondary" style={{ flex: 1, height: 52, padding: '0 12px' }} onClick={() => { onDone('', ''); close(); }}>時刻を消す</button>
            : <button type="button" className="kw-btn is-secondary" style={{ flex: 1, height: 52, padding: '0 12px' }} onClick={close}>戻る</button>}
          <button type="button" className="kw-btn is-primary" style={{ flex: 1, height: 52, padding: '0 12px' }} disabled={!range && !s} onClick={primary.run}>{primary.label}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

const fieldStyle: CSSProperties = {
  flex: 1, minWidth: 0, height: 56, borderRadius: 'var(--kw-r-in)', background: 'var(--kw-soft)',
  display: 'flex', flexDirection: 'column', justifyContent: 'center', alignItems: 'flex-start', padding: '0 16px', textAlign: 'left',
};

/** 始まりと終わりの2つの欄。押すと時刻を選ぶ窓が開く */
export function TimeRangeField({
  start, end, onChange, clearable = false, startLabel = '始まり', endLabel = '終わり', placeholder = '未設定', surface = 'soft', zIndex,
}: {
  start: string; end: string; onChange: (start: string, end: string) => void;
  clearable?: boolean; startLabel?: string; endLabel?: string; placeholder?: string;
  /** 欄の地の色。白い面の上は soft、灰色の地の上は surface */
  surface?: 'soft' | 'surface'; zIndex?: number;
}) {
  const [open, setOpen] = useState<TimeTab | null>(null);
  const bg = surface === 'surface' ? 'var(--kw-surface)' : 'var(--kw-soft)';
  const one = (tab: TimeTab, label: string, v: string) => (
    <button type="button" className="kw-time-field" style={{ ...fieldStyle, background: bg }} onClick={() => setOpen(tab)}
      aria-label={`${label}の時刻 ${showTime(v) || placeholder}`} aria-haspopup="dialog">
      <small style={{ fontSize: 12, fontWeight: 600, color: 'var(--kw-sub)', lineHeight: 1.2 }}>{label}</small>
      <b className="kw-num" style={{ fontSize: 18, fontWeight: 700, lineHeight: 1.35, color: v ? undefined : 'var(--kw-ph)' }}>{showTime(v) || placeholder}</b>
    </button>
  );
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
        {one('start', startLabel, start)}
        <span className="kw-sub">〜</span>
        {one('end', endLabel, end)}
      </div>
      <TimePickerSheet open={open !== null} onClose={() => setOpen(null)} range start={start} end={end} initialTab={open || 'start'}
        onDone={onChange} clearable={clearable} startLabel={startLabel} endLabel={endLabel} zIndex={zIndex} />
    </>
  );
}

/** 1つの時刻の欄。押すと時刻を選ぶ窓が開く */
export function TimeField({
  value, onChange, label, title, style, className = 'kw-input', zIndex,
}: {
  value: string; onChange: (v: string) => void; label: string; title?: string;
  style?: CSSProperties; className?: string; zIndex?: number;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={`${className} kw-time-field`} style={{ cursor: 'pointer', textAlign: 'left', ...style }} onClick={() => setOpen(true)}
        aria-label={`${label} ${showTime(value) || '未設定'}`} aria-haspopup="dialog">
        <span className="kw-num" style={{ color: value ? undefined : 'var(--kw-ph)' }}>{showTime(value) || '未設定'}</span>
      </button>
      <TimePickerSheet open={open} onClose={() => setOpen(false)} title={title || label} start={value} onDone={(s) => onChange(s)} zIndex={zIndex} />
    </>
  );
}
