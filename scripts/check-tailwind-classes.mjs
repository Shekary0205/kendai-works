#!/usr/bin/env node
/**
 * プリコンパイル済み src/index.css に存在しない Tailwind クラスの使用を検出する。
 *
 * 使い方:
 *   node scripts/check-tailwind-classes.mjs src/components/survey            # ディレクトリ
 *   node scripts/check-tailwind-classes.mjs src/components/survey/ui.tsx     # ファイル
 *
 * 検出対象: className="..." / className={'...'} / className={`...`} / cx('...') 内の文字列トークン。
 * テンプレートリテラルの ${...} 部分は無視する。テーマ用マーカー（bg-transparent）と
 * animate-* / kw-* は index.css / themes.css に定義があるため許容する。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

const css = readFileSync('src/index.css', 'utf8') + '\n' + readFileSync('src/themes.css', 'utf8');
const targets = process.argv.slice(2);
if (!targets.length) {
  console.error('usage: node scripts/check-tailwind-classes.mjs <file|dir> ...');
  process.exit(2);
}

const ALLOW = new Set([
  'bg-transparent', 'lucide', 'group', 'peer',
  // クラスではない一般的な文字列（inline style の値・import 名など）
  'lucide-react', 'border-box', 'content-box', 'flex-end', 'flex-start', 'space-between', 'space-around', 'nowrap', 'pre-wrap', 'pre-line',
  'react-dom', 'user-select', 'touch-action', 'font-weight', 'line-height', 'text-decoration', 'break-word', 'auto-fill', 'auto-fit', 'min-content', 'max-content', 'fit-content',
  'x-small', 'xx-small', 'x-large', 'xx-large', 'ease-in', 'ease-out', 'ease-in-out', 'step-end', 'step-start', 'no-repeat', 'inline-flex', 'inline-block', 'inline-grid',
  // <input type="..."> の値（クラスではない）
  'datetime-local',
]);
const files = [];
function walk(p) {
  const st = statSync(p);
  if (st.isDirectory()) {
    for (const f of readdirSync(p)) walk(join(p, f));
  } else if (['.tsx', '.jsx', '.ts'].includes(extname(p))) {
    files.push(p);
  }
}
targets.forEach(walk);

function escapeForCss(cls) {
  return cls.replace(/([:./[\]!#%&,()*+?])/g, '\\$1');
}
const cache = new Map();
function present(cls) {
  if (cache.has(cls)) return cache.get(cls);
  const esc = escapeForCss(cls).replace(/\\/g, '\\\\');
  const re = new RegExp('\\.' + esc + '(?=[\\s{,:>)\\\\])');
  const ok = re.test(css);
  cache.set(cls, ok);
  return ok;
}

const CLASS_TOKEN = /^-?[a-z][a-z0-9]*(?:[-:/.][a-z0-9\[\]#%.\/-]+)*$/;
let missingTotal = 0;
for (const file of files) {
  const src = readFileSync(file, 'utf8');
  const found = new Map(); // class -> lines
  const addTokens = (str, line) => {
    for (const t of str.split(/\s+/)) {
      if (!t || !CLASS_TOKEN.test(t)) continue;
      // MIME タイプや URL パス風（英字/英字）はクラスではない。Tailwind の '/' は分数・不透明度（数字）のみ
      if (t.includes('/') && !/\/\d+$/.test(t) && !/\/\[/.test(t)) continue;
      if (t.startsWith('data-') || t.startsWith('aria-')) continue;
      if (!t.includes('-') && !t.includes(':')) {
        // 単語 1 つ（flex, grid, hidden, block 等）はクラスの可能性が高いものだけ
        if (!['flex', 'grid', 'hidden', 'block', 'inline', 'relative', 'absolute', 'fixed', 'sticky', 'truncate', 'border', 'rounded', 'shadow', 'italic', 'underline', 'uppercase', 'visible', 'transform', 'filter', 'contents', 'table', 'ring', 'sr-only'].includes(t)) continue;
      }
      if (!found.has(t)) found.set(t, new Set());
      found.get(t).add(line);
    }
  };
  const lines = src.split('\n');
  lines.forEach((ln, i) => {
    // className="..." / className={'...'} / cx('...','...') / class strings in arrays/objects
    const re = /(?:className\s*=\s*(?:\{)?|cx\(|\bcls\s*[:=]\s*|'|"|`)([^'"`]*)/g;
    // 単純化: 行内の全ての文字列リテラルを走査し、クラスらしいトークンだけ集める
    for (const m of ln.matchAll(/(['"`])((?:(?!\1)[^\\]|\\.)*)\1/g)) {
      const s = m[2].replace(/\$\{[^}]*\}/g, ' ');
      // クラス文字列らしさ: 空白区切りで 1 つ以上がクラストークン、かつ URL や日本語を含まない
      if (/[^\x00-\x7F]/.test(s) || /https?:\/\//.test(s)) continue;
      addTokens(s, i + 1);
    }
    void re;
  });
  const missing = [...found.keys()].filter((c) => !ALLOW.has(c) && !c.startsWith('animate-') && !c.startsWith('kw-') && !present(c));
  if (missing.length) {
    console.log(`\n${file}`);
    for (const c of missing.sort()) {
      console.log(`  MISSING ${c}  (lines ${[...found.get(c)].slice(0, 5).join(',')})`);
      missingTotal++;
    }
  }
}
if (missingTotal) {
  console.log(`\n[tailwind-check] 未収録クラス ${missingTotal} 件。inline style か収録済みクラスに置き換えてください（誤検知なら scripts/check-tailwind-classes.mjs の ALLOW に追加）。`);
  process.exit(1);
}
console.log(`[tailwind-check] OK (${files.length} files)`);
