// 招待リンク /join/<token> のリンクプレビュー（OGP）
//
// 招待リンクはアプリ（App Links・Universal Links）でも開くため、人が開いたときは今までどおり
// SPA の index.html をそのまま返したい。そこで vercel.json の rewrites で「クローラーの UA のときだけ」
// /join/:token をこの関数へ振り分け、団体名入りの OGP を返す（人には届かない）。
// 万一人のブラウザがここへ来たときは、従来の /?invite=<token> へ移す（App.tsx は両方の形を読める）。
// 共通の部品は api/_share-preview.js。

const { fetchPublic, buildHtml, safeHost, BOT_RE } = require('./_share-preview');

// 招待トークンの形（src/utils/inviteLink.ts の TOKEN_RE と同じ）
const INVITE_TOKEN_RE = /^[0-9a-fA-F-]{8,64}$/;
// 差し替えるときはファイル名ごと変える（LINE などは同じURLの画像をしばらく覚えているため）
const IMAGE = '/icon-og-invite-v1.png';

function describe(result) {
  if (result && result.valid) {
    const org = String(result.organizationName || '').trim();
    if (org) {
      return {
        ogTitle: `【招待】${org}`,
        description: `「${org}」から KENDAI WORKS への招待が届いています。リンクを開いてログイン（はじめての人は新規登録）すると参加できます。`,
      };
    }
  }
  if (result && result.valid === false) {
    return {
      ogTitle: 'KENDAI WORKS への招待（無効）',
      description: 'この招待リンクは無効か、有効期限が切れています。団体の管理者に新しいリンクをもらってください。',
    };
  }
  // 確かめられなかったとき
  return {
    ogTitle: '団体への招待',
    description: 'KENDAI WORKS の団体に招待されています。リンクを開いてログイン（はじめての人は新規登録）すると参加できます。',
  };
}

module.exports = async (req, res) => {
  // rewrite の値はクエリに追記されるため、配列で届くことがある。末尾が本来のトークン。
  const rawToken = req.query && req.query.token;
  const token = String((Array.isArray(rawToken) ? rawToken[rawToken.length - 1] : rawToken) || '').trim();
  const valid = INVITE_TOKEN_RE.test(token);
  const origin = `https://${safeHost(req.headers['x-forwarded-host'] || req.headers.host)}`;
  const target = token ? `/?invite=${encodeURIComponent(token)}` : '/';
  const isBot = BOT_RE.test(String(req.headers['user-agent'] || ''));

  let result = null;
  if (!valid) result = { valid: false };
  else if (isBot) result = await fetchPublic(`/invite-links/validate/${encodeURIComponent(token)}`, 'invite-link');
  const { ogTitle, description } = describe(result);
  const url = valid ? `${origin}/join/${encodeURIComponent(token)}` : `${origin}/`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(buildHtml({ ogTitle, description, image: `${origin}${IMAGE}`, url, target, linkText: '招待を開く' }));
};

module.exports.describe = describe;
