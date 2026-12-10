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

const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
// The desktop app's brand, light and dark.
const BRAND = "#5e6ad2";
const BRAND_DARK = "#6d78d5";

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

/** The site's pixel C and cursor dot as a 5×5 table, since mail clients drop SVG. */
const logo = () => {
	const rows = ["11111", "10000", "10002", "10000", "11111"];
	const cell = (on: string) => {
		const fill =
			on === "1"
				? `class="logo-ink" style="width:4px;height:4px;font-size:0;line-height:0;background-color:#111113;"`
				: on === "2"
					? `style="width:4px;height:4px;font-size:0;line-height:0;background-color:${BRAND};"`
					: `style="width:4px;height:4px;font-size:0;line-height:0;"`;
		return `<td width="4" height="4" ${fill}></td>`;
	};
	return `<table role="presentation" cellspacing="0" cellpadding="0" border="0" aria-hidden="true" style="border-collapse:collapse;">${rows
		.map((row) => `<tr>${row.split("").map(cell).join("")}</tr>`)
		.join("")}</table>`;
};

/** Renders the HTML and plain-text workspace invite email. */
export function renderInviteEmail(mail: InviteEmailPayload, appUrl: string): RenderedEmail {
	const inviter = mail.inviterName?.trim() || mail.inviterEmail;
	const workspace = mail.workspaceName.trim() || "a workspace";
	const expiry = formatExpiry(mail.expiresAt);
	const ctaUrl = appUrl.trim() || "https://codework.sh/join";

	const subject = `${inviter} invited you to join ${workspace} on CodeWork`;
	const intro = "CodeWork is where teams run coding agents on their own machines.";
	const expiryLine = expiry === null ? null : `This invite expires on ${expiry}.`;
	// The inbox preview; without it, clients show the first body text, which repeats the subject.
	const preview = [`Sign in as ${mail.to} to accept.`, expiryLine].filter(Boolean).join(" ");
	const why = `You received this because ${inviter} invited ${mail.to} to CodeWork. If you weren’t expecting it, you can ignore this email.`;

	const text = [
		subject,
		"",
		`${intro} Sign in as ${mail.to} to join the workspace and see what your team is working on.`,
		"",
		`Accept invite: ${ctaUrl}`,
		...(expiryLine === null ? [] : ["", expiryLine]),
		"",
		"--",
		why,
		"CodeWork · https://codework.sh",
	].join("\n");

	const html = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width,initial-scale=1" />
	<meta name="color-scheme" content="light dark" />
	<meta name="supported-color-schemes" content="light dark" />
	<title>${escapeHtml(subject)}</title>
	<style>
		@media (max-width: 600px) {
			.card-pad { padding: 32px 24px !important; }
		}
		@media (prefers-color-scheme: dark) {
			.bg { background-color: #0f0f11 !important; }
			.card { background-color: #18181b !important; border-color: #27272a !important; }
			.ink { color: #f4f4f5 !important; }
			.body { color: #d4d4d8 !important; }
			.muted { color: #a1a1aa !important; }
			.logo-ink { background-color: #f4f4f5 !important; }
			.btn { background-color: ${BRAND_DARK} !important; }
		}
	</style>
</head>
<body class="bg" style="margin:0;padding:0;background-color:#f7f7f8;font-family:${SANS};color:#111113;-webkit-font-smoothing:antialiased;">
	<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all;">${escapeHtml(preview)}${"&#847;&zwnj;&nbsp;".repeat(40)}</div>
	<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="bg" style="background-color:#f7f7f8;">
		<tr>
			<td align="center" style="padding:40px 16px;">
				<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="card" style="max-width:600px;background-color:#ffffff;border:1px solid #e6e7eb;border-radius:8px;">
					<tr>
						<td class="card-pad" style="padding:40px;">
							<table role="presentation" cellspacing="0" cellpadding="0" border="0">
								<tr>
									<td width="20" style="width:20px;">${logo()}</td>
									<td class="ink" style="padding-left:10px;font-size:17px;font-weight:600;line-height:20px;letter-spacing:-0.01em;color:#111113;">CodeWork</td>
								</tr>
							</table>
							<h1 class="ink" style="margin:40px 0 0 0;font-size:24px;line-height:1.3;font-weight:600;letter-spacing:-0.02em;color:#111113;text-wrap:balance;word-break:break-word;">${escapeHtml(subject)}</h1>
							<p class="body" style="margin:20px 0 0 0;font-size:15px;line-height:1.6;color:#3f3f46;">${escapeHtml(intro)} Sign in as <span class="ink" style="color:#111113;font-weight:500;word-break:break-all;">${escapeHtml(mail.to)}</span> to join the workspace and see what your team is working on.</p>
							<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:32px 0 0 0;">
								<tr>
									<td class="btn" style="border-radius:6px;background-color:${BRAND};">
										<a href="${escapeHtml(ctaUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:11px 20px;font-size:14px;font-weight:500;line-height:20px;color:#ffffff;text-decoration:none;border-radius:6px;">Accept Invite</a>
									</td>
								</tr>
							</table>${
								expiryLine === null
									? ""
									: `
							<p class="muted" style="margin:16px 0 0 0;font-size:13px;line-height:1.5;color:#71717a;">${escapeHtml(expiryLine)}</p>`
							}
						</td>
					</tr>
				</table>
				<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;">
					<tr>
						<td class="muted" style="padding:24px 28px 0 28px;font-size:12px;line-height:1.6;color:#71717a;">${escapeHtml(why)}</td>
					</tr>
					<tr>
						<td class="muted" style="padding:12px 28px 0 28px;font-size:12px;line-height:1.6;color:#71717a;">CodeWork · <a href="https://codework.sh" class="muted" style="color:#71717a;text-decoration:none;">codework.sh</a></td>
					</tr>
				</table>
			</td>
		</tr>
	</table>
</body>
</html>`;

	return { subject, text, html };
}
