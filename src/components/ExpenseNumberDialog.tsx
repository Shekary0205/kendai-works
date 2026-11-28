import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2 } from 'lucide-react';
import { useAnimatedModal } from '../hooks/useAnimatedModal';
import { parseExpenseNumberInput } from '../utils/expenseNumber';

interface ExpenseNumberDialogProps {
  isOpen: boolean;
  currentNumber: number | null | undefined;
  saving: boolean;
  onSave: (requestNumber: number) => void;
  onCancel: () => void;
}

// 支出伺いの番号を直す窓（会計担当・管理者）。ほかの伺いと同じ番号にもできる
export function ExpenseNumberDialog({ isOpen, currentNumber, saving, onSave, onCancel }: ExpenseNumberDialogProps) {
  const { render, closing, requestClose } = useAnimatedModal(isOpen, onCancel);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    setValue(currentNumber ? String(currentNumber) : '');
    setError('');
    const t = window.setTimeout(() => inputRef.current?.select(), 50);
    return () => window.clearTimeout(t);
  }, [isOpen, currentNumber]);

  if (!render) return null;

  const submit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (saving) return;
    const n = parseExpenseNumberInput(value);
    if (n === null) {
      setError('1 から 99999 までの数字で入力してください');
      return;
    }
    if (n === currentNumber) {
      requestClose();
      return;
    }
    onSave(n);
  };

  return createPortal(
    <div
      className={`kw${closing ? ' is-closing' : ''}`}
      style={{ position: 'fixed', inset: 0, zIndex: 1100, background: 'transparent', display: 'grid', placeItems: 'center', padding: 24 }}
    >
      <button className="kw-scrim" aria-label="キャンセル" onClick={requestClose} />
      <form
        className="kw-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="番号を変更"
        onSubmit={submit}
        style={{ position: 'relative', width: '100%', maxWidth: 420, background: 'var(--kw-surface)', borderRadius: 24, padding: '24px 20px 20px', display: 'flex', flexDirection: 'column', gap: 8 }}
      >
        <b style={{ fontSize: 18 }}>番号を変更</b>
        <p className="kw-sub" style={{ fontSize: 14 }}>ほかの支出伺いと同じ番号にもできます。</p>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
          <span style={{ fontWeight: 700, flex: 'none' }}>No.</span>
          <input
            ref={inputRef}
            className="kw-input"
            type="text"
            inputMode="numeric"
            maxLength={5}
            value={value}
            onChange={(e) => { setValue(e.target.value); setError(''); }}
            aria-label="番号"
            aria-invalid={error ? true : undefined}
            style={{ flex: 1, minWidth: 0, fontSize: 18, background: 'var(--kw-soft)' }}
          />
        </label>
        {error && <p role="alert" style={{ fontSize: 13, color: 'var(--kw-ng)' }}>{error}</p>}
        <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
          <button type="button" className="kw-btn is-secondary" style={{ flex: 1, height: 48, padding: '0 12px' }} onClick={requestClose} disabled={saving}>
            キャンセル
          </button>
          <button type="submit" className="kw-btn is-primary" style={{ flex: 1, height: 48, padding: '0 12px' }} disabled={saving}>
            {saving ? <Loader2 className="animate-spin" /> : null}
            {saving ? '保存中...' : '保存'}
          </button>
        </div>
      </form>
    </div>,
    document.body
  );
}
