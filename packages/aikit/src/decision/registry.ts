import type * as Model from "../model/model.ts";
import type { Transport } from "./types.ts";

const decisionTransports = new Map<Model.APIMethodEnum, Transport>();

export function registerDecisionTransport(method: Model.APIMethodEnum, transport: Transport): void {
	decisionTransports.set(method, transport);
}

export function getDecisionTransport(method: Model.APIMethodEnum): Transport | undefined {
	return decisionTransports.get(method);
}
