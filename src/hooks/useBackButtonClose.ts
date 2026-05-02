/**
 * ブラウザ/システム戻るボタンでモーダルを閉じる挙動を提供するフック
 *
 * 使い方:
 *   useBackButtonClose(isOpen, onClose);
 *
 * 仕組み:
 *   - モーダルが開いた瞬間に history.pushState でモーダルマーカーを追加
 *   - 戻るボタン押下 → popstate → onClose() を呼ぶ (画面遷移しない)
 *   - X ボタン等で閉じた場合は history.back() でマーカーを除去
 */
import { useEffect, useRef } from 'react';

export function useBackButtonClose(isOpen: boolean, onClose: () => void) {
  const pushedRef = useRef(false);
  const popstateClosingRef = useRef(false);

  useEffect(() => {
    if (!isOpen) return;

    // pushState で「モーダル層」を1段追加
    try {
      window.history.pushState(
        { ...(window.history.state || {}), __modalOpen: Date.now() },
        '',
        window.location.href,
      );
      pushedRef.current = true;
    } catch {}

    const handler = (_e: PopStateEvent) => {
      popstateClosingRef.current = true;
      pushedRef.current = false;
      onClose();
    };
    window.addEventListener('popstate', handler);

    return () => {
      window.removeEventListener('popstate', handler);
      // X ボタン等で閉じる場合 (popstate 経由ではない) はマーカーを取り除く
      if (pushedRef.current && !popstateClosingRef.current) {
        pushedRef.current = false;
        try { window.history.back(); } catch {}
      } else {
        pushedRef.current = false;
        popstateClosingRef.current = false;
      }
    };
  }, [isOpen, onClose]);
}
