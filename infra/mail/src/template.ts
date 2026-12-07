import { Relay } from "@codeworksh/schema/relay";
import { Schema } from "effect";

export const InviteEmailPayload = Schema.Struct({
	to: Relay.InviteEmail,
	workspaceName: Schema.String,
	inviterName: Schema.NullOr(Schema.String),
	inviterEmail: Schema.String,
	role: Relay.Role,
	expiresAt: Schema.String,
});
export type InviteEmailPayload = typeof InviteEmailPayload.Type;

export interface RenderedEmail {
	readonly subject: string;
	readonly text: string;
	readonly html: string;
}

const ROLE_LABELS: Record<typeof Relay.Role.Type, string> = {
	owner: "Owner",
	admin: "Admin",
	member: "Member",
};

const escapeHtml = (value: string) =>
	value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");

const formatExpiry = (iso: string): string | null => {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return null;
	return new Intl.DateTimeFormat("en-US", {
		month: "short",
		day: "numeric",
		year: "numeric",
		timeZone: "UTC",
	}).format(date);
};

/** Renders the HTML and plain-text workspace invite email. */
export function renderInviteEmail(mail: InviteEmailPayload, appUrl: string): RenderedEmail {
	const inviter = mail.inviterName?.trim() || mail.inviterEmail;
	const workspace = mail.workspaceName.trim() || "a workspace";
	const role = ROLE_LABELS[mail.role];
	const expiry = formatExpiry(mail.expiresAt);
	const ctaUrl = appUrl.trim() || "https://codework.sh/join";

	const subject = `${inviter} invited you to join ${workspace} on CodeWork`;
	const headline = `${inviter} invited you to join ${workspace} on CodeWork`;
	const expiryLine = expiry === null ? "" : ` This invite expires on ${expiry}.`;

	const text = [
		headline,
		"",
		`CodeWork is where teams run coding agents, share machines, and collaborate across workspaces. Open CodeWork and sign in with ${mail.to} to join as ${role}.${expiryLine}`,
		"",
		`Accept invite: ${ctaUrl}`,
		"",
		"CodeWork · codework.sh",
	].join("\n");

	const html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width,initial-scale=1" />
	<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f7f7f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111113;-webkit-font-smoothing:antialiased;">
	<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f7f7f8;padding:32px 16px;">
		<tr>
			<td align="center">
				<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;background-color:#ffffff;border:1px solid #e6e7eb;border-radius:10px;">
					<tr>
						<td style="padding:36px 40px 38px 40px;">
							<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin-bottom:28px;">
								<tr>
									<td style="width:24px;height:24px;border-radius:6px;background-color:#111113;color:#ffffff;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;font-weight:700;text-align:center;vertical-align:middle;line-height:24px;">CW</td>
									<td style="padding-left:10px;font-size:16px;font-weight:600;color:#111113;letter-spacing:-0.01em;">CodeWork</td>
								</tr>
							</table>
							<h1 style="margin:0 0 16px 0;font-size:22px;line-height:1.3;font-weight:600;color:#111113;letter-spacing:-0.02em;">${escapeHtml(headline)}</h1>
							<p style="margin:0 0 24px 0;font-size:15px;line-height:1.6;color:#4b5563;">
								CodeWork is where teams run coding agents, share machines, and collaborate across workspaces. Open CodeWork and sign in with <strong style="color:#111113;font-weight:500;">${escapeHtml(mail.to)}</strong> to join as <strong style="color:#111113;font-weight:500;">${escapeHtml(role)}</strong>.${escapeHtml(expiryLine)}
							</p>
							<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 8px 0;">
								<tr>
									<td style="border-radius:7px;background-color:#5e6ad2;">
										<a href="${escapeHtml(ctaUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:11px 22px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:7px;">Accept invite</a>
									</td>
								</tr>
							</table>
						</td>
					</tr>
				</table>
				<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;">
					<tr>
						<td style="padding:20px 8px 0 8px;font-size:13px;line-height:1.5;color:#6b7280;">
							CodeWork · <a href="https://codework.sh" style="color:#6b7280;text-decoration:none;">codework.sh</a>
						</td>
					</tr>
				</table>
			</td>
		</tr>
	</table>
</body>
</html>`;

	return { subject, text, html };
}
