import { Effect } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { bindEndpointAtom, meAtom, reachAtom, setSession } from "./relay";

const fetchRelay = vi.fn<typeof fetch>(async () =>
	Response.json({ _tag: "Relay.Unauthorized", message: "Rejected" }, { status: 401 }),
);
const setup = (token: () => Promise<string | null>) => {
	vi.stubGlobal("fetch", fetchRelay);
	vi.stubGlobal("localStorage", undefined);
	setSession(token, "one");
	return AtomRegistry.make();
};
afterEach(() => {
	setSession(async () => null, null);
	vi.unstubAllGlobals();
	fetchRelay.mockClear();
});

test("a token outage stops background calls before fetch", async () => {
	const registry = setup(async () => {
		throw new Error("timeout");
	});
	registry.set(bindEndpointAtom, { jws: "proof", vouch: [] });
	await Effect.runPromiseExit(AtomRegistry.getResult(registry, bindEndpointAtom));
	expect(fetchRelay).not.toHaveBeenCalled();
	expect(registry.get(reachAtom)).toBe("unavailable");
	registry.dispose();
});

test("a token resolving after sign-out cannot send a request or change reach", async () => {
	const registry = setup(async () => {
		setSession(async () => null, null);
		return "previous";
	});
	await Effect.runPromiseExit(AtomRegistry.getResult(registry, meAtom));
	expect(fetchRelay).not.toHaveBeenCalled();
	expect(registry.get(reachAtom)).toBe("ok");
	registry.dispose();
});

test("a rejected proof is not replayed and cannot sign out the account", async () => {
	const registry = setup(async () => "token");
	registry.set(bindEndpointAtom, { jws: "proof", vouch: [] });
	await Effect.runPromiseExit(AtomRegistry.getResult(registry, bindEndpointAtom));
	expect(fetchRelay).toHaveBeenCalledTimes(1);
	expect(registry.get(reachAtom)).toBe("ok");
	registry.dispose();
});

test.each([null, "fresh"])("me 401 with refresh result %s", async (fresh) => {
	const token = vi.fn(async (options?: { skipCache?: boolean }) => (options?.skipCache ? fresh : "cached"));
	const registry = setup(token);
	await Effect.runPromiseExit(AtomRegistry.getResult(registry, meAtom));
	expect(token).toHaveBeenLastCalledWith({ skipCache: true });
	expect(fetchRelay.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization"))).toEqual(
		fresh ? ["Bearer cached", "Bearer fresh"] : ["Bearer cached"],
	);
	expect(registry.get(reachAtom)).toBe(fresh ? "signedOut" : "unavailable");
	setSession(token, "one");
	expect(registry.get(reachAtom)).toBe(fresh ? "signedOut" : "unavailable");
	setSession(token, "two");
	expect(registry.get(reachAtom)).toBe("ok");
	registry.dispose();
});
