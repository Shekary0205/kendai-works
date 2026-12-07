import React from 'react';
import { createPortal } from 'react-dom';
import { useAnimatedModal } from '../hooks/useAnimatedModal';

interface ConfirmDialogProps {
  isOpen: boolean;
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  /** 取り消せない操作(削除など)。指定がなければ、ボタンの文字に「削除」があるときに赤にする */
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  isOpen,
  title,
  message,
  confirmText = '確認',
  cancelText = 'キャンセル',
  danger,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const { render, closing, requestClose } = useAnimatedModal(isOpen, onCancel);
  if (!render) return null;
  const isDanger = danger ?? confirmText.includes('削除');

  // 祖先の重なり順に左右されないよう body 直下に出す
  return createPortal(
    <div
      className={`kw${closing ? ' is-closing' : ''}`}
      style={{ position: 'fixed', inset: 0, zIndex: 1100, background: 'transparent', display: 'grid', placeItems: 'center', padding: 24 }}
    >
      <button className="kw-scrim" aria-label={cancelText} onClick={requestClose} />
      <div
        className="kw-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        style={{ position: 'relative', width: '100%', maxWidth: 420, background: 'var(--kw-surface)', borderRadius: 24, padding: '24px 20px 20px', display: 'flex', flexDirection: 'column', gap: 8 }}
      >
        <b style={{ fontSize: 18 }}>{title}</b>
        <p style={{ fontSize: 15, color: 'var(--kw-ink3, #414856)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{message}</p>
        <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
          <button className="kw-btn is-secondary" style={{ flex: 1, height: 48, padding: '0 12px' }} onClick={onCancel}>
            {cancelText}
          </button>
          <button className={`kw-btn ${isDanger ? 'is-danger' : 'is-primary'}`} style={{ flex: 1, height: 48, padding: '0 12px' }} onClick={onConfirm}>
            {confirmText}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
