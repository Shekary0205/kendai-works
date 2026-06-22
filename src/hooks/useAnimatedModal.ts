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
 * ブラウザ/システムの戻るボタンでもモーダルが閉じる。
 *   - 履歴マーカーの管理は modalHistory（アプリ全体で一元管理）に委譲する。
 *   - 表示中のみ履歴エントリを登録し、閉じ/アンマウント時に必ず解除されるため、
 *     孤児マーカーが溜まらない（= 戻るボタンが空振りしてフリーズする問題を解消）。
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import { openModalEntry, closeModalEntry, nextModalEntryId } from './modalHistory';

export function useAnimatedModal(isOpen: boolean, onClose: () => void, duration = 220) {
  const [render, setRender] = useState(isOpen);
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  // onClose は毎レンダーで新しい arrow function が来るので ref で最新値を保持
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // このモーダル固有の履歴エントリ ID
  const idRef = useRef(0);
  if (idRef.current === 0) idRef.current = nextModalEntryId();

  // isOpen の変化を反映（開く）
  useEffect(() => {
    if (isOpen) {
      setRender(true);
      setClosing(false);
      closingRef.current = false;
    }
  }, [isOpen]);

  // 閉じアニメーション後に onClose を呼ぶ共通処理（×ボタン・戻るボタン共通）
  const animateAndClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    setTimeout(() => {
      setRender(false);
      setClosing(false);
      closingRef.current = false;
      onCloseRef.current();
    }, duration);
  }, [duration]);

  // 親側で isOpen=false にされた場合（手動で setShow(false) 等）も閉じアニメ
  useEffect(() => {
    if (!isOpen && render && !closingRef.current) {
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

  // 描画されている間だけ履歴エントリを登録（戻るボタンで閉じる）。
  // 履歴の整合自体は modalHistory が一元管理するので、ここは登録/解除のみ。
  // render が false になる（閉じアニメ完了）かアンマウントで必ず解除されるため
  // マーカーが取り残されない。
  useEffect(() => {
    if (!render) return;
    const id = idRef.current;
    openModalEntry(id, () => animateAndClose());
    return () => closeModalEntry(id);
  }, [render, animateAndClose]);

  // 子側から「閉じる」を要求するとき
  const requestClose = useCallback(() => {
    animateAndClose();
  }, [animateAndClose]);

  return { render, closing, requestClose };
}
