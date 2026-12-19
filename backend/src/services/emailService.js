const nodemailer = require('nodemailer');
const crypto = require('crypto');
const unsubscribeService = require('./unsubscribeService');
const escapeHtml = require('../utils/escapeHtml');
const { loadTemplate, renderTemplate } = require('../utils/emailTemplateLoader');
const db = require('../config/database');
const maskEmail = require('../utils/maskEmail');

function getEmailProvider() {
  return (process.env.EMAIL_PROVIDER || 'smtp').trim().toLowerCase();
}

class EmailService {
  static async logEmail({ recipient, subject, emailType, htmlBody, textBody, status, errorMessage, userId, metadata }) {
    try {
      await db.query(
        `INSERT INTO email_log (recipient, subject, email_type, html_body, text_body, status, error_message, user_id, metadata, sent_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CASE WHEN $6 = 'sent' THEN NOW() ELSE NULL END)`,
        [recipient, subject, emailType, htmlBody, textBody, status || 'sent', errorMessage || null, userId || null, JSON.stringify(metadata || {})]
      );
    } catch (err) {
      console.error('Failed to log email:', err.message);
    }
  }
  static async sendDesktopLinkEmail(recipient, userId) {
    const url = new URL('import', process.env.FRONTEND_URL.replace(/\/?$/, '/'));
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    const subject = 'Continue your TradeTally import on desktop';
    const text = `Open this link on your computer and sign in to import your trades.\n\n${url.href}`;
    const log = { recipient, subject, emailType: 'desktop_link', textBody: text, userId };
    try {
      await this.createTransporter().sendMail({ from: this.getTransactionalFromAddress(), to: recipient, subject, text });
      await this.logEmail({ ...log, status: 'sent' });
      return true;
    } catch (error) {
      await this.logEmail({ ...log, status: 'failed', errorMessage: error.message });
      return false;
    }
  }

  static createTransporter() {
    const port = parseInt(process.env.EMAIL_PORT) || 587;
    return nodemailer.createTransport({
      host: process.env.EMAIL_HOST,
      port: port,
      secure: port === 465,
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
      },
      dkim: process.env.DKIM_PRIVATE_KEY ? {
        domainName: process.env.EMAIL_DOMAIN || 'tradetally.io',
        keySelector: process.env.DKIM_SELECTOR || 'default',
        privateKey: process.env.DKIM_PRIVATE_KEY
      } : undefined,
      headers: {
        'X-Mailer': 'TradeTally Email Service',
        'X-Priority': '3',
        'X-MSMail-Priority': 'Normal',
        'Importance': 'Normal'
      }
    });
  }

  static isConfigured() {
    return !!(process.env.EMAIL_HOST && process.env.EMAIL_USER && process.env.EMAIL_PASS);
  }

  static getTransactionalFromAddress() {
    return process.env.EMAIL_FROM_TRANSACTIONAL ||
      process.env.EMAIL_FROM ||
      'noreply@tradetally.io';
  }

  static getMarketingFromAddress() {
    return process.env.EMAIL_FROM ||
      this.getTransactionalFromAddress();
  }

  static getBaseTemplate(title, content) {
    return `
      <!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
      <html xmlns="http://www.w3.org/1999/xhtml" lang="en">
      <head>
        <meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <meta name="x-apple-disable-message-reformatting">
        <title>${title}</title>
        <!--[if mso]>
        <noscript>
          <xml>
            <o:OfficeDocumentSettings>
              <o:PixelsPerInch>96</o:PixelsPerInch>
            </o:OfficeDocumentSettings>
          </xml>
        </noscript>
        <![endif]-->
      </head>
      <body style="margin: 0; padding: 0; background-color: #f4f4f5; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%;">
        <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" bgcolor="#f4f4f5" style="width: 100%; background-color: #f4f4f5; border-collapse: collapse; mso-table-lspace: 0pt; mso-table-rspace: 0pt;">
          <tr>
            <td align="center" style="padding: 40px 16px;">
              <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="520" style="width: 100%; max-width: 520px; border-collapse: collapse; mso-table-lspace: 0pt; mso-table-rspace: 0pt;">
                <!-- Logo -->
                <tr>
                  <td style="padding: 0 0 32px 0; text-align: center;">
                    <span style="font-size: 22px; font-weight: 700; color: #F0812A; letter-spacing: -0.5px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">TradeTally</span>
                  </td>
                </tr>
                <!-- Card -->
                <tr>
                  <td>
                    <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" bgcolor="#ffffff" style="width: 100%; background-color: #ffffff; border: 1px solid #e4e4e7; border-collapse: collapse;">
                      <tr>
                        <td style="padding: 40px 36px;">
                          ${content}
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
                <!-- Footer -->
                <tr>
                  <td style="padding: 28px 0 0 0; text-align: center;">
                    <p style="color: #a1a1aa; font-size: 12px; line-height: 1.6; margin: 0 0 8px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
                      <a href="https://tradetally.io" style="color: #F0812A; text-decoration: none; font-weight: 600;">TradeTally</a>
                      &nbsp;&middot;&nbsp;
                      <a href="https://tradetally.io/privacy" style="color: #a1a1aa; text-decoration: none;">Privacy</a>
                      &nbsp;&middot;&nbsp;
                      <a href="https://tradetally.io/terms" style="color: #a1a1aa; text-decoration: none;">Terms</a>
                    </p>
                    <p style="color: #d4d4d8; font-size: 11px; margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
                      You received this email because you have a TradeTally account.
                    </p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </body>
      </html>
    `;
  }

  static getButtonStyle() {
    return `
      background-color: #F0812A;
      color: #ffffff;
      padding: 12px 28px;
      text-decoration: none;
      display: inline-block;
      font-weight: 600;
      font-size: 14px;
      line-height: 14px;
      text-align: center;
      border: none;
      border-radius: 8px;
      -webkit-border-radius: 8px;
      mso-border-alt: none;
      mso-padding-alt: 12px 28px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    `;
  }

  static getSecondaryButtonStyle() {
    return `
      background-color: #ffffff;
      color: #F0812A;
      padding: 12px 28px;
      text-decoration: none;
      border-radius: 8px;
      display: inline-block;
      font-weight: 600;
      font-size: 14px;
      text-align: center;
      border: 1px solid #fcd098;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    `;
  }

  /**
   * Generate a personalized unsubscribe URL for a user
   * @param {string|number} userId - The user's ID
   * @returns {string} The full unsubscribe URL with signed token
   */
  static getUnsubscribeUrl(userId) {
    const token = unsubscribeService.generateToken(userId);
    const baseUrl = process.env.FRONTEND_URL || 'https://tradetally.io';
    return `${baseUrl}/unsubscribe?token=${token}`;
  }

  /**
   * Generate the one-click unsubscribe endpoint for List-Unsubscribe headers.
   * Mailbox providers POST here directly, so this must be the API route.
   */
  static getOneClickUnsubscribeUrl(userId) {
    const token = unsubscribeService.generateToken(userId);
    const baseUrl = process.env.API_BASE_URL || process.env.FRONTEND_URL || 'https://tradetally.io';
    const apiBaseUrl = baseUrl.replace(/\/$/, '').replace(/\/api$/, '');
    return `${apiBaseUrl}/api/unsubscribe?token=${token}`;
  }

  /**
   * Get marketing email footer with visible unsubscribe link
   * @param {string} unsubscribeUrl - The personalized unsubscribe URL
   * @returns {string} HTML footer content
   */
  static getMarketingFooter(unsubscribeUrl) {
    return `
      <p style="color: #a1a1aa; font-size: 11px; margin: 24px 0 0 0; padding-top: 20px; border-top: 1px solid #f4f4f5; text-align: center; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        You're receiving this because you opted into weekly trade summaries.
        <a href="${unsubscribeUrl}" style="color: #71717a; text-decoration: underline;">Unsubscribe</a>
      </p>
    `;
  }

  static async getInternalNotificationRecipient() {
    try {
      const result = await db.query(
        `SELECT email
         FROM users
         WHERE role IN ('admin', 'owner')
           AND email IS NOT NULL
           AND email != ''
         ORDER BY created_at ASC
         LIMIT 1`
      );

      return result.rows[0]?.email || process.env.ADMIN_EMAIL || process.env.SUPPORT_EMAIL || process.env.EMAIL_FROM || null;
    } catch (error) {
      console.error('[ERROR] Failed to resolve internal email recipient:', error);
      return process.env.ADMIN_EMAIL || process.env.SUPPORT_EMAIL || process.env.EMAIL_FROM || null;
    }
  }

  /**
   * Record an email send in the email_engagement table and return tracking ID
   */
  static async recordEmailEngagement(userId, emailType, metadata = {}) {
    try {
      const trackingId = crypto.randomUUID();
      await db.query(`
        INSERT INTO email_engagement (user_id, email_type, tracking_id, metadata)
        VALUES ($1, $2, $3, $4)
      `, [userId, emailType, trackingId, JSON.stringify(metadata)]);
      return trackingId;
    } catch (err) {
      console.error('[EMAIL_TRACKING] Failed to record email engagement:', err.message);
      return null;
    }
  }

  /**
   * Inject tracking pixel into email HTML (before closing </body> or at end)
   */
  static injectTrackingPixel(html, trackingId) {
    if (!trackingId) return html;
    const baseUrl = process.env.FRONTEND_URL || process.env.BASE_URL || '';
    if (!baseUrl) return html;

    const pixel = `<img src="${baseUrl}/api/email-track/open/${trackingId}" width="1" height="1" style="display:none;width:1px;height:1px;" alt="" />`;

    if (html.includes('</body>')) {
      return html.replace('</body>', `${pixel}</body>`);
    }
    return html + pixel;
  }

  /**
   * Wrap a CTA URL with click tracking redirect
   */
  static wrapClickUrl(url, trackingId) {
    if (!trackingId || !url) return url;
    const baseUrl = process.env.FRONTEND_URL || process.env.BASE_URL || '';
    if (!baseUrl) return url;
    return `${baseUrl}/api/email-track/click/${trackingId}?url=${encodeURIComponent(url)}`;
  }

  static async sendVerificationEmail(email, token) {
    if (!this.isConfigured()) {
      console.log('Email not configured, skipping verification email');
      return;
    }

    const verificationUrl = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/verify-email/${token}`;

    const content = `
      <h1 style="color: #18181b; font-size: 22px; margin: 0 0 8px 0; font-weight: 700; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        Verify your email
      </h1>
      <p style="color: #71717a; font-size: 15px; line-height: 1.6; margin: 0 0 28px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        Welcome to TradeTally. Confirm your email address to get started with your trading journal.
      </p>

      <div style="text-align: center; margin: 0 0 28px 0;">
        <a href="${verificationUrl}" style="${this.getButtonStyle()}">
          Verify Email Address
        </a>
      </div>

      <p style="color: #a1a1aa; font-size: 13px; line-height: 1.5; margin: 0 0 4px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        This link expires in 24 hours. If you didn't create this account, ignore this email.
      </p>
    `;

    let mailOptions = {
      from: {
        name: 'TradeTally',
        address: process.env.EMAIL_FROM || 'noreply@tradetally.io'
      },
      to: email,
      subject: 'Verify your email - TradeTally',
      html: this.getBaseTemplate('Verify Your TradeTally Account', content),
      text: `Welcome to TradeTally! Please verify your email address by visiting: ${verificationUrl}`,
      headers: {
        'X-Entity-Ref-ID': `verify-${Date.now()}`,
        'Message-ID': `<verify-${Date.now()}@tradetally.io>`
      }
    };

    try {
      const transporter = this.createTransporter();
      await transporter.sendMail(mailOptions);
      console.log('Verification email sent to:', maskEmail(email));
      await this.logEmail({ recipient: email, subject: mailOptions.subject || 'email-verification', emailType: 'verification', htmlBody: mailOptions.html || null, textBody: mailOptions.text, status: 'sent' });
    } catch (error) {
      console.error('Failed to send verification email:', error);
      await this.logEmail({ recipient: email, subject: mailOptions.subject || 'email-verification', emailType: 'verification', htmlBody: mailOptions.html || null, textBody: mailOptions.text, status: 'failed', errorMessage: error.message });
    }
  }

  static async sendPasswordResetEmail(email, token) {
    if (!this.isConfigured()) {
      console.log('Email not configured, skipping password reset email');
      return;
    }

    const resetUrl = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/reset-password/${token}`;

    const content = `
      <h1 style="color: #18181b; font-size: 22px; margin: 0 0 8px 0; font-weight: 700; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        Reset your password
      </h1>
      <p style="color: #71717a; font-size: 15px; line-height: 1.6; margin: 0 0 28px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        We received a request to reset the password for your TradeTally account.
      </p>

      <div style="text-align: center; margin: 0 0 28px 0;">
        <a href="${resetUrl}" style="${this.getButtonStyle()}">
          Reset Password
        </a>
      </div>

      <p style="color: #a1a1aa; font-size: 13px; line-height: 1.5; margin: 0 0 4px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        This link expires in 1 hour. If you didn't request this, you can safely ignore this email.
      </p>
    `;

    let mailOptions = {
      from: {
        name: 'TradeTally',
        address: process.env.EMAIL_FROM || 'noreply@tradetally.io'
      },
      to: email,
      subject: 'Reset your password - TradeTally',
      html: this.getBaseTemplate('Reset Your TradeTally Password', content),
      text: `Reset your TradeTally password by visiting: ${resetUrl}`,
      headers: {
        'X-Entity-Ref-ID': `reset-${Date.now()}`,
        'Message-ID': `<reset-${Date.now()}@tradetally.io>`
      }
    };

    try {
      const transporter = this.createTransporter();
      await transporter.sendMail(mailOptions);
      console.log('Password reset email sent to:', maskEmail(email));
      await this.logEmail({ recipient: email, subject: mailOptions.subject || 'password-reset', emailType: 'password_reset', htmlBody: mailOptions.html || null, textBody: mailOptions.text, status: 'sent' });
    } catch (error) {
      console.error('Failed to send password reset email:', error);
      await this.logEmail({ recipient: email, subject: mailOptions.subject || 'password-reset', emailType: 'password_reset', htmlBody: mailOptions.html || null, textBody: mailOptions.text, status: 'failed', errorMessage: error.message });
    }
  }

  static async sendAccountLockoutEmail(email, token) {
    if (!this.isConfigured()) {
      console.log('Email not configured, skipping account lockout email');
      return;
    }

    const unlockUrl = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/unlock-account/${token}`;
    const resetUrl = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/forgot-password`;

    const content = `
      <h1 style="color: #18181b; font-size: 22px; margin: 0 0 8px 0; font-weight: 700; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        Your account has been locked
      </h1>
      <p style="color: #71717a; font-size: 15px; line-height: 1.6; margin: 0 0 28px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        We locked your TradeTally account after several failed sign-in attempts. If this was you, click below to unlock it and try again. If it wasn't, we recommend resetting your password.
      </p>

      <div style="text-align: center; margin: 0 0 28px 0;">
        <a href="${unlockUrl}" style="${this.getButtonStyle()}">
          Unlock My Account
        </a>
      </div>

      <p style="color: #a1a1aa; font-size: 13px; line-height: 1.5; margin: 0 0 4px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        This link expires in 24 hours. If it has expired, you can <a href="${resetUrl}" style="color: #F0812A; text-decoration: none;">reset your password</a> to regain access.
      </p>
    `;

    let mailOptions = {
      from: {
        name: 'TradeTally',
        address: process.env.EMAIL_FROM || 'noreply@tradetally.io'
      },
      to: email,
      subject: 'Your account has been locked - TradeTally',
      html: this.getBaseTemplate('Your TradeTally Account Has Been Locked', content),
      text: `Your TradeTally account was locked after several failed sign-in attempts. Unlock it by visiting: ${unlockUrl} (link expires in 24 hours). If it has expired, reset your password at ${resetUrl}.`,
      headers: {
        'X-Entity-Ref-ID': `unlock-${Date.now()}`,
        'Message-ID': `<unlock-${Date.now()}@tradetally.io>`
      }
    };

    try {
      const transporter = this.createTransporter();
      await transporter.sendMail(mailOptions);
      console.log('Account lockout email sent to:', maskEmail(email));
      await this.logEmail({ recipient: email, subject: mailOptions.subject, emailType: 'account_lockout', htmlBody: mailOptions.html || null, textBody: mailOptions.text, status: 'sent' });
    } catch (error) {
      console.error('Failed to send account lockout email:', error);
      await this.logEmail({ recipient: email, subject: mailOptions.subject, emailType: 'account_lockout', htmlBody: mailOptions.html || null, textBody: mailOptions.text, status: 'failed', errorMessage: error.message });
    }
  }

  static async sendEmailChangeVerification(email, token) {
    if (!this.isConfigured()) {
      console.log('Email not configured, skipping email change verification');
      return;
    }

    const verificationUrl = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/verify-email/${token}`;

    const content = `
      <h1 style="color: #18181b; font-size: 22px; margin: 0 0 8px 0; font-weight: 700; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        Confirm your new email
      </h1>
      <p style="color: #71717a; font-size: 15px; line-height: 1.6; margin: 0 0 28px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        You requested to change the email address on your TradeTally account. Confirm this is your new address.
      </p>

      <div style="text-align: center; margin: 0 0 28px 0;">
        <a href="${verificationUrl}" style="${this.getButtonStyle()}">
          Verify New Email
        </a>
      </div>

      <p style="color: #a1a1aa; font-size: 13px; line-height: 1.5; margin: 0 0 4px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        This link expires in 24 hours. If you didn't request this change, contact support immediately.
      </p>
    `;

    let mailOptions = {
      from: {
        name: 'TradeTally',
        address: process.env.EMAIL_FROM || 'noreply@tradetally.io'
      },
      to: email,
      subject: 'Confirm your new email - TradeTally',
      html: this.getBaseTemplate('Verify Your New Email Address', content),
      text: `Verify your new TradeTally email address by visiting: ${verificationUrl}`,
      headers: {
        'X-Entity-Ref-ID': `email-change-${Date.now()}`,
        'Message-ID': `<email-change-${Date.now()}@tradetally.io>`
      }
    };

    try {
      const transporter = this.createTransporter();
      await transporter.sendMail(mailOptions);
      console.log('Email change verification email sent to:', maskEmail(email));
      await this.logEmail({ recipient: email, subject: mailOptions.subject || 'email-change-verification', emailType: 'email_change', htmlBody: mailOptions.html || null, textBody: mailOptions.text, status: 'sent' });
    } catch (error) {
      console.error('Failed to send email change verification email:', error);
      await this.logEmail({ recipient: email, subject: mailOptions.subject || 'email-change-verification', emailType: 'email_change', htmlBody: mailOptions.html || null, textBody: mailOptions.text, status: 'failed', errorMessage: error.message });
      throw error;
    }
  }

  static async sendBrokerReconnectRequiredEmail({
    email,
    displayName,
    brokerName,
    userId,
    connectionId,
    expiringSoon = false,
    expiresAt = null,
    failureMessage = null,
    instructions = null
  }) {
    if (!this.isConfigured()) {
      console.log('Email not configured, skipping broker reconnect email');
      return;
    }

    const baseUrl = (process.env.FRONTEND_URL || process.env.APP_URL || process.env.INSTANCE_URL || 'http://localhost:5173')
      .replace(/\/$/, '');
    const reconnectUrl = `${baseUrl}/broker-sync`;
    const safeDisplayName = escapeHtml(displayName || 'Trader');
    const safeBrokerName = escapeHtml(brokerName || 'Broker');
    const subject = expiringSoon
      ? `Reauthorize ${brokerName} before syncing is interrupted`
      : `Reconnect ${brokerName} to resume TradeTally sync`;
    const headline = expiringSoon
      ? `Reauthorize ${safeBrokerName}`
      : `Reconnect ${safeBrokerName}`;
    const body = expiringSoon
      ? `Your ${safeBrokerName} authorization expires within 24 hours. Reauthorize now to keep TradeTally syncing without interruption. Your existing trades and sync settings will remain unchanged.`
      : `Your ${safeBrokerName} authorization expired, so TradeTally can no longer sync new trades. Your existing trades are safe. Reconnect the account to resume syncing without deleting or re-importing anything.`;
    const actionLabel = expiringSoon ? `Reauthorize ${safeBrokerName}` : `Reconnect ${safeBrokerName}`;
    // Credential brokers (IBKR) explain exactly which check failed and what
    // the user must do in the broker's own portal before reconnecting.
    const detailParagraphs = [failureMessage, instructions]
      .filter(Boolean)
      .map(text => `
      <p style="color: #52525b; font-size: 15px; line-height: 1.6; margin: 0 0 24px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        ${escapeHtml(text)}
      </p>`)
      .join('');
    const detailText = [failureMessage, instructions].filter(Boolean).map(text => ` ${text}`).join('');
    const content = `
      <h1 style="color: #18181b; font-size: 22px; margin: 0 0 8px 0; font-weight: 700; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        ${headline}
      </h1>
      <p style="color: #71717a; font-size: 15px; line-height: 1.6; margin: 0 0 20px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        Hi ${safeDisplayName},
      </p>
      <p style="color: #52525b; font-size: 15px; line-height: 1.6; margin: 0 0 24px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        ${body}
      </p>${detailParagraphs}
      <div style="text-align: center; margin: 0 0 24px 0;">
        <a href="${reconnectUrl}" style="${this.getButtonStyle()}">
          ${actionLabel}
        </a>
      </div>
      <p style="color: #a1a1aa; font-size: 13px; line-height: 1.5; margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        This authorization step is required by the broker and cannot be completed automatically by TradeTally.
      </p>
    `;
    const mailOptions = {
      from: {
        name: 'TradeTally',
        address: this.getTransactionalFromAddress()
      },
      to: email,
      subject,
      html: this.getBaseTemplate(subject, content),
      text: expiringSoon
        ? `Your ${brokerName} authorization expires within 24 hours. Reauthorize now to prevent a sync interruption: ${reconnectUrl}`
        : `Your ${brokerName} authorization expired, so TradeTally can no longer sync new trades.${detailText} Your existing trades are safe. Reconnect at ${reconnectUrl}.`,
      headers: {
        'X-Entity-Ref-ID': `broker-reauth-${connectionId}`,
        'Message-ID': `<broker-reauth-${connectionId}-${Date.now()}@tradetally.io>`
      }
    };

    try {
      const transporter = this.createTransporter();
      await transporter.sendMail(mailOptions);
      console.log(`[BROKER-SYNC] Reconnect email sent for ${brokerName}`);
      await this.logEmail({
        recipient: email,
        subject,
        emailType: expiringSoon ? 'broker_reauth_expiring' : 'broker_reauth_required',
        htmlBody: mailOptions.html,
        textBody: mailOptions.text,
        status: 'sent',
        userId,
        metadata: {
          broker: brokerName,
          connection_id: connectionId,
          expiring_soon: expiringSoon,
          expires_at: expiresAt ? new Date(expiresAt).toISOString() : null
        }
      });
    } catch (error) {
      console.error('[BROKER-SYNC] Failed to send reconnect email:', error.message);
      await this.logEmail({
        recipient: email,
        subject,
        emailType: expiringSoon ? 'broker_reauth_expiring' : 'broker_reauth_required',
        htmlBody: mailOptions.html,
        textBody: mailOptions.text,
        status: 'failed',
        errorMessage: error.message,
        userId,
        metadata: { broker: brokerName, connection_id: connectionId }
      });
    }
  }



  /**
   * Send weekly digest: "Your week in trades" (trade count, P&L summary, link to dashboard)
   * @param {string} email - Recipient email
   * @param {string} username - Username for greeting
   * @param {object} options - tradeCount, totalPnL, dashboardUrl
   * @param {number} userId - User ID for personalized unsubscribe link
   */
  static async sendWeeklyDigestEmail(email, username, { tradeCount, totalPnL, dashboardUrl }, userId) {
    if (!this.isConfigured()) {
      console.log('Email not configured, skipping weekly digest');
      return;
    }
    const url = dashboardUrl || `${process.env.FRONTEND_URL || 'http://localhost:5173'}/dashboard`;
    const pnlFormatted = totalPnL != null ? `$${Number(totalPnL).toFixed(2)}` : '$0.00';
    const pnlColor = totalPnL >= 0 ? '#16a34a' : '#dc2626';
    const unsubscribeUrl = userId ? this.getUnsubscribeUrl(userId) : `${process.env.FRONTEND_URL || 'https://tradetally.io'}/settings`;
    const oneClickUnsubscribeUrl = userId ? this.getOneClickUnsubscribeUrl(userId) : unsubscribeUrl;
    const safeUsername = escapeHtml(username);

    const content = `
      <h1 style="color: #18181b; font-size: 22px; margin: 0 0 8px 0; font-weight: 700; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        Your week in trades
      </h1>
      <p style="color: #71717a; font-size: 15px; line-height: 1.6; margin: 0 0 28px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        Hi ${safeUsername}, here's your 7-day summary.
      </p>

      <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin: 0 0 28px 0;">
        <tr>
          <td style="padding: 16px 20px; background-color: #fafafa; border-radius: 8px 0 0 8px; border-right: 1px solid #f4f4f5; width: 50%; text-align: center;">
            <p style="color: #a1a1aa; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; margin: 0 0 6px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">Trades</p>
            <p style="color: #18181b; font-size: 26px; font-weight: 700; margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">${tradeCount}</p>
          </td>
          <td style="padding: 16px 20px; background-color: #fafafa; border-radius: 0 8px 8px 0; width: 50%; text-align: center;">
            <p style="color: #a1a1aa; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; margin: 0 0 6px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">P&L</p>
            <p style="color: ${pnlColor}; font-size: 26px; font-weight: 700; margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">${pnlFormatted}</p>
          </td>
        </tr>
      </table>

      <div style="text-align: center; margin: 0 0 8px 0;">
        <a href="${url}" style="${this.getButtonStyle()}">View Dashboard</a>
      </div>
      ${this.getMarketingFooter(unsubscribeUrl)}
    `;
    // Record email engagement and inject tracking
    const trackingId = userId ? await this.recordEmailEngagement(userId, 'weekly_digest', { tradeCount, totalPnL }) : null;
    let html = this.getBaseTemplate('Your Week in Trades', content);
    html = this.injectTrackingPixel(html, trackingId);

    let mailOptions = {
      from: { name: 'TradeTally', address: process.env.EMAIL_FROM || 'noreply@tradetally.io' },
      to: email,
      subject: `${tradeCount} trades this week - TradeTally`,
      html,
      text: `Your week: ${tradeCount} trades, P&L ${pnlFormatted}. View dashboard: ${url}. Unsubscribe: ${unsubscribeUrl}`,
      headers: {
        'List-Unsubscribe': `<${oneClickUnsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        'X-Entity-Ref-ID': `weekly-digest-${Date.now()}`,
        'Message-ID': `<weekly-digest-${Date.now()}@tradetally.io>`
      }
    };
    try {
      const transporter = this.createTransporter();
      await transporter.sendMail(mailOptions);
      console.log('Weekly digest sent to', maskEmail(email));
      await this.logEmail({ recipient: email, subject: mailOptions.subject || 'weekly-digest', emailType: 'weekly_digest', htmlBody: mailOptions.html || null, textBody: mailOptions.text, status: 'sent', userId, metadata: { tradeCount, totalPnL } });
    } catch (error) {
      console.error('Error sending weekly digest to', maskEmail(email), error);
      await this.logEmail({ recipient: email, subject: mailOptions.subject || 'weekly-digest', emailType: 'weekly_digest', htmlBody: mailOptions.html || null, textBody: mailOptions.text, status: 'failed', errorMessage: error.message, userId });
      throw error;
    }
  }

  /**
   * Send the annual Year Wrapped announcement email with key year-in-review stats
   * @param {string} email - Recipient email
   * @param {string} username - Display name
   * @param {object} wrapped - Year Wrapped summary payload
   * @param {string} userId - User ID for tracking and unsubscribe links
   */
  static async sendYearWrappedEmail(email, username, wrapped, userId) {
    if (!this.isConfigured()) {
      console.log('[EMAIL] Email not configured, skipping year wrapped email');
      return;
    }

    const year = wrapped.year || new Date().getFullYear();
    const frontendUrl = process.env.FRONTEND_URL || 'https://tradetally.io';
    const wrappedUrl = `${frontendUrl}/year-wrapped/${year}`;
    const unsubscribeUrl = userId ? this.getUnsubscribeUrl(userId) : `${frontendUrl}/settings`;
    const oneClickUnsubscribeUrl = userId ? this.getOneClickUnsubscribeUrl(userId) : unsubscribeUrl;
    const safeUsername = escapeHtml(username || 'there');

    const totalTrades = Number(wrapped.totalTrades || 0);
    const totalPnL = Number(wrapped.totalPnL || 0);
    const winRate = Number(wrapped.winRate || 0);
    const tradingDays = Number(wrapped.tradingDays || 0);
    const topSymbol = wrapped.topSymbol?.symbol ? escapeHtml(wrapped.topSymbol.symbol) : '-';
    const bestStreak = Number(wrapped.streaks?.longestWinStreak || 0);
    const diaryEntries = Number(wrapped.discipline?.diaryEntries || 0);
    const totalR = wrapped.rMetrics?.totalR;

    const pnlSign = totalPnL >= 0 ? '+' : '-';
    const pnlFormatted = `${pnlSign}$${Math.abs(totalPnL).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const pnlColor = totalPnL >= 0 ? '#16a34a' : '#dc2626';
    const winRateFormatted = `${winRate.toFixed(1)}%`;

    const font = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

    const highlightItems = [];
    if (tradingDays > 0) highlightItems.push(`${tradingDays} active trading days`);
    if (bestStreak >= 2) highlightItems.push(`${bestStreak}-trade best win streak`);
    if (typeof totalR === 'number' && Number.isFinite(totalR)) {
      highlightItems.push(`${totalR >= 0 ? '+' : ''}${totalR.toFixed(1)}R net across R-tracked trades`);
    }
    if (diaryEntries > 0) highlightItems.push(`${diaryEntries} journal entries logged`);

    const highlightsHtml = highlightItems.length > 0
      ? `
      <div style="background-color: #fafafa; border: 1px solid #f4f4f5; border-radius: 8px; padding: 16px 20px; margin: 0 0 28px 0;">
        <p style="color: #71717a; font-size: 11px; text-transform: uppercase; letter-spacing: 0.6px; margin: 0 0 10px 0; font-weight: 600; font-family: ${font};">
          Year Highlights
        </p>
        <ul style="margin: 0; padding-left: 18px; color: #3f3f46; font-size: 14px; line-height: 1.7; font-family: ${font};">
          ${highlightItems.map(item => `<li>${escapeHtml(item)}</li>`).join('')}
        </ul>
      </div>`
      : '';

    const content = `
      <p style="color: #71717a; font-size: 12px; text-transform: uppercase; letter-spacing: 0.8px; font-weight: 600; margin: 0 0 8px 0; font-family: ${font};">
        ${year} Year in Review
      </p>
      <h1 style="color: #18181b; font-size: 24px; margin: 0 0 10px 0; font-weight: 700; line-height: 1.25; font-family: ${font};">
        Your ${year} Trading Wrapped is ready
      </h1>
      <p style="color: #52525b; font-size: 15px; line-height: 1.6; margin: 0 0 24px 0; font-family: ${font};">
        Hi ${safeUsername}, here is a snapshot of your ${year} trading performance. Open your full interactive review to see your monthly progression, setups, R-multiples, and discipline metrics.
      </p>

      <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin: 0 0 12px 0;">
        <tr>
          <td style="padding: 16px; background-color: #fafafa; border: 1px solid #f4f4f5; border-radius: 8px 0 0 0; width: 50%; text-align: center;">
            <p style="color: #71717a; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; margin: 0 0 6px 0; font-family: ${font};">Total P&amp;L</p>
            <p style="color: ${pnlColor}; font-size: 24px; font-weight: 700; margin: 0; font-family: ${font};">${pnlFormatted}</p>
          </td>
          <td style="padding: 16px; background-color: #fafafa; border: 1px solid #f4f4f5; border-left: none; border-radius: 0 8px 0 0; width: 50%; text-align: center;">
            <p style="color: #71717a; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; margin: 0 0 6px 0; font-family: ${font};">Closed Trades</p>
            <p style="color: #18181b; font-size: 24px; font-weight: 700; margin: 0; font-family: ${font};">${totalTrades.toLocaleString('en-US')}</p>
          </td>
        </tr>
        <tr>
          <td style="padding: 16px; background-color: #fafafa; border: 1px solid #f4f4f5; border-top: none; border-radius: 0 0 0 8px; width: 50%; text-align: center;">
            <p style="color: #71717a; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; margin: 0 0 6px 0; font-family: ${font};">Win Rate</p>
            <p style="color: #18181b; font-size: 24px; font-weight: 700; margin: 0; font-family: ${font};">${winRateFormatted}</p>
          </td>
          <td style="padding: 16px; background-color: #fafafa; border: 1px solid #f4f4f5; border-top: none; border-left: none; border-radius: 0 0 8px 0; width: 50%; text-align: center;">
            <p style="color: #71717a; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; margin: 0 0 6px 0; font-family: ${font};">Top Symbol</p>
            <p style="color: #18181b; font-size: 24px; font-weight: 700; margin: 0; font-family: ${font};">${topSymbol}</p>
          </td>
        </tr>
      </table>

      ${highlightsHtml}

      <div style="text-align: center; margin: 0 0 8px 0;">
        <a href="${wrappedUrl}" style="${this.getButtonStyle()}">View Your ${year} Wrapped</a>
      </div>
      ${this.getMarketingFooter(unsubscribeUrl)}
    `;

    const trackingId = userId
      ? await this.recordEmailEngagement(userId, 'year_wrapped', { year, totalTrades, totalPnL })
      : null;
    let html = this.getBaseTemplate(`Your ${year} Trading Wrapped`, content);
    html = this.injectTrackingPixel(html, trackingId);

    const text = [
      `Your ${year} Trading Wrapped is ready`,
      '',
      `Hi ${username || 'there'},`,
      `Total P&L: ${pnlFormatted}`,
      `Closed Trades: ${totalTrades}`,
      `Win Rate: ${winRateFormatted}`,
      `Top Symbol: ${wrapped.topSymbol?.symbol || '-'}`,
      ...(highlightItems.length > 0 ? ['', ...highlightItems.map(i => `- ${i}`)] : []),
      '',
      `View your full ${year} Wrapped: ${wrappedUrl}`,
      `Unsubscribe: ${unsubscribeUrl}`
    ].join('\n');

    const mailOptions = {
      from: { name: 'TradeTally', address: process.env.EMAIL_FROM || 'noreply@tradetally.io' },
      to: email,
      subject: `Your ${year} Trading Year in Review - TradeTally`,
      html,
      text,
      headers: {
        'List-Unsubscribe': `<${oneClickUnsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        'X-Entity-Ref-ID': `year-wrapped-${year}-${Date.now()}`,
        'Message-ID': `<year-wrapped-${year}-${Date.now()}@tradetally.io>`
      }
    };

    try {
      const transporter = this.createTransporter();
      await transporter.sendMail(mailOptions);
      console.log(`[EMAIL] Year Wrapped (${year}) sent to`, maskEmail(email));
      await this.logEmail({
        recipient: email,
        subject: mailOptions.subject,
        emailType: 'year_wrapped',
        htmlBody: mailOptions.html || null,
        textBody: mailOptions.text,
        status: 'sent',
        userId,
        metadata: { year, totalTrades, totalPnL }
      });
    } catch (error) {
      console.error(`[EMAIL] Error sending Year Wrapped (${year}) to`, maskEmail(email), error);
      await this.logEmail({
        recipient: email,
        subject: mailOptions.subject,
        emailType: 'year_wrapped',
        htmlBody: mailOptions.html || null,
        textBody: mailOptions.text,
        status: 'failed',
        errorMessage: error.message,
        userId,
        metadata: { year }
      });
      throw error;
    }
  }

  /**
   * Send the weekly AI edge report email (opt-in via edge_report_enabled)
   * @param {object} user - User row (id, email, username, full_name)
   * @param {object} report - Structured edge report (snake_case, see edgeReportService)
   * @param {string} narrative - Plain-text coaching narrative
   */
  static async sendEdgeReportEmail(user, report, narrative) {
    if (!this.isConfigured()) {
      console.log('Email not configured, skipping edge report email');
      return;
    }

    const email = user.email;
    const userId = user.id;
    const username = user.username || user.full_name || 'there';
    const safeUsername = escapeHtml(username);
    const frontendUrl = process.env.FRONTEND_URL || 'https://tradetally.io';
    const dashboardUrl = `${frontendUrl}/dashboard`;
    const unsubscribeUrl = userId ? this.getUnsubscribeUrl(userId) : `${frontendUrl}/settings`;
    const oneClickUnsubscribeUrl = userId ? this.getOneClickUnsubscribeUrl(userId) : unsubscribeUrl;

    const week = report.week || {};
    const totalPnL = Number(week.total_pnl) || 0;
    const pnlFormatted = `${totalPnL < 0 ? '-' : ''}$${Math.abs(totalPnL).toFixed(2)}`;
    const pnlColor = totalPnL >= 0 ? '#16a34a' : '#dc2626';
    const winRateFormatted = `${(Number(week.win_rate) || 0).toFixed(1)}%`;

    const formatPnl = (value) => {
      const num = Number(value) || 0;
      return `${num < 0 ? '-' : ''}$${Math.abs(num).toFixed(2)}`;
    };

    const edgeLabel = report.edge
      ? `${report.edge.name} (${report.edge.trades} trade${report.edge.trades === 1 ? '' : 's'}, ${formatPnl(report.edge.total_pnl)})`
      : 'No clear edge this week';
    const leakLabel = report.leak
      ? `${report.leak.name} (${formatPnl(report.leak.total_pnl)})`
      : 'No major leak detected';

    const rowStyle = `color: #52525b; font-size: 14px; line-height: 1.6; padding: 10px 0; border-bottom: 1px solid #f4f4f5; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;`;
    const labelStyle = `color: #a1a1aa; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; margin: 0 0 6px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;`;

    const content = `
      <h1 style="color: #18181b; font-size: 22px; margin: 0 0 8px 0; font-weight: 700; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        Your weekly edge report
      </h1>
      <p style="color: #71717a; font-size: 15px; line-height: 1.6; margin: 0 0 28px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        Hi ${safeUsername}, here is what worked and what leaked for ${escapeHtml(report.period_start || '')} to ${escapeHtml(report.period_end || '')}.
      </p>

      <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin: 0 0 24px 0;">
        <tr>
          <td style="padding: 16px 20px; background-color: #fafafa; border-radius: 8px 0 0 8px; border-right: 1px solid #f4f4f5; width: 50%; text-align: center;">
            <p style="${labelStyle}">Week P&amp;L</p>
            <p style="color: ${pnlColor}; font-size: 26px; font-weight: 700; margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">${pnlFormatted}</p>
          </td>
          <td style="padding: 16px 20px; background-color: #fafafa; border-radius: 0 8px 8px 0; width: 50%; text-align: center;">
            <p style="${labelStyle}">Win Rate</p>
            <p style="color: #18181b; font-size: 26px; font-weight: 700; margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">${winRateFormatted}</p>
          </td>
        </tr>
      </table>

      <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin: 0 0 24px 0;">
        <tr>
          <td style="${rowStyle}"><strong style="color: #18181b;">Best this week:</strong> ${escapeHtml(edgeLabel)}</td>
        </tr>
        <tr>
          <td style="${rowStyle}"><strong style="color: #18181b;">Biggest drag:</strong> ${escapeHtml(leakLabel)}</td>
        </tr>
        <tr>
          <td style="${rowStyle} border-bottom: none;"><strong style="color: #18181b;">Action item:</strong> ${escapeHtml(report.action_item || '')}</td>
        </tr>
      </table>

      ${narrative ? `
      <p style="color: #71717a; font-size: 14px; line-height: 1.7; margin: 0 0 28px 0; padding: 16px 20px; background-color: #fafafa; border-radius: 8px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        ${escapeHtml(narrative)}
      </p>` : ''}

      <div style="text-align: center; margin: 0 0 8px 0;">
        <a href="${dashboardUrl}" style="${this.getButtonStyle()}">View Dashboard</a>
      </div>
      ${this.getMarketingFooter(unsubscribeUrl)}
    `;

    const html = this.getBaseTemplate('Your Weekly Edge Report', content);
    const textSummary = `Your weekly edge report (${report.period_start} to ${report.period_end}). P&L: ${pnlFormatted}. Win rate: ${winRateFormatted}. Edge: ${edgeLabel}. Leak: ${leakLabel}. Action item: ${report.action_item || 'n/a'}.${narrative ? ` ${narrative}` : ''} View dashboard: ${dashboardUrl}. Unsubscribe: ${unsubscribeUrl}`;

    const mailOptions = {
      from: { name: 'TradeTally', address: process.env.EMAIL_FROM || 'noreply@tradetally.io' },
      to: email,
      subject: 'Your weekly edge report',
      html,
      text: textSummary,
      headers: {
        'List-Unsubscribe': `<${oneClickUnsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        'X-Entity-Ref-ID': `edge-report-${Date.now()}`,
        'Message-ID': `<edge-report-${Date.now()}@tradetally.io>`
      }
    };

    try {
      const transporter = this.createTransporter();
      await transporter.sendMail(mailOptions);
      console.log('Edge report email sent to', maskEmail(email));
      await this.logEmail({ recipient: email, subject: mailOptions.subject, emailType: 'edge_report', htmlBody: html, textBody: textSummary, status: 'sent', userId, metadata: { period_start: report.period_start, period_end: report.period_end, total_pnl: totalPnL } });
    } catch (error) {
      console.error('Error sending edge report email to', maskEmail(email), error);
      await this.logEmail({ recipient: email, subject: mailOptions.subject, emailType: 'edge_report', htmlBody: html, textBody: textSummary, status: 'failed', errorMessage: error.message, userId, metadata: { period_start: report.period_start, period_end: report.period_end } });
      throw error;
    }
  }

  /**
   * Send re-engagement email to inactive users (no login in N days)
   * @param {string} email - Recipient email
   * @param {string} username - Username for greeting
   * @param {number} daysInactive - Number of days since last login
   * @param {number} userId - User ID for personalized unsubscribe link
   */

  /**
   * Send trial conversion email to users whose Pro trial expired without subscribing.
   * @param {string} email - Recipient email
   * @param {string} username - Username for greeting
   * @param {object} metrics - { totalTrades, winRate, totalPnL, topSymbol, brokersUsed, trialType, daysSinceExpiry }
   * @param {number} userId - User ID for personalized unsubscribe link
   */







  /**
   * Send review request email to Pro subscribers ~30 days after subscribing.
   * Personal tone from Brennon. Sent once only.
   * @param {string} email - Recipient email
   * @param {string} username - Username for greeting
   * @param {string} reviewUrl - URL where user can leave a review
   * @param {number} userId - User ID for unsubscribe link and tracking
   */


  /**
   * Send welcome email when a user subscribes to a paid plan
   * @param {string} email - Recipient email
   * @param {string} username - Username for greeting
   * @param {string} planName - Plan name (e.g., "Pro Monthly", "Pro Yearly")
   */
  static async sendSubscriptionWelcomeEmail(email, username, planName) {
    if (!this.isConfigured()) {
      console.log('Email not configured, skipping subscription welcome email');
      return;
    }

    const dashboardUrl = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/dashboard`;
    const supportEmail = process.env.SUPPORT_EMAIL || 'support@tradetally.io';
    const safeUsername = escapeHtml(username);
    const safePlanName = escapeHtml(planName || 'Pro');

    const content = `
      <h1 style="color: #18181b; font-size: 22px; margin: 0 0 8px 0; font-weight: 700; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        Welcome to TradeTally Pro
      </h1>
      <p style="color: #71717a; font-size: 15px; line-height: 1.6; margin: 0 0 24px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        Hi ${safeUsername},
      </p>
      <p style="color: #52525b; font-size: 15px; line-height: 1.6; margin: 0 0 24px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        Thank you for subscribing to ${safePlanName}. We genuinely appreciate your support and are glad to have you as a Pro member.
      </p>
      <p style="color: #52525b; font-size: 15px; line-height: 1.6; margin: 0 0 8px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        Everything Pro is now unlocked for you:
      </p>
      <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="margin: 0 0 24px 0;">
        <tr>
          <td style="padding: 0 0 0 8px; color: #52525b; font-size: 15px; line-height: 2; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
            - Behavioral &amp; advanced analytics<br>
            - Unlimited broker imports &amp; sync<br>
            - Price alerts &amp; watchlists<br>
            - AI-powered trade insights<br>
            - Full API access
          </td>
        </tr>
      </table>

      <div style="background-color: #fafafa; border-radius: 8px; padding: 20px 24px; margin: 0 0 28px 0;">
        <p style="color: #18181b; font-size: 14px; font-weight: 600; margin: 0 0 8px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
          Priority support
        </p>
        <p style="color: #52525b; font-size: 14px; line-height: 1.6; margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
          As a Pro subscriber, you get priority service for any issues or feature requests. Reach out anytime at <a href="mailto:${supportEmail}" style="color: #18181b; text-decoration: underline;">${supportEmail}</a> and we'll get back to you first.
        </p>
      </div>

      <div style="text-align: center; margin: 0 0 28px 0;">
        <a href="${dashboardUrl}" style="${this.getButtonStyle()}">
          Go to Dashboard
        </a>
      </div>

      <p style="color: #a1a1aa; font-size: 13px; line-height: 1.5; margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
        You can manage your subscription anytime from Settings > Billing.
      </p>
    `;

    let mailOptions = {
      from: {
        name: 'TradeTally',
        address: process.env.EMAIL_FROM || 'noreply@tradetally.io'
      },
      to: email,
      subject: 'Welcome to TradeTally Pro',
      html: this.getBaseTemplate('Welcome to TradeTally Pro', content),
      text: `Hi ${username}, thank you for subscribing to ${planName || 'Pro'}. All Pro features are now unlocked. As a Pro subscriber, you get priority service for any issues or feature requests — reach out anytime at ${supportEmail}. Manage your subscription at Settings > Billing. Go to your dashboard: ${dashboardUrl}`,
      headers: {
        'X-Entity-Ref-ID': `subscription-welcome-${Date.now()}`,
        'Message-ID': `<subscription-welcome-${Date.now()}@tradetally.io>`
      }
    };

    try {
      const transporter = this.createTransporter();
      await transporter.sendMail(mailOptions);
      console.log('[SUCCESS] Subscription welcome email sent to', maskEmail(email));
      await this.logEmail({ recipient: email, subject: mailOptions.subject || 'subscription-welcome', emailType: 'subscription_welcome', htmlBody: mailOptions.html || null, textBody: mailOptions.text, status: 'sent', metadata: { planName } });
    } catch (error) {
      console.error('[ERROR] Error sending subscription welcome email to', maskEmail(email), error);
      await this.logEmail({ recipient: email, subject: mailOptions.subject || 'subscription-welcome', emailType: 'subscription_welcome', htmlBody: mailOptions.html || null, textBody: mailOptions.text, status: 'failed', errorMessage: error.message });
      throw error;
    }
  }

  static async sendSupportRequest({ to, userEmail, username, tier, subject, message }) {
    const safeUsername = escapeHtml(username || 'Unknown');
    const safeEmail = escapeHtml(userEmail);
    const safeTier = escapeHtml(tier);
    const safeSubject = escapeHtml(subject);
    const safeMessage = escapeHtml(message).replace(/\n/g, '<br>');

    const content = `
      <h2 style="color: #18181b; font-size: 20px; margin: 0 0 16px 0;">Support Request</h2>
      <div style="background: #f4f4f5; border-radius: 8px; padding: 16px; margin-bottom: 20px;">
        <p style="margin: 0 0 8px 0; color: #52525b;"><strong>From:</strong> ${safeUsername} (${safeEmail})</p>
        <p style="margin: 0 0 8px 0; color: #52525b;"><strong>Plan:</strong> ${safeTier}</p>
        <p style="margin: 0; color: #52525b;"><strong>Subject:</strong> ${safeSubject}</p>
      </div>
      <div style="color: #3f3f46; line-height: 1.6;">
        ${safeMessage}
      </div>
    `;

    const html = this.getBaseTemplate(`[Support] ${safeSubject}`, content);

    // Send as raw HTML so the inline `<br>` line breaks render correctly.
    const mailOptions = {
      from: {
        name: 'TradeTally Support',
        address: process.env.EMAIL_FROM || 'noreply@tradetally.io'
      },
      replyTo: userEmail,
      to: to,
      subject: `[Support] [${tier}] ${subject}`,
      html: html,
      text: `Support Request\n\nFrom: ${username} (${userEmail})\nPlan: ${tier}\nSubject: ${subject}\n\n${message}`
    };

    try {
      const transporter = this.createTransporter();
      await transporter.sendMail(mailOptions);
      console.log('[SUCCESS] Support request email sent from', maskEmail(userEmail));
      await this.logEmail({ recipient: to, subject: mailOptions.subject || 'support-request', emailType: 'support_request', htmlBody: mailOptions.html || null, textBody: mailOptions.text, status: 'sent', metadata: { userEmail, tier } });
    } catch (error) {
      console.error('[ERROR] Error sending support request email:', error);
      await this.logEmail({ recipient: to, subject: mailOptions.subject || 'support-request', emailType: 'support_request', htmlBody: mailOptions.html || null, textBody: mailOptions.text, status: 'failed', errorMessage: error.message });
      throw error;
    }
  }
}

module.exports = EmailService;
