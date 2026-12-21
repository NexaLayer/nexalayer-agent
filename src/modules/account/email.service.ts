import { env } from '../../config/env';
import { ERROR_CODES } from '../../config/constants';
import { AppError } from '../../utils/response';

type ApiKeyEmailInput = {
  language: 'en' | 'zh';
  to: string;
  apiKey: string;
  backendReady: boolean;
  trialBalanceUsd?: number;
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function apiKeyMessage({ language, apiKey, backendReady, trialBalanceUsd }: ApiKeyEmailInput) {
  const zh = language === 'zh';
  const subject = backendReady
    ? (zh ? '你的 NexaLayer API 密钥已就绪' : 'Your NexaLayer API key is ready')
    : (zh ? 'NexaLayer 账户开通中' : 'NexaLayer account setup pending');
  const label = zh ? 'API 密钥' : 'API key';
  const instructions = zh
    ? '请在 X-API-Key 请求头中使用该密钥，并妥善保管。'
    : 'Use this key in the X-API-Key header. Keep it private.';
  const docs = zh ? '快速入门' : 'Quick start';
  const examples = zh ? '可运行示例' : 'Runnable examples';
  let notice: string;
  if (!backendReady) {
    notice = zh
      ? '账户尚未开通，暂时无法创建会话。请稍后重试，如问题持续，请联系支持团队。'
      : 'We’re still setting up your account. You can’t create sessions yet. Please try again shortly or contact support if the issue persists.';
  } else if (trialBalanceUsd === 0) {
    notice = zh
      ? '本次注册未获得试用额度。你可以登录控制台充值后再创建付费会话。'
      : 'No trial credit was granted for this signup. You can top up your balance in the dashboard before creating a paid session.';
  } else if (trialBalanceUsd === undefined) {
    notice = zh ? '请在下单前登录控制台查看当前余额。' : 'Check your current balance in the dashboard before ordering.';
  } else {
    notice = zh
      ? `本次已发放 ${trialBalanceUsd} 美元试用金，仅限动态资源 2，每次最多购买 0.2 GB。试用金自注册起 ${env.TRIAL_DURATION_DAYS} 天内有效。下单前请查看余额和到期时间。`
      : `You received $${trialBalanceUsd} in trial credit for Dynamic Proxy Pool 2 (up to 0.2 GB per session). Your credit is valid for ${env.TRIAL_DURATION_DAYS} days from signup. Check your balance and expiry before ordering.`;
  }
  return {
    subject,
    text: [
      subject, '', `${label}: ${apiKey}`, '', notice, '', instructions, '',
      `${docs}: ${env.NEXALAYER_DOCS_URL}`,
      `${examples}: ${env.NEXALAYER_EXAMPLES_URL}`,
    ].join('\n'),
    html: `
      <div lang="${language}" style="font-family:Inter,Arial,sans-serif;color:#0f172a;line-height:1.6">
        <h2 style="margin:0 0 16px">${subject}</h2>
        <p style="margin:16px 0 8px">${label}</p>
        <pre style="padding:14px;border-radius:8px;background:#0f172a;color:#e2e8f0;white-space:pre-wrap">${escapeHtml(apiKey)}</pre>
        <p>${escapeHtml(notice)}</p>
        <p>${instructions}</p>
        <p>
          <a href="${escapeHtml(env.NEXALAYER_DOCS_URL)}">${docs}</a>
          ·
          <a href="${escapeHtml(env.NEXALAYER_EXAMPLES_URL)}">${examples}</a>
        </p>
      </div>
    `,
  };
}

export async function sendApiKeyEmail(
  input: ApiKeyEmailInput
): Promise<void> {
  if (!env.RESEND_API_KEY || !env.RESEND_FROM_EMAIL) {
    throw new AppError(
      ERROR_CODES.BACKEND_ERROR,
      'Email service is not configured'
    );
  }

  const response = await fetch(
    'https://api.resend.com/emails',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: `NexaLayer <${env.RESEND_FROM_EMAIL}>`,
        to: input.to,
        ...apiKeyMessage(input),
      }),
    }
  );

  if (!response.ok) {
    const text = await response.text();
    throw new AppError(
      ERROR_CODES.BACKEND_ERROR,
      'Failed to send API key email',
      {
        provider: 'resend',
        status: response.status,
        detail: text.slice(0, 300),
      }
    );
  }
}

export async function sendLoginCodeEmail(input: {
  language: 'en' | 'zh';
  to: string;
  code: string;
  expiresInMinutes: number;
}): Promise<void> {
  if (!env.RESEND_API_KEY || !env.RESEND_FROM_EMAIL) {
    throw new AppError(
      ERROR_CODES.BACKEND_ERROR,
      'Email service is not configured'
    );
  }

  const zh = input.language === 'zh';
  const subject = zh ? 'NexaLayer 登录验证码' : 'Your NexaLayer sign-in code';
  const expiry = zh
    ? `验证码 ${input.expiresInMinutes} 分钟内有效，请勿转发。`
    : `This code expires in ${input.expiresInMinutes} minutes. Do not share it.`;

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: `NexaLayer <${env.RESEND_FROM_EMAIL}>`,
      to: input.to,
      subject,
      text: `${subject}: ${input.code}\n${expiry}`,
      html: `
        <div lang="${input.language}" style="font-family:Inter,Arial,sans-serif;color:#0f172a;line-height:1.6">
          <h2>${subject}</h2>
          <p style="font-size:30px;font-weight:700;letter-spacing:8px;margin:24px 0">${escapeHtml(input.code)}</p>
          <p>${expiry}</p>
        </div>
      `,
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new AppError(ERROR_CODES.BACKEND_ERROR, 'Failed to send login code', {
      provider: 'resend',
      status: response.status,
      detail: text.slice(0, 300),
    });
  }
}
