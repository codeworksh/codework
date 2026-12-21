import { Effect } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { bindEndpointAtom, meAtom, reachAtom, setSession } from "../src/kernel/relay";

const denied = () => Response.json({ _tag: "Relay.Unauthorized", message: "Rejected" }, { status: 401 });
const fetchRelay = vi.fn<typeof fetch>(async () => denied());
const setup = (token: () => Promise<string | null>) => {
	vi.stubGlobal("fetch", fetchRelay);
	vi.stubGlobal("localStorage", undefined);
	setSession(token, "one");
	return AtomRegistry.make();
};
afterEach(() => {
	setSession(async () => null, null);
	vi.unstubAllGlobals();
	fetchRelay.mockReset();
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

test.each([200, 401])("a changed token retries the bind once, with final status %i", async (status) => {
	const registry = setup(async (options?: { skipCache?: boolean }) => (options?.skipCache ? "fresh" : "cached"));
	const bound = { endpointId: null, expiresAt: "2026-01-01T00:00:00Z" };
	fetchRelay.mockResolvedValueOnce(denied()).mockResolvedValueOnce(status === 200 ? Response.json(bound) : denied());
	registry.set(bindEndpointAtom, { jws: "proof", vouch: [] });
	const result = await Effect.runPromiseExit(AtomRegistry.getResult(registry, bindEndpointAtom));
	expect(result._tag).toBe(status === 200 ? "Success" : "Failure");
	expect(fetchRelay.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization"))).toEqual([
		"Bearer cached",
		"Bearer fresh",
	]);
	expect(registry.get(reachAtom)).toBe("ok");
	registry.dispose();
});

test("an unchanged token does not replay a rejected proof or sign out the account", async () => {
	const token = vi.fn(async () => "token");
	const registry = setup(token);
	registry.set(bindEndpointAtom, { jws: "proof", vouch: [] });
	await Effect.runPromiseExit(AtomRegistry.getResult(registry, bindEndpointAtom));
	expect(token).toHaveBeenLastCalledWith({ skipCache: true });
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
