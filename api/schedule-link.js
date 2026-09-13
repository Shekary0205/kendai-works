// 日程調整の共有リンク /s/<token>
//
// LINE 等のリンクプレビュー（OGP）で「日程調整のリンク」であることが分かるようにするための
// Vercel Serverless Function。SPA の index.html は全ページ共通の <title>KENDAI WORKS</title> しか
// 持たないため、共有リンクはこの関数で受けて OGP 付きの小さな HTML を返し、
// その場で /?schedule=<token>（従来の回答ページ）へ遷移させる。
//   - クローラー（LINE / X / Slack / Discord 等）向けには日程調整のタイトルを取得して og:title に入れる
//   - 通常のブラウザには取得を省いて即座に返す（meta refresh + location.replace で遷移）
// HTTP リダイレクト(302)ではなく HTML で返すのは、PWA の Service Worker（public/sw.js）が
// ナビゲーションを network-first で扱う際に、リダイレクト応答の扱いがブラウザごとに異なるのを避けるため。
// vercel.json の rewrites で /s/:token → /api/schedule-link?token=:token に振り分けている。

const PROJECT_ID = process.env.VITE_SUPABASE_PROJECT_ID || 'kbqsdmladecqxgejlriq';
const ANON_KEY = process.env.VITE_SUPABASE_ANON_KEY
  || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImticXNkbWxhZGVjcXhnZWpscmlxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjY5NDUxNDQsImV4cCI6MjA4MjUyMTE0NH0.XLTZ5GCERt_KhRA2i5zKcLSLoUvTwBcUCDvHkyTDukE';
const EDGE_BASE = `https://${PROJECT_ID}.supabase.co/functions/v1/make-server-04680042`;

const TOKEN_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
// リンクプレビューを生成するクローラーの UA。
// LINE のクローラーは "facebookexternalhit/1.1;line-poker/1.0"。人間が使う LINE アプリ内ブラウザ
// （UA に "Line/14.x" を含む）はクローラーではないので、"Line/" は含めない。
const BOT_RE = /bot|crawler|spider|preview|facebookexternalhit|line-poker|twitterbot|slackbot|discordbot|telegrambot|whatsapp|linkedinbot|applebot|iframely|embedly|skypeuripreview|pinterest|vkshare|mastodon|bluesky|notion/i;

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function fetchPoll(token) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const r = await fetch(`${EDGE_BASE}/schedule-polls/by-token/${token}`, {
      headers: { Authorization: `Bearer ${ANON_KEY}` },
      signal: ctrl.signal,
    });
    const j = await r.json();
    if (r.ok && j && j.valid && j.poll) return j.poll;
  } catch (e) {
    console.error('[schedule-link] fetch poll failed', e && e.message);
  } finally {
    clearTimeout(timer);
  }
  return null;
}

function buildHtml({ ogTitle, description, image, url, target }) {
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(ogTitle)} | KENDAI WORKS</title>
<meta name="description" content="${esc(description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="KENDAI WORKS">
<meta property="og:title" content="${esc(ogTitle)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(url)}">
<meta property="og:image" content="${esc(image)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:locale" content="ja_JP">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(ogTitle)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${esc(image)}">
<meta http-equiv="refresh" content="0;url=${esc(target)}">
<script>location.replace(${JSON.stringify(target)});</script>
</head>
<body style="font-family:sans-serif;padding:24px;color:#374151">
<p>${esc(ogTitle)}</p>
<p><a href="${esc(target)}">日程調整を開く</a></p>
</body>
</html>`;
}

module.exports = async (req, res) => {
  const token = String((req.query && req.query.token) || '').trim();
  const valid = TOKEN_RE.test(token);
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'kendai-works.vercel.app').split(',')[0].trim();
  const origin = `${proto}://${host}`;
  const target = valid ? `${origin}/?schedule=${encodeURIComponent(token)}` : `${origin}/`;
  const ua = String(req.headers['user-agent'] || '');
  const isBot = valid && BOT_RE.test(ua);

  // クローラーにだけ日程調整のタイトルを取得して og:title に入れる（人間には待たせない）
  const poll = isBot ? await fetchPoll(token) : null;
  const title = poll && poll.title ? poll.title : '日程調整';
  const org = poll && poll.organizationName ? poll.organizationName : '';
  const closed = !!(poll && poll.status === 'closed');
  const ogTitle = poll ? `【日程調整】${title}` : '【日程調整】KENDAI WORKS';
  const description = closed
    ? `${org ? org + 'の' : ''}日程調整（締め切り済み）。回答状況を確認できます。`
    : `${org ? org + 'の' : ''}日程調整です。候補日時の参加可否（○△×）を回答してください。`;
  const image = `${origin}/icon-og-schedule.png`;
  const url = valid ? `${origin}/s/${token}` : `${origin}/`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', isBot ? 'public, max-age=60, s-maxage=300' : 'no-store');
  res.status(200).send(buildHtml({ ogTitle, description, image, url, target }));
};
