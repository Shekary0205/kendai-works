// 共有リンク（日程調整 /s/<token>・アンケート /a/<token>）の共通部分
//
// LINE 等のリンクプレビュー（OGP）で「何のリンクか」が分かるようにするための
// Vercel Serverless Function の共通処理。SPA の index.html は全ページ共通の <title>KENDAI WORKS</title> しか
// 持たないため、共有リンクは api/schedule-link.js・api/survey-link.js で受けて OGP 付きの小さな HTML を返し、
// その場で従来の回答ページ（/?schedule=<token> / /?survey=<token>）へ遷移させる。
//   - クローラー（LINE / X / Slack / Discord 等）向けにはタイトルと団体名を取得して og:title 等に入れる
//   - 通常のブラウザには取得を省いて即座に返す（meta refresh + location.replace で遷移）
// HTTP リダイレクト(302)ではなく HTML で返すのは、PWA の Service Worker（public/sw.js）が
// ナビゲーションを network-first で扱う際に、リダイレクト応答の扱いがブラウザごとに異なるのを避けるため。
// ファイル名が _ で始まるので、このファイル自体は Vercel の関数にはならない。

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
// <script> 内に文字列を埋め込む用（</script> で要素が閉じられるのを防ぐ）
const jsStr = (s) => JSON.stringify(String(s)).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

// OGP の絶対URLに使うホスト名。Host ヘッダーはクライアントが自由に送れるため、
// 形式が不正なものは既定のホストにフォールバックする（HTMLへの注入を防ぐ）。
const DEFAULT_HOST = process.env.VERCEL_PROJECT_PRODUCTION_URL || 'kendai-works.vercel.app';
const HOST_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i;
function safeHost(raw) {
  const h = String(raw || '').split(',')[0].trim();
  return HOST_RE.test(h) ? h : DEFAULT_HOST;
}

// 公開APIからJSONを取る（4秒で諦める。取れなければ null で、汎用の文面になる）
async function fetchPublic(path, tag) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const r = await fetch(`${EDGE_BASE}${path}`, {
      headers: { Authorization: `Bearer ${ANON_KEY}` },
      signal: ctrl.signal,
    });
    const j = await r.json();
    return r.ok ? j : null;
  } catch (e) {
    console.error(`[${tag}] fetch failed`, e && e.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// 締め切り日時を日本時間の「12月1日(月) 18:00」の形にする。読めなければ ''
const WEEK = ['日', '月', '火', '水', '木', '金', '土'];
function formatDeadline(value) {
  const t = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(t)) return '';
  const d = new Date(t + 9 * 60 * 60 * 1000); // JST（夏時間なし）
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日(${WEEK[d.getUTCDay()]}) ${hh}:${mm}`;
}

function buildHtml({ ogTitle, description, image, url, target, linkText }) {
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
<script>location.replace(${jsStr(target)});</script>
</head>
<body style="font-family:sans-serif;padding:24px;color:#374151">
<p>${esc(ogTitle)}</p>
<p><a href="${esc(target)}">${esc(linkText)}</a></p>
</body>
</html>`;
}

// 共有リンクの関数を作る。
//   pathPrefix: 共有リンクの頭（'/s' など）
//   appParam:   アプリ側の回答ページのクエリ名（'schedule' など）
//   image:      プレビュー画像（public/ からのパス）。差し替えるときはファイル名ごと変える
//               （LINE などは同じURLの画像をしばらく覚えているため）
//   load(token): 公開APIから { title, organizationName, closed, deadline, ... } を返す（取れなければ null）
//   describe(info|null): { ogTitle, description } を返す
function createShareLinkHandler({ tag, pathPrefix, appParam, image, linkText, load, describe }) {
  return async (req, res) => {
    // rewrite の値はクエリに追記されるため、?token= が既に付いていると配列で届く。末尾が本来のトークン。
    const rawToken = req.query && req.query.token;
    const token = String((Array.isArray(rawToken) ? rawToken[rawToken.length - 1] : rawToken) || '').trim();
    const valid = TOKEN_RE.test(token);
    const host = safeHost(req.headers['x-forwarded-host'] || req.headers.host);
    const origin = `https://${host}`;
    // 遷移先は相対パス（Host ヘッダーに依存させない）。
    // 形式が不正なトークンもそのままアプリへ渡し、「無効なリンクです」を表示させる
    // （黙ってログイン画面に飛ばすと、リンクが壊れていることに気づけない）。
    const target = token ? `/?${appParam}=${encodeURIComponent(token)}` : '/';
    const ua = String(req.headers['user-agent'] || '');
    const isBot = valid && BOT_RE.test(ua);

    // クローラーにだけタイトルを取得して og:title に入れる（人間には待たせない）
    const info = isBot ? await load(token) : null;
    const { ogTitle, description } = describe(info);
    const url = valid ? `${origin}${pathPrefix}/${token}` : `${origin}/`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    // クローラーと人間で内容が変わる（タイトル取得の有無）ため CDN キャッシュはしない。
    // 同じ URL でキャッシュを共有すると、先に来たクローラー向け HTML が人間にも返ってしまう。
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(buildHtml({ ogTitle, description, image: `${origin}${image}`, url, target, linkText }));
  };
}

module.exports = { createShareLinkHandler, fetchPublic, formatDeadline, buildHtml, safeHost, BOT_RE };
