import nodemailer from 'nodemailer';

/** Real SMTP only. Never logs messages, OTPs, configuration or provider errors. */
export function createSMTPDelivery(env = process.env) {
  for (const key of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM']) {
    if (!env[key]) throw new Error(`Missing ${key}`);
  }
  const port = Number(env.SMTP_PORT || 587);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SMTP_PORT');
  const transport = nodemailer.createTransport({
    host: env.SMTP_HOST, port, secure: port === 465, requireTLS: port !== 465,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    logger: false, debug: false, disableFileAccess: true, disableUrlAccess: true,
    connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000,
  });
  return {
    async sendOTP({ email, otp, type }) {
      try {
        const result = await transport.sendMail({ from: env.SMTP_FROM, to: email,
          subject: 'OpenBot 登录验证码',
          text: `你的 OpenBot 验证码是：${otp}\n\n5 分钟内有效。请勿向他人透露验证码。\n如果不是你本人请求，请忽略这封邮件。` });
        if (!result.accepted?.length || result.rejected?.length) throw new Error('Rejected');
      } catch { throw new Error('OTP delivery failed'); }
    },
    close() { transport.close(); },
  };
}
