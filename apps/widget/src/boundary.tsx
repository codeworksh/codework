import { Button } from "@codeworksh/ui";
import { Component, type ErrorInfo, type ReactNode } from "react";

export interface BoundaryProps {
	readonly name?: string;
	readonly fallback?: ReactNode | ((error: Error, reset: () => void) => ReactNode);
	readonly children: ReactNode;
}

interface BoundaryState {
	readonly error: Error | null;
}

export class Boundary extends Component<BoundaryProps, BoundaryState> {
	override state: BoundaryState = { error: null };

	static getDerivedStateFromError(error: Error): BoundaryState {
		return { error };
	}

	override componentDidCatch(error: Error, info: ErrorInfo) {
		console.error(`[widget:${this.props.name ?? "view"}] render error:`, error, info.componentStack);
	}

	private reset = () => {
		this.setState({ error: null });
	};

	override render(): ReactNode {
		const { error } = this.state;
		if (error === null) return this.props.children;
		if (typeof this.props.fallback === "function") {
			return this.props.fallback(error, this.reset);
		}
		if (this.props.fallback !== undefined) {
			return this.props.fallback;
		}
		return (
			<div className="flex h-full min-h-24 w-full flex-col items-center justify-center gap-2 p-[var(--cw-space-4)] text-center text-[13px] text-[var(--cw-ink-muted)]">
				<div className="font-medium text-[var(--cw-ink)]">
					{this.props.name ? `${this.props.name} encountered an error` : "Something went wrong"}
				</div>
				<p className="max-w-md text-[12px] text-[var(--cw-ink-muted)]">{error.message}</p>
				<Button size="sm" variant="outline" onClick={this.reset}>
					Reload View
				</Button>
			</div>
		);
	}
}
