import { createFileRoute } from "@tanstack/react-router";

import { MachinesSettings } from "../settings/machines/page";

/** `register` opens the Register form on arrival; the page then drops it from the URL. */
interface MachinesSearch {
	readonly register?: true;
}

export const Route = createFileRoute("/_shell/settings/machines/")({
	validateSearch: (search: Record<string, unknown>): MachinesSearch =>
		search.register === true || search.register === "true" ? { register: true } : {},
	component: Page,
});

function Page() {
	const { register } = Route.useSearch();
	return <MachinesSettings register={register === true} />;
}
