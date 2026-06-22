/**
 * モーダルの「戻るボタン」用 履歴マーカー 一元管理モジュール
 *
 * 背景:
 *   以前は useAnimatedModal / useBackButtonClose が各インスタンスごとに
 *   history.pushState でマーカーを積み、閉じる時に history.back() で取り除いて
 *   いた。しかし「requestClose を通さずに親 state でアンマウントして閉じる」
 *   経路（保存・削除・モーダル入れ替え 等）ではマーカーが取り除かれず、
 *   履歴に孤児マーカーが溜まっていた。その結果、戻るボタンが孤児のぶん
 *   空振りし「戻るが効かない＝フリーズ」に見えていた。
 *
 * 方針（このモジュール）:
 *   - アプリ全体で「開いているモーダルのスタック」を1つだけ持つ。
 *   - 「モーダルが1つ以上開いている間、履歴エントリをちょうど1つ」保つ。
 *   - 開閉のたびにマイクロタスクで *まとめて* 履歴を整合させる
 *     （= モーダル入れ替えは同一tickで close→open されるので、整合時には
 *       スタック長が変わらず、マーカーを「再利用」する。pushState と
 *       history.back() の非同期競合が起きない）。
 *   - ユーザーが戻るを押した時は最前面のモーダルを1つ閉じる。まだ残って
 *     いれば次の戻る用にマーカーを積み直す（ネストにも対応）。
 *   - 自分が発火させた history.back() の popstate は無視する。
 *   - 取り残された孤児マーカーに着地した場合は1回だけ自己backして透過させる。
 *
 * これにより呼び出し側（各モーダル）を変更せずに、孤児マーカー・入れ替え
 * 競合・複数 popstate リスナーの取り合いをまとめて解消する。
 */

let _seq = 0;
/** モーダルごとに一意なエントリ ID を採番 */
export function nextModalEntryId(): number {
  _seq += 1;
  return _seq;
}

interface Entry {
  id: number;
  onBack: () => void;
}

// 開いているモーダルのスタック（手前ほど末尾）
const stack: Entry[] = [];
// 現在 history に「モーダル層エントリ」を1つ積んでいるか
let markerPresent = false;
let reconcileScheduled = false;

// 自分が呼んだ history.back() による popstate を1回だけ読み飛ばすためのフラグ。
// - popstate が届けば即クリア。
// - 一部ブラウザ（Chromium）は直後の pushState で保留中の back を取り消し、
//   popstate が二度と来ないことがある。フラグが固着して次の本物の戻るを
//   握り潰すのを防ぐため、セーフティタイマで短時間後に必ずクリアする。
let selfBack = false;
let selfBackTimer: ReturnType<typeof setTimeout> | null = null;

function armSelfBack(): void {
  selfBack = true;
  if (selfBackTimer !== null) clearTimeout(selfBackTimer);
  selfBackTimer = setTimeout(() => {
    selfBack = false;
    selfBackTimer = null;
  }, 200);
}

function clearSelfBack(): void {
  selfBack = false;
  if (selfBackTimer !== null) {
    clearTimeout(selfBackTimer);
    selfBackTimer = null;
  }
}

function selfBackTo(): void {
  armSelfBack();
  try {
    window.history.back();
  } catch {
    clearSelfBack();
  }
}

function scheduleReconcile(): void {
  if (reconcileScheduled) return;
  reconcileScheduled = true;
  // マイクロタスクでまとめて整合（同一tickの close+open をバッチ化）
  Promise.resolve().then(runReconcile);
}

function runReconcile(): void {
  reconcileScheduled = false;
  if (typeof window === 'undefined') return;
  const want = stack.length > 0;

  if (want && !markerPresent) {
    // モーダルが開いた → エントリを1つ積む
    try {
      window.history.pushState(
        { ...(window.history.state || {}), __modalLayer: true },
        '',
        window.location.href,
      );
      markerPresent = true;
    } catch {
      // pushState 失敗時は何もしない
    }
  } else if (!want && markerPresent) {
    // 全モーダルが閉じた → 自分のエントリを取り除く
    markerPresent = false;
    const st = window.history.state as { __modalLayer?: boolean } | null;
    // 自分のマーカーが最前面にある時だけ取り除く。
    // （別の pushState が上に乗っている場合は誤って pop しない。埋没した
    //   マーカーは後で「孤児マーカーに着地したら自動消費」する popstate 側で処理）
    if (st && st.__modalLayer) {
      selfBackTo();
    }
  }
  // want === markerPresent の場合は履歴操作なし。
  // （モーダル入れ替え時は close→open で stack 長が変わらないので、ここに来て
  //   既存マーカーがそのまま新しいモーダルのものとして再利用される）
}

/** モーダルが表示され始めた時に呼ぶ。onBack はユーザーが戻るを押した時に実行される */
export function openModalEntry(id: number, onBack: () => void): void {
  const existing = stack.find((e) => e.id === id);
  if (existing) {
    existing.onBack = onBack;
    return;
  }
  stack.push({ id, onBack });
  scheduleReconcile();
}

/** モーダルが閉じた / アンマウントされた時に呼ぶ */
export function closeModalEntry(id: number): void {
  const idx = stack.findIndex((e) => e.id === id);
  if (idx === -1) return;
  stack.splice(idx, 1);
  scheduleReconcile();
}

if (typeof window !== 'undefined') {
  window.addEventListener('popstate', () => {
    if (selfBack) {
      // 自分が呼んだ history.back() による popstate → 1回無視
      clearSelfBack();
      return;
    }
    if (stack.length === 0) {
      // モーダルは開いていない。ただし過去に埋没した「孤児マーカー」に
      // 着地した場合は、その場で1回だけ自己backして透過的に飛ばす
      // （戻るが空振りして見える問題の保険）。
      const st = window.history.state as { __modalLayer?: boolean } | null;
      if (st && st.__modalLayer) {
        selfBackTo();
      }
      return;
    }
    // ユーザーが戻るを押した → ブラウザが「モーダル層エントリ」を1つ消費した。
    // 最前面のモーダルを1つ閉じる。
    markerPresent = false;
    const top = stack.pop();
    try {
      top?.onBack();
    } catch {
      // onBack 内のエラーは握りつぶす
    }
    // まだモーダルが残っていれば、次の戻る用にエントリを積み直す（ネスト対応）
    if (stack.length > 0) scheduleReconcile();
  });
}
