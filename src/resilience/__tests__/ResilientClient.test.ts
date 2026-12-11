import { afterEach, describe, expect, it, vi } from "vitest";
import { CustomTimeoutError, ResilienceError } from "../errors/ResilienceError";
import { HttpResponseError } from "../errors/HttpResponseError";
import { JitterStatuses } from "../constants";
import {
    LogicalOperationResilientClient,
    PerAttemptResilientClient,
} from "../ResilientClient";
import type { ResilienceClientConfig } from "../types";

const config: ResilienceClientConfig = {
    retryOptions: {
        maxAttempts: 1,
        initialDelay: 1,
        maxDelay: 1,
        jitter: JitterStatuses.NONE,
        timeout: 100,
    },
    circuitBreakerOptions: { failureThreshold: 5 },
    bulkheadOptions: { maxConcurrent: 1, maxWaiting: 0 },
};

describe.each([
    ["LogicalOperationResilientClient", LogicalOperationResilientClient],
    ["PerAttemptResilientClient", PerAttemptResilientClient],
])("%s with an operation ignoring its signal", (_name, Client) => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("returns at the attempt timeout and keeps the bulkhead permit until the operation ends", async () => {
        vi.useFakeTimers();
        const client = new Client(config);
        let finishDeafOperation!: (value: string) => void;
        const deafOperation = vi.fn(
            () =>
                new Promise<string>(resolve => {
                    finishDeafOperation = resolve;
                }),
        );

        const execution = client.execute(deafOperation, {
            cancelSignal: new AbortController().signal,
        });
        const rejection = execution.catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(100);

        expect(await rejection).toBeInstanceOf(CustomTimeoutError);
        expect(client.bulkhead.getMetrics().availablePermits).toBe(0);
        expect(client.circuitBreaker.getState().failures).toBe(1);

        finishDeafOperation("too late");
        await vi.advanceTimersByTimeAsync(0);

        expect(client.bulkhead.getMetrics().availablePermits).toBe(1);
        expect(client.circuitBreaker.getState().failures).toBe(1);
    });
});

const retryingConfig: ResilienceClientConfig = {
    retryOptions: {
        maxAttempts: 3,
        initialDelay: 1,
        maxDelay: 1,
        jitter: JitterStatuses.NONE,
        timeout: 1_000,
    },
    circuitBreakerOptions: { failureThreshold: 10 },
    bulkheadOptions: {},
};

function executeWith<T>(
    client: LogicalOperationResilientClient | PerAttemptResilientClient,
    operation: () => Promise<T>,
) {
    return client.execute(operation, {
        cancelSignal: new AbortController().signal,
    });
}

describe.each([
    ["LogicalOperationResilientClient", LogicalOperationResilientClient],
    ["PerAttemptResilientClient", PerAttemptResilientClient],
])("%s error handling", (_name, Client) => {
    it("retries a custom retryable system error", async () => {
        const client = new Client({
            ...retryingConfig,
            retryOptions: {
                ...retryingConfig.retryOptions,
                retryableErrors: ["ECUSTOM"],
            },
        });
        const failingOperation = vi.fn(async () => {
            throw new Error("custom", { cause: { code: "ECUSTOM" } });
        });

        await expect(
            executeWith(client, failingOperation),
        ).rejects.toMatchObject({ isRetryable: true });
        expect(failingOperation).toHaveBeenCalledTimes(3);
    });

    it("retries a thrown transient HttpResponseError until it succeeds", async () => {
        const client = new Client(retryingConfig);
        const flakyOperation = vi
            .fn<() => Promise<string>>()
            .mockRejectedValueOnce(
                new HttpResponseError(new Response(null, { status: 503 })),
            )
            .mockResolvedValueOnce("ok");

        await expect(executeWith(client, flakyOperation)).resolves.toBe("ok");
        expect(flakyOperation).toHaveBeenCalledTimes(2);
    });

    it("treats a returned transient response as a failure", async () => {
        const client = new Client(retryingConfig);
        const unavailableOperation = vi.fn(
            async () => new Response(null, { status: 503 }),
        );

        const error = await executeWith(client, unavailableOperation).catch(
            (reason: unknown) => reason,
        );

        expect(error).toBeInstanceOf(ResilienceError);
        expect(error).toMatchObject({ httpStatus: 503, isRetryable: true });
        expect(unavailableOperation).toHaveBeenCalledTimes(3);
        expect(client.circuitBreaker.getState().failures).toBeGreaterThan(0);
    });

    it("returns a non-transient response unchanged", async () => {
        const client = new Client(retryingConfig);
        const notFound = new Response("missing", { status: 404 });
        const notFoundOperation = vi.fn(async () => notFound);

        const result = await executeWith(client, notFoundOperation);

        expect(result).toBe(notFound);
        await expect(result.text()).resolves.toBe("missing");
        expect(notFoundOperation).toHaveBeenCalledOnce();
    });

    it("rejects with the error produced by inspectResult", async () => {
        const inspectResult = vi.fn((result: unknown) =>
            result === "busy"
                ? new Error("busy", { cause: { code: "ECONNRESET" } })
                : null,
        );
        const client = new Client({ ...retryingConfig, inspectResult });
        const busyOperation = vi
            .fn<() => Promise<string>>()
            .mockResolvedValueOnce("busy")
            .mockResolvedValueOnce("done");

        await expect(executeWith(client, busyOperation)).resolves.toBe("done");
        expect(busyOperation).toHaveBeenCalledTimes(2);
        expect(inspectResult).toHaveBeenCalledWith("busy");
        expect(inspectResult).toHaveBeenCalledWith("done");
    });
});

describe.each([
    ["LogicalOperationResilientClient", LogicalOperationResilientClient],
    ["PerAttemptResilientClient", PerAttemptResilientClient],
])("%s logging", (_name, Client) => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("forwards circuit breaker events to the injected logger", async () => {
        const logger = {
            debug: vi.fn(),
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
        };
        const client = new Client({
            ...config,
            circuitBreakerOptions: { failureThreshold: 1 },
            logger,
        });

        await expect(
            client.execute(
                async () => {
                    throw new HttpResponseError(
                        new Response(null, { status: 503 }),
                    );
                },
                { cancelSignal: new AbortController().signal },
            ),
        ).rejects.toBeInstanceOf(ResilienceError);

        expect(logger.error).toHaveBeenCalled();
        expect(logger.debug).toHaveBeenCalledWith(
            "[CircuitBreaker]: closed -> open",
        );
    });

    it("emits client metrics through the injected logger after connect", async () => {
        vi.useFakeTimers();
        const logger = {
            debug: vi.fn(),
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
        };
        const client = new Client({ ...config, logger });
        await client.connect();

        await vi.advanceTimersByTimeAsync(10_000);
        await client.close();

        expect(logger.debug).toHaveBeenCalledWith(
            "[Client]:: Metrics",
            expect.objectContaining({
                bulkhead: expect.any(Object),
                retry: expect.any(Object),
                circuitBreaker: expect.any(Object),
            }),
        );
    });

    it("stays silent without an injected logger", async () => {
        const writes = [
            vi.spyOn(process.stdout, "write"),
            vi.spyOn(process.stderr, "write"),
        ];
        const client = new Client(config);

        await expect(
            client.execute(
                async () => {
                    throw new HttpResponseError(
                        new Response(null, { status: 503 }),
                    );
                },
                { cancelSignal: new AbortController().signal },
            ),
        ).rejects.toBeInstanceOf(ResilienceError);

        for (const write of writes) {
            expect(write).not.toHaveBeenCalled();
            write.mockRestore();
        }
    });
});
