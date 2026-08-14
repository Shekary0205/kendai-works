import { useState, useEffect } from 'react';

export function useIOSPWA() {
  // visualViewport.height。キーボード表示で縮む「見えている高さ」。
  const [viewportHeight, setViewportHeight] = useState(window.innerHeight);
  // window.innerHeight。iOSではキーボードで変化しない「レイアウト高さ」。固定
  // レイアウトの高さに使うと、議事録画面のようにキーボードで縮まず、フォーカス時
  // に画面全体がスクロールするのを防げる（内部スクローラだけが動く）。
  const [layoutHeight, setLayoutHeight] = useState(window.innerHeight);
  const [isIOSPWA, setIsIOSPWA] = useState(false);
  const [isMobile, setIsMobile] = useState(false);
  // ソフトキーボード表示中か。表示中は下部タブバーを隠して、タブが本文の上に
  // せり上がってきて画面を覆う不具合を防ぐ（全機能共通）。
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useEffect(() => {
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
    const isStandalone = (window.navigator as any).standalone === true;
    const isPWA = isIOS && isStandalone;
    setIsIOSPWA(isPWA);

    // モバイルブラウザ判定（iOS/Android両方）
    const checkMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
    setIsMobile(checkMobile);

    // モバイルブラウザでは常にビューポート高さを追跡
    // ※ visualViewport.heightを使用することで、キーボード表示時に正確な高さを取得
    //    window.innerHeightはiOSでキーボード表示時に変化しない
    const updateHeight = () => {
      const vp = window.visualViewport;
      const h = vp ? Math.round(vp.height) : window.innerHeight;
      setViewportHeight(h);
      // レイアウト高さ(キーボードで変化しない)を更新。回転/URLバー開閉時のみ変わる。
      setLayoutHeight(window.innerHeight);
      // ソフトキーボード表示判定: レイアウトビューポート(innerHeight)より視覚ビューポート
      // が 150px 以上小さければキーボード表示中とみなす。iOS は innerHeight がキーボード
      // 表示で変化しないため、この差分で確実に検出できる（URLバー開閉程度では誤検知しない）。
      setKeyboardOpen(window.innerHeight - h > 150);
    };

    updateHeight();
    window.addEventListener('resize', updateHeight);
    window.addEventListener('orientationchange', updateHeight);

    // visualViewportを使用してキーボード表示時の高さ変化を追跡
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', updateHeight);
    }

    return () => {
      window.removeEventListener('resize', updateHeight);
      window.removeEventListener('orientationchange', updateHeight);
      if (window.visualViewport) {
        window.visualViewport.removeEventListener('resize', updateHeight);
      }
    };
  }, []);

  return { isIOSPWA, viewportHeight, layoutHeight, isMobile, keyboardOpen };
}
