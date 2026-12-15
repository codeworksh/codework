import { useSyncExternalStore } from "react";

import { minuteClock } from "../lib/clock";

const subscribeMinute = (cb: () => void) => minuteClock.subscribe(() => cb());

/** Epoch ms floored to the minute, backed by the single shared wall-clock timer. */
export const useNowMinute = () =>
	useSyncExternalStore(subscribeMinute, minuteClock.getSnapshot, minuteClock.getSnapshot);
