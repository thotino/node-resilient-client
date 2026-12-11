import { ErrorClassifier } from "./errors/ErrorClassifier";
import type { ResilienceError } from "./errors/ResilienceError";

export function abortReasonToError(reason: unknown): ResilienceError {
    return ErrorClassifier.DEFAULT.toResilienceError(reason);
}

export function raceWithSignal<T>(
    promise: Promise<T>,
    signal: AbortSignal,
): Promise<T> {
    promise.catch(() => {});
    if (signal.aborted) {
        return Promise.reject(abortReasonToError(signal.reason));
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(abortReasonToError(signal.reason));
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            value => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (error: unknown) => {
                signal.removeEventListener("abort", onAbort);
                reject(error);
            },
        );
    });
}
