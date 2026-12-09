// Local static update server for exercising electron-updater end-to-end against real packaged
// builds: `node scripts/update-server.mjs [root dir]` (defaults to `apps/desktop/dist` on port 3000).
// Point a packaged (or dev) app at it with `CODEWORK_UPDATE_URL=http://127.0.0.1:3000`.
import { createReadStream, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

const port = Number(process.env.CODEWORK_UPDATE_SERVER_PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
	console.error(`Invalid CODEWORK_UPDATE_SERVER_PORT: ${process.env.CODEWORK_UPDATE_SERVER_PORT}`);
	process.exit(1);
}

const rootArg = process.argv[2] ?? process.env.CODEWORK_UPDATE_SERVER_ROOT ?? "apps/desktop/dist";
const rootRealPath = realpathSync(path.resolve(rootArg));

const MIME_TYPES = {
	".yml": "text/yaml; charset=utf-8",
	".yaml": "text/yaml; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".zip": "application/zip",
	".dmg": "application/octet-stream",
	".blockmap": "application/octet-stream",
	".exe": "application/octet-stream",
	".AppImage": "application/octet-stream",
	".deb": "application/vnd.debian.binary-package",
};

function isOutsideRoot(candidate) {
	const rel = path.relative(rootRealPath, candidate);
	return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function resolveServableFile(requestUrl) {
	const rawPath = (requestUrl ?? "/").split("?", 1)[0] ?? "/";
	let decoded;
	try {
		decoded = decodeURIComponent(rawPath);
	} catch {
		return null;
	}
	if (!decoded || decoded.includes("\0")) return null;
	const candidate = path.resolve(rootRealPath, `.${decoded.startsWith("/") ? decoded : `/${decoded}`}`);
	if (isOutsideRoot(candidate)) return null;
	let real;
	try {
		real = realpathSync(candidate);
	} catch {
		return null;
	}
	if (isOutsideRoot(real)) return null;
	try {
		const info = statSync(real);
		return info.isFile() ? { path: real, size: info.size } : null;
	} catch {
		return null;
	}
}

const server = createServer((req, res) => {
	const method = req.method ?? "GET";
	if (method !== "GET" && method !== "HEAD") {
		res.writeHead(405, { "content-type": "text/plain" });
		res.end("Method Not Allowed");
		return;
	}

	const file = resolveServableFile(req.url);
	if (file === null) {
		console.log(`[update-server] 404 ${method} ${req.url}`);
		res.writeHead(404, { "content-type": "text/plain" });
		res.end("Not Found");
		return;
	}

	const contentType = MIME_TYPES[path.extname(file.path)] ?? "application/octet-stream";
	const rangeHeader = req.headers.range;
	if (rangeHeader) {
		const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
		if (!match) {
			res.writeHead(416, { "content-range": `bytes */${file.size}` });
			res.end();
			return;
		}
		const start = match[1] === "" ? Math.max(0, file.size - Number(match[2])) : Number(match[1]);
		const end = match[2] === "" ? file.size - 1 : Math.min(file.size - 1, Number(match[2]));
		if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= file.size) {
			res.writeHead(416, { "content-range": `bytes */${file.size}` });
			res.end();
			return;
		}
		console.log(`[update-server] 206 ${method} ${req.url} (${start}-${end}/${file.size})`);
		res.writeHead(206, {
			"content-type": contentType,
			"accept-ranges": "bytes",
			"content-range": `bytes ${start}-${end}/${file.size}`,
			"content-length": end - start + 1,
		});
		if (method === "HEAD") {
			res.end();
			return;
		}
		createReadStream(file.path, { start, end }).pipe(res);
		return;
	}

	console.log(`[update-server] 200 ${method} ${req.url} (${file.size} bytes)`);
	res.writeHead(200, {
		"content-type": contentType,
		"accept-ranges": "bytes",
		"content-length": file.size,
	});
	if (method === "HEAD") {
		res.end();
		return;
	}
	createReadStream(file.path).pipe(res);
});

server.listen(port, "127.0.0.1", () => {
	const address = server.address();
	const actualPort = typeof address === "object" && address !== null ? address.port : port;
	console.log(`[update-server] Serving ${rootRealPath} on http://127.0.0.1:${actualPort}`);
});
