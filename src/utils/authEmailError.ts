// 認証メール(パスワード再設定・登録の確認コード)の送信失敗を、利用者向けの日本語にする。
// Supabase の送信数の上限(429 / over_email_send_rate_limit)は団体全体で共有のため、
// 英語の原文をそのまま見せず「時間をおいて」と案内する。
type AuthLikeError = { message?: string; status?: number; code?: string } | null | undefined;

export function isEmailRateLimited(error: AuthLikeError): boolean {
  if (!error) return false;
  const code = (error.code || '').toLowerCase();
  const msg = (error.message || '').toLowerCase();
  return (
    code === 'over_email_send_rate_limit' ||
    code === 'over_request_rate_limit' ||
    error.status === 429 ||
    msg.includes('rate limit')
  );
}

export function authEmailErrorMessage(error: AuthLikeError, action: string): string {
  if (isEmailRateLimited(error)) {
    return `${action}が混み合っていて送れませんでした。しばらく(10分ほど)待ってから、もう一度お試しください。`;
  }
  return `${action}に失敗しました。通信環境をご確認のうえ、もう一度お試しください。`;
}
