import { useState, useEffect } from 'react';

export function useIOSPWA() {
  const [viewportHeight, setViewportHeight] = useState(window.innerHeight);
  const [isIOSPWA, setIsIOSPWA] = useState(false);

  useEffect(() => {
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
    const isStandalone = (window.navigator as any).standalone === true;
    const isPWA = isIOS && isStandalone;
    setIsIOSPWA(isPWA);

    if (isPWA) {
      const updateHeight = () => {
        setViewportHeight(window.innerHeight);
      };
      updateHeight();
      window.addEventListener('resize', updateHeight);
      window.addEventListener('orientationchange', updateHeight);
      return () => {
        window.removeEventListener('resize', updateHeight);
        window.removeEventListener('orientationchange', updateHeight);
      };
    }
  }, []);

  return { isIOSPWA, viewportHeight };
}
