/* @effect-diagnostics nodeBuiltinImport:off -- loads the vendored libghostty-vt WASM binary from disk. */
import { loadVt, type VtEngine } from "@codeworksh/vt";
import { Config, Effect, Option } from "effect";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

let cached: Promise<VtEngine> | undefined;

const resolveWasmPath = Effect.gen(function* () {
	const explicit = yield* Config.option(Config.String("CODEWORK_VT_WASM"));
	if (Option.isSome(explicit)) return explicit.value;
	const unpacked = yield* Config.option(Config.String("CODEWORK_PACKAGES"));
	if (Option.isSome(unpacked)) return join(unpacked.value, "ghostty-vt.wasm");
	const url = import.meta.url.endsWith(".ts")
		? new URL("../../../vt/vendor/ghostty-vt.wasm", import.meta.url)
		: new URL("./ghostty-vt.wasm", import.meta.url);
	return fileURLToPath(url);
}).pipe(Effect.orDie);

/** Lazily load and cache the host `libghostty-vt` WASM module. */
export const loadHostVt = (): Effect.Effect<VtEngine> =>
	Effect.gen(function* () {
		let target = cached;
		if (target === undefined) {
			const wasmPath = yield* resolveWasmPath;
			target = cached;
			if (target === undefined) {
				const loading = readFile(wasmPath).then((bytes) => loadVt(bytes));
				cached = loading;
				target = loading;
				void loading.catch(() => {
					if (cached === loading) cached = undefined;
				});
			}
		}
		const promise = target;
		return yield* Effect.promise(() => promise);
	});
