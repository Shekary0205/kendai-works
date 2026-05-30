/**
 * モーダルの開閉アニメーション制御フック
 *
 * 使い方:
 *   const { render, closing, requestClose } = useAnimatedModal(showModal, () => setShowModal(false));
 *   if (!render) return null;
 *   return (
 *     <div className={closing ? 'animate-modal-fade-out' : 'animate-modal-fade-in'}>
 *       <div className={closing ? 'animate-modal-slide-down' : 'animate-modal-slide-up'}>
 *         ...
 *         <button onClick={requestClose}>閉じる</button>
 *       </div>
 *     </div>
 *   );
 *
 * ブラウザ/システムの戻るボタンでもモーダルが閉じる挙動も含む
 *   - モーダルが開いた時に history.pushState でマーカーを追加
 *   - 戻るボタンで popstate → モーダルを閉じる (画面遷移はしない)
 *   - X ボタンなどで閉じた時は history.back() でマーカーを除去
 */
import { useState, useEffect, useCallback, useRef } from 'react';

export function useAnimatedModal(isOpen: boolean, onClose: () => void, duration = 220) {
  const [render, setRender] = useState(isOpen);
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const historyPushedRef = useRef(false);
  const popstateClosingRef = useRef(false);
  // このモーダルが pushState で積んだ履歴マーカーの一意 ID。
  // モーダルを入れ子で開いたとき、内側を閉じた popstate が外側のハンドラも
  // 発火させて外側まで閉じてしまう不具合を防ぐために使う。
  // popstate 後の現在の history.state がまだ自分の ID なら、それは「自分より
  // 上に積まれたモーダルが閉じられただけ」なので自分は閉じない。
  const modalIdRef = useRef(0);
  // onClose は毎レンダーで新しい arrow function が来るので ref で最新値を保持
  // effect の依存に入れずに済むようにする (effect の再実行で history.back() が
  // 余計に走るのを避ける)
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // isOpen の変化を反映
  useEffect(() => {
    if (isOpen) {
      setRender(true);
      setClosing(false);
      closingRef.current = false;
    }
  }, [isOpen]);

  // isOpen が false になった時、閉じるアニメ開始
  useEffect(() => {
    if (!isOpen && render && !closingRef.current) {
      // 親側で isOpen=false にされた場合（手動で setShow(false) 等）
      closingRef.current = true;
      setClosing(true);
      const t = setTimeout(() => {
        setRender(false);
        setClosing(false);
        closingRef.current = false;
      }, duration);
      return () => clearTimeout(t);
    }
  }, [isOpen, render, duration]);

  // 子側から「閉じる」を要求するとき。アニメーション後に onClose() を呼ぶ
  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    setTimeout(() => {
      setRender(false);
      setClosing(false);
      closingRef.current = false;
      onCloseRef.current();
      if (historyPushedRef.current && !popstateClosingRef.current) {
        historyPushedRef.current = false;
        try { window.history.back(); } catch {}
      } else {
        popstateClosingRef.current = false;
        historyPushedRef.current = false;
      }
    }, duration);
  }, [duration]);

  // モーダルが「描画されている間」だけブラウザ戻るボタン対応を有効にする
  // 依存は [render] のみ。onClose は ref で最新を読むので effect の再実行を
  // 防げる。
  useEffect(() => {
    if (!render) return;
    if (!historyPushedRef.current) {
      try {
        const id = Date.now() + Math.random();
        modalIdRef.current = id;
        window.history.pushState(
          { ...(window.history.state || {}), __modalOpen: id, __modalId: id },
          '',
          window.location.href,
        );
        historyPushedRef.current = true;
      } catch {}
    }
    const handler = (_e: PopStateEvent) => {
      if (closingRef.current) return;
      // popstate 後、現在の履歴状態がまだ「自分のマーカー」なら、閉じられたのは
      // 自分より上に積まれた入れ子モーダルなので、自分は閉じない。
      const st: any = window.history.state;
      if (st && st.__modalId === modalIdRef.current) return;
      popstateClosingRef.current = true;
      closingRef.current = true;
      setClosing(true);
      setTimeout(() => {
        setRender(false);
        setClosing(false);
        closingRef.current = false;
        historyPushedRef.current = false;
        popstateClosingRef.current = false;
        onCloseRef.current();
      }, duration);
    };
    window.addEventListener('popstate', handler);
    return () => window.removeEventListener('popstate', handler);
  }, [render, duration]);

  return { render, closing, requestClose };
}
