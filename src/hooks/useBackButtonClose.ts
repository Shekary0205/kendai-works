/**
 * ブラウザ/システム戻るボタンでモーダルを閉じる挙動を提供するフック
 *
 * 使い方:
 *   useBackButtonClose(isOpen, onClose);
 *
 * 仕組み:
 *   - 履歴マーカーの管理は modalHistory（アプリ全体で一元管理）に委譲する。
 *   - isOpen の間だけ履歴エントリを登録し、閉じ/アンマウント時に必ず解除する。
 *   - ユーザーが戻るを押すと最前面のモーダルから順に onClose が呼ばれる。
 *
 * 以前は各インスタンスが個別に pushState/popstate を扱っていたため、
 * 親 state でのアンマウントやモーダル入れ替えでマーカーが取り残され、
 * 戻るボタンが空振りする（フリーズに見える）不具合があった。modalHistory
 * への委譲によりマーカーが常に対称に管理され、その問題が解消される。
 */
import { useEffect, useRef } from 'react';
import { openModalEntry, closeModalEntry, nextModalEntryId } from './modalHistory';

export function useBackButtonClose(isOpen: boolean, onClose: () => void) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const idRef = useRef(0);
  if (idRef.current === 0) idRef.current = nextModalEntryId();

  useEffect(() => {
    if (!isOpen) return;
    const id = idRef.current;
    openModalEntry(id, () => onCloseRef.current());
    return () => closeModalEntry(id);
  }, [isOpen]);
}
