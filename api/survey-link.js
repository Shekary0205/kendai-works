// アンケートの共有リンク /a/<token>
// vercel.json の rewrites で /a/:token → /api/survey-link?token=:token に振り分けている。
// 以前から配っている /?survey=<token> のリンクもそのまま開ける（遷移先が同じ）。
// 共通の仕組みは api/_share-preview.js。

const { createShareLinkHandler, fetchPublic, formatDeadline } = require('./_share-preview');

module.exports = createShareLinkHandler({
  tag: 'survey-link',
  pathPrefix: '/a',
  appParam: 'survey',
  image: '/icon-og-survey-v2.png',
  linkText: 'アンケートを開く',
  load: async (token) => {
    const j = await fetchPublic(`/public-survey/${token}`, 'survey-link');
    return j && j.valid && j.survey ? j.survey : null;
  },
  describe: (survey) => {
    if (!survey) return { ogTitle: 'アンケート', description: 'アンケートへの回答をお願いします。' };
    const org = survey.organizationName ? `${survey.organizationName}の` : '';
    const closed = survey.is_active === false;
    const deadline = closed ? '' : formatDeadline(survey.deadline);
    const anon = survey.anonymous === true ? '匿名で回答できます。' : '';
    return {
      ogTitle: `【アンケート】${survey.title || 'アンケート'}`,
      description: closed
        ? `${org}アンケート（締め切り済み）。`
        : `${org}アンケートです。回答をお願いします。${anon}${deadline ? `締め切りは${deadline}です。` : ''}`,
    };
  },
});
