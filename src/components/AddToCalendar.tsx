import React, { useState } from 'react';
import { CalendarPlus, ChevronRight, FileDown } from 'lucide-react';
import { PcMenuButton } from './PcMenuButton';
import { kwToast } from '../utils/kwToast';
import {
  type CalendarEventInput,
  canOpenDeviceCalendar,
  downloadIcs,
  openDeviceCalendar,
  openGoogleCalendar,
} from '../utils/calendarExport';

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
 * - Android アプリ(新しい版): 端末のカレンダーの「新しい予定」画面をそのまま開く
 * - それ以外: 「Googleカレンダー」と「iPhone・PCなどのカレンダー(予定ファイル)」から選ぶ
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

  const onMain = async () => {
    if (canOpenDeviceCalendar()) {
      try {
        await openDeviceCalendar(event);
        return;
      } catch (e) {
        // カレンダーアプリが無い端末などは、選ぶ画面に切り替える
        console.error('[AddToCalendar] device calendar', e);
      }
    }
    setOpen(o => !o);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <button type="button" className="kw-btn is-secondary" style={{ width: '100%' }} aria-expanded={open} onClick={onMain}>
        <CalendarPlus />カレンダーに追加
        {!canOpenDeviceCalendar() && <ChevronRight className="kw-chev" style={{ marginLeft: 'auto', transform: open ? 'rotate(90deg)' : undefined }} />}
      </button>
      {open && (
        <div className="kw-swap" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <button type="button" className="kw-btn is-secondary is-sm" style={{ width: '100%' }} onClick={google}><GoogleMark />Googleカレンダー</button>
          <button type="button" className="kw-btn is-secondary is-sm" style={{ width: '100%' }} onClick={ics}><FileDown />iPhone・PCなどのカレンダー</button>
        </div>
      )}
    </div>
  );
}
