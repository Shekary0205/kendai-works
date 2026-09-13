// フロントと Edge で共有するアンケートスキーマが同一内容かを検査する。
// 使い方: node scripts/check-survey-schema-sync.mjs  (差分があれば exit 1)
import { readFileSync } from 'node:fs';
const a = 'supabase/functions/make-server-04680042/survey_schema.ts';
const b = 'src/components/survey/schema.ts';
const A = readFileSync(a, 'utf8');
const B = readFileSync(b, 'utf8');
if (A !== B) {
  console.error(`[survey-schema-sync] 差分あり: ${a} と ${b} の内容が一致しません。片方を編集したらもう片方へコピーしてください。`);
  process.exit(1);
}
console.log('[survey-schema-sync] OK (同一内容)');
