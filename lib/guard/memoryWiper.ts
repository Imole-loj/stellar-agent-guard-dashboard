export type WiperCallback = () => void;

/** What one wipe did, so callers can assert the sensitive state was cleared. */
export interface WipeReport {
  /** Number of registered callbacks that were invoked. */
  callbacks: number;
  /** Callbacks that threw (the rest still ran). */
  failedCallbacks: number;
  /** Registered byte buffers that were overwritten and verified as all-zero. */
  buffersCleared: number;
  /** True when every registered buffer verified as cleared after the wipe. */
  buffersVerified: boolean;
  /** Whether browser sessionStorage was present and successfully cleared. */
  sessionStorageCleared: boolean;
}

/**
 * A small registry of cleanup work that must run when the session ends.
 *
 * Sensitive state comes in two shapes: callbacks that drop references and
 * closure-held secrets, and typed arrays that still hold bytes in memory. The
 * wiper runs both, overwrites buffers with zeroes and verifies the result
 * without ever logging or echoing buffer contents.
 */
class MemoryWiper {
  private callbacks = new Set<WiperCallback>();
  private buffers = new Set<Uint8Array>();

  /**
   * Register a cleanup function to be called on wipe.
   * Returns a function to unregister the callback.
   */
  add(cb: WiperCallback): () => void {
    this.callbacks.add(cb);
    return () => this.callbacks.delete(cb);
  }

  /**
   * Register a mutable byte buffer that holds secret material.
   *
   * On wipe every byte of the buffer is overwritten with zero and then read
   * back to confirm it. Returns a function to unregister the buffer.
   */
  registerBuffer(buffer: Uint8Array): () => void {
    if (!(buffer instanceof Uint8Array)) {
      throw new TypeError("memoryWiper.registerBuffer expects a Uint8Array.");
    }
    this.buffers.add(buffer);
    return () => this.buffers.delete(buffer);
  }

  /**
   * Zero out sensitive state and run all registered cleanup callbacks.
   *
   * No secret material is logged or returned; the report carries counts only.
   * Callback failures are contained so a single broken cleanup cannot stop the
   * rest of the wipe, and the failure count is reported instead of swallowed.
   */
  wipe(): WipeReport {
    let sessionStorageCleared = false;
    if (typeof window !== "undefined" && window.sessionStorage) {
      try {
        window.sessionStorage.clear();
        sessionStorageCleared = true;
      } catch {
        // Storage can be blocked (private mode, sandboxed frame); the wipe
        // still runs the callbacks and buffers below.
      }
    }

    let callbacks = 0;
    let failedCallbacks = 0;
    for (const cb of [...this.callbacks]) {
      callbacks += 1;
      try {
        cb();
      } catch {
        // Ignore errors during wipe to ensure all callbacks run.
        failedCallbacks += 1;
      }
    }

    let buffersCleared = 0;
    let buffersVerified = true;
    for (const buffer of [...this.buffers]) {
      try {
        buffer.fill(0);
        if (buffer.every((byte) => byte === 0)) {
          buffersCleared += 1;
        } else {
          buffersVerified = false;
        }
      } catch {
        buffersVerified = false;
      }
    }

    return {
      callbacks,
      failedCallbacks,
      buffersCleared,
      buffersVerified,
      sessionStorageCleared,
    };
  }

  /**
   * Bind the wiper to browser lifecycle events.
   * Runs the wipe when the page is hidden or before it unloads.
   */
  registerBrowserEvents(): () => void {
    if (typeof window === "undefined") return () => {};

    const handler = () => this.wipe();
    window.addEventListener("pagehide", handler);
    window.addEventListener("beforeunload", handler);

    return () => {
      window.removeEventListener("pagehide", handler);
      window.removeEventListener("beforeunload", handler);
    };
  }
}

export const memoryWiper = new MemoryWiper();
