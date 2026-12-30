import { Effect } from "effect";
import { Hex } from "effect/encoding";
import { crypto } from "../host.ts";
import { quote } from "../sandbox/shell/shell.ts";
import { posix } from "../util/posix.ts";

/**
 * Output files: where a tool keeps output it did not show in full, so the model
 * can still read it. They live inside the sandbox, under the mount's spill path,
 * because that is where the model's tools can reach them; the command writes its
 * own output there, so the full output never has to cross to the harness.
 *
 * A file is created mode 0600 (output can carry secrets) and exclusively, so it
 * is never a link someone else placed at the path. It is kept exactly when the
 * raw output exceeds the limits, and otherwise removed before the command returns.
 */

export interface Limits {
	readonly maxLines: number;
	readonly maxBytes: number;
}

/** A new, unused output file path under `spillPath`. */
export const path = (spillPath: string, prefix: string) =>
	crypto.randomBytes(8).pipe(
		Effect.map((bytes) => posix.join(spillPath, `${prefix}-${Hex.encode(bytes)}.log`)),
		Effect.orDie,
	);

/** First line printed when the output file cannot be created; the command then runs unsaved. */
export const unsaved = (file: string) => `codework: output not saved, cannot create ${file}`;

const HEADER = "codework-output";
const EXITED = "codework-exited";

/** Twice the byte limit leaves room to find where the shown lines start. */
export const windowBytes = (limits: Limits) => limits.maxBytes * 2;

/**
 * The wrapper. The command's combined output goes through `pipeline` into the
 * file; the file's size then decides whether it is kept, and `report` lines run
 * before an unkept file is removed.
 */
const script = (
	command: string,
	file: string,
	limits: Limits,
	pipeline: (source: string) => string,
	report: ReadonlyArray<string>,
	onExit?: string,
	unsavedToStderr = false,
) =>
	[
		`f=${quote(file)}`,
		// The command stays a quoted string, so syntax `sh` lacks cannot break the
		// wrapper: it runs under bash where the sandbox has one, else under `sh`.
		`c=${quote(command)}`,
		"if command -v bash >/dev/null 2>&1; then s=bash; else s=sh; fi",
		// A function whose body is a subshell: `exit` in the command ends only it,
		// and the command is written once for both branches below. No `exec`:
		// just-bash carries on past it.
		"run() (",
		'\tif [ "$s" = bash ]; then bash -c "$c"; else eval "$c"; fi',
		")",
		// Each file is created exclusively so a pre-existing file at the path is
		// never overwritten or unlinked on failure. `umask` may be missing where
		// modes mean nothing (an in-process shell over a virtual filesystem).
		`if mkdir -p ${quote(posix.dirname(file))} 2>/dev/null && (umask 077 2>/dev/null; set -C && : > "$f") 2>/dev/null; then`,
		'\tif (umask 077 2>/dev/null; set -C && : > "$f.rc") 2>/dev/null; then',
		'\t\tif (umask 077 2>/dev/null; set -C && : > "$f.pid") 2>/dev/null; then',
		// What `cleanup` kills when the command outlives its deadline: this shell
		// and, when it leads one, its process group. Its mtime also marks when `run` began.
		'\t\t\techo "$$ $(ps -o pgid= -p $$ 2>/dev/null)" > "$f.pid"',
		// A pipe ends only when every writer — background jobs included — has
		// closed it. POSIX `sh` has no `pipefail`, so the exit code travels
		// through a side file. `ok` records whether writing to `$f` succeeded.
		`\t\t\tok=1; ${pipeline(
			onExit === undefined
				? '{ run 2>&1; echo $? > "$f.rc"; }'
				: `{ run 2>&1; r=$?; printf '%s\\n' "$r" > "$f.rc"; ${onExit}; }`,
		)} || ok=0`,
		'\t\t\trc=$(cat "$f.rc" 2>/dev/null); rm -f "$f.rc"',
		// The argument form, not `< "$f"`: some in-process shells lose the
		// variable in a redirect inside a command substitution.
		`\t\t\tb=$(wc -c "$f" | awk '{ print $1 }'); n=$(wc -l "$f" | awk '{ print $1 }'); l=$n`,
		// Lines as the harness counts them: a final line without a newline counts.
		// `wc -l` on the last byte, since command substitution drops a NUL.
		`\t\t\t[ -s "$f" ] && [ "$(tail -c 1 "$f" | wc -l | awk '{ print $1 }')" = 0 ] && l=$((l + 1))`,
		`\t\t\tkeep=0; [ "$ok" = 1 ] && { [ "$b" -gt ${limits.maxBytes} ] || [ "$l" -gt ${limits.maxLines} ]; } && keep=1`,
		...report.map((line) => `\t\t\t${line}`),
		// The pid stays on record until here: the tail below is still this command's work.
		'\t\t\t[ "$keep" = 1 ] || rm -f "$f"',
		'\t\t\trm -f "$f.pid"; exit "${rc:-1}"',
		"\t\tfi",
		'\t\trm -f "$f.rc" 2>/dev/null',
		"\tfi",
		'\trm -f "$f" 2>/dev/null',
		"fi",
		`printf '%s\\n' ${quote(unsaved(file))}${unsavedToStderr ? " >&2" : ""}`,
		"run 2>&1",
	].join("\n");

/** The sandbox's own account of the output: its raw size, whether the file was kept, and the shell that ran it. */
export interface Report {
	/** Bytes and newlines in the whole output. */
	readonly bytes: number;
	readonly newlines: number;
	/** Whether the sandbox kept the output file — decided on raw bytes, which the harness only sees decoded. */
	readonly kept: boolean;
	/** `sh` when the sandbox has no bash. */
	readonly shell: "bash" | "sh";
	/** True when writing to the output file failed (e.g. ENOSPC), so the partial file was dropped. */
	readonly writeFailed: boolean;
}

/** Exit status of `run` when the shell exited before the timeout while background jobs held the pipe open. */
export interface Exited {
	readonly exitCode: number;
	readonly afterMs?: number;
}

const header = new RegExp(`^${HEADER} (\\d+) (\\d+) ([01]) (bash|sh) ([01])(?: (\\d+))?$`, "m");
const exitedPattern = new RegExp(`^${EXITED} (-?\\d+)(?: (\\d+))?[ \\t]*$`, "m");

const parse = (match: RegExpExecArray): Report => ({
	bytes: Number(match[1]),
	newlines: Number(match[2]),
	kept: match[3] === "1",
	shell: match[4] === "sh" ? "sh" : "bash",
	writeFailed: match[5] === "0",
});

const stripMatch = (text: string, match: RegExpExecArray) =>
	text.slice(0, match.index) + text.slice(match.index + match[0].length).replace(/^\n/, "");

/** Read an exit record emitted by {@link streaming} or {@link cleanup}. */
export const exited = (text: string): Exited | undefined => {
	const match = exitedPattern.exec(text);
	if (match === null) return undefined;
	return {
		exitCode: Number(match[1]),
		...(match[2] !== undefined ? { afterMs: Number(match[2]) } : {}),
	};
};

/**
 * For a backend that streams: all output still flows back as it is produced, and
 * a copy lands in the file. The report rides on stderr, the wrapper's own channel
 * since the command's is folded into stdout.
 */
export const streaming = (command: string, file: string, limits: Limits) =>
	script(
		command,
		file,
		limits,
		(source) => `${source} | tee -a "$f"`,
		[`printf '${HEADER} %s %s %s %s %s\\n' "$b" "$n" "$keep" "$s" "$ok" >&2`],
		`printf '${EXITED} %s\\n' "$r" >&2`,
		true,
	);

/** Read {@link streaming}'s stderr: the report, exit notice, unsaved marker, and anything else the wrapper said. */
export const report = (
	stderr: string,
	file?: string,
): {
	readonly report: Report | undefined;
	readonly exited: Exited | undefined;
	readonly unsaved: boolean;
	readonly rest: string;
} => {
	let rest = stderr;
	let parsedReport: Report | undefined;
	const headerMatch = header.exec(rest);
	if (headerMatch !== null) {
		parsedReport = parse(headerMatch);
		rest = stripMatch(rest, headerMatch);
	}
	let parsedExited: Exited | undefined;
	const exitedMatch = exitedPattern.exec(rest);
	if (exitedMatch !== null) {
		parsedExited = {
			exitCode: Number(exitedMatch[1]),
			...(exitedMatch[2] !== undefined ? { afterMs: Number(exitedMatch[2]) } : {}),
		};
		rest = stripMatch(rest, exitedMatch);
	}
	let wasUnsaved = false;
	if (file !== undefined) {
		const notice = unsaved(file);
		const noticeIndex = rest.indexOf(notice);
		if (noticeIndex !== -1) {
			wasUnsaved = true;
			rest = rest.slice(0, noticeIndex) + rest.slice(noticeIndex + notice.length).replace(/^\n/, "");
		}
	}
	return { report: parsedReport, exited: parsedExited, unsaved: wasUnsaved, rest };
};

/**
 * For a backend that returns output only at the end: the output goes to the
 * file, and only a header — the report plus the window's raw size — and a tail
 * window come back. The bytes before the window are skipped, and counted.
 */
export const buffered = (command: string, file: string, limits: Limits) => {
	const tail = `tail -n ${limits.maxLines} "$f" | tail -c ${windowBytes(limits)}`;
	return script(
		command,
		file,
		limits,
		// The redirect sits on the whole group, not on `cat`: an in-process shell
		// (just-bash) re-encodes text that a command reading a pipe writes to a file.
		(source) => `{ ${source} | cat; } >> "$f"`,
		[
			`w=$(${tail} | wc -c | awk '{ print $1 }')`,
			`printf '${HEADER} %s %s %s %s %s %s\\n' "$b" "$n" "$keep" "$s" "$ok" "$w"`,
			tail,
		],
	);
};

export interface Window extends Report {
	/** The end of the output: whole lines, unless the byte cap cut into the first. */
	readonly text: string;
	/** Raw bytes of `text` — the decoded text may be larger. */
	readonly textBytes: number;
}

/** Read {@link buffered}'s result; `undefined` when the output was not saved and came back whole. */
export const window = (stdout: string): Window | undefined => {
	const newline = stdout.indexOf("\n");
	const match = header.exec(newline === -1 ? stdout : stdout.slice(0, newline));
	if (match === null || match[6] === undefined) return undefined;
	return { ...parse(match), text: newline === -1 ? "" : stdout.slice(newline + 1), textBytes: Number(match[6]) };
};

/**
 * After a deadline or an interrupt the wrapper never reaches its own cleanup.
 * Read `$f.rc` BEFORE killing anything (a non-empty `$f.rc` proves the shell
 * itself exited before the deadline while background jobs held its pipes open),
 * then kill what it started — its process group when it led one, else its process
 * tree, whole while the wrapper itself still runs — and remove the side files,
 * and the output file unless `keep`.
 */
export const cleanup = (file: string, keep: boolean) =>
	[
		`f=${quote(file)}`,
		'mt() { t=$(stat -c \'%.3Y\' "$1" 2>/dev/null); case "$t" in [0-9]*) echo "$t"; return ;; esac; stat -f \'%Fm\' "$1" 2>/dev/null || stat -c \'%Y\' "$1" 2>/dev/null; }',
		'if [ -s "$f.rc" ]; then',
		'\trc=$(cat "$f.rc" 2>/dev/null)',
		'\tt0=$(mt "$f.pid"); t1=$(mt "$f.rc")',
		`\tms=$(awk -v a="$t0" -v b="$t1" 'BEGIN { if (a ~ /^[0-9]+(\\.[0-9]+)?$/ && b ~ /^[0-9]+(\\.[0-9]+)?$/) { d = int((b - a) * 1000 + 0.5); print (d < 0 ? 0 : d) } }')`,
		`\tprintf '${EXITED} %s %s\\n' "$rc" "$ms"`,
		"fi",
		'set -- $(cat "$f.pid" 2>/dev/null)',
		// Collected before anything is killed: a child whose parent died is no longer in the tree.
		`tree() { echo "$1"; for c in $(ps -A -o pid= -o ppid= 2>/dev/null | awk -v p="$1" '$2 == p { print $1 }'); do tree "$c"; done; }`,
		'if [ -n "${1:-}" ]; then',
		'\tpids=$(tree "$1")',
		// The one spelling of a group kill that `dash` accepts too. Without `ps` the
		// group is unknown: try it anyway, as no group but the wrapper's can carry its pid.
		'\t[ "${2:-$1}" = "$1" ] && kill -s KILL -- "-$1" 2>/dev/null',
		"\tkill -9 $pids 2>/dev/null",
		"fi",
		// Only unlink `$f` when side files exist (meaning this wrapper created them),
		// so a pre-existing file that failed `set -C` is left untouched.
		`if [ -e "$f.pid" ] || [ -e "$f.rc" ]; then rm -f -- ${keep ? '"$f.rc" "$f.pid"' : '"$f" "$f.rc" "$f.pid"'}; fi`,
	].join("\n");

/** Remove an output file that {@link cleanup} kept. */
export const remove = (file: string) => `rm -f -- ${quote(file)}`;
