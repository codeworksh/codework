import type { ConnectorCategory, ConnectorKind, ConnectorSpec } from "@codeworksh/contract";
import { ArrowLeftIcon, CaretRightIcon, MagnifyingGlassIcon, PlusIcon, XIcon } from "@phosphor-icons/react";
import { useMemo, useRef, useState } from "react";

import { Monogram } from "@/components/monogram";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { quietField } from "../blocks";
import { EmptyState } from "../controls";
import { CollapsiblePanel, InlineConnectPanel } from "./inline";

export type DirectoryDrill =
	| { readonly kind: "featured" }
	| { readonly kind: "all" }
	| { readonly kind: "categories" }
	| { readonly kind: "category"; readonly categoryId: string };

const PAGE_SIZE = 24;

function chunkPairs<T>(items: ReadonlyArray<T>): ReadonlyArray<readonly [T, T | undefined]> {
	const pairs: Array<readonly [T, T | undefined]> = [];
	for (let i = 0; i < items.length; i += 2) {
		pairs.push([items[i]!, items[i + 1]]);
	}
	return pairs;
}

const authSummary = (spec: ConnectorSpec): string =>
	[
		...(spec.auth.oauth !== undefined ? ["OAuth"] : []),
		...(spec.auth.apikey !== undefined ? ["API Key"] : []),
		...(spec.auth.env !== undefined ? ["Env"] : []),
	].join(" · ");

function DirectoryMark({ spec }: { readonly spec: ConnectorSpec }) {
	return (
		<div
			aria-hidden
			className="pointer-events-none flex size-8 shrink-0 items-center justify-center rounded-lg bg-selection-subtle"
		>
			<Monogram id={spec.id} name={spec.name} large />
		</div>
	);
}

function ShelfHeader({
	title,
	count,
	actionLabel = "Show All",
	onAction,
}: {
	readonly title: string;
	readonly count?: number | undefined;
	readonly actionLabel?: string;
	readonly onAction?: () => void;
}) {
	return (
		<div className="flex items-center justify-between gap-3">
			<h2 className="flex items-center text-section font-medium">
				<span>{title}</span>
				{count !== undefined && count > 0 && (
					<span className="whitespace-pre text-ink-muted tabular-nums"> · {count}</span>
				)}
			</h2>
			{onAction !== undefined && (
				<button
					type="button"
					onClick={onAction}
					className="group -mr-2 inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-ink-muted transition-[background-color,color,transform] duration-150 ease-(--ease-out) outline-none hover:bg-selection-subtle hover:text-ink focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96]"
				>
					<span>{actionLabel}</span>
					<CaretRightIcon
						size={12}
						className="transition-transform duration-150 ease-(--ease-out) group-hover:translate-x-0.5 motion-reduce:transition-none"
						aria-hidden
					/>
				</button>
			)}
		</div>
	);
}

interface DirectoryProps {
	readonly kind: ConnectorKind;
	readonly pageTitle: string;
	readonly noun: string;
	readonly connectors: ReadonlyArray<ConnectorSpec>;
	readonly categories: ReadonlyArray<ConnectorCategory>;
	readonly slugsByConnector: ReadonlyMap<string, ReadonlySet<string>>;
	readonly machineId: string | undefined;
	readonly machineName: string | undefined;
	readonly isPersonal: boolean;
	readonly drill: DirectoryDrill | null;
	readonly onDrillChange: (next: DirectoryDrill | null) => void;
	readonly onConnected: (spec: ConnectorSpec) => void;
}

/**
 * Paired 2-column flat grid shelf (max 3–4 rows on overview). Opening an inline Connect panel
 * glides open cleanly beneath the pair without shifting its sibling column or opening duplicates.
 */
function TwoColShelfGrid({
	shelf,
	items,
	slugsByConnector,
	machineId,
	machineName,
	isPersonal,
	expandedKey,
	onToggle,
	onConnected,
}: {
	readonly shelf: string;
	readonly items: ReadonlyArray<ConnectorSpec>;
	readonly slugsByConnector: ReadonlyMap<string, ReadonlySet<string>>;
	readonly machineId: string | undefined;
	readonly machineName: string | undefined;
	readonly isPersonal: boolean;
	readonly expandedKey: string | null;
	readonly onToggle: (key: string | null) => void;
	readonly onConnected: (spec: ConnectorSpec) => void;
}) {
	const pairs = useMemo(() => chunkPairs(items), [items]);

	return (
		<div className="flex flex-col border-t border-edge/60">
			{pairs.map(([left, right]) => {
				const leftKey = `${shelf}:${left.id}`;
				const rightKey = right ? `${shelf}:${right.id}` : null;
				const activeSpec = expandedKey === leftKey ? left : right && expandedKey === rightKey ? right : null;

				const renderCell = (spec: ConnectorSpec, key: string) => {
					const isOpen = expandedKey === key;
					return (
						<div
							key={spec.id}
							className={`-mx-2 flex min-w-0 items-center gap-3 rounded-lg px-2 py-2.5 transition-[background-color] duration-150 ease-(--ease-out) ${
								isOpen ? "bg-selection-subtle" : "hover:bg-selection-subtle/70"
							}`}
						>
							<DirectoryMark spec={spec} />
							<div className="flex min-w-0 flex-1 flex-col gap-0.5">
								<span className="truncate text-ui font-medium text-ink">{spec.name}</span>
								<span className="truncate text-xs font-book text-ink-muted">{spec.description}</span>
							</div>
							<Button
								type="button"
								variant={isOpen ? "ghost" : "outline"}
								size="xs"
								className="h-7 w-[4.75rem] shrink-0 justify-center rounded-lg text-xs"
								onClick={() => onToggle(isOpen ? null : key)}
							>
								{isOpen ? "Close" : "Connect"}
							</Button>
						</div>
					);
				};

				return (
					<div key={left.id} className="border-b border-edge/50 py-1">
						<div className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
							{renderCell(left, leftKey)}
							{right !== undefined && rightKey !== null && renderCell(right, rightKey)}
						</div>

						<CollapsiblePanel open={activeSpec !== null}>
							{activeSpec !== null && (
								<div className="pt-2 pb-2.5">
									<div className="overflow-hidden rounded-[10px] bg-frame-top p-4 shadow-(--cw-card-shadow)">
										<div className="mb-3 flex items-center justify-between gap-2 border-b border-edge/50 pb-2.5">
											<div className="flex min-w-0 items-center gap-2">
												<span className="truncate text-xs font-medium text-ink">
													Connect {activeSpec.name}
												</span>
												<code className="truncate font-mono text-2xs text-ink-muted">{activeSpec.id}</code>
											</div>
											<span className="shrink-0 text-2xs text-ink-muted">{authSummary(activeSpec)}</span>
										</div>
										<InlineConnectPanel
											key={`${machineId ?? "default"}-${activeSpec.id}-new`}
											open
											inset={false}
											connector={activeSpec}
											existingSlugs={slugsByConnector.get(activeSpec.id)}
											machineId={machineId}
											machineName={machineName}
											isPersonal={isPersonal}
											onConnected={() => onConnected(activeSpec)}
											onClose={() => onToggle(null)}
										/>
									</div>
								</div>
							)}
						</CollapsiblePanel>
					</div>
				);
			})}
		</div>
	);
}

/**
 * Category Drill-In overview shelves + sub-pages for catalogs that scale to N categories and hundreds of connectors.
 */
export function ConnectorsDirectory({
	pageTitle,
	noun,
	connectors,
	categories,
	slugsByConnector,
	machineId,
	machineName,
	isPersonal,
	drill,
	onDrillChange,
	onConnected,
}: DirectoryProps) {
	const rootRef = useRef<HTMLDivElement>(null);
	const [globalQuery, setGlobalQuery] = useState("");
	const [subQuery, setSubQuery] = useState("");
	const [expandedKey, setExpandedKey] = useState<string | null>(null);
	const [limit, setLimit] = useState(PAGE_SIZE);

	const categoryCounts = useMemo(() => {
		const counts = new Map<string, number>();
		for (const spec of connectors) {
			for (const cat of spec.categories) {
				counts.set(cat, (counts.get(cat) ?? 0) + 1);
			}
		}
		return counts;
	}, [connectors]);

	const visibleCategories = useMemo(
		() => categories.filter((cat) => (categoryCounts.get(cat.id) ?? 0) > 0),
		[categories, categoryCounts],
	);

	const featured = useMemo(() => {
		const marked = connectors.filter((spec) => spec.featured);
		return marked.length > 0 ? marked : connectors;
	}, [connectors]);

	const globalResults = useMemo(() => {
		const needle = globalQuery.trim().toLowerCase();
		if (needle.length === 0) return [];
		return connectors.filter((spec) =>
			[spec.name, spec.id, spec.alias ?? "", spec.description, ...spec.categories]
				.join(" ")
				.toLowerCase()
				.includes(needle),
		);
	}, [connectors, globalQuery]);

	const scrollTop = () => {
		rootRef.current?.closest("main")?.scrollTo({ top: 0 });
	};

	const openDrill = (next: DirectoryDrill) => {
		setSubQuery("");
		setExpandedKey(null);
		setLimit(PAGE_SIZE);
		onDrillChange(next);
		scrollTop();
	};

	const closeDrill = () => {
		setExpandedKey(null);
		onDrillChange(null);
		scrollTop();
	};

	const renderFullRows = (shelf: string, items: ReadonlyArray<ConnectorSpec>) => (
		<div className="flex flex-col border-t border-edge/60">
			{items.map((spec) => {
				const key = `${shelf}:${spec.id}`;
				const isOpen = expandedKey === key;
				return (
					<div key={spec.id} className="border-b border-edge/50 py-1">
						<div
							className={`-mx-2 flex min-h-14 items-center gap-3.5 rounded-lg px-2 py-2 transition-[background-color] duration-150 ease-(--ease-out) ${
								isOpen ? "bg-selection-subtle" : "hover:bg-selection-subtle/70"
							}`}
						>
							<DirectoryMark spec={spec} />
							<div className="flex min-w-0 flex-1 flex-col gap-0.5">
								<span className="flex min-w-0 flex-wrap items-center gap-2 font-medium">
									<span className="truncate">{spec.name}</span>
									<code className="max-w-full truncate font-mono text-2xs font-normal text-ink-muted">
										{spec.id}
									</code>
								</span>
								<span className="flex flex-col gap-0.5 text-xs font-book text-ink-muted">
									<span className="line-clamp-1 text-pretty">{spec.description}</span>
									<span className="text-2xs text-ink-muted/80">{authSummary(spec)}</span>
								</span>
							</div>
							<Button
								type="button"
								variant={isOpen ? "ghost" : "outline"}
								size="sm"
								className="w-[5.75rem] shrink-0 justify-center pr-2.5 pl-2"
								onClick={() => setExpandedKey(isOpen ? null : key)}
							>
								{isOpen ? (
									<>
										<XIcon size={13} aria-hidden />
										<span>Close</span>
									</>
								) : (
									<>
										<PlusIcon size={13} aria-hidden />
										<span>Connect</span>
									</>
								)}
							</Button>
						</div>
						<CollapsiblePanel open={isOpen}>
							<div className="pt-2 pb-2.5">
								<div className="overflow-hidden rounded-[10px] bg-frame-top p-4 shadow-(--cw-card-shadow)">
									<InlineConnectPanel
										key={`${machineId ?? "default"}-${spec.id}-new`}
										open={isOpen}
										inset={false}
										connector={spec}
										existingSlugs={slugsByConnector.get(spec.id)}
										machineId={machineId}
										machineName={machineName}
										isPersonal={isPersonal}
										onConnected={() => onConnected(spec)}
										onClose={() => setExpandedKey(null)}
									/>
								</div>
							</div>
						</CollapsiblePanel>
					</div>
				);
			})}
		</div>
	);

	const renderCategoryGrid = (cats: ReadonlyArray<ConnectorCategory>) => {
		const pairs = chunkPairs(cats);
		return (
			<div className="flex flex-col border-t border-edge/60">
				{pairs.map(([left, right]) => (
					<div
						key={left.id}
						className="grid grid-cols-1 gap-x-6 gap-y-1 border-b border-edge/50 py-1 sm:grid-cols-2"
					>
						{[left, ...(right ? [right] : [])].map((cat) => (
							<button
								key={cat.id}
								type="button"
								onClick={() => openDrill({ kind: "category", categoryId: cat.id })}
								className="group -mx-2 flex items-center justify-between gap-3 rounded-lg px-2 py-2.5 text-left transition-[background-color,transform] duration-150 ease-(--ease-out) outline-none hover:bg-selection-subtle focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.98]"
							>
								<span className="truncate font-medium text-ink">{cat.name}</span>
								<div className="flex shrink-0 items-center gap-1.5 text-xs text-ink-muted">
									<span className="tabular-nums">{categoryCounts.get(cat.id) ?? 0}</span>
									<CaretRightIcon
										size={12}
										className="transition-transform duration-150 ease-(--ease-out) group-hover:translate-x-0.5 motion-reduce:transition-none"
										aria-hidden
									/>
								</div>
							</button>
						))}
					</div>
				))}
			</div>
		);
	};

	// Drill-in sub-page mode (replaces the overview cleanly within the 44rem settings column)
	if (drill !== null) {
		if (drill.kind === "categories") {
			const needle = subQuery.trim().toLowerCase();
			const cats = visibleCategories.filter(
				(c) => needle === "" || c.name.toLowerCase().includes(needle) || c.id.toLowerCase().includes(needle),
			);
			return (
				<div
					ref={rootRef}
					className="@container mx-auto flex w-full max-w-settings flex-col gap-8 px-5 pt-10 pb-16 text-ui sm:px-8"
				>
					<header className="flex flex-col gap-3">
						<button
							type="button"
							onClick={closeDrill}
							className="-ml-1.5 flex w-fit items-center gap-1.5 rounded-lg px-1.5 py-1 text-xs font-medium text-ink-muted transition-[background-color,color,transform] duration-150 ease-(--ease-out) outline-none hover:bg-selection-subtle hover:text-ink focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96]"
						>
							<ArrowLeftIcon size={13} aria-hidden />
							<span>{pageTitle}</span>
						</button>
						<div className="flex flex-col gap-1">
							<h1 className="flex items-baseline gap-2.5 text-2xl/8 font-medium text-balance">
								<span>All Categories</span>
								<span className="text-base font-normal text-ink-muted tabular-nums">{cats.length}</span>
							</h1>
							<p className="font-book text-pretty text-ink-muted">Choose a category to browse its {noun}.</p>
						</div>
					</header>

					<div className="relative">
						<MagnifyingGlassIcon
							size={14}
							className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-muted"
							aria-hidden
						/>
						<Input
							type="search"
							value={subQuery}
							onChange={(e) => setSubQuery(e.target.value)}
							placeholder="Filter categories…"
							className={`h-8 bg-frame-top pl-8 ${quietField}`}
						/>
					</div>

					{cats.length === 0 ? (
						<EmptyState title="No Matching Categories" description={`No categories match “${subQuery}”.`} />
					) : (
						renderCategoryGrid(cats)
					)}
				</div>
			);
		}

		const categoryObj =
			drill.kind === "category" ? visibleCategories.find((c) => c.id === drill.categoryId) : undefined;
		const title =
			drill.kind === "featured"
				? "Featured"
				: drill.kind === "all"
					? `All ${pageTitle}`
					: (categoryObj?.name ?? "Category");

		const baseList =
			drill.kind === "featured"
				? featured
				: drill.kind === "all"
					? connectors
					: connectors.filter((c) => c.categories.includes(drill.categoryId));

		const needle = subQuery.trim().toLowerCase();
		const filtered = baseList.filter(
			(spec) =>
				needle === "" ||
				[spec.name, spec.id, spec.alias ?? "", spec.description].join(" ").toLowerCase().includes(needle),
		);
		const visible = filtered.slice(0, limit);
		const remaining = Math.max(0, filtered.length - visible.length);

		return (
			<div
				ref={rootRef}
				className="@container mx-auto flex w-full max-w-settings flex-col gap-8 px-5 pt-10 pb-16 text-ui sm:px-8"
			>
				<header className="flex flex-col gap-3">
					<button
						type="button"
						onClick={closeDrill}
						className="-ml-1.5 flex w-fit items-center gap-1.5 rounded-lg px-1.5 py-1 text-xs font-medium text-ink-muted transition-[background-color,color,transform] duration-150 ease-(--ease-out) outline-none hover:bg-selection-subtle hover:text-ink focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.96]"
					>
						<ArrowLeftIcon size={13} aria-hidden />
						<span>{pageTitle}</span>
					</button>
					<h1 className="flex items-baseline gap-2.5 text-2xl/8 font-medium text-balance">
						<span>{title}</span>
						<span className="text-base font-normal text-ink-muted tabular-nums">{filtered.length}</span>
					</h1>
				</header>

				<div className="flex flex-col gap-4">
					<div className="relative">
						<MagnifyingGlassIcon
							size={14}
							className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-muted"
							aria-hidden
						/>
						<Input
							type="search"
							value={subQuery}
							onChange={(e) => {
								setSubQuery(e.target.value);
								setLimit(PAGE_SIZE);
							}}
							placeholder={`Search ${title.toLowerCase()}…`}
							className={`h-8 bg-frame-top pl-8 ${quietField}`}
						/>
					</div>

					{visible.length === 0 ? (
						<EmptyState title="No Matching Connectors" description={`No ${noun} match “${subQuery}”.`} />
					) : (
						<>
							{renderFullRows(`drill-${drill.kind}`, visible)}
							{remaining > 0 && (
								<div className="flex justify-center pt-1">
									<Button
										type="button"
										variant="outline"
										size="sm"
										onClick={() => setLimit((n) => n + PAGE_SIZE)}
									>
										Show More (<span className="tabular-nums">{remaining}</span> Remaining)
									</Button>
								</div>
							)}
						</>
					)}
				</div>
			</div>
		);
	}

	// Overview shelves
	const searching = globalQuery.trim().length > 0;
	const showFeaturedAll = featured.length > 6 || connectors.length > featured.length;

	return (
		<div ref={rootRef} className="flex flex-col gap-10">
			<div className="relative">
				<MagnifyingGlassIcon
					size={14}
					className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-muted"
					aria-hidden
				/>
				<Input
					type="search"
					value={globalQuery}
					onChange={(e) => {
						setGlobalQuery(e.target.value);
						setExpandedKey(null);
					}}
					placeholder={connectors.length > 6 ? `Search all ${connectors.length} ${noun}…` : `Search ${noun}…`}
					className={`h-9 bg-frame-top pl-8 ${quietField}`}
				/>
			</div>

			{searching ? (
				globalResults.length === 0 ? (
					<EmptyState title="No Matching Connectors" description={`No ${noun} match “${globalQuery}”.`} />
				) : (
					<div className="flex flex-col gap-3">
						<span className="text-xs text-ink-muted">
							<span className="font-medium text-ink tabular-nums">{globalResults.length}</span>{" "}
							{globalResults.length === 1 ? "match" : "matches"}
						</span>
						{renderFullRows("search", globalResults.slice(0, 30))}
					</div>
				)
			) : (
				<>
					{featured.length > 0 && (
						<section className="flex flex-col gap-3">
							<ShelfHeader
								title="Featured"
								{...(showFeaturedAll
									? {
											actionLabel: "Show All",
											onAction: () =>
												openDrill({ kind: connectors.length > featured.length ? "all" : "featured" }),
										}
									: {})}
							/>
							<TwoColShelfGrid
								shelf="featured"
								items={featured.slice(0, 6)}
								slugsByConnector={slugsByConnector}
								machineId={machineId}
								machineName={machineName}
								isPersonal={isPersonal}
								expandedKey={expandedKey}
								onToggle={setExpandedKey}
								onConnected={onConnected}
							/>
						</section>
					)}

					{visibleCategories.length > 0 && (
						<section className="flex flex-col gap-3">
							<ShelfHeader
								title="Categories"
								count={visibleCategories.length}
								{...(visibleCategories.length > 8
									? { actionLabel: "Show All", onAction: () => openDrill({ kind: "categories" }) }
									: {})}
							/>
							{renderCategoryGrid(visibleCategories.slice(0, 8))}
						</section>
					)}
				</>
			)}
		</div>
	);
}
