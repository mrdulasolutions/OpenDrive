function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const ROLE_LABELS: Record<string, string> = {
  read: "Viewer (read-only)",
  read_write: "Editor (read & edit)",
  admin: "Admin (full access)",
};

export interface InviteEmailParams {
  toEmail: string;
  toName: string;
  fromEmail: string;
  brandName: string;
  accentColor: string;
  workspaceName: string;
  orgName: string;
  role: string;
  invitedBy: string;
  inviteUrl: string;
}

export async function sendInviteEmail(
  emailBinding: SendEmail | undefined,
  params: InviteEmailParams
): Promise<{ sent: boolean; error?: string }> {
  if (!emailBinding) {
    return {
      sent: false,
      error: "Cloudflare Email Service binding (EMAIL) is not configured in wrangler.jsonc.",
    };
  }
  if (!params.fromEmail || !params.fromEmail.includes("@")) {
    return {
      sent: false,
      error: "Set a verified sender address (from_email) on a domain onboarded to Cloudflare Email Service.",
    };
  }

  const brand = params.brandName || "OpenDrive";
  const accent = /^#[0-9a-fA-F]{6}$/.test(params.accentColor) ? params.accentColor : "#c84b11";
  const roleLabel = ROLE_LABELS[params.role] || params.role;
  const greeting = params.toName ? `Hi ${params.toName},` : "Hi there,";
  const subject = `You're invited to ${params.workspaceName} on ${brand}`;

  const text = [
    greeting,
    "",
    `${params.invitedBy} invited you to join "${params.workspaceName}" (${params.orgName}) on ${brand} as ${roleLabel}.`,
    "",
    `Accept your one-time invite link (expires in 48 hours):`,
    params.inviteUrl,
    "",
    "For your safety, this link can only be used once and does not include a plaintext API key.",
    `If you weren't expecting this invite, you can safely ignore this email.`,
  ].join("\n");

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:32px 16px;background:#f6f7f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#191c22;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #dfe3ea;border-radius:12px;overflow:hidden;">
      <tr>
        <td style="padding:24px 28px 16px;border-bottom:1px solid #eff1f4;">
          <strong style="font-size:16px;color:#191c22;">${escapeHtml(brand)}</strong>
          <span style="font-size:13px;color:#6e7787;margin-left:8px;">${escapeHtml(params.orgName)}</span>
        </td>
      </tr>
      <tr>
        <td style="padding:24px 28px;">
          <p style="margin:0 0 12px;font-size:15px;">${escapeHtml(greeting)}</p>
          <p style="margin:0 0 18px;font-size:14px;line-height:1.55;color:#484f5e;">
            <strong>${escapeHtml(params.invitedBy)}</strong> invited you to join
            <strong>${escapeHtml(params.workspaceName)}</strong> as <strong>${escapeHtml(roleLabel)}</strong>.
          </p>
          <p style="margin:0 0 22px;">
            <a href="${escapeHtml(params.inviteUrl)}" style="display:inline-block;padding:11px 20px;background:${accent};color:#ffffff;text-decoration:none;border-radius:7px;font-weight:600;font-size:14px;">
              Accept invite &amp; open drive
            </a>
          </p>
          <p style="margin:0 0 8px;font-size:12.5px;color:#6e7787;">
            This one-time invite link expires in 48 hours. If the button doesn&apos;t work, paste this link into your browser:
          </p>
          <p style="margin:0;font-size:12px;word-break:break-all;color:#6e7787;">
            ${escapeHtml(params.inviteUrl)}
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  try {
    await emailBinding.send({
      to: { email: params.toEmail, name: params.toName || params.toEmail },
      from: { email: params.fromEmail, name: brand },
      subject,
      html,
      text,
    });
    return { sent: true };
  } catch (err) {
    return {
      sent: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
