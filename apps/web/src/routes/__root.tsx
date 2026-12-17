import { createRootRoute, Outlet } from "@tanstack/react-router";

import { useScrollbars } from "@/hooks/use-scrollbars";
import { AppError } from "../shell/fault";
import { Toasts } from "../shell/toasts";
import { Splash } from "../splash";

function Root() {
	useScrollbars();
	return (
		<>
			<Outlet />
			<Toasts />
			<Splash />
		</>
	);
}

// The root has nothing above it to fall back to, so its errors take the whole window.
export const Route = createRootRoute({ component: Root, errorComponent: AppError });
