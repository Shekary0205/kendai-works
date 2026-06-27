import { useEffect, useLayoutEffect, useRef } from 'react';

/**
 * 内部ビュー切替時に、スクロール位置をビューごとに保存／復元するフック。
 *
 * このアプリの画面は Dashboard の `fixed inset-0 flex flex-col` 配下にあり、
 * 実際にスクロールするのは各フィーチャーの `flex-1 overflow-y-auto` ラッパ
 * （= window ではない）。一覧→詳細のように内容が短いビューへ遷移すると
 * ブラウザがコンテナの scrollTop を 0 付近にクランプしてしまい、戻った時に
 * 一覧が先頭に戻ってしまう。
 *
 * 使い方:
 *   const rootRef = useScrollMemory(view);   // view は現在の内部ビューを表す文字列
 *   return <div ref={rootRef}> ... </div>;   // 各ビューのルートに ref を付ける
 *
 * 仕組み:
 *   - ルート要素から最も近い overflow-y(auto|scroll) の祖先をスクロール
 *     コンテナとして検出する。
 *   - スクロール中は常に現在ビューの scrollTop を記録する。
 *   - view が変わったら、保存済みの位置へ復元する（無ければ 0 = 先頭）。
 */
export function useScrollMemory<T extends HTMLElement = HTMLDivElement>(viewKey: string) {
  const rootRef = useRef<T | null>(null);
  const positions = useRef<Record<string, number>>({});
  const containerRef = useRef<HTMLElement | null>(null);

  const getContainer = (): HTMLElement | null => {
    if (containerRef.current && document.contains(containerRef.current)) {
      return containerRef.current;
    }
    let el: HTMLElement | null = rootRef.current;
    while (el) {
      const oy = window.getComputedStyle(el).overflowY;
      if (oy === 'auto' || oy === 'scroll') {
        containerRef.current = el;
        return el;
      }
      el = el.parentElement;
    }
    return null;
  };

  // スクロール中は現在ビューの位置を記録
  useEffect(() => {
    const c = getContainer();
    if (!c) return;
    positions.current[viewKey] = c.scrollTop;
    const onScroll = () => { positions.current[viewKey] = c.scrollTop; };
    c.addEventListener('scroll', onScroll, { passive: true });
    return () => c.removeEventListener('scroll', onScroll);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey]);

  // ビュー変更後、保存済み位置へ復元（レイアウト確定のため rAF を挟む）
  useLayoutEffect(() => {
    const saved = positions.current[viewKey] ?? 0;
    const apply = () => {
      const c = getContainer();
      if (c) c.scrollTop = saved;
    };
    apply();
    const r = requestAnimationFrame(apply);
    return () => cancelAnimationFrame(r);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey]);

  return rootRef;
}
