import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, AlertCircle } from 'lucide-react';

/**
 * 画面の下に数秒だけ出る短いお知らせ。ブラウザ標準の alert の代わりに使う。
 * const toast = useKwToast(); toast.show('保存しました'); … {toast.node} を画面に置く。
 */
export function useKwToast() {
  const [msg, setMsg] = useState<{ text: string; kind: 'ok' | 'error'; id: number } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const show = useCallback((text: string, kind: 'ok' | 'error' = 'ok') => {
    window.clearTimeout(timer.current);
    setMsg({ text, kind, id: Date.now() });
    timer.current = window.setTimeout(() => setMsg(null), kind === 'error' ? 4500 : 3000);
  }, []);
  const node = msg ? createPortal(
    <div
      className="kw"
      role="status"
      aria-live="polite"
      style={{
        position: 'fixed', left: '50%', transform: 'translateX(-50%)',
        bottom: 'calc(96px + env(safe-area-inset-bottom, 0px))', zIndex: 1200,
        pointerEvents: 'none', background: 'transparent', overflow: 'visible',
        width: 'max-content', maxWidth: 'calc(100vw - 32px)',
      }}
    >
      <div
        key={msg.id}
        className="kw-swap"
        style={{
          padding: '12px 18px', borderRadius: 18,
          background: msg.kind === 'error' ? 'var(--kw-ng)' : 'var(--kw-text)', color: '#fff',
          fontSize: 14, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8,
          boxShadow: '0 8px 24px rgba(0,0,0,.18)', overflowWrap: 'anywhere',
        }}
      >
        {msg.kind === 'error' ? <AlertCircle style={{ width: 18, height: 18, flex: 'none' }} /> : <Check style={{ width: 18, height: 18, flex: 'none' }} />}
        <span>{msg.text}</span>
      </div>
    </div>,
    document.body,
  ) : null;
  return { show, node };
}
