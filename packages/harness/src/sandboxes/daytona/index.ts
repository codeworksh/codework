import { Effect, Layer, Option, Schema } from "effect";
import { SandboxDriver, SandboxInstance, SandboxProvider } from "../../sandbox.ts";
import * as EnvDaytona from "./provider.ts";

export const Options = Schema.Struct({
	apiKey: Schema.optional(Schema.String),
	jwtToken: Schema.optional(Schema.String),
	projectId: Schema.optional(Schema.String),
	region: Schema.optional(Schema.String),
});
export type Options = typeof Options.Type;
export const ClientOptions = Options;
export type ClientOptions = Options;

export const ResourcesConfig = Schema.Struct({
	cpu: Schema.optional(Schema.Finite),
	cpuMax: Schema.optional(Schema.Finite),
	memoryMib: Schema.optional(Schema.Finite),
	memoryMaxMib: Schema.optional(Schema.Finite),
	diskMib: Schema.optional(Schema.Finite),
	diskMaxMib: Schema.optional(Schema.Finite),
	memory: Schema.optional(Schema.Finite),
	disk: Schema.optional(Schema.Finite),
});
export type ResourcesConfig = typeof ResourcesConfig.Type;

export const LifecycleAction = Schema.Union([
	Schema.Literal("stop"),
	Schema.Literal("pause"),
	Schema.Literal("delete"),
]);
export type LifecycleAction = typeof LifecycleAction.Type;

export const LifecyclePolicyConfig = Schema.Struct({
	wakeOnRequest: Schema.optional(Schema.Boolean),
	timeoutSeconds: Schema.optional(Schema.Finite),
	onTimeout: Schema.optional(LifecycleAction),
	idleExpirySeconds: Schema.optional(Schema.Finite),
	onIdleTimeout: Schema.optional(LifecycleAction),
});
export type LifecyclePolicyConfig = typeof LifecyclePolicyConfig.Type;

export const CreateConfig = Schema.Struct({
	snapshot: Schema.optional(Schema.String),
	image: Schema.optional(Schema.String),
	region: Schema.optional(Schema.String),
	envVars: Schema.optional(Schema.Record(Schema.String, Schema.String)),
	resources: Schema.optional(ResourcesConfig),
	user: Schema.optional(Schema.String),
	cwd: Schema.optional(Schema.String),
	persistent: Schema.optional(Schema.Boolean),
	autoStopInterval: Schema.optional(Schema.Finite),
	lifecyclePolicy: Schema.optional(LifecyclePolicyConfig),
	execTimeout: Schema.optional(Schema.Finite),
});
export type CreateConfig = typeof CreateConfig.Type;

export const RuntimeConfig = Schema.Struct({
	defaultCwd: SandboxDriver.AbsolutePath,
	spillPath: Schema.optional(SandboxDriver.AbsolutePath),
	user: Schema.optional(Schema.String),
	execTimeout: Schema.optional(Schema.Finite),
});
export type RuntimeConfig = typeof RuntimeConfig.Type;

const name = SandboxDriver.Name.make("daytona");
type DaytonaSdk = typeof import("@daytona/sdk");
type DaytonaV2Sdk = typeof import("@daytona/sdk/v2");
type DaytonaClient = import("@daytona/sdk").Daytona;
type RemoteSandbox = import("@daytona/sdk/v2").Sandbox;
type Resources = import("@daytona/sdk/v2").Resources;

const statusFrom = (
	state: RemoteSandbox["state"],
): {
	readonly status: SandboxInstance.Status;
	readonly providerStatus: string;
} => {
	const providerStatus = state ?? "unknown";
	return {
		status:
			state === "stopped" || state === "paused"
				? "offline"
				: state === "stopping" || state === "pausing" || state === "destroying"
					? "suspending"
					: state === "destroyed"
						? "unavail"
						: state === "error" || state === "unknown"
							? "faulted"
							: "online",
		providerStatus,
	};
};

export const make = (
	client: ClientOptions = {},
): SandboxDriver.Driver<CreateConfig, RuntimeConfig> & SandboxDriver.Registration => {
	const redact = SandboxProvider.makeRedactor([client.apiKey ?? "", client.jwtToken ?? ""]);
	let cached: DaytonaClient | undefined;
	const daytona = (sdk: DaytonaSdk) => {
		if (cached === undefined) {
			cached = new sdk.Daytona({
				...(client.apiKey === undefined ? {} : { apiKey: client.apiKey }),
				...(client.jwtToken === undefined ? {} : { jwtToken: client.jwtToken }),
				...(client.projectId === undefined ? {} : { projectId: client.projectId }),
			});
		}
		return cached.v2;
	};

	const isNotFound = (cause: unknown, v2?: DaytonaV2Sdk) =>
		v2 !== undefined &&
		(cause instanceof v2.NotFoundError ||
			cause instanceof v2.GoneError ||
			(cause instanceof v2.SandboxTerminalStateError && cause.state === "destroyed"));

	const attempt = <A>(
		operation: string,
		run: (sdk: DaytonaSdk) => Promise<A>,
	): Effect.Effect<A, SandboxProvider.SandboxProviderError> =>
		Effect.suspend(() => {
			let v2: DaytonaV2Sdk | undefined;
			return Effect.tryPromise({
				try: () =>
					Promise.all([import("@daytona/sdk"), import("@daytona/sdk/v2")]).then(([loaded, loadedV2]) => {
						v2 = loadedV2;
						return run(loaded);
					}),
				catch: (cause) =>
					SandboxProvider.providerError({
						driver: name,
						operation,
						cause,
						redact,
						notFound: isNotFound(cause, v2),
					}),
			});
		});

	const get = (providerResourceId: string, operation: string) =>
		attempt(operation, (sdk) => daytona(sdk).get(providerResourceId));

	const refresh = (sandbox: RemoteSandbox, operation: string) =>
		attempt(operation, () => sandbox.refreshData()).pipe(Effect.as(sandbox));

	const observed = (sandbox: RemoteSandbox): SandboxDriver.Observed => ({
		...statusFrom(sandbox.state),
		metadata: sandbox.region === undefined ? {} : { region: sandbox.region },
	});

	const wake = (sandbox: RemoteSandbox, operation: string) => {
		if (sandbox.state === "destroyed") {
			return Effect.fail(
				SandboxProvider.providerError({
					driver: name,
					operation,
					cause: new Error(`Daytona sandbox ${sandbox.id} is destroyed`),
					redact,
					notFound: true,
				}),
			);
		}
		if (sandbox.state === "error" || sandbox.state === "destroying") {
			return Effect.fail(
				SandboxProvider.providerError({
					driver: name,
					operation,
					cause: new Error(`Daytona sandbox ${sandbox.id} is ${sandbox.state}`),
					redact,
				}),
			);
		}
		return sandbox.state === "paused"
			? attempt(operation, () => sandbox.resume()).pipe(Effect.as(sandbox))
			: sandbox.state === "stopped"
				? attempt(operation, () => sandbox.start()).pipe(Effect.as(sandbox))
				: Effect.succeed(sandbox);
	};

	const runtime = (
		defaultCwd: string,
		input: { readonly user?: string | undefined; readonly execTimeout?: number | undefined },
	) => ({
		defaultCwd: SandboxDriver.AbsolutePath.make(defaultCwd),
		spillPath: SandboxDriver.AbsolutePath.make(EnvDaytona.SPILL_PATH),
		...(input.user === undefined ? {} : { user: input.user }),
		...(input.execTimeout === undefined ? {} : { execTimeout: input.execTimeout }),
	});

	return SandboxDriver.driver({
		name,
		kind: "remote",
		capabilities: {
			inspect: true,
			reattach: true,
			wake: true,
			stop: true,
			destroy: true,
			cancels: true,
			pty: true,
		},
		createConfigCodec: CreateConfig,
		runtimeConfigCodec: RuntimeConfig,
		create: ({ instanceId, config }) =>
			Effect.gen(function* () {
				const region = config.region ?? client.region;
				const lifecyclePolicy =
					config.lifecyclePolicy === undefined
						? undefined
						: {
								...(config.lifecyclePolicy.wakeOnRequest === undefined
									? {}
									: { wakeOnRequest: config.lifecyclePolicy.wakeOnRequest }),
								...(config.lifecyclePolicy.timeoutSeconds === undefined
									? {}
									: { timeoutSeconds: config.lifecyclePolicy.timeoutSeconds }),
								...(config.lifecyclePolicy.onTimeout === undefined
									? {}
									: { onTimeout: config.lifecyclePolicy.onTimeout }),
								...(config.lifecyclePolicy.idleExpirySeconds === undefined
									? {}
									: { idleExpirySeconds: config.lifecyclePolicy.idleExpirySeconds }),
								...(config.lifecyclePolicy.onIdleTimeout === undefined
									? {}
									: { onIdleTimeout: config.lifecyclePolicy.onIdleTimeout }),
							};
				const sandbox = yield* attempt("create", (loaded) =>
					EnvDaytona.createSandbox(daytona(loaded), {
						...(region === undefined ? {} : { region }),
						...(config.snapshot === undefined ? {} : { snapshot: config.snapshot }),
						...(config.image === undefined ? {} : { image: config.image }),
						...(config.envVars === undefined ? {} : { envVars: config.envVars }),
						...(config.resources === undefined ? {} : { resources: config.resources as Resources }),
						...(config.user === undefined ? {} : { user: config.user }),
						...(config.persistent === undefined ? {} : { persistent: config.persistent }),
						...(config.autoStopInterval === undefined ? {} : { autoStopInterval: config.autoStopInterval }),
						...(lifecyclePolicy === undefined ? {} : { lifecyclePolicy }),
						labels: {
							"codework-instance": instanceId,
							"codework-managed": "true",
						},
					}),
				);
				const defaultCwd = yield* attempt("create.cwd", () =>
					EnvDaytona.mountCwd(config.cwd, () => EnvDaytona.discoverWorkDir(sandbox)),
				);
				const state = statusFrom(sandbox.state);
				return {
					providerResourceId: sandbox.id,
					providerStatus: state.providerStatus,
					runtimeConfig: runtime(defaultCwd, config),
					metadata: sandbox.region === undefined ? {} : { region: sandbox.region },
				};
			}),
		runtimeConfigFor: ({ providerResourceId, overrides }) =>
			Effect.gen(function* () {
				const sandbox = yield* get(providerResourceId, "runtimeConfigFor");
				const defaultCwd =
					overrides?.defaultCwd ??
					SandboxDriver.AbsolutePath.make(
						yield* attempt("runtimeConfigFor.cwd", () =>
							EnvDaytona.mountCwd(undefined, () => EnvDaytona.discoverWorkDir(sandbox)),
						),
					);
				return {
					defaultCwd,
					spillPath: overrides?.spillPath ?? SandboxDriver.AbsolutePath.make(EnvDaytona.SPILL_PATH),
					...(overrides?.user === undefined
						? sandbox.user === undefined
							? {}
							: { user: sandbox.user }
						: { user: overrides.user }),
					...(overrides?.execTimeout === undefined ? {} : { execTimeout: overrides.execTimeout }),
				};
			}),
		attach: (input) =>
			Layer.unwrap(
				Effect.gen(function* () {
					const sandbox = yield* get(
						Option.getOrElse(input.providerResourceId, () => input.id),
						"attach",
					);
					yield* wake(sandbox, "attach.wake");
					return EnvDaytona.transport(
						sandbox,
						input.runtimeConfig.execTimeout === undefined
							? undefined
							: { execTimeout: input.runtimeConfig.execTimeout },
					);
				}),
			),
		inspect: (input) =>
			Effect.flatMap(
				get(
					Option.getOrElse(input.providerResourceId, () => input.id),
					"inspect",
				),
				(sandbox) => Effect.map(refresh(sandbox, "inspect.refresh"), observed),
			),
		wake: (input) =>
			Effect.flatMap(
				get(
					Option.getOrElse(input.providerResourceId, () => input.id),
					"wake",
				),
				(sandbox) => Effect.map(wake(sandbox, "wake.start"), observed),
			),
		stop: (input) =>
			Effect.flatMap(
				get(
					Option.getOrElse(input.providerResourceId, () => input.id),
					"stop",
				),
				(sandbox) => attempt("stop", () => sandbox.stop()).pipe(Effect.map(() => observed(sandbox))),
			),
		destroy: (input) =>
			Effect.flatMap(
				get(
					Option.getOrElse(input.providerResourceId, () => input.id),
					"destroy",
				),
				(sandbox) => (sandbox.state === "destroyed" ? Effect.void : attempt("destroy", () => sandbox.delete())),
			),
	});
};

const sandbox = SandboxDriver.module({
	apiVersion: SandboxDriver.apiVersion,
	name,
	options: Options,
	make,
});

export const config = (value: CreateConfig) => ({ driver: "daytona" as const, config: value });

export default sandbox;
