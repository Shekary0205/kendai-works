/**
 * 画面の下に短く出して自動で消えるお知らせ(ブラウザ標準の alert の代わり)。
 * どこからでも呼べるように、React の外で body 直下に置く。
 *   kwToast('備品を登録しました')
 *   kwToast('備品の登録に失敗しました', 'error')
 */
let holder: HTMLDivElement | null = null;

export function kwToast(message: string, kind: 'info' | 'error' = 'info', ms = 2600) {
  if (typeof document === 'undefined') return;
  if (!holder || !document.body.contains(holder)) {
    holder = document.createElement('div');
    holder.className = 'kw-toast-holder';
    holder.setAttribute('role', 'status');
    holder.setAttribute('aria-live', 'polite');
    document.body.appendChild(holder);
  }
  const el = document.createElement('div');
  el.className = `kw-toast${kind === 'error' ? ' is-ng' : ''}`;
  el.textContent = message;
  holder.appendChild(el);
  // 同時に出すのは3件まで
  while (holder.children.length > 3) holder.firstElementChild?.remove();
  window.setTimeout(() => {
    el.classList.add('is-out');
    window.setTimeout(() => el.remove(), 200);
  }, kind === 'error' ? ms + 1400 : ms);
}
