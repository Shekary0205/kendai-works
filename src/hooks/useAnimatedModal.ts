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
 */
import { useState, useEffect, useCallback, useRef } from 'react';

export function useAnimatedModal(isOpen: boolean, onClose: () => void, duration = 220) {
  const [render, setRender] = useState(isOpen);
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);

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
    }, duration);
  }, [onClose, duration]);

  return { render, closing, requestClose };
}
