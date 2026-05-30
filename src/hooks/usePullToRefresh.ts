import { useEffect, useRef, useState } from 'react';

/**
 * 下方向スワイプで更新する Pull-to-Refresh フック。
 *
 * - コンテナ内でタッチされたスクロール要素が最上部(scrollTop<=0)のときだけ作動。
 * - 横スワイプ(dx>dy)の場合は作動しない。
 * - React の onTouchMove は passive 扱いで preventDefault が効かないため、
 *   ネイティブの addEventListener({passive:false}) で登録する。
 *
 * 戻り値の pull(px) と refreshing/dragging を使って、呼び出し側で
 * インジケータ表示とコンテンツの translateY を行う。
 */
export function usePullToRefresh(
  onRefresh: () => void | Promise<void>,
  enabled: boolean = true,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [dragging, setDragging] = useState(false);
  // settle(0へ戻る)アニメーション中フラグ。transform を一時的に維持するために使う。
  const [settling, setSettling] = useState(false);

  // ネイティブハンドラ内から最新値を読むための ref
  const pullRef = useRef(0);
  const refreshingRef = useRef(false);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  const setPullValue = (v: number) => {
    pullRef.current = v;
    setPull(v);
  };

  // 0 へ戻る settle アニメーションを開始する。
  // transform を一時的に維持し、260ms 後に解除する。
  const startSettle = () => {
    setSettling(true);
    setTimeout(() => setSettling(false), 260);
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !enabled) return;

    const THRESHOLD = 70; // この距離以上引いたら更新
    const MAX = 110; // 最大引っ張り量
    const DAMP = 0.5; // 抵抗（指の移動量に対する表示量の比率）

    const state = {
      startX: 0,
      startY: 0,
      active: false,
      pulling: false,
      scrollEl: null as HTMLElement | null,
    };

    // タッチ位置から最も近いスクロール可能な祖先要素を探す
    const findScrollable = (node: HTMLElement | null): HTMLElement | null => {
      let cur: HTMLElement | null = node;
      while (cur && cur !== el.parentElement) {
        const style = getComputedStyle(cur);
        const oy = style.overflowY;
        if ((oy === 'auto' || oy === 'scroll') && cur.scrollHeight > cur.clientHeight) {
          return cur;
        }
        if (cur === el) break;
        cur = cur.parentElement;
      }
      return null;
    };

    const onStart = (e: TouchEvent) => {
      if (refreshingRef.current || e.touches.length !== 1) return;
      const t = e.touches[0];
      const scrollEl = findScrollable(e.target as HTMLElement);
      const atTop = !scrollEl || scrollEl.scrollTop <= 0;
      state.startX = t.clientX;
      state.startY = t.clientY;
      state.scrollEl = scrollEl;
      state.pulling = false;
      state.active = atTop;
    };

    const onMove = (e: TouchEvent) => {
      if (!state.active || refreshingRef.current) return;
      const t = e.touches[0];
      const dy = t.clientY - state.startY;
      const dx = t.clientX - state.startX;
      const atTop = !state.scrollEl || state.scrollEl.scrollTop <= 0;

      // 横方向の移動が優勢なら作動しない
      if (!state.pulling && Math.abs(dx) > Math.abs(dy)) {
        state.active = false;
        return;
      }

      if (dy > 0 && atTop) {
        if (!state.pulling) setDragging(true);
        state.pulling = true;
        const damped = Math.min(MAX, dy * DAMP);
        setPullValue(damped);
        if (e.cancelable) e.preventDefault();
      } else if (dy <= 0) {
        if (state.pulling) {
          state.pulling = false;
          setDragging(false);
          setPullValue(0);
        }
      }
    };

    const finish = async () => {
      if (!state.active && !state.pulling) {
        if (pullRef.current !== 0) setPullValue(0);
        return;
      }
      const reached = state.pulling && pullRef.current >= THRESHOLD;
      state.active = false;
      state.pulling = false;
      setDragging(false);

      if (reached) {
        refreshingRef.current = true;
        setRefreshing(true);
        setPullValue(THRESHOLD);
        try {
          await onRefreshRef.current();
        } catch {
          /* noop */
        }
        setTimeout(() => {
          refreshingRef.current = false;
          setRefreshing(false);
          setPullValue(0);
          startSettle();
        }, 600);
      } else {
        setPullValue(0);
        startSettle();
      }
    };

    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', finish, { passive: true });
    el.addEventListener('touchcancel', finish, { passive: true });

    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', finish);
      el.removeEventListener('touchcancel', finish);
    };
  }, [enabled]);

  // ジェスチャー中・更新中・settle 中のいずれかであれば transform を適用すべき。
  // それ以外では transform を外し、position:fixed の子孫モーダルを
  // containing-block トラップから守る。
  const engaged = dragging || refreshing || settling || pull > 0;

  return { containerRef, pull, refreshing, dragging, engaged };
}
