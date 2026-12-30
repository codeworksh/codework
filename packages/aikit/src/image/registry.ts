import type * as Model from "../model/model.ts";
import type { Transport } from "./types.ts";

const imageTransports = new Map<Model.APIMethodEnum, Transport>();

export function registerImageTransport(method: Model.APIMethodEnum, transport: Transport): void {
	imageTransports.set(method, transport);
}

export function getImageTransport(method: Model.APIMethodEnum): Transport | undefined {
	return imageTransports.get(method);
}
