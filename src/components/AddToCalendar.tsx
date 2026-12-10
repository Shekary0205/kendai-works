import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { CalendarPlus, FileDown, Share } from 'lucide-react';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { useBackButtonClose } from '../hooks/useBackButtonClose';
import { PcMenuButton } from './PcMenuButton';
import { kwToast } from '../utils/kwToast';
import {
  type CalendarEventInput,
  canOpenDeviceCalendar,
  downloadIcs,
  eventShareText,
  openDeviceCalendar,
  openGoogleCalendar,
} from '../utils/calendarExport';
import { canShareApp, shareContent } from '../utils/shareApp';

/** Googleカレンダーの印(色つきの小さな四角) */
function GoogleMark() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" style={{ width: 20, height: 20, flex: 'none' }}>
      <rect x="2" y="2" width="16" height="16" rx="4" fill="#fff" stroke="#4285F4" strokeWidth="2" />
      <rect x="2" y="2" width="16" height="5" rx="2" fill="#4285F4" />
      <text x="10" y="16" textAnchor="middle" fontSize="8" fontWeight="700" fill="#4285F4" fontFamily="system-ui, sans-serif">31</text>
    </svg>
  );
}

async function run(fn: () => Promise<void>, failMessage: string) {
  try {
    await fn();
  } catch (e) {
    console.error('[AddToCalendar]', e);
    kwToast(failMessage, 'error');
  }
}

/**
 * 予定の詳細に置く「カレンダーに追加」。
 * - PC: 見出しの右のメニューで「Googleカレンダー」「iPhone・PCなどのカレンダー(予定ファイル)」から選ぶ
 * - スマホ: 押すと画面の中央に窓を出し、「Googleカレンダー」「カレンダー」「戻る」から選ぶ。
 *   「カレンダー」は、Android アプリ(新しい版)では端末のカレンダーの「新しい予定」画面を開き、
 *   それ以外では予定ファイル(.ics)を渡す
 */
export function AddToCalendarButton({ event, pc = false }: { event: CalendarEventInput; pc?: boolean }) {
  const [open, setOpen] = useState(false);
  const google = () => run(() => openGoogleCalendar(event), 'Googleカレンダーを開けませんでした');
  const ics = () => run(() => downloadIcs(event), '予定ファイルを作れませんでした');

  if (pc) {
    return (
      <PcMenuButton
        label="カレンダーに追加"
        className="kw-btn is-secondary"
        items={[
          { label: 'Googleカレンダー', icon: <GoogleMark />, onSelect: google },
          { label: 'iPhone・PCなどのカレンダー(.ics)', icon: <FileDown />, onSelect: ics },
        ]}
      />
    );
  }

  return (
    <>
      <button type="button" className="kw-btn is-secondary" style={{ width: '100%' }} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <CalendarPlus />カレンダーに追加
      </button>
      <AddToCalendarDialog event={event} isOpen={open} onClose={() => setOpen(false)} onGoogle={google} onIcs={ics} />
    </>
  );
}

/**
 * 予定の詳細に置く「共有」。題名・日時・場所の文を、端末の共有メニュー
 * (iPhone の共有シート・Android の共有) で LINE やメールなどに送る。
 * 共有メニューを出せないブラウザ (PC の一部など) では何も出さない
 */
export function ShareEventButton({ event, style }: { event: CalendarEventInput; style?: React.CSSProperties }) {
  if (!canShareApp()) return null;
  const share = async () => {
    const r = await shareContent({ title: event.title || '予定', text: eventShareText(event) }, '予定を共有');
    if (r === 'unavailable') kwToast('共有できませんでした', 'error');
  };
  return (
    <button type="button" className="kw-btn is-secondary" style={{ width: '100%', ...style }} onClick={share}>
      <Share />共有
    </button>
  );
}

const WEEK = ['日', '月', '火', '水', '木', '金', '土'];

/** スマホ用: 「Googleカレンダー」「カレンダー」「戻る」の3つのボタンを持つ窓 */
function AddToCalendarDialog({ event, isOpen, onClose, onGoogle, onIcs }: {
  event: CalendarEventInput;
  isOpen: boolean;
  onClose: () => void;
  onGoogle: () => void;
  onIcs: () => void;
}) {
  const { render, closing, requestClose } = useAnimatedModal(isOpen, onClose);
  useBackButtonClose(isOpen, requestClose);
  if (!render) return null;

  const pick = (fn: () => void | Promise<void>) => { requestClose(); fn(); };
  const device = async () => {
    if (canOpenDeviceCalendar()) {
      try {
        await openDeviceCalendar(event);
        return;
      } catch (e) {
        // カレンダーアプリが無い端末などは、予定ファイルに切り替える
        console.error('[AddToCalendar] device calendar', e);
      }
    }
    onIcs();
  };
  const d = event.date;
  const when = `${d.getMonth() + 1}月${d.getDate()}日(${WEEK[d.getDay()]}) ${event.startTime.slice(0, 5)}〜${event.endTime.slice(0, 5)}`;
  const big: React.CSSProperties = { width: '100%', height: 52, justifyContent: 'flex-start', padding: '0 18px', gap: 12 };

  return createPortal(
    <div className={`kw${closing ? ' is-closing' : ''}`} style={{ position: 'fixed', inset: 0, zIndex: 1100, background: 'transparent', display: 'grid', placeItems: 'center', padding: 24 }}>
      <button className="kw-scrim" aria-label="戻る" onClick={requestClose} />
      <div
        className="kw-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="カレンダーに追加"
        style={{ position: 'relative', width: '100%', maxWidth: 420, background: 'var(--kw-surface)', borderRadius: 24, padding: '24px 20px 20px', display: 'flex', flexDirection: 'column', gap: 10 }}
      >
        <b style={{ fontSize: 18 }}>カレンダーに追加</b>
        <p className="kw-sub" style={{ fontSize: 14, overflowWrap: 'anywhere', marginBottom: 6 }}>{event.title}<br />{when}</p>
        <button type="button" className="kw-btn is-secondary" style={big} onClick={() => pick(onGoogle)}><GoogleMark />Googleカレンダー</button>
        <button type="button" className="kw-btn is-secondary" style={big} onClick={() => pick(device)}><CalendarPlus />カレンダー</button>
        <button type="button" className="kw-btn is-text is-sub" style={{ width: '100%', height: 48, marginTop: 2 }} onClick={requestClose}>戻る</button>
      </div>
    </div>,
    document.body,
  );
}
