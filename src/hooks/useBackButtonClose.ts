/**
 * ブラウザ/システム戻るボタンでモーダルを閉じる挙動を提供するフック
 *
 * 使い方:
 *   useBackButtonClose(isOpen, onClose);
 *
 * 仕組み:
 *   - モーダルが開いた瞬間に history.pushState でモーダル固有の marker を追加
 *   - 戻るボタン押下 → popstate → 自分の marker が消えていれば onClose()
 *   - X ボタン等で閉じた場合は history.back() で marker を除去
 *
 * ネスト対応:
 *   各 hook は固有の marker (___modalId) を発行する。popstate 発火時、
 *   現在の history.state.___modalIds に自分の marker が含まれていなければ
 *   "自分が pop された" と判断し onClose を呼ぶ。含まれていれば、より深い
 *   モーダル(子)の pop なので無視する。これで親→子のネスト構造でも誤発火しない。
 *
 * 重要: useEffect の依存配列は [isOpen] のみ。onClose は useRef で
 * 最新値を保持。これで親が毎レンダーで新しい arrow function を渡しても
 * effect が再実行されず、不要な history.back() が起きない。
 */
import { useEffect, useRef } from 'react';

let nextModalId = 1;

export function useBackButtonClose(isOpen: boolean, onClose: () => void) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const pushedRef = useRef(false);
  const popstateClosingRef = useRef(false);
  const modalIdRef = useRef<number>(0);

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

    // モーダルが開いた → 固有 ID を発行して pushState
    const myId = nextModalId++;
    modalIdRef.current = myId;
    try {
      const prev = window.history.state || {};
      const prevIds: number[] = Array.isArray(prev.___modalIds) ? prev.___modalIds : [];
      window.history.pushState(
        { ...prev, ___modalIds: [...prevIds, myId], __modalOpen: Date.now() },
        '',
        window.location.href,
      );
      pushedRef.current = true;
    } catch {}

    const handler = (_e: PopStateEvent) => {
      // 現在の history.state に自分の ID が残っているかチェック
      const ids: number[] = Array.isArray(window.history.state?.___modalIds)
        ? window.history.state.___modalIds
        : [];
      if (ids.includes(myId)) {
        // 自分はまだ生きている (子モーダルが pop された) → 何もしない
        return;
      }
      // 自分が pop された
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
