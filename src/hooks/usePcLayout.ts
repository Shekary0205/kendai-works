import { useEffect, useState } from 'react';

/** PC 向けの並び(左メニュー+上のバー)に切り替える幅。これ未満はスマホ版のまま。 */
export const PC_MIN_WIDTH = 1024;
const QUERY = `(min-width: ${PC_MIN_WIDTH}px)`;

/** 画面の幅が PC 向けかどうか。幅を変えるとその場で切り替わる。 */
export function usePcLayout(): boolean {
  const [isPc, setIsPc] = useState(() => typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(QUERY).matches);
  useEffect(() => {
    if (!window.matchMedia) return;
    const mq = window.matchMedia(QUERY);
    const onChange = () => setIsPc(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return isPc;
}
