import { createContext, useCallback, useContext } from "react";

import { openInShell } from "../shell/shell";

export interface SettingsNavigation {
	readonly address: string;
	readonly navigate: (address: string) => void;
}

export const SettingsNavContext = createContext<SettingsNavigation | null>(null);

/** Navigates within full-page Settings in-place, falling back to `openInShell`. */
export function useSettingsNavigate(): (address: string) => void {
	const ctx = useContext(SettingsNavContext);
	return useCallback(
		(address: string) => {
			if (ctx !== null) {
				ctx.navigate(address);
			} else {
				openInShell(address, { where: "current", focus: true });
			}
		},
		[ctx],
	);
}
