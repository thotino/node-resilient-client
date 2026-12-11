import { afterEach, describe, expect, it, vi } from "vitest";
import { CustomTimeoutError } from "../errors/CustomTimeoutError";
import { ResilienceError } from "../errors/ResilienceError";
import { abortReasonToError, raceWithSignal } from "../signals";

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

describe("abortReasonToError", () => {
    it("returns a ResilienceError reason unchanged", () => {
        const reason = new CustomTimeoutError();

        expect(abortReasonToError(reason)).toBe(reason);
    });

    it("wraps an Error reason as a non-retryable, neutral ResilienceError", () => {
        const reason = new Error("caller cancelled");

        const error = abortReasonToError(reason);

        expect(error).toBeInstanceOf(ResilienceError);
        expect(error).toMatchObject({
            message: "caller cancelled",
            code: "ERR_UNEXPECTED_ERROR",
            isRetryable: false,
            isCircuitBreakerFailure: false,
            cause: reason,
        });
    });

    it("wraps a non-Error reason", () => {
        const error = abortReasonToError("stop");

        expect(error).toBeInstanceOf(ResilienceError);
        expect(error.message).toBe('"stop"');
    });
});

describe("raceWithSignal", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("rejects immediately when the signal is already aborted", async () => {
        const controller = new AbortController();
        const reason = new CustomTimeoutError();
        controller.abort(reason);

        await expect(
            raceWithSignal(new Promise<never>(() => {}), controller.signal),
        ).rejects.toBe(reason);
    });

    it("rejects with the abort reason even if the promise never settles", async () => {
        const controller = new AbortController();
        const reason = new CustomTimeoutError();
        const race = raceWithSignal(
            new Promise<never>(() => {}),
            controller.signal,
        );

        controller.abort(reason);

        await expect(race).rejects.toBe(reason);
    });

    it("resolves with the promise value and removes its abort listener", async () => {
        const controller = new AbortController();
        const removeEventListener = vi.spyOn(
            controller.signal,
            "removeEventListener",
        );

        await expect(
            raceWithSignal(Promise.resolve("ok"), controller.signal),
        ).resolves.toBe("ok");
        expect(removeEventListener).toHaveBeenCalledWith(
            "abort",
            expect.any(Function),
        );
    });

    it("rejects with the promise error and removes its abort listener", async () => {
        const controller = new AbortController();
        const removeEventListener = vi.spyOn(
            controller.signal,
            "removeEventListener",
        );
        const failure = new Error("boom");

        await expect(
            raceWithSignal(Promise.reject(failure), controller.signal),
        ).rejects.toBe(failure);
        expect(removeEventListener).toHaveBeenCalledWith(
            "abort",
            expect.any(Function),
        );
    });

    it("absorbs a late rejection of the orphaned promise", async () => {
        const controller = new AbortController();
        const orphan = deferred<never>();
        const unhandledRejection = vi.fn();
        process.on("unhandledRejection", unhandledRejection);
        const race = raceWithSignal(orphan.promise, controller.signal);
        controller.abort(new CustomTimeoutError());
        await expect(race).rejects.toBeInstanceOf(CustomTimeoutError);

        orphan.reject(new Error("late failure"));
        await new Promise(resolve => setImmediate(resolve));

        process.off("unhandledRejection", unhandledRejection);
        expect(unhandledRejection).not.toHaveBeenCalled();
    });
});
