import { Effect } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { bindEndpointAtom, meAtom, reachAtom, setSession } from "../src/kernel/relay";

const denied = () => Response.json({ _tag: "Relay.Unauthorized", message: "Rejected" }, { status: 401 });
const mePayload = {
	account: { id: "01950000-0000-7000-8000-000000000000", email: "ada@example.com", name: "Ada" },
	workspaces: [{ id: "01950000-0000-7000-8000-000000000001", slug: "local", name: "Personal", role: "owner" }],
};
const fetchRelay = vi.fn<typeof fetch>(async () => denied());
const setup = (token: (options?: { readonly skipCache?: boolean }) => Promise<string | null>) => {
	vi.stubGlobal("fetch", fetchRelay);
	vi.stubGlobal("localStorage", undefined);
	setSession(token, "one");
	return AtomRegistry.make();
};
afterEach(() => {
	vi.useRealTimers();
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
	vi.useFakeTimers();
	const token = vi.fn(async (options?: { readonly skipCache?: boolean }) => (options?.skipCache ? fresh : "cached"));
	const registry = setup(token);
	const exit = Effect.runPromiseExit(AtomRegistry.getResult(registry, meAtom));
	await vi.advanceTimersByTimeAsync(1_000);
	await exit;
	expect(token).toHaveBeenLastCalledWith({ skipCache: true });
	expect(fetchRelay.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization"))).toEqual(
		fresh ? ["Bearer cached", "Bearer fresh", "Bearer fresh"] : ["Bearer cached"],
	);
	expect(registry.get(reachAtom)).toBe(fresh ? "signedOut" : "unavailable");
	setSession(token, "one");
	expect(registry.get(reachAtom)).toBe(fresh ? "signedOut" : "unavailable");
	setSession(token, "two");
	expect(registry.get(reachAtom)).toBe("ok");
	registry.dispose();
});

test("a transient 401 recovers after the retry delay without reporting signedOut", async () => {
	vi.useFakeTimers();
	let refreshed = 0;
	const token = vi.fn(async (options?: { readonly skipCache?: boolean }) =>
		options?.skipCache ? `fresh-${++refreshed}` : "cached",
	);
	const registry = setup(token);
	fetchRelay
		.mockResolvedValueOnce(denied())
		.mockResolvedValueOnce(denied())
		.mockResolvedValueOnce(Response.json(mePayload));
	const exit = Effect.runPromiseExit(AtomRegistry.getResult(registry, meAtom));
	await vi.advanceTimersByTimeAsync(500);
	expect(fetchRelay).toHaveBeenCalledTimes(2);
	expect(registry.get(reachAtom)).toBe("ok");
	await vi.advanceTimersByTimeAsync(300);
	const result = await exit;
	expect(result._tag).toBe("Success");
	expect(fetchRelay.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization"))).toEqual([
		"Bearer cached",
		"Bearer fresh-1",
		"Bearer fresh-2",
	]);
	expect(registry.get(reachAtom)).toBe("ok");
	registry.dispose();
});

test("signing out during the 401 retry delay aborts without sending or reporting signedOut", async () => {
	vi.useFakeTimers();
	const token = vi.fn(async (options?: { readonly skipCache?: boolean }) => (options?.skipCache ? "fresh" : "cached"));
	const registry = setup(token);
	const exit = Effect.runPromiseExit(AtomRegistry.getResult(registry, meAtom));
	await vi.advanceTimersByTimeAsync(500);
	expect(fetchRelay).toHaveBeenCalledTimes(2);
	setSession(async () => null, null);
	await vi.advanceTimersByTimeAsync(300);
	const result = await exit;
	expect(result._tag).toBe("Failure");
	expect(fetchRelay).toHaveBeenCalledTimes(2);
	expect(token).toHaveBeenCalledTimes(2);
	expect(registry.get(reachAtom)).toBe("ok");
	registry.dispose();
});
