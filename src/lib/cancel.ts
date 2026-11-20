// The current tool call's cancellation signal. The SDK aborts it when the client cancels the
// call (notifications/cancelled) or disconnects; it never sends a response after that, so all
// that's left to do is stop spending Tenrai's shared rate budget on it. tools/spec.ts's
// registerTools runs each call inside it, and HttpClient reads it, so no client method has to
// pass a signal along.
import { AsyncLocalStorage } from "node:async_hooks";
import { ApiError } from "./errors.ts";

export const callSignal = new AsyncLocalStorage<AbortSignal | undefined>();

export function cancelledError(): ApiError {
  return new ApiError({ code: "cancelled", message: "Request cancelled by the caller" });
}

/** Waits `ms`, or less if `signal` aborts first (resolving either way — callers that must
 *  reject on abort race it with raceAbort); the timer is cleared on abort, not left running. */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}

/** Settles with `promise`, or rejects as cancelled as soon as `signal` aborts. It doesn't stop
 *  `promise`'s work, only this caller's wait — for work other callers share (TtlCache's deduped
 *  fetch), stopping it would cancel it for them too. */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(cancelledError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancelledError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}
