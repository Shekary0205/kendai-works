/**
 * 窓を閉じるときの動き(アプリ全体で1か所)
 *
 * 困っていたこと:
 *   詳細・登録フォームの窓、下から出る窓、確認の窓は、開くときは動きがあるのに、
 *   閉じるときは画面から一瞬で消えていた(多くの窓は「表示中なら描く」だけの作りで、
 *   閉じた瞬間に React が要素を取り除くため)。
 *
 * やり方:
 *   React が窓の外枠を画面から取り除こうとしたとき、その要素だけはすぐには消さずに
 *   「閉じる動き」を付けて残し、動きが終わったら取り除く。
 *   - React 側ではもう閉じ終わっているので、閉じたあとの処理(一覧の読み直しなど)は今までどおり
 *     その場で動く。残っている窓は見た目だけで、押しても何も起きない。
 *     閉じている途中(0.2秒ほど)の押下は窓が受け止めるので、二重に押しても誤動作しない。
 *   - 個々の画面の作りを変えずに、全部の窓(今の窓もこれから足す窓も)に効く。
 *   - すでに自分で閉じる動きを付けている窓(is-closing が付いている、または透明になっている)は
 *     二重に動かさない。
 *   - 端末で「動きを減らす」を選んでいる人には、今までどおりすぐに消す。
 *
 * 対象(どれも新デザインの部品):
 *   - .kw-full           … 画面全体に重ねる詳細・登録フォーム(PC では中央の窓)
 *   - 直下に .kw-sheet   … 下から出る窓(PC では中央の窓)と、うしろの暗幕 .kw-scrim
 *   - 直下に .kw-dialog  … まんなかに出る確認の窓と、うしろの暗幕
 * 動きの中身は styles/kw.css と styles/pc.css の「is-closing」にある。
 */

/** 閉じる動きの長さ(ミリ秒)。CSS 側の一番長い動き(0.2秒)より少しだけ長く取る */
const EXIT_MS = 240;

function isModalRoot(el: Element): boolean {
  const cl = el.classList;
  if (!cl) return false;
  if (cl.contains('kw-full')) return true;
  // 外枠(.kw)の直下に、下から出る窓か確認の窓がある
  for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
    const ccl = c.classList;
    if (ccl.contains('kw-sheet') || ccl.contains('kw-dialog')) return true;
  }
  return false;
}

/** その窓がすでに自分で閉じる動きをしている(または見えていない) */
function alreadyClosing(el: HTMLElement): boolean {
  if (el.classList.contains('is-closing')) return true;
  if (el.style.opacity === '0') return true;
  return false;
}

const SWALLOW = ['click', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend'] as const;
function swallow(e: Event) {
  e.stopPropagation();
  if (e.type === 'click') e.preventDefault();
}

let reduceMotion: MediaQueryList | null = null;

export function installModalExitAnimations() {
  if (typeof window === 'undefined' || typeof Node === 'undefined') return;
  const proto = Node.prototype as Node & { __kwModalExit?: boolean };
  if (proto.__kwModalExit) return;
  proto.__kwModalExit = true;

  try { reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)'); } catch { reduceMotion = null; }

  const originalRemoveChild = Node.prototype.removeChild;

  Node.prototype.removeChild = function removeChild<T extends Node>(this: Node, child: T): T {
    if (
      child instanceof HTMLElement
      && child.parentNode === this
      && !child.hasAttribute('data-kw-leaving')
      && !(reduceMotion && reduceMotion.matches)
      && document.visibilityState !== 'hidden'
      && isModalRoot(child)
      && !alreadyClosing(child)
    ) {
      const parent = this;
      child.setAttribute('data-kw-leaving', '');
      // 見た目だけ残す。中のボタンは押せず(CSS)、外枠に来た押下はここで止めて下の画面にも届けない。
      // (閉じている途中に「戻る」を2回押しても、うしろの画面まで戻ってしまわないように)
      child.setAttribute('aria-hidden', 'true');
      for (const type of SWALLOW) child.addEventListener(type, swallow);
      const active = document.activeElement;
      if (active instanceof HTMLElement && child.contains(active)) active.blur();
      child.classList.add('is-closing');
      window.setTimeout(() => {
        if (child.parentNode === parent) originalRemoveChild.call(parent, child);
      }, EXIT_MS);
      return child;
    }
    return originalRemoveChild.call(this, child) as T;
  };
}
