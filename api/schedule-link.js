// 日程調整の共有リンク /s/<token>
// vercel.json の rewrites で /s/:token → /api/schedule-link?token=:token に振り分けている。
// 共通の仕組みは api/_share-preview.js。

const { createShareLinkHandler, fetchPublic, formatDeadline } = require('./_share-preview');

module.exports = createShareLinkHandler({
  tag: 'schedule-link',
  pathPrefix: '/s',
  appParam: 'schedule',
  image: '/icon-og-schedule-v2.png',
  linkText: '日程調整を開く',
  load: async (token) => {
    const j = await fetchPublic(`/schedule-polls/by-token/${token}`, 'schedule-link');
    return j && j.valid && j.poll ? j.poll : null;
  },
  describe: (poll) => {
    if (!poll) return { ogTitle: '日程調整', description: '候補日時の参加可否（○△×）を回答してください。' };
    const org = poll.organizationName ? `${poll.organizationName}の` : '';
    const dl = typeof poll.deadline === 'string' ? Date.parse(poll.deadline) : NaN;
    const closed = poll.status === 'closed' || (Number.isFinite(dl) && Date.now() >= dl);
    const deadline = closed ? '' : formatDeadline(poll.deadline);
    return {
      ogTitle: `【日程調整】${poll.title || '日程調整'}`,
      description: closed
        ? `${org}日程調整（締め切り済み）。回答状況を確認できます。`
        : `${org}日程調整です。候補日時の参加可否（○△×）を回答してください。${deadline ? `締め切りは${deadline}です。` : ''}`,
    };
  },
});
