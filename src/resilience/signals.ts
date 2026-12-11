import { ResilienceError } from "./errors/ResilienceError";

export function abortReasonToError(reason: unknown): ResilienceError {
    const error = ResilienceError.ensureError(reason);
    return ResilienceError.from(error, ResilienceError.classifyError(error));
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
