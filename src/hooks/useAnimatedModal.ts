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
      // 1. レンダリングを止める（コンポーネントの視覚的アンマウント）
      setRender(false);
      setClosing(false);
      closingRef.current = false;
      // 2. 親に通知（親が showModal=false 等で再描画しない場合でも、
      //    上記 setRender(false) で portal/null が返るので画面から消える）
      onClose();
      // 3. 戻るボタン以外で閉じた場合は履歴のモーダルマーカーを取り除く
      //    (popstate 経由で閉じた場合は popstateClosingRef.current === true)
      if (historyPushedRef.current && !popstateClosingRef.current) {
        historyPushedRef.current = false;
        try { window.history.back(); } catch {}
      } else {
        popstateClosingRef.current = false;
        historyPushedRef.current = false;
      }
    }, duration);
  }, [onClose, duration]);

  // モーダルが「描画されている間」だけブラウザ戻るボタン対応を有効にする
  useEffect(() => {
    if (!render) return;
    // 既に push 済みなら何もしない
    if (!historyPushedRef.current) {
      try {
        window.history.pushState(
          { ...(window.history.state || {}), __modalOpen: Date.now() },
          '',
          window.location.href,
        );
        historyPushedRef.current = true;
      } catch {}
    }
    const handler = (_e: PopStateEvent) => {
      // 閉じる処理が既に進行中なら何もしない
      if (closingRef.current) return;
      // popstate 経由で閉じることをマーク
      popstateClosingRef.current = true;
      // requestClose ではなく直接アニメ後に親通知 (history.back() は呼ばない)
      closingRef.current = true;
      setClosing(true);
      setTimeout(() => {
        setRender(false);
        setClosing(false);
        closingRef.current = false;
        historyPushedRef.current = false;
        popstateClosingRef.current = false;
        onClose();
      }, duration);
    };
    window.addEventListener('popstate', handler);
    return () => window.removeEventListener('popstate', handler);
  }, [render, onClose, duration]);

  return { render, closing, requestClose };
}
