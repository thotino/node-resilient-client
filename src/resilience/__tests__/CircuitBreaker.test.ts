import { afterEach, describe, expect, it, vi } from "vitest";
import {
    BulkheadRejectedError,
    CircuitBreakerHalfOpenError,
    CircuitBreakerOpenError,
    CustomTimeoutError,
    ResilienceError,
} from "../errors/ResilienceError";
import { CircuitBreaker } from "../CircuitBreaker";
import type { CircuitBreakerOptions } from "../types";

const defaultOptions: CircuitBreakerOptions = {
    failureThreshold: 1,
    resetTimeout: 1_000,
    halfOpenRequests: 1,
};

function createCircuitBreaker(options: Partial<CircuitBreakerOptions> = {}) {
    return new CircuitBreaker({ ...defaultOptions, ...options });
}

function serviceFailure(message: string) {
    return new Error(message, { cause: new Response(null, { status: 503 }) });
}

describe("CircuitBreaker", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("opens after a closed-state failure and closes after a successful half-open probe", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const circuitBreaker = createCircuitBreaker();
        const failure = serviceFailure("service unavailable");

        await expect(
            circuitBreaker.execute(async () => {
                throw failure;
            }),
        ).rejects.toMatchObject({
            message: failure.message,
            isRetryable: true,
            isCircuitBreakerFailure: true,
            cause: failure,
        });
        expect(circuitBreaker.getState()).toEqual({
            state: "open",
            failures: 1,
            lastFailure: 1_000,
        });

        const whileOpen = vi.fn(async () => "must not run");
        await expect(circuitBreaker.execute(whileOpen)).rejects.toBeInstanceOf(
            CircuitBreakerOpenError,
        );
        expect(whileOpen).not.toHaveBeenCalled();

        vi.setSystemTime(2_000);
        const atResetTimeout = vi.fn(async () => "must not run");
        await expect(
            circuitBreaker.execute(atResetTimeout),
        ).rejects.toBeInstanceOf(CircuitBreakerOpenError);
        expect(atResetTimeout).not.toHaveBeenCalled();
        expect(circuitBreaker.getState()).toEqual({
            state: "open",
            failures: 1,
            lastFailure: 1_000,
        });

        vi.setSystemTime(2_001);
        const probe = vi.fn(async () => "recovered");
        await expect(circuitBreaker.execute(probe)).resolves.toBe("recovered");
        expect(probe).toHaveBeenCalledTimes(1);
        expect(circuitBreaker.getState()).toEqual({
            state: "closed",
            failures: 0,
            lastFailure: 1_000,
        });
    });

    it("opens only after reaching the configured failure threshold", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(10_000);
        const circuitBreaker = createCircuitBreaker({
            failureThreshold: 2,
        });
        const firstFailure = serviceFailure("first failure");

        await expect(
            circuitBreaker.execute(async () => {
                throw firstFailure;
            }),
        ).rejects.toMatchObject({
            message: firstFailure.message,
            isRetryable: true,
            isCircuitBreakerFailure: true,
            cause: firstFailure,
        });
        expect(circuitBreaker.getState()).toEqual({
            state: "closed",
            failures: 1,
            lastFailure: 10_000,
        });

        vi.setSystemTime(10_001);
        const secondFailure = serviceFailure("second failure");
        await expect(
            circuitBreaker.execute(async () => {
                throw secondFailure;
            }),
        ).rejects.toMatchObject({
            message: secondFailure.message,
            isRetryable: true,
            isCircuitBreakerFailure: true,
            cause: secondFailure,
        });
        expect(circuitBreaker.getState()).toEqual({
            state: "open",
            failures: 2,
            lastFailure: 10_001,
        });
    });

    it("classifies an ordinary error without a cause without opening the circuit", async () => {
        const circuitBreaker = createCircuitBreaker();
        const failure = new Error("invalid request");

        const rejection = await circuitBreaker
            .execute(async () => {
                throw failure;
            })
            .catch((error: unknown) => error);

        expect(rejection).toBeInstanceOf(ResilienceError);
        expect(rejection).not.toBeInstanceOf(TypeError);
        expect(rejection).toMatchObject({
            message: "invalid request",
            isRetryable: false,
            isCircuitBreakerFailure: false,
        });
        expect(rejection).toHaveProperty("cause", failure);
        expect(circuitBreaker.getState()).toEqual({
            state: "closed",
            failures: 0,
            lastFailure: null,
        });
    });

    it("allows the configured number of concurrent half-open probes and closes after they succeed", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(20_000);
        const circuitBreaker = createCircuitBreaker({
            halfOpenRequests: 2,
        });
        const initialFailure = serviceFailure("initial failure");
        await expect(
            circuitBreaker.execute(async () => {
                throw initialFailure;
            }),
        ).rejects.toMatchObject({
            message: initialFailure.message,
            isRetryable: true,
            isCircuitBreakerFailure: true,
            cause: initialFailure,
        });

        vi.setSystemTime(21_001);
        let resolveFirstProbe!: (value: string) => void;
        const firstProbeResult = new Promise<string>(resolve => {
            resolveFirstProbe = resolve;
        });
        let resolveSecondProbe!: (value: string) => void;
        const secondProbeResult = new Promise<string>(resolve => {
            resolveSecondProbe = resolve;
        });
        const firstProbe = vi.fn(() => firstProbeResult);
        const secondProbe = vi.fn(() => secondProbeResult);

        const firstExecution = circuitBreaker.execute(firstProbe);
        const secondExecution = circuitBreaker.execute(secondProbe);
        expect(firstProbe).toHaveBeenCalledTimes(1);
        expect(secondProbe).toHaveBeenCalledTimes(1);
        expect(circuitBreaker.getState()).toEqual({
            state: "half-open",
            failures: 1,
            lastFailure: 20_000,
        });

        const extraProbe = vi.fn(async () => "must not run");
        await expect(circuitBreaker.execute(extraProbe)).rejects.toBeInstanceOf(
            CircuitBreakerHalfOpenError,
        );
        expect(extraProbe).not.toHaveBeenCalled();

        resolveFirstProbe("first probe recovered");
        await expect(firstExecution).resolves.toBe("first probe recovered");
        expect(circuitBreaker.getState()).toEqual({
            state: "half-open",
            failures: 1,
            lastFailure: 20_000,
        });

        resolveSecondProbe("second probe recovered");
        await expect(secondExecution).resolves.toBe("second probe recovered");
        expect(circuitBreaker.getState()).toEqual({
            state: "closed",
            failures: 0,
            lastFailure: 20_000,
        });
    });

    it("rejects concurrent requests during a half-open probe and reopens after that probe fails", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(5_000);
        const circuitBreaker = createCircuitBreaker();
        const initialFailure = serviceFailure("initial failure");
        await expect(
            circuitBreaker.execute(async () => {
                throw initialFailure;
            }),
        ).rejects.toMatchObject({
            message: initialFailure.message,
            isRetryable: true,
            isCircuitBreakerFailure: true,
            cause: initialFailure,
        });

        vi.setSystemTime(6_001);
        let rejectProbe!: (error: Error) => void;
        const probeResult = new Promise<string>((_resolve, reject) => {
            rejectProbe = reject;
        });
        const probe = vi.fn(() => probeResult);

        const probeExecution = circuitBreaker.execute(probe);
        expect(probe).toHaveBeenCalledTimes(1);
        expect(circuitBreaker.getState()).toEqual({
            state: "half-open",
            failures: 1,
            lastFailure: 5_000,
        });

        const concurrentRequest = vi.fn(async () => "must not run");
        await expect(
            circuitBreaker.execute(concurrentRequest),
        ).rejects.toBeInstanceOf(CircuitBreakerHalfOpenError);
        expect(concurrentRequest).not.toHaveBeenCalled();

        vi.setSystemTime(7_000);
        const probeFailure = serviceFailure("probe failed");
        rejectProbe(probeFailure);
        await expect(probeExecution).rejects.toMatchObject({
            message: probeFailure.message,
            isRetryable: true,
            isCircuitBreakerFailure: true,
            cause: probeFailure,
        });

        expect(circuitBreaker.getState()).toEqual({
            state: "open",
            failures: 2,
            lastFailure: 7_000,
        });

        const afterFailure = vi.fn(async () => "must not run");
        await expect(
            circuitBreaker.execute(afterFailure),
        ).rejects.toBeInstanceOf(CircuitBreakerOpenError);
        expect(afterFailure).not.toHaveBeenCalled();
    });
});

describe("half-open probe lifecycle", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it.each([
        ["a plain error (e.g. 404)", () => new Error("not found")],
        ["a TypeError", () => new TypeError("bad input")],
        ["a bulkhead rejection", () => new BulkheadRejectedError("test", 1, 0)],
    ])(
        "releases the probe slot when the probe fails with %s",
        async (_label, createError) => {
            vi.useFakeTimers();
            vi.setSystemTime(1_000);
            const circuitBreaker = createCircuitBreaker();
            await expect(
                circuitBreaker.execute(async () => {
                    throw serviceFailure("initial failure");
                }),
            ).rejects.toMatchObject({ isCircuitBreakerFailure: true });

            vi.setSystemTime(2_001);
            await expect(
                circuitBreaker.execute(async () => {
                    throw createError();
                }),
            ).rejects.toMatchObject({ isCircuitBreakerFailure: false });
            expect(circuitBreaker.getState()).toEqual({
                state: "half-open",
                failures: 1,
                lastFailure: 1_000,
            });

            const nextProbe = vi.fn(async () => "recovered");
            await expect(circuitBreaker.execute(nextProbe)).resolves.toBe(
                "recovered",
            );
            expect(nextProbe).toHaveBeenCalledTimes(1);
            expect(circuitBreaker.getState()).toEqual({
                state: "closed",
                failures: 0,
                lastFailure: 1_000,
            });
        },
    );

    it("releases exactly one slot per neutral probe", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(20_000);
        const circuitBreaker = createCircuitBreaker({ halfOpenRequests: 2 });
        await expect(
            circuitBreaker.execute(async () => {
                throw serviceFailure("initial failure");
            }),
        ).rejects.toMatchObject({ isCircuitBreakerFailure: true });

        vi.setSystemTime(21_001);
        let resolveFirstProbe!: (value: string) => void;
        const firstProbe = vi.fn(
            () =>
                new Promise<string>(resolve => {
                    resolveFirstProbe = resolve;
                }),
        );
        const firstExecution = circuitBreaker.execute(firstProbe);

        const neutralProbe = vi.fn(async () => {
            throw new Error("not found");
        });
        await expect(
            circuitBreaker.execute(neutralProbe),
        ).rejects.toMatchObject({ isCircuitBreakerFailure: false });

        let resolveThirdProbe!: (value: string) => void;
        const thirdProbe = vi.fn(
            () =>
                new Promise<string>(resolve => {
                    resolveThirdProbe = resolve;
                }),
        );
        const thirdExecution = circuitBreaker.execute(thirdProbe);
        expect(thirdProbe).toHaveBeenCalledTimes(1);

        const extraProbe = vi.fn(async () => "must not run");
        await expect(circuitBreaker.execute(extraProbe)).rejects.toBeInstanceOf(
            CircuitBreakerHalfOpenError,
        );
        expect(extraProbe).not.toHaveBeenCalled();

        resolveFirstProbe("first");
        resolveThirdProbe("third");
        await expect(firstExecution).resolves.toBe("first");
        await expect(thirdExecution).resolves.toBe("third");
        expect(circuitBreaker.getState()).toMatchObject({ state: "closed" });
    });

    it("ignores the success of a call started while closed that settles during half-open", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const circuitBreaker = createCircuitBreaker();
        let resolveStaleCall!: (value: string) => void;
        const staleCall = vi.fn(
            () =>
                new Promise<string>(resolve => {
                    resolveStaleCall = resolve;
                }),
        );
        const staleExecution = circuitBreaker.execute(staleCall);
        await expect(
            circuitBreaker.execute(async () => {
                throw serviceFailure("initial failure");
            }),
        ).rejects.toMatchObject({ isCircuitBreakerFailure: true });

        vi.setSystemTime(2_001);
        let resolveProbe!: (value: string) => void;
        const probe = vi.fn(
            () =>
                new Promise<string>(resolve => {
                    resolveProbe = resolve;
                }),
        );
        const probeExecution = circuitBreaker.execute(probe);

        resolveStaleCall("late");
        await expect(staleExecution).resolves.toBe("late");
        expect(circuitBreaker.getState()).toEqual({
            state: "half-open",
            failures: 1,
            lastFailure: 1_000,
        });

        resolveProbe("recovered");
        await expect(probeExecution).resolves.toBe("recovered");
        expect(circuitBreaker.getState()).toMatchObject({ state: "closed" });
    });

    it("ignores the failure of a call started while closed that settles during half-open", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const circuitBreaker = createCircuitBreaker();
        let rejectStaleCall!: (error: Error) => void;
        const staleCall = vi.fn(
            () =>
                new Promise<string>((_resolve, reject) => {
                    rejectStaleCall = reject;
                }),
        );
        const staleExecution = circuitBreaker.execute(staleCall);
        await expect(
            circuitBreaker.execute(async () => {
                throw serviceFailure("initial failure");
            }),
        ).rejects.toMatchObject({ isCircuitBreakerFailure: true });

        vi.setSystemTime(2_001);
        let resolveProbe!: (value: string) => void;
        const probe = vi.fn(
            () =>
                new Promise<string>(resolve => {
                    resolveProbe = resolve;
                }),
        );
        const probeExecution = circuitBreaker.execute(probe);

        vi.setSystemTime(2_500);
        rejectStaleCall(serviceFailure("late failure"));
        await expect(staleExecution).rejects.toMatchObject({
            isCircuitBreakerFailure: true,
        });
        expect(circuitBreaker.getState()).toEqual({
            state: "half-open",
            failures: 1,
            lastFailure: 1_000,
        });

        resolveProbe("recovered");
        await expect(probeExecution).resolves.toBe("recovered");
        expect(circuitBreaker.getState()).toMatchObject({ state: "closed" });
    });

    it.each(["succeeds", "fails"])(
        "keeps the circuit open when a probe %s after another probe reopened it",
        async outcome => {
            vi.useFakeTimers();
            vi.setSystemTime(20_000);
            const circuitBreaker = createCircuitBreaker({
                halfOpenRequests: 2,
            });
            await expect(
                circuitBreaker.execute(async () => {
                    throw serviceFailure("initial failure");
                }),
            ).rejects.toMatchObject({ isCircuitBreakerFailure: true });

            vi.setSystemTime(21_001);
            let rejectFirstProbe!: (error: Error) => void;
            const firstProbe = vi.fn(
                () =>
                    new Promise<string>((_resolve, reject) => {
                        rejectFirstProbe = reject;
                    }),
            );
            let resolveSecondProbe!: (value: string) => void;
            let rejectSecondProbe!: (error: Error) => void;
            const secondProbe = vi.fn(
                () =>
                    new Promise<string>((resolve, reject) => {
                        resolveSecondProbe = resolve;
                        rejectSecondProbe = reject;
                    }),
            );
            const firstExecution = circuitBreaker.execute(firstProbe);
            const secondExecution = circuitBreaker
                .execute(secondProbe)
                .catch((error: unknown) => error);

            vi.setSystemTime(21_500);
            rejectFirstProbe(serviceFailure("probe failed"));
            await expect(firstExecution).rejects.toMatchObject({
                isCircuitBreakerFailure: true,
            });
            expect(circuitBreaker.getState()).toEqual({
                state: "open",
                failures: 2,
                lastFailure: 21_500,
            });

            vi.setSystemTime(21_600);
            if (outcome === "succeeds") {
                resolveSecondProbe("late success");
            } else {
                rejectSecondProbe(serviceFailure("late failure"));
            }
            await secondExecution;
            expect(circuitBreaker.getState()).toEqual({
                state: "open",
                failures: 2,
                lastFailure: 21_500,
            });
        },
    );
});

describe("execution bounded by a signal", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("counts an attempt timeout as a failure when the operation ignores its signal", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const circuitBreaker = createCircuitBreaker();
        const attemptController = new AbortController();
        const deafOperation = vi.fn(() => new Promise<never>(() => {}));

        const execution = circuitBreaker.execute(deafOperation, {
            signal: attemptController.signal,
        });
        attemptController.abort(new CustomTimeoutError());

        await expect(execution).rejects.toBeInstanceOf(CustomTimeoutError);
        expect(circuitBreaker.getState()).toEqual({
            state: "open",
            failures: 1,
            lastFailure: 1_000,
        });
    });

    it("treats a caller cancellation as neutral", async () => {
        const circuitBreaker = createCircuitBreaker();
        const cancelController = new AbortController();
        const deafOperation = vi.fn(() => new Promise<never>(() => {}));

        const execution = circuitBreaker.execute(deafOperation, {
            signal: cancelController.signal,
        });
        cancelController.abort(new Error("caller cancelled"));

        await expect(execution).rejects.toMatchObject({
            isCircuitBreakerFailure: false,
        });
        expect(circuitBreaker.getState()).toEqual({
            state: "closed",
            failures: 0,
            lastFailure: null,
        });
    });

    it("frees the half-open probe slot when a deaf probe times out", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000);
        const circuitBreaker = createCircuitBreaker();
        await expect(
            circuitBreaker.execute(async () => {
                throw serviceFailure("initial failure");
            }),
        ).rejects.toMatchObject({ isCircuitBreakerFailure: true });

        vi.setSystemTime(2_001);
        const probeController = new AbortController();
        let resolveDeafProbe!: (value: string) => void;
        const deafProbe = vi.fn(
            () =>
                new Promise<string>(resolve => {
                    resolveDeafProbe = resolve;
                }),
        );
        const probeExecution = circuitBreaker.execute(deafProbe, {
            signal: probeController.signal,
        });
        vi.setSystemTime(2_100);
        probeController.abort(new CustomTimeoutError());

        await expect(probeExecution).rejects.toBeInstanceOf(CustomTimeoutError);
        expect(circuitBreaker.getState()).toEqual({
            state: "open",
            failures: 2,
            lastFailure: 2_100,
        });

        resolveDeafProbe("late success");
        await Promise.resolve();
        expect(circuitBreaker.getState()).toEqual({
            state: "open",
            failures: 2,
            lastFailure: 2_100,
        });

        vi.setSystemTime(3_101);
        const nextProbe = vi.fn(async () => "recovered");
        await expect(circuitBreaker.execute(nextProbe)).resolves.toBe(
            "recovered",
        );
        expect(circuitBreaker.getState().state).toBe("closed");
    });
});

describe("CircuitBreaker logging", () => {
    it("reports failures and state transitions to the injected logger", async () => {
        const logger = {
            debug: vi.fn(),
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
        };
        const circuitBreaker = new CircuitBreaker(
            defaultOptions,
            undefined,
            logger,
        );
        const failure = serviceFailure("service unavailable");

        await expect(
            circuitBreaker.execute(async () => {
                throw failure;
            }),
        ).rejects.toBeInstanceOf(ResilienceError);

        expect(logger.error).toHaveBeenCalledWith("[CircuitBreaker]", {
            error: failure,
        });
        expect(logger.debug).toHaveBeenCalledWith(
            "[CircuitBreaker]: closed -> open",
        );
    });
});
