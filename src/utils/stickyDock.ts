/**
 * 画面の下に留まるボタン置き場の「台」を、後ろに中身が流れているときだけ出す(アプリ全体で1か所)
 *
 * 困っていたこと:
 *   主ボタン(「ファイルを追加」など)の置き場は、各画面が inline で
 *   `position: sticky; bottom: 0; background: linear-gradient(to top, var(--kw-bg) 70%, transparent)`
 *   を指定している。テーマ(背景に絵がある)では、この塗りを左右の端まで届く「台」に置き換えている
 *   (styles/kw-themes.css)。ところが一覧が短いと、置き場は画面の下に留まらず中身のすぐ後ろ
 *   (画面の途中)に来るので、ボタンの後ろに横長の帯だけが浮いて見えていた。
 *
 * やり方:
 *   置き場の前にある中身が置き場の下まで続いている(=画面の下に留まって、後ろを一覧が流れている)
 *   ときだけ `data-kw-stuck` を付け、そのときだけ台(標準ではグラデーション)を塗る。
 *   付いていないときは塗らず、ボタンだけが背景の上に置かれる。CSS は styles/kw-themes.css にある。
 *   - 個々の画面の作りを変えずに、同じ指定の置き場すべて(これから足すものも)に効く。
 *   - スクロール・大きさの変更・中身の入れ替えのたびに、次の描画の前に1回だけ測り直す。
 */

/** 各画面が置き場に付けている塗り。React が style 属性に書き出す文字列の先頭と同じ */
export const DOCK_SELECTOR = '[style*="linear-gradient(to top, var(--kw-bg) 70%"]';
export const STUCK_ATTR = 'data-kw-stuck';

/**
 * 置き場の後ろに中身が重なっているか。
 * 置き場より前にある兄弟要素の下端が、置き場の上端より下にあれば重なっている
 * (sticky で画面の下に留まっているときだけ起こる)。
 */
export function isDockOverlapping(bar: Element): boolean {
  const top = bar.getBoundingClientRect().top;
  for (let el = bar.previousElementSibling; el; el = el.previousElementSibling) {
    const r = el.getBoundingClientRect();
    if (r.height === 0 && r.width === 0) continue;
    if (r.bottom > top + 1) return true;
  }
  return false;
}

let installed = false;

export function installStickyDock(): void {
  if (installed || typeof window === 'undefined' || typeof document === 'undefined') return;
  installed = true;

  let queued = false;
  const update = () => {
    queued = false;
    document.querySelectorAll(DOCK_SELECTOR).forEach((bar) => {
      const stuck = isDockOverlapping(bar);
      if (stuck !== bar.hasAttribute(STUCK_ATTR)) {
        if (stuck) bar.setAttribute(STUCK_ATTR, '');
        else bar.removeAttribute(STUCK_ATTR);
      }
    });
  };
  const schedule = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(update);
  };

  // スクロールは泡立たないので捕捉側で受ける(画面の中のスクロール枠も含む)
  document.addEventListener('scroll', schedule, { capture: true, passive: true });
  window.addEventListener('resize', schedule, { passive: true });
  const start = () => {
    // 一覧の読み込み・画面の切り替え・開閉で中身の高さが変わる。自分が付ける属性の変化は数えない
    new MutationObserver((records) => {
      if (records.some((m) => m.type !== 'attributes' || m.attributeName !== STUCK_ATTR)) schedule();
    }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['style', 'class', 'open', 'hidden'] });
    schedule();
  };
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
}
