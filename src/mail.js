import nodemailer from "nodemailer";

// LO-01 / LO-02: Do not default to a real infrastructure host or organisation
// email. All mail config must be explicit via environment variables; if any
// required variable is missing, the mail service simply reports itself as
// disabled and outgoing mail is skipped (send() returns skipped: true).
const SMTP_HOST = String(process.env.MAIL_SMTP_HOST || "").trim();
const SMTP_PORT = Number(process.env.MAIL_SMTP_PORT || 465);
const SMTP_SECURE = String(process.env.MAIL_SMTP_SECURE || "true").trim().toLowerCase() !== "false";
const SMTP_USER = String(process.env.MAIL_SMTP_USER || "").trim();
const SMTP_PASS = String(process.env.MAIL_SMTP_PASS || "");
const FROM_ADDRESS = String(process.env.MAIL_FROM_ADDRESS || "").trim();
const FROM_NAME = String(process.env.MAIL_FROM_NAME || "CTMA LIMS").trim() || "CTMA LIMS";
const rawAppBaseUrl = String(process.env.APP_BASE_URL || "").trim();
const APP_BASE_URL =
  !rawAppBaseUrl || rawAppBaseUrl.toLowerCase() === "auto"
    ? `http://localhost:${process.env.PORT || 3000}`
    : rawAppBaseUrl;
const RESET_TTL_HOURS = Math.max(1, Math.min(Number(process.env.PASSWORD_RESET_HOURS || 2), 24));

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export function createMailService() {
  let transporter = null;

  function isEnabled() {
    // Require all core SMTP config. Without a host there is nothing to connect to.
    return Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS && FROM_ADDRESS);
  }

  function getTransporter() {
    if (!isEnabled()) {
      return null;
    }
    if (!transporter) {
      transporter = nodemailer.createTransport({
        host: SMTP_HOST,
        port: SMTP_PORT,
        secure: SMTP_SECURE,
        auth: {
          user: SMTP_USER,
          pass: SMTP_PASS,
        },
      });
    }
    return transporter;
  }

  async function send(message) {
    const transport = getTransporter();
    if (!transport) {
      return { sent: false, skipped: true, reason: "mail_not_configured" };
    }

    await transport.sendMail({
      from: `${FROM_NAME} <${FROM_ADDRESS}>`,
      ...message,
    });
    return { sent: true, skipped: false };
  }

  function buildResetUrl(token) {
    const url = new URL("/reset-password.html", APP_BASE_URL);
    url.searchParams.set("token", token);
    return url.toString();
  }

  async function sendRegistrationPending({ to, fullName, username }) {
    if (!to) {
      return { sent: false, skipped: true, reason: "missing_email" };
    }
    return send({
      to,
      subject: "Your CTMA LIMS account request was received",
      html: `
        <p>Hello ${escapeHtml(fullName || username)},</p>
        <p>Your CTMA LIMS account request has been received.</p>
        <p>Username: <strong>${escapeHtml(username)}</strong></p>
        <p>An administrator must approve the account before you can log in.</p>
      `,
      text: `Hello ${fullName || username},\n\nYour CTMA LIMS account request has been received.\nUsername: ${username}\nAn administrator must approve the account before you can log in.`,
    });
  }

  async function sendAccountApproved({ to, fullName, username, role }) {
    if (!to) {
      return { sent: false, skipped: true, reason: "missing_email" };
    }
    const loginUrl = new URL("/login.html", APP_BASE_URL).toString();
    return send({
      to,
      subject: "Your CTMA LIMS account was approved",
      html: `
        <p>Hello ${escapeHtml(fullName || username)},</p>
        <p>Your CTMA LIMS account has been approved.</p>
        <p>Username: <strong>${escapeHtml(username)}</strong></p>
        <p>Role: <strong>${escapeHtml(role)}</strong></p>
        <p>You can now log in here: <a href="${loginUrl}">${loginUrl}</a></p>
      `,
      text: `Hello ${fullName || username},\n\nYour CTMA LIMS account has been approved.\nUsername: ${username}\nRole: ${role}\nLogin: ${loginUrl}`,
    });
  }

  async function sendAccountRejected({ to, fullName, username }) {
    if (!to) {
      return { sent: false, skipped: true, reason: "missing_email" };
    }
    return send({
      to,
      subject: "Your CTMA LIMS account request was rejected",
      html: `
        <p>Hello ${escapeHtml(fullName || username)},</p>
        <p>Your CTMA LIMS account request was rejected.</p>
        <p>If this is unexpected, contact the system administrator.</p>
      `,
      text: `Hello ${fullName || username},\n\nYour CTMA LIMS account request was rejected. If this is unexpected, contact the system administrator.`,
    });
  }

  async function sendPasswordReset({ to, fullName, username, token }) {
    if (!to) {
      return { sent: false, skipped: true, reason: "missing_email" };
    }
    const resetUrl = buildResetUrl(token);
    return send({
      to,
      subject: "Reset your CTMA LIMS password",
      html: `
        <p>Hello ${escapeHtml(fullName || username)},</p>
        <p>A password reset was requested for your CTMA LIMS account.</p>
        <p>Username: <strong>${escapeHtml(username)}</strong></p>
        <p>Click this link to set a new password:</p>
        <p><a href="${resetUrl}">${resetUrl}</a></p>
        <p>This link expires in ${RESET_TTL_HOURS} hour(s).</p>
      `,
      text: `Hello ${fullName || username},\n\nA password reset was requested for your CTMA LIMS account.\nUsername: ${username}\nReset link: ${resetUrl}\nThis link expires in ${RESET_TTL_HOURS} hour(s).`,
    });
  }

  async function sendPasswordChanged({ to, fullName, username }) {
    if (!to) {
      return { sent: false, skipped: true, reason: "missing_email" };
    }
    return send({
      to,
      subject: "Your CTMA LIMS password was changed",
      html: `
        <p>Hello ${escapeHtml(fullName || username)},</p>
        <p>Your CTMA LIMS password was changed successfully.</p>
        <p>If you did not perform this action, contact support immediately.</p>
      `,
      text: `Hello ${fullName || username},\n\nYour CTMA LIMS password was changed successfully. If you did not perform this action, contact support immediately.`,
    });
  }

  async function sendAdminPasswordResetNotice({ to, fullName, username, temporaryPassword = null }) {
    if (!to) {
      return { sent: false, skipped: true, reason: "missing_email" };
    }
    const loginUrl = new URL("/login.html", APP_BASE_URL).toString();
    return send({
      to,
      subject: "Your CTMA LIMS credentials were updated",
      html: `
        <p>Hello ${escapeHtml(fullName || username)},</p>
        <p>An administrator updated your CTMA LIMS password.</p>
        <p>Username: <strong>${escapeHtml(username)}</strong></p>
        ${temporaryPassword ? `<p>Temporary password: <strong>${escapeHtml(temporaryPassword)}</strong></p>` : ""}
        <p>You can log in here: <a href="${loginUrl}">${loginUrl}</a></p>
        ${temporaryPassword ? "<p>You will be asked to change your password after login.</p>" : ""}
      `,
      text: `Hello ${fullName || username},\n\nAn administrator updated your CTMA LIMS password.\nUsername: ${username}${temporaryPassword ? `\nTemporary password: ${temporaryPassword}` : ""}\nLogin: ${loginUrl}${temporaryPassword ? "\nYou will be asked to change your password after login." : ""}`,
    });
  }

  async function sendAdminCreatedAccountInvite({ to, fullName, username, role, temporaryPassword }) {
    if (!to) {
      return { sent: false, skipped: true, reason: "missing_email" };
    }
    const loginUrl = new URL("/login.html", APP_BASE_URL).toString();
    return send({
      to,
      subject: "Your CTMA LIMS account is ready",
      html: `
        <p>Hello ${escapeHtml(fullName || username)},</p>
        <p>An administrator created your CTMA LIMS account.</p>
        <p>Username: <strong>${escapeHtml(username)}</strong></p>
        <p>Role: <strong>${escapeHtml(role)}</strong></p>
        <p>Temporary password: <strong>${escapeHtml(temporaryPassword)}</strong></p>
        <p>Log in here: <a href="${loginUrl}">${loginUrl}</a></p>
        <p>You will be asked to change your password after login.</p>
      `,
      text: `Hello ${fullName || username},\n\nAn administrator created your CTMA LIMS account.\nUsername: ${username}\nRole: ${role}\nTemporary password: ${temporaryPassword}\nLogin: ${loginUrl}\nYou will be asked to change your password after login.`,
    });
  }

  return {
    isEnabled,
    resetTtlHours: RESET_TTL_HOURS,
    send,
    sendRegistrationPending,
    sendAccountApproved,
    sendAccountRejected,
    sendPasswordReset,
    sendPasswordChanged,
    sendAdminPasswordResetNotice,
    sendAdminCreatedAccountInvite,
  };
}
