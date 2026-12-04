/* @effect-diagnostics nodeBuiltinImport:off -- the suites spawn the real relay on a libSQL file. */
import { createClerkClient } from "@clerk/backend";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

export const root = fileURLToPath(new URL("..", import.meta.url));
const envPath = fileURLToPath(new URL("../../../.env.local", import.meta.url));
if (existsSync(envPath)) process.loadEnvFile(envPath);
export const secretKey = process.env.CLERK_SECRET_KEY;

/** Resolves with the first stdout line `match` accepts; rejects if the process exits first. */
export const waitForLine = (child: ChildProcess, match: (line: string) => string | undefined) =>
	new Promise<string>((resolve, reject) => {
		child.once("exit", (code) => reject(new Error(`process exited with ${code} before the expected output`)));
		createInterface({ input: child.stdout! }).on("line", (line) => {
			const found = match(line);
			if (found !== undefined) resolve(found);
		});
	});

/**
 * A relay on a fresh libSQL file database, at a free port; `env` adds to its environment. `down` stops it
 * and `up` serves the same database at the same address again. `query` runs SQL on that file directly
 * and returns the first column of the first row as text, like `psql -tA`.
 */
export const startRelay = async (run: string, env: Record<string, string> = {}) => {
	const dir = mkdtempSync(join(tmpdir(), `relay-e2e-${run}-`));
	const file = join(dir, "relay.db");
	const serve = async (port: string) => {
		const server = spawn(process.execPath, ["--conditions=development", "src/main.ts"], {
			cwd: root,
			env: { ...process.env, ...env, PORT: port, DATABASE_URL: pathToFileURL(file).href },
			stdio: ["ignore", "pipe", "inherit"],
		});
		return { server, base: await waitForLine(server, (line) => /http:\/\/[\d.]+:\d+/.exec(line)?.[0]) };
	};
	const first = await serve("0");
	const base = first.base;
	let server = first.server;
	return {
		base,
		down: () =>
			new Promise<void>((resolve) => {
				server.once("exit", () => resolve());
				server.kill("SIGKILL");
			}),
		up: async () => {
			server = (await serve(new URL(base).port)).server;
		},
		query: (statement: string) => {
			const db = new DatabaseSync(file, { timeout: 5_000 });
			try {
				const prepared = db.prepare(statement);
				if (prepared.columns().length === 0) {
					prepared.run();
					return "";
				}
				const row = prepared.get();
				return row === undefined ? "" : String(Object.values(row)[0] ?? "");
			} finally {
				db.close();
			}
		},
		stop: () => {
			server.kill("SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		},
	};
};

/** A Clerk test user with a session; session tokens live a minute, so each call mints a fresh one. */
export const clerkUser = async (run: string) => {
	const clerk = createClerkClient({ secretKey: secretKey ?? "" });
	const user = await clerk.users.createUser({
		emailAddress: [`relay-e2e-${run}+clerk_test@example.com`],
		firstName: "Ada",
		lastName: "Lovelace",
		password: `Relay-e2e-${randomBytes(12).toString("hex")}`,
	});
	// Production instances refuse to create sessions, and the user would outlive the failed setup.
	const session = await clerk.sessions.createSession({ userId: user.id }).catch(async (cause: unknown) => {
		await clerk.users.deleteUser(user.id);
		throw cause;
	});
	return {
		token: async () => (await clerk.sessions.getToken(session.id)).jwt,
		remove: () => clerk.users.deleteUser(user.id),
	};
};

export const newRun = () => randomBytes(4).toString("hex");
