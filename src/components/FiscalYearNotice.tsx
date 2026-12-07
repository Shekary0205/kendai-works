/**
 * 年度のお知らせ（Dashboard が1つだけ置く）
 * - 案内「年度を切り替えられます」: 全ユーザーにアカウントごと1回
 * - お知らせ「○○年度になりました」: ほかの管理者が新しい年度を始めたとき、団体ごと・年度ごとに1回
 * - アプリに戻ったとき・5分おきに年度を読み直し、見ている年度が古い今年度のままなら今年度に合わせる
 * 閉じた(どのボタンでも・戻るボタンでも)ら既読。既読は user_metadata（useAccountNotice）。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { useAccountNotice } from '../hooks/useAccountNotice';
import { decideYearNotice, followedYear } from '../utils/accountNotice';
import type { FiscalYearState } from './FiscalYear';

const RELOAD_INTERVAL_MS = 5 * 60 * 1000;
const RELOAD_MIN_GAP_MS = 20 * 1000;

/** 上のバーの年度ボタン（PC・スマホどちらも aria-label が同じ） */
function findYearButton(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.pc-year, button[aria-label^="年度を切り替える"]');
}

/** 「ようこそ」の初回ガイドが出ているか */
const welcomeGuideInDom = () => !!document.querySelector('[role="dialog"][aria-label="ようこそ"]');

/** 初回ガイドが出ているあいだは、重ならないよう待つ（閉じたら再び判断する） */
function useWelcomeGuideOpen(active: boolean): boolean {
  const [open, setOpen] = useState(welcomeGuideInDom);
  useEffect(() => {
    if (!active) return;
    const check = () => setOpen(welcomeGuideInDom());
    check();
    const t = setInterval(check, 800);
    return () => clearInterval(t);
  }, [active]);
  return open;
}

interface NoticeDialogProps {
  isOpen: boolean;
  title: string;
  body: string;
  /** 年度ボタンの場所の説明（ボタンを指せないときの代わり） */
  where: string;
  onClose: () => void;
  onOpenFiscalYear: () => void;
}

function NoticeDialog({ isOpen, title, body, where, onClose, onOpenFiscalYear }: NoticeDialogProps) {
  const goRef = useRef(false);
  const m = useAnimatedModal(isOpen, () => {
    onClose();
    if (goRef.current) { goRef.current = false; onOpenFiscalYear(); }
  });
  const [rect, setRect] = useState<DOMRect | null>(null);
  const [vw, setVw] = useState(() => (typeof window === 'undefined' ? 390 : window.innerWidth));

  useEffect(() => {
    if (!m.render) return;
    const measure = () => {
      setVw(window.innerWidth);
      const el = findYearButton();
      const r = el?.getBoundingClientRect();
      setRect(r && r.width > 0 && r.height > 0 ? r : null);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [m.render]);

  if (!m.render) return null;

  const W = Math.min(400, vw - 32);
  const pad = 6;
  let dialogStyle: React.CSSProperties = { position: 'relative', width: '100%', maxWidth: 400 };
  let arrowLeft = 0;
  if (rect) {
    const cx = rect.left + rect.width / 2;
    const left = Math.min(Math.max(cx - W / 2, 16), vw - W - 16);
    arrowLeft = cx - left - 9;
    dialogStyle = { position: 'absolute', top: rect.bottom + pad + 16, left, width: W };
  }

  return createPortal(
    <div
      className={`kw${m.closing ? ' is-closing' : ''}`}
      style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'transparent', display: 'grid', placeItems: 'center', padding: 16, overflow: 'hidden' }}
    >
      {rect ? (
        // 年度ボタンだけを明るく残して、まわりを暗くする
        <div
          aria-hidden="true"
          className="kw-spot"
          style={{
            position: 'absolute',
            left: rect.left - pad, top: rect.top - pad, width: rect.width + pad * 2, height: rect.height + pad * 2,
            borderRadius: 999, boxShadow: '0 0 0 100vmax rgba(16,18,24,.55), 0 0 0 3px var(--kw-surface)',
            pointerEvents: 'none',
          }}
        />
      ) : (
        <div className="kw-scrim" />
      )}
      <div
        className="kw-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        style={{ ...dialogStyle, background: 'var(--kw-surface)', borderRadius: 24, padding: '22px 20px 20px', display: 'flex', flexDirection: 'column', gap: 8 }}
      >
        {rect && (
          <span
            aria-hidden="true"
            style={{ position: 'absolute', top: -8, left: arrowLeft, width: 18, height: 18, background: 'var(--kw-surface)', transform: 'rotate(45deg)', borderRadius: 3 }}
          />
        )}
        <b style={{ fontSize: 18, position: 'relative' }}>{title}</b>
        <p style={{ fontSize: 15, color: 'var(--kw-ink3, #414856)', lineHeight: 1.7, overflowWrap: 'anywhere', position: 'relative' }}>{body}</p>
        {!rect && <p className="kw-sub" style={{ lineHeight: 1.6 }}>{where}</p>}
        <div style={{ display: 'flex', gap: 10, marginTop: 12, position: 'relative' }}>
          <button className="kw-btn is-secondary" style={{ flex: 1, height: 48, padding: '0 12px' }} onClick={m.requestClose}>閉じる</button>
          <button className="kw-btn is-primary" style={{ flex: 1, height: 48, padding: '0 12px' }} onClick={() => { goRef.current = true; m.requestClose(); }}>年度を見る</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

interface FiscalYearNoticeProps {
  organizationId: string;
  fiscal: FiscalYearState;
  isPc: boolean;
  onOpenFiscalYear: () => void;
}

export function FiscalYearNotice({ organizationId, fiscal, isPc, onOpenFiscalYear }: FiscalYearNoticeProps) {
  const notice = useAccountNotice();
  const { available, currentYear, viewYear, reload, setViewYear } = fiscal;

  // ---- 読み直し: アプリに戻ったとき・5分おき ----
  const lastReload = useRef(Date.now());
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(() => {
    const run = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastReload.current < RELOAD_MIN_GAP_MS) return;
      lastReload.current = now;
      reloadRef.current();
    };
    document.addEventListener('visibilitychange', run);
    window.addEventListener('focus', run);
    const t = setInterval(run, RELOAD_INTERVAL_MS);
    return () => {
      document.removeEventListener('visibilitychange', run);
      window.removeEventListener('focus', run);
      clearInterval(t);
    };
  }, [organizationId]);

  // ---- 年度が上がったら、古い今年度を見ていた人を今年度に合わせる ----
  const prev = useRef<{ org: string; year: number | null }>({ org: organizationId, year: null });
  useEffect(() => {
    if (prev.current.org !== organizationId) prev.current = { org: organizationId, year: null };
    const to = followedYear(prev.current.year, currentYear, viewYear);
    if (currentYear !== null) prev.current.year = currentYear;
    if (to !== null) setViewYear(to);
  }, [organizationId, currentYear, viewYear, setViewYear]);

  // ---- 案内・お知らせ ----
  const [introOpen, setIntroOpen] = useState(false);
  const [yearOpen, setYearOpen] = useState(false);
  const [noticeYear, setNoticeYear] = useState<number | null>(null);
  // 閉じた直後、既読の書き込みが済む前に出し直さない
  const introDone = useRef(false);
  const yearDone = useRef<number>(0);
  const waiting = notice.loaded && available && !introOpen && !yearOpen;
  const welcomeOpen = useWelcomeGuideOpen(notice.loaded && available);

  const seen = notice.yearSeen(organizationId);
  useEffect(() => {
    if (!notice.loaded) return;
    const action = decideYearNotice({ available, currentYear, seen, introSeen: notice.introSeen });
    // 記録だけ(初めて年度を読んだとき・案内を先に出すとき)は、すぐ書く
    if (action === 'record' && currentYear !== null) notice.markYearSeen(organizationId, currentYear);

    // 案内を先に。初回ガイド(ようこそ)は画面が整ってから出ることがあるので、少し待って、出ていないのを確かめてから出す
    const wantIntro = !notice.introSeen && available && viewYear !== null && !introOpen && !introDone.current;
    const wantYear = action === 'notice' && currentYear !== null && waiting && yearDone.current < currentYear;
    if (welcomeOpen || (!wantIntro && !wantYear)) return;
    const t = setTimeout(() => {
      if (welcomeGuideInDom()) return;
      if (wantIntro) { setIntroOpen(true); return; }
      if (wantYear && currentYear !== null) { setNoticeYear(currentYear); setYearOpen(true); }
    }, 1800);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notice.loaded, notice.introSeen, welcomeOpen, available, currentYear, viewYear, seen, organizationId, waiting]);

  const closeIntro = useCallback(() => { introDone.current = true; setIntroOpen(false); notice.markIntroSeen(); }, [notice]);
  const closeYear = useCallback(() => {
    setYearOpen(false);
    if (noticeYear !== null) yearDone.current = noticeYear;
    if (noticeYear !== null) notice.markYearSeen(organizationId, noticeYear);
  }, [notice, noticeYear, organizationId]);

  const where = isPc
    ? '右上の「年度」のボタンから切り替えられます。'
    : '画面の上のバーの「年度」のボタンから切り替えられます。';

  return (
    <>
      <NoticeDialog
        isOpen={introOpen}
        title="年度を切り替えられます"
        body="会計・案件・議事録・スケジュール・ボードは年度ごとに分かれています。上の年度のボタンから、過去の年度を見られます。"
        where={where}
        onClose={closeIntro}
        onOpenFiscalYear={onOpenFiscalYear}
      />
      <NoticeDialog
        isOpen={yearOpen}
        title={`${noticeYear ?? ''}年度になりました`}
        body={`新しい年度が始まりました。会計・案件・議事録・スケジュール・ボードは${noticeYear ?? ''}年度の内容に切り替わっています。前の年度は、年度のボタンから見られます。`}
        where={where}
        onClose={closeYear}
        onOpenFiscalYear={onOpenFiscalYear}
      />
    </>
  );
}
