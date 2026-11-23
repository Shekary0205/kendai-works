#!/usr/bin/env node
/**
 * 型チェック (tsc) を実行し、「既知の誤差」(scripts/typecheck-baseline.txt) 以外の
 * 新しいエラーが出たときだけ失敗させる。既存コードの型の曖昧さを一度に直さず、
 * 改修で新しい型エラーを増やさないための仕組み。
 *
 *   npm run typecheck                 通常チェック
 *   npm run typecheck -- --update     既知エラーの一覧を更新 (エラーを直したあとに実行)
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const BASELINE = 'scripts/typecheck-baseline.txt';
const r = spawnSync('npx', ['tsc', '-p', '.', '--pretty', 'false'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const out = (r.stdout || '') + (r.stderr || '');
// 行番号は編集でずれるため、ファイル + エラーコード + メッセージだけで照合する
const errors = [...new Set(
  out.split('\n')
    .map(l => l.match(/^(.+?)\(\d+,\d+\): (error TS\d+: .*)$/))
    .filter(Boolean)
    .map(m => `${m[1]}: ${m[2]}`),
)].sort();

if (process.argv.includes('--update')) {
  writeFileSync(BASELINE, errors.join('\n') + '\n');
  console.log(`baseline updated: ${errors.length} known errors`);
  process.exit(0);
}

const known = new Set(existsSync(BASELINE) ? readFileSync(BASELINE, 'utf8').split('\n').filter(Boolean) : []);
const fresh = errors.filter(e => !known.has(e));
const fixed = [...known].filter(e => !errors.includes(e));
if (fresh.length) {
  console.error(`新しい型エラー ${fresh.length} 件:\n` + fresh.join('\n'));
  process.exit(1);
}
console.log(`typecheck OK (既知の型エラー ${errors.length} 件${fixed.length ? `、解消済み ${fixed.length} 件 → --update で一覧を更新できます` : ''})`);
