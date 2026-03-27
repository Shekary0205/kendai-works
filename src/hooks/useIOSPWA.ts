import { useState, useEffect } from 'react';

export function useIOSPWA() {
  const [viewportHeight, setViewportHeight] = useState(window.innerHeight);
  const [isIOSPWA, setIsIOSPWA] = useState(false);
  const [isMobile, setIsMobile] = useState(false);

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
      setViewportHeight(vp ? Math.round(vp.height) : window.innerHeight);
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

  return { isIOSPWA, viewportHeight, isMobile };
}
