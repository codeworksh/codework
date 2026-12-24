# Performance

CodeWork is built to stay responsive on large sessions, multi-machine setups, and high-refresh displays. These are the constraints that span the host, the app server, and the desktop UI.

## Wire and Sync Budgets

- **Notices, not rows.** The app server's event bus ([event.ts](../../apps/server/src/event.ts)) emits compact invalidation notices carrying ids, never full mirrored records. Views re-read from local `app.db` when a topic they watch fires.
- **On-demand thread detail.** [sync.ts](../../apps/server/src/sync.ts) mirrors the index (projects, spaces, sessions, threads) continuously, but syncs thread entries only while a window has that thread open. Live streaming deltas stay in memory and are never persisted to `app.db`.
- **Bounded reads and paging.** Transcript entries and file/diff reads load in pages bounded by byte/line budgets; large read replies stay ephemeral rather than accumulating in state.
- **Batched mirror commits.** Each sync batch commits its rows and bus notice in a single SQLite transaction (`Event.transact`), avoiding per-row fsync storms during initial sync or catch-up.

## Rendering and GPU

- **No continuously repainting animations.** Infinite CSS animations on properties that trigger paint or layout (such as `background-position` or box shadows) peg the GPU on 120 Hz displays. Use stepped keyframes or compositor-only transforms, respect `prefers-reduced-motion`, and pause off-screen or background-tab indicators ([observers.ts](../../apps/web/src/lib/observers.ts)).
- **Stable object identity.** [keep.ts](../../apps/web/src/kernel/keep.ts) reuses unchanged items across reads so memoized rows and virtualized lists skip unnecessary re-renders.
- **Keep off-screen DOM cheap.** Long lists (sidebar sessions, threads, transcript history) use virtualization or `content-visibility` so off-screen rows skip layout and paint.
- **React Compiler cleanliness.** `apps/web` runs React Compiler lint rules in [vite.config.ts](../../vite.config.ts); avoid patterns that force compiler bailouts on hot lists or transcript views.

## CLI and Startup

- **Lazy command loading.** CLI handlers in `packages/codework` load via dynamic imports ([runtime.ts](../../packages/codework/src/framework/runtime.ts)) so `codework --help` and lightweight subcommands never load the harness or SQLite.
- **No idle waking of sandboxes.** Space daemon state (git status, skills) is mirrored from the host event stream into `app.db`, so inspecting a stopped sandbox never wakes it.
