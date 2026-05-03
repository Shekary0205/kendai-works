/**
 * 左端から右へのスワイプで画面を1つ戻すジェスチャーフック。
 *
 * 動作仕様:
 * - 左端 (EDGE_THRESHOLD px 以内) からタッチ開始
 * - 右へ MIN_DISTANCE px 以上移動
 * - 縦移動は横移動の MAX_VERTICAL_RATIO 倍以下 (誤検知防止)
 * - 1 秒以内のジェスチャーのみ有効
 * - 条件が揃ったら window.history.back() を呼び、各画面の useBackButtonClose
 *   ハンドラーが popstate を受けて閉じる挙動につながる
 *
 * iOS Safari ネイティブのスワイプバックとも共存可能（両方発火しても
 * history.back() は同じ動作になるため副作用なし）。
 *
 * Capacitor Android では WebView のシステムジェスチャーがないため、
 * 本フックが事実上の唯一のスワイプバック手段になる。
 */
import { useEffect } from 'react';

const EDGE_THRESHOLD = 30;       // 左端からの開始許容範囲 (px)
const MIN_DISTANCE = 80;         // 戻る判定の最低横移動距離 (px)
const MAX_VERTICAL_RATIO = 0.6;  // 縦移動 / 横移動 の許容比
const MAX_DURATION_MS = 1000;    // 最大スワイプ時間

export function useSwipeBackGesture(enabled: boolean = true) {
  useEffect(() => {
    if (!enabled) return;

    let startX = 0;
    let startY = 0;
    let startTime = 0;
    let tracking = false;

    const isInsideHorizontalScroll = (el: EventTarget | null): boolean => {
      // 開始要素から親方向に辿り、横スクロール可能な要素があれば
      // ジェスチャーを無効化する (タブバー等の横スクロールと競合しないように)
      let node: HTMLElement | null = el as HTMLElement | null;
      while (node && node !== document.body) {
        const style = window.getComputedStyle(node);
        const overflowX = style.overflowX;
        if (
          (overflowX === 'auto' || overflowX === 'scroll') &&
          node.scrollWidth > node.clientWidth
        ) {
          return true;
        }
        node = node.parentElement;
      }
      return false;
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      if (t.clientX > EDGE_THRESHOLD) return;
      // 横スクロール可能な祖先がある要素から開始した場合は無効
      if (isInsideHorizontalScroll(e.target)) return;
      startX = t.clientX;
      startY = t.clientY;
      startTime = Date.now();
      tracking = true;
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (!tracking) return;
      tracking = false;
      const t = e.changedTouches[0];
      const dx = t.clientX - startX;
      const dy = Math.abs(t.clientY - startY);
      const dt = Date.now() - startTime;

      if (
        dx >= MIN_DISTANCE &&
        dy <= dx * MAX_VERTICAL_RATIO &&
        dt < MAX_DURATION_MS
      ) {
        // 戻る (popstate を発火 → useBackButtonClose 等が反応)
        try {
          window.history.back();
        } catch {
          // 履歴がない場合は何もしない
        }
      }
    };

    const onTouchCancel = () => {
      tracking = false;
    };

    // passive: true で native scroll を妨げない
    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchend', onTouchEnd, { passive: true });
    document.addEventListener('touchcancel', onTouchCancel, { passive: true });

    return () => {
      document.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('touchcancel', onTouchCancel);
    };
  }, [enabled]);
}
