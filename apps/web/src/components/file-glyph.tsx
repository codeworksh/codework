import { createFileTreeIconResolver, getBuiltInSpriteSheet } from "@pierre/trees";
import { Folder } from "lucide-react";
import { memo } from "react";

import { cn } from "@/lib/utils";

const { resolveIcon } = createFileTreeIconResolver();
let sprite: Document | undefined;

/**
 * File-type icon resolved from `@pierre/trees`'s bundled sprite sheet (by filename/extension only,
 * never reading file contents). Clones just the chosen glyph to avoid global sprite IDs.
 */
export const FileGlyph = memo(function FileGlyph({
	path,
	className,
}: {
	readonly path: string;
	readonly className?: string;
}) {
	const icon = resolveIcon("file-tree-icon-file", path);
	return (
		<svg
			aria-hidden
			viewBox="0 0 16 16"
			className={cn(
				"pointer-events-none size-3.5 shrink-0 fill-current text-ink-muted",
				["typescript", "react", "css"].includes(icon.token ?? "") && "text-info-foreground",
				["javascript", "json", "svg"].includes(icon.token ?? "") && "text-warning-foreground",
				icon.token === "markdown" && "text-success-foreground",
				icon.token === "image" && "text-destructive-foreground",
				className,
			)}
			ref={(node) => {
				if (!node) return;
				sprite ??= new DOMParser().parseFromString(getBuiltInSpriteSheet("complete"), "text/html");
				const symbol = sprite.getElementById(icon.name);
				if (symbol) node.replaceChildren(...Array.from(symbol.children, (child) => child.cloneNode(true)));
			}}
		/>
	);
});

export const FileEntryGlyph = memo(function FileEntryGlyph({
	path,
	kind,
	className,
}: {
	readonly path: string;
	readonly kind: "file" | "directory";
	readonly className?: string;
}) {
	if (kind === "directory") {
		return <Folder className={cn("size-3.5 shrink-0 text-ink-muted", className)} aria-hidden />;
	}
	return <FileGlyph path={path} {...(className === undefined ? {} : { className })} />;
});
