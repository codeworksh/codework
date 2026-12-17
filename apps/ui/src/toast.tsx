import { Toaster as SonnerToaster, toast, type ToasterProps } from "sonner";

export { toast };

export function Toaster({ theme = "system", ...props }: ToasterProps) {
	return (
		<SonnerToaster
			theme={theme}
			position="bottom-right"
			gap={8}
			offset={16}
			toastOptions={{
				style: {
					background: "var(--cw-popover)",
					backgroundClip: "padding-box",
					color: "var(--cw-ink)",
					border: "1px solid var(--cw-edge)",
					borderRadius: "var(--cw-radius-lg)",
					boxShadow: "var(--cw-menu-shadow)",
					fontSize: "13px",
				},
			}}
			{...props}
		/>
	);
}
