"use client";

import { useSyncExternalStore } from "react";
import {
  getActiveNetworkState,
  getServerNetworkState,
  subscribeNetworkConfig,
  type ActiveNetworkState,
} from "./networkSettings.ts";

/** The active RPC network selection, hydrated on the client after mount. */
export function useActiveNetwork(): ActiveNetworkState {
  return useSyncExternalStore(subscribeNetworkConfig, getActiveNetworkState, getServerNetworkState);
}
