import { afterEach, describe, expect, it, vi } from "vitest";
import { JitterStatuses } from "../constants";
import { CustomTimeoutError } from "../errors/CustomTimeoutError";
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
