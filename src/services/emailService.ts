import { Resend } from "resend";

import { IUser } from "../models/User";
import { Freshness } from "../models/MatchRecord";
import { renderEmailButton, renderEmailShell } from "./emailTemplate";

export interface MatchSummaryItem {
  title: string;
  company: string;
  url?: string;
  matchScore: number;
  freshness: Freshness;
}

let resendClient: Resend | null = null;

const emailPauseFooter = (frontendUrl: string): string => {
  const settingsUrl = `${frontendUrl}/settings`;
  return `
    <p style="margin-top:32px; padding-top:16px; border-top:1px solid #e5e7eb; color:#9ca3af; font-size:12px; text-align:center;">
      You're receiving this because you have an active onlyjobs account.
      <a href="${settingsUrl}" style="color:#6b7280;">Pause matching</a> anytime from your settings.
    </p>
  `;
};

const ensureConfigured = () => {
  const RESEND_API_KEY = process.env.RESEND_API_KEY;

  if (!RESEND_API_KEY) {
    console.error("[EMAIL] Resend API key missing: set RESEND_API_KEY environment variable");
    return false;
  }

  if (!resendClient) {
    resendClient = new Resend(RESEND_API_KEY);
    console.log("[EMAIL] Resend client initialized");
  }
  return true;
};

// Resend resolves with { error } on API failures instead of throwing
const reportSendResult = (
  result: { data: { id?: string } | null; error: { message: string } | null },
  label: string,
  to: string
): boolean => {
  if (result.error) {
    console.error(`[EMAIL] ✗ Failed to send ${label} to ${to}:`, result.error.message);
    return false;
  }
  console.log(`[EMAIL] ✓ Sent ${label} to ${to} (ID: ${result.data?.id || "unknown"})`);
  return true;
};

export const sendInitialVerificationEmail = async (
  email: string,
  token: string
): Promise<boolean> => {
  console.log(`[EMAIL] Attempting to send initial verification email to ${email}`);

  if (!ensureConfigured()) {
    console.error(`[EMAIL] Skipping initial verification - Resend not configured`);
    return false;
  }

  if (!email) {
    console.error("[EMAIL] Skipping initial verification - email missing");
    return false;
  }

  const frontendUrl =
    process.env.FRONTEND_URL || process.env.APP_URL || "https://onlyjobs.app";
  const verifyUrl = `${frontendUrl}/verify-email?token=${encodeURIComponent(token)}`;

  const subject = "Verify your email address for onlyjobs";
  const inner = `
      <h2 style="color:#111827;">Verify your email address</h2>
      <p>Welcome to onlyjobs! Please verify your email address to start receiving job matches.</p>
      <p>Click the button below to verify your email address.</p>
      ${renderEmailButton(verifyUrl, "Verify Email")}
      <p style="margin-top:16px; color:#6b7280; font-size:14px;">This link works for 24 hours after the most recent verification email we sent.</p>
      <p style="margin-top:16px;">– The onlyjobs team</p>
  `;
  const html = renderEmailShell(inner);

  try {
    if (!resendClient) {
      throw new Error("Resend client not initialized");
    }

    const FROM_EMAIL = process.env.RESEND_FROM || "onlyjobs <onboarding@resend.dev>";

    console.log(`[EMAIL] Sending initial verification email to ${email} from ${FROM_EMAIL}`);
    const result = await resendClient.emails.send({
      from: FROM_EMAIL,
      to: email,
      subject,
      html,
    });

    return reportSendResult(result, "initial verification email", email);
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(
      `[EMAIL] ✗ Failed to send initial verification email to ${email}:`,
      errorMessage
    );
    if (err && typeof err === "object" && "response" in err) {
      const response = (err as { response?: { body?: unknown } }).response;
      if (response?.body) {
        console.error(`[EMAIL] Resend error details:`, JSON.stringify(response.body, null, 2));
      }
    }
    return false;
  }
};

export const sendEmailChangeVerificationEmail = async (
  userEmail: string,
  newEmail: string,
  token: string
): Promise<boolean> => {
  console.log(`[EMAIL] Attempting to send email change verification to ${newEmail}`);

  if (!ensureConfigured()) {
    console.error(`[EMAIL] Skipping email change verification - Resend not configured`);
    return false;
  }

  if (!newEmail) {
    console.error("[EMAIL] Skipping email change verification - new email missing");
    return false;
  }

  const frontendUrl =
    process.env.FRONTEND_URL || process.env.APP_URL || "https://onlyjobs.app";
  const verifyUrl = `${frontendUrl}/verify-email?token=${encodeURIComponent(token)}`;

  const subject = "Confirm your new email address for onlyjobs";
  const inner = `
      <h2 style="color:#111827;">Confirm your new email</h2>
      <p>We received a request to change your onlyjobs email from <strong>${userEmail}</strong> to <strong>${newEmail}</strong>.</p>
      <p>If this was you, click the button below to verify. If not, you can ignore this email.</p>
      ${renderEmailButton(verifyUrl, "Confirm New Email")}
      <p style="margin-top:16px; color:#6b7280; font-size:14px;">This link will expire soon and can be used only once.</p>
      <p style="margin-top:16px;">– The onlyjobs team</p>
  `;
  const html = renderEmailShell(inner);

  try {
    if (!resendClient) {
      throw new Error("Resend client not initialized");
    }

    const FROM_EMAIL = process.env.RESEND_FROM || "onlyjobs <onboarding@resend.dev>";

    console.log(`[EMAIL] Sending email change verification to ${newEmail} from ${FROM_EMAIL}`);
    const result = await resendClient.emails.send({
      from: FROM_EMAIL,
      to: newEmail,
      subject,
      html,
    });

    return reportSendResult(result, "email change verification", newEmail);
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(
      `[EMAIL] ✗ Failed to send email change verification to ${newEmail}:`,
      errorMessage
    );
    if (err && typeof err === "object" && "response" in err) {
      const response = (err as { response?: { body?: unknown } }).response;
      if (response?.body) {
        console.error(`[EMAIL] Resend error details:`, JSON.stringify(response.body, null, 2));
      }
    }
    return false;
  }
};

export const sendPasswordResetEmail = async (
  email: string,
  token: string
): Promise<boolean> => {
  console.log(`[EMAIL] Attempting to send password reset email to ${email}`);

  if (!ensureConfigured()) {
    console.error(`[EMAIL] Skipping password reset - Resend not configured`);
    return false;
  }

  if (!email) {
    console.error("[EMAIL] Skipping password reset - email missing");
    return false;
  }

  const frontendUrl =
    process.env.FRONTEND_URL || process.env.APP_URL || "https://onlyjobs.app";
  const resetUrl = `${frontendUrl}/reset-password?token=${encodeURIComponent(token)}`;

  const subject = "Reset your password for onlyjobs";
  const html = `
    <div style="font-family: Arial, sans-serif; color: #1f2937;">
      <h2 style="color:#111827;">Reset your password</h2>
      <p>We received a request to reset your password for your onlyjobs account.</p>
      <p>Click the button below to set a new password. If you didn't request this, you can safely ignore this email.</p>
      <div style="margin-top:20px; text-align:center;">
        <a href="${resetUrl}" style="display:inline-block; background-color:#111827; color:#ffffff; padding:12px 20px; text-decoration:none; border-radius:6px; font-weight:600;">Reset Password</a>
      </div>
      <p style="margin-top:16px; color:#6b7280; font-size:14px;">This link will expire in 1 hour and can be used only once.</p>
      <p style="margin-top:16px;">– The onlyjobs team</p>
    </div>
  `;

  try {
    if (!resendClient) {
      throw new Error("Resend client not initialized");
    }

    const FROM_EMAIL = process.env.RESEND_FROM || "onlyjobs <onboarding@resend.dev>";

    console.log(`[EMAIL] Sending password reset email to ${email} from ${FROM_EMAIL}`);
    const result = await resendClient.emails.send({
      from: FROM_EMAIL,
      to: email,
      subject,
      html,
    });

    return reportSendResult(result, "password reset email", email);
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(
      `[EMAIL] ✗ Failed to send password reset email to ${email}:`,
      errorMessage
    );
    if (err && typeof err === "object" && "response" in err) {
      const response = (err as { response?: { body?: unknown } }).response;
      if (response?.body) {
        console.error(`[EMAIL] Resend error details:`, JSON.stringify(response.body, null, 2));
      }
    }
    return false;
  }
};

export const sendMatchingEnabledEmail = async (user: IUser): Promise<boolean> => {
  console.log(`[EMAIL] Attempting to send matching enabled email to ${user.email}`);

  if (!ensureConfigured()) {
    console.error(`[EMAIL] Skipping matching enabled email - Resend not configured`);
    return false;
  }

  if (!user.email) {
    console.error(`[EMAIL] Skipping matching enabled email - user email missing`);
    return false;
  }

  const frontendUrl = process.env.FRONTEND_URL || process.env.APP_URL || "https://onlyjobs.app";
  const todayUrl = `${frontendUrl}/today`;

  const subject = "Welcome back! Job matching is now active";
  const html = `
    <div style="font-family: Arial, sans-serif; color: #1f2937;">
      <h2 style="color:#111827;">Welcome back to job matching!</h2>
      <p>We've reactivated job matching for your account. Starting with the next matching run, we'll find opportunities that match your profile and preferences.</p>
      <p>When we find matches, we'll deduct $0.30 from your wallet and send you a summary email with the top opportunities.</p>
      <div style="margin-top:24px; text-align:center;">
        <a href="${todayUrl}" style="display:inline-block; background-color:#111827; color:#ffffff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:600;">View Your Matches</a>
      </div>
      <p style="margin-top:16px;">– The onlyjobs team</p>
      ${emailPauseFooter(frontendUrl)}
    </div>
  `;

  try {
    if (!resendClient) {
      throw new Error("Resend client not initialized");
    }

    const FROM_EMAIL = process.env.RESEND_FROM || "onlyjobs <onboarding@resend.dev>";

    console.log(`[EMAIL] Sending matching enabled email to ${user.email} from ${FROM_EMAIL}`);
    const result = await resendClient.emails.send({
      from: FROM_EMAIL,
      to: user.email,
      subject,
      html,
    });

    console.log(`[EMAIL] ✓ Successfully sent matching enabled email to ${user.email} (ID: ${result.data?.id || 'unknown'})`);
    return true;
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(`[EMAIL] ✗ Failed to send matching enabled email to ${user.email}:`, errorMessage);
    if (err && typeof err === "object" && "response" in err) {
      const response = (err as { response?: { body?: unknown } }).response;
      if (response?.body) {
        console.error(`[EMAIL] Resend error details:`, JSON.stringify(response.body, null, 2));
      }
    }
    return false;
  }
};

export const sendMatchingDisabledEmail = async (user: IUser): Promise<boolean> => {
  console.log(`[EMAIL] Attempting to send matching disabled email to ${user.email}`);

  if (!ensureConfigured()) {
    console.error(`[EMAIL] Skipping matching disabled email - Resend not configured`);
    return false;
  }

  if (!user.email) {
    console.error(`[EMAIL] Skipping matching disabled email - user email missing`);
    return false;
  }

  const frontendUrl = process.env.FRONTEND_URL || process.env.APP_URL || "https://onlyjobs.app";
  const settingsUrl = `${frontendUrl}/settings`;

  const subject = "Job matching has been paused";
  const html = `
    <div style="font-family: Arial, sans-serif; color: #1f2937;">
      <h2 style="color:#111827;">Job matching paused</h2>
      <p>We've paused job matching for your account as requested. We won't run any matching or deduct from your wallet until you turn it back on.</p>
      <p>Your wallet balance remains unchanged, and you can resume matching anytime from your settings.</p>
      <div style="margin-top:24px; text-align:center;">
        <a href="${settingsUrl}" style="display:inline-block; background-color:#111827; color:#ffffff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:600;">Manage Settings</a>
      </div>
      <p style="margin-top:24px; color:#6b7280; font-size:14px;">When you're ready to resume, just toggle matching back on in your settings.</p>
      <p style="margin-top:16px;">– The onlyjobs team</p>
      ${emailPauseFooter(frontendUrl)}
    </div>
  `;

  try {
    if (!resendClient) {
      throw new Error("Resend client not initialized");
    }

    const FROM_EMAIL = process.env.RESEND_FROM || "onlyjobs <onboarding@resend.dev>";

    console.log(`[EMAIL] Sending matching disabled email to ${user.email} from ${FROM_EMAIL}`);
    const result = await resendClient.emails.send({
      from: FROM_EMAIL,
      to: user.email,
      subject,
      html,
    });

    console.log(`[EMAIL] ✓ Successfully sent matching disabled email to ${user.email} (ID: ${result.data?.id || 'unknown'})`);
    return true;
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(`[EMAIL] ✗ Failed to send matching disabled email to ${user.email}:`, errorMessage);
    if (err && typeof err === "object" && "response" in err) {
      const response = (err as { response?: { body?: unknown } }).response;
      if (response?.body) {
        console.error(`[EMAIL] Resend error details:`, JSON.stringify(response.body, null, 2));
      }
    }
    return false;
  }
};

// Admin email address for notifications
const ADMIN_EMAIL = "contact@auroradesignshq.com";

export const sendAdminUserVerifiedEmail = async (
  userEmail: string,
  isEmailChange: boolean = false
): Promise<boolean> => {
  console.log(`[EMAIL] Attempting to send admin notification for user verification: ${userEmail}`);

  if (!ensureConfigured()) {
    console.error(`[EMAIL] Skipping admin notification - Resend not configured`);
    return false;
  }

  const subject = isEmailChange
    ? `[OnlyJobs] User changed email: ${userEmail}`
    : `[OnlyJobs] New user verified: ${userEmail}`;
  
  const html = `
    <div style="font-family: Arial, sans-serif; color: #1f2937;">
      <h2 style="color:#111827;">${isEmailChange ? "User Email Changed" : "New User Verified"}</h2>
      <p><strong>Email:</strong> ${userEmail}</p>
      <p><strong>Time:</strong> ${new Date().toISOString()}</p>
      <p style="margin-top:16px; color:#6b7280; font-size:14px;">This is an automated admin notification from OnlyJobs.</p>
    </div>
  `;

  try {
    if (!resendClient) {
      throw new Error("Resend client not initialized");
    }

    const FROM_EMAIL = process.env.RESEND_FROM || "onlyjobs <onboarding@resend.dev>";

    const result = await resendClient.emails.send({
      from: FROM_EMAIL,
      to: ADMIN_EMAIL,
      subject,
      html,
    });

    console.log(`[EMAIL] ✓ Sent admin user verified notification (ID: ${result.data?.id || "unknown"})`);
    return true;
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(`[EMAIL] ✗ Failed to send admin user verified notification:`, errorMessage);
    return false;
  }
};

const escapeHtml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface CvUploadFailureDetails {
  userId: string;
  userEmail: string;
  outcome: "transient" | "server_error" | "invalid_output";
  fileType: string;
  errorClass: string;
  errorMessage: string;
}

export const sendAdminCvUploadFailureEmail = async (
  details: CvUploadFailureDetails
): Promise<boolean> => {
  if (!ensureConfigured()) {
    console.error(`[EMAIL] Skipping admin CV upload alert - Resend not configured`);
    return false;
  }

  const rows = [
    ["User ID", details.userId],
    ["Email", details.userEmail],
    ["Outcome", details.outcome],
    ["File type", details.fileType],
    ["Error class", details.errorClass],
    ["Error message", details.errorMessage.slice(0, 500)],
    ["Time", new Date().toISOString()],
  ]
    .map(([label, value]) => `<p><strong>${label}:</strong> ${escapeHtml(value)}</p>`)
    .join("");

  const html = `
    <div style="font-family: Arial, sans-serif; color: #1f2937;">
      <h2 style="color:#111827;">CV Upload Failed</h2>
      ${rows}
      <p style="margin-top:16px; color:#6b7280; font-size:14px;">This is an automated admin notification from OnlyJobs.</p>
    </div>
  `;

  try {
    if (!resendClient) {
      throw new Error("Resend client not initialized");
    }

    const FROM_EMAIL = process.env.RESEND_FROM || "onlyjobs <onboarding@resend.dev>";

    const result = await resendClient.emails.send({
      from: FROM_EMAIL,
      to: ADMIN_EMAIL,
      subject: `[OnlyJobs] CV upload failed (${details.outcome}): ${details.userEmail}`,
      html,
    });

    // Resend resolves with { error } on API failures instead of throwing
    if (result.error) {
      console.error(`[EMAIL] ✗ Failed to send admin CV upload alert:`, result.error.message);
      return false;
    }

    console.log(`[EMAIL] ✓ Sent admin CV upload alert (ID: ${result.data?.id || "unknown"})`);
    return true;
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(`[EMAIL] ✗ Failed to send admin CV upload alert:`, errorMessage);
    return false;
  }
};

export const sendMatchSummaryEmail = async (
  user: IUser,
  matches: MatchSummaryItem[],
  chargeAmount: number
): Promise<boolean> => {
  console.log(`[EMAIL] Attempting to send match summary to ${user.email} with ${matches.length} matches`);
  
  if (!ensureConfigured()) {
    console.error(`[EMAIL] Skipping email to ${user.email} - Resend not configured`);
    return false;
  }
  
  if (!user.email) {
    console.error(`[EMAIL] Skipping email - user email missing for user ${user._id}`);
    return false;
  }

  if (!matches.length) {
    console.log(`[EMAIL] Skipping email to ${user.email} - no matches to send`);
    return false;
  }

  const sortedMatches = [...matches].sort((a, b) => b.matchScore - a.matchScore);
  // Show top 3 matches, or all matches if there are 3 or fewer
  const topMatches = sortedMatches.slice(0, 3);
  const remainingCount = matches.length - topMatches.length;

  const listItems = topMatches
    .map(
      (match) =>
        `<li><strong>${match.title}</strong> at ${match.company} — score ${Math.round(
          match.matchScore
        )}/100 (${match.freshness})</li>`
    )
    .join("");

  // Only show "more matches" text if there are actually more than what we're displaying
  const moreMatchesText = remainingCount > 0 
    ? `<p style="margin-top:12px;"><strong>Plus ${remainingCount} more match${remainingCount === 1 ? '' : 'es'} waiting for you in your dashboard!</strong></p>`
    : '';

  // Get frontend URL for today link
  const frontendUrl = process.env.FRONTEND_URL || process.env.APP_URL || "https://onlyjobs.app";
  const todayUrl = `${frontendUrl}/today`;

  const subject = `You have ${matches.length} new match${matches.length === 1 ? '' : 'es'} on onlyjobs`;
  const html = `
    <div style="font-family: Arial, sans-serif; color: #1f2937;">
      <h2 style="color:#111827;">Good news! We found ${matches.length} new match${matches.length === 1 ? '' : 'es'} for you</h2>
      <p>We ran your preferences and answers against new roles and found fresh opportunities.</p>
      <ul>${listItems}</ul>
      ${moreMatchesText}
      <p style="margin-top:12px;">We applied your daily matching fee of $${chargeAmount.toFixed(
        2
      )}. Your updated wallet balance is visible in your dashboard.</p>
      <div style="margin-top:24px; text-align:center;">
        <a href="${todayUrl}" style="display:inline-block; background-color:#111827; color:#ffffff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:600;">View Your Matches</a>
      </div>
      <p style="margin-top:24px; color:#6b7280; font-size:14px;">Jump back in to review details, save your favorites, or skip roles you're not interested in.</p>
      <p style="margin-top:16px;">– The onlyjobs team</p>
      ${emailPauseFooter(frontendUrl)}
    </div>
  `;

  try {
    if (!resendClient) {
      throw new Error("Resend client not initialized");
    }

    const FROM_EMAIL = process.env.RESEND_FROM || "onlyjobs <onboarding@resend.dev>";

    console.log(`[EMAIL] Sending email to ${user.email} from ${FROM_EMAIL}`);
    const result = await resendClient.emails.send({
      from: FROM_EMAIL,
      to: user.email,
      subject,
      html,
    });
    
    console.log(`[EMAIL] ✓ Successfully sent match summary email to ${user.email} (ID: ${result.data?.id || 'unknown'})`);
    return true;
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(`[EMAIL] ✗ Failed to send match summary email to ${user.email}:`, errorMessage);
    if (err && typeof err === "object" && "response" in err) {
      const response = (err as { response?: { body?: unknown } }).response;
      if (response?.body) {
        console.error(`[EMAIL] Resend error details:`, JSON.stringify(response.body, null, 2));
      }
    }
    return false;
  }
};
