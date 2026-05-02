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
 *
 * 重要: useEffect の依存配列は [isOpen] のみ。onClose は useRef で
 * 最新値を保持。これで親が毎レンダーで新しい arrow function を渡しても
 * effect が再実行されず、不要な history.back() が起きない。
 */
import { useEffect, useRef } from 'react';

export function useBackButtonClose(isOpen: boolean, onClose: () => void) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const pushedRef = useRef(false);
  const popstateClosingRef = useRef(false);

  useEffect(() => {
    if (!isOpen) {
      // モーダルが閉じた → X ボタン等の経路の場合は履歴を戻して
      // 我々が積んだマーカーを取り除く
      if (pushedRef.current && !popstateClosingRef.current) {
        pushedRef.current = false;
        try { window.history.back(); } catch {}
      } else {
        pushedRef.current = false;
        popstateClosingRef.current = false;
      }
      return;
    }

    // モーダルが開いた → pushState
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
      onCloseRef.current();
    };
    window.addEventListener('popstate', handler);

    return () => {
      window.removeEventListener('popstate', handler);
    };
  }, [isOpen]);
}
