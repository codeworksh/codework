import { ClerkProvider, SignIn, SignUp, useAuth, useClerk, useUser } from "@clerk/electron/react";
import { RegistryContext, RegistryProvider } from "@effect/atom-react";
import { type ReactNode, useContext, useEffect, useLayoutEffect, useState } from "react";

import { setSession } from "./kernel/relay";
import { RelaySync } from "./shell/relay-sync";
import { preloadShellBoot } from "./shell/store";
import { reveal } from "./splash";

const key: unknown = import.meta.env.CLERK_PUBLISHABLE_KEY;
const publishableKey = typeof key === "string" && key !== "" ? key : undefined;

// Signing in and up live on these paths of the app's own origin. Clerk's default, its hosted Account
// Portal, cannot return to an Electron window. The app's router reads only the hash, so these paths
// never reach it; finishing returns to the root.
const SIGN_IN = "/sign-in";
const SIGN_UP = "/sign-up";
const HOME = "/#/";

const authPath = (path: string) => path.startsWith(SIGN_IN) || path.startsWith(SIGN_UP);
const normalizePath = () => {
	const { pathname, hash } = window.location;
	if (!authPath(pathname)) window.history.replaceState(null, "", `${SIGN_IN}${hash}`);
	return window.location.pathname;
};

/** The app requires a signed-in account. */
export function Auth({ children }: { readonly children: ReactNode }) {
	// Vite refuses to start without the key; a build made around that check says so on the crash page.
	if (publishableKey === undefined) throw new Error("CLERK_PUBLISHABLE_KEY was not set when this app was built");
	// Clerk moves between sign-in, sign-up and their steps through these, so the gate re-renders.
	// The app opens at its root; Clerk's forms render only on their own paths, so it starts on sign-in.
	// The hash, which is the app's route, is kept.
	const [path, setPath] = useState(normalizePath);
	const navigate = (replace: boolean) => (to: string) => {
		window.history[replace ? "replaceState" : "pushState"](null, "", to);
		setPath(window.location.pathname);
	};
	return (
		<ClerkProvider
			publishableKey={publishableKey}
			appearance={{ cssLayerName: "clerk" }}
			signInUrl={SIGN_IN}
			signUpUrl={SIGN_UP}
			afterSignOutUrl={SIGN_IN}
			routerPush={navigate(false)}
			routerReplace={navigate(true)}
		>
			<Gate path={path} setPath={setPath}>
				{children}
			</Gate>
		</ClerkProvider>
	);
}

/** Pre-fires local app.db shell boot reads in parallel while Clerk is loading. */
function ShellBootPreloader() {
	const registry = useContext(RegistryContext);
	useEffect(() => {
		preloadShellBoot(registry);
	}, [registry]);
	return null;
}

function Gate({
	path,
	setPath,
	children,
}: {
	readonly path: string;
	readonly setPath: (path: string) => void;
	readonly children: ReactNode;
}) {
	const clerk = useClerk();
	const { isLoaded, isSignedIn, getToken, userId } = useAuth();
	const { isLoaded: userLoaded, user } = useUser();
	const signedOut =
		isLoaded && !isSignedIn && !clerk.client?.signedInSessions.some((session) => session.status === "active");
	// Normalize on sign-out, not when setActive navigates home before React sees the session.
	useLayoutEffect(() => {
		if (signedOut) setPath(normalizePath());
	}, [signedOut, setPath]);
	const personalWorkspaceName = user?.fullName?.trim().slice(0, 64) || undefined;
	// Before the app renders, so the relay client's first call already carries the session.
	setSession(getToken, userId, personalWorkspaceName);
	// Clerk unreachable (offline): local work keeps running; only cloud features wait for it.
	if (clerk.status === "error") return <RegistryProvider>{children}</RegistryProvider>;
	const ready = isLoaded && (!isSignedIn || userLoaded);
	// Keying RegistryProvider by userId isolates every cached Relay atom across account switches while
	// keeping RelaySync in the same registry so sign-out cleanup always runs when signed out.
	return (
		<RegistryProvider key={userId ?? "signed-out"}>
			<ShellBootPreloader />
			<RelaySync loaded={isLoaded} signedIn={Boolean(ready && isSignedIn)} />
			{ready && isSignedIn ? (
				children
			) : signedOut && authPath(path) ? (
				<SignInScreen signingUp={path.startsWith(SIGN_UP)} />
			) : (
				<Screen />
			)}
		</RegistryProvider>
	);
}

function Screen({ children }: { readonly children?: ReactNode }) {
	return (
		<div className="flex h-full flex-col bg-desktop">
			<div className="drag-region h-titlebar shrink-0" />
			<div className="flex flex-1 items-center justify-center overflow-auto pb-titlebar">{children}</div>
		</div>
	);
}

function SignInScreen({ signingUp }: { readonly signingUp: boolean }) {
	useEffect(reveal, []);
	const redirect = window.location.hash.startsWith("#/") ? `/${window.location.hash}` : HOME;
	return (
		<Screen>
			{signingUp ? (
				<SignUp routing="path" path={SIGN_UP} signInUrl={SIGN_IN} forceRedirectUrl={redirect} />
			) : (
				<SignIn
					routing="path"
					path={SIGN_IN}
					signUpUrl={SIGN_UP}
					forceRedirectUrl={redirect}
					signUpForceRedirectUrl={redirect}
				/>
			)}
		</Screen>
	);
}
