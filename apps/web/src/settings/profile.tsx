import { useUser } from "@clerk/electron/react";
import { Camera, User } from "lucide-react";
import { useRef, useState } from "react";

import { BusyLabel } from "@/components/busy";
import { messageOf } from "@/lib/utils";
import { Group, Page, Placeholder, Row, SavingInput } from "./blocks";
import { EmptyState, FieldError } from "./controls";

/** The signed-in account: picture, email and name, as the sign-in provider keeps them. */
export function ProfileSettings() {
	return (
		<Page title="Profile" description="Your photo and name appear in the workspaces you share">
			<Account />
		</Page>
	);
}

function Account() {
	const { isLoaded, user } = useUser();
	const [error, setError] = useState<{
		readonly field: "picture" | "first" | "last";
		readonly message: string;
	} | null>(null);
	const [uploading, setUploading] = useState(false);
	if (!isLoaded) return <Placeholder rows={4} />;
	if (user === null || user === undefined)
		return <EmptyState title="Not Signed In" description="Sign in to edit your profile" />;
	const failed = (field: "picture" | "first" | "last") => (cause: unknown) =>
		setError({ field, message: messageOf(cause) });
	const errorOf = (field: "picture" | "first" | "last") =>
		error?.field === field ? <FieldError>{error.message}</FieldError> : undefined;
	return (
		<Group>
			<Row title="Profile Picture" description={errorOf("picture")}>
				<Picture
					url={user.imageUrl}
					busy={uploading}
					onPick={(file) => {
						if (uploading) return;
						setError(null);
						setUploading(true);
						user
							.setProfileImage({ file })
							.catch(failed("picture"))
							.finally(() => setUploading(false));
					}}
				/>
			</Row>
			<Row title="Email">
				<span className="max-w-full wrap-anywhere text-ink/75 select-all">
					{user.primaryEmailAddress?.emailAddress}
				</span>
			</Row>
			<Row title="First Name" description={errorOf("first")}>
				<SavingInput
					label="First name"
					value={user.firstName ?? ""}
					className="h-9 w-full sm:h-9 @min-[560px]:w-72"
					onCommit={(firstName) => {
						setError(null);
						user.update({ firstName }).catch(failed("first"));
					}}
				/>
			</Row>
			<Row title="Last Name" description={errorOf("last")}>
				<SavingInput
					label="Last name"
					value={user.lastName ?? ""}
					className="h-9 w-full sm:h-9 @min-[560px]:w-72"
					onCommit={(lastName) => {
						setError(null);
						user.update({ lastName }).catch(failed("last"));
					}}
				/>
			</Row>
		</Group>
	);
}

/** The picture as a button that picks a new image file. */
function Picture({
	url,
	busy,
	onPick,
}: {
	readonly url: string;
	readonly busy: boolean;
	readonly onPick: (file: File) => void;
}) {
	const input = useRef<HTMLInputElement>(null);
	const [failedUrl, setFailedUrl] = useState<string>();
	return (
		<>
			<button
				type="button"
				disabled={busy}
				aria-label="Change profile picture"
				title="Change Profile Picture"
				onClick={() => input.current?.click()}
				className="group inline-flex items-center gap-3 rounded-md text-xs font-medium text-ink-muted outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-60"
			>
				<span className="pointer-events-none grid size-12 place-items-center overflow-hidden rounded-md bg-selection ring-1 ring-ink/10 ring-inset select-none">
					{url && url !== failedUrl ? (
						<img
							src={url}
							width={48}
							height={48}
							alt=""
							onError={() => setFailedUrl(url)}
							className="size-full object-cover"
						/>
					) : (
						<User size={20} aria-hidden />
					)}
				</span>
				<span className="inline-flex h-9 items-center gap-1.5 rounded-md border border-edge px-3 group-hover:bg-selection-subtle motion-safe:transition-[background-color,scale] motion-safe:duration-150 motion-safe:ease-(--ease-out) motion-safe:group-active:scale-[0.96]">
					<Camera size={14} className={busy ? "hidden" : undefined} aria-hidden />
					<BusyLabel busy={busy} idle="Change Photo" working="Uploading…" />
				</span>
			</button>
			<input
				ref={input}
				type="file"
				accept="image/png,image/jpeg,image/gif,image/webp"
				className="hidden"
				onChange={(event) => {
					const file = event.target.files?.[0];
					event.target.value = "";
					if (file !== undefined) onPick(file);
				}}
			/>
		</>
	);
}
