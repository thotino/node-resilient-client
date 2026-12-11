import { Bulkhead } from "./Bulkhead";
import { CircuitBreaker } from "./CircuitBreaker";
import { noopLogger } from "./logger";
import type { Logger } from "./logger";
import { Retry } from "./Retry";
import { ResultInspector } from "./ResultInspector";
import type { InspectResult } from "./ResultInspector";
import type { ResilienceClientConfig } from "./types";

type Operation<T> = (options: { signal: AbortSignal }) => Promise<T>;

export abstract class ResilientClient {
    readonly retry: Retry;
    readonly bulkhead: Bulkhead;
    readonly circuitBreaker: CircuitBreaker;
    #metricsInterval: NodeJS.Timeout | null = null;
    readonly #inspectResult: InspectResult | undefined;
    readonly #logger: Logger;
    constructor(options: ResilienceClientConfig) {
        this.#logger = options.logger ?? noopLogger;
        this.retry = new Retry(options.retryOptions);
        this.bulkhead = new Bulkhead(options.bulkheadOptions, this.#logger);
        this.circuitBreaker = new CircuitBreaker(
            options.circuitBreakerOptions,
            this.retry.classifier,
            this.#logger,
        );
        this.#inspectResult = options.inspectResult;
    }

    protected withResultInspection<T>(fn: Operation<T>): Operation<T> {
        return async options => {
            const result = await fn(options);
            const error = ResultInspector.toError(
                result,
                this.retry.classifier,
                this.#inspectResult,
            );
            if (error != null) throw error;
            return result;
        };
    }

    async connect() {
        if (this.#metricsInterval == null) {
            this.#metricsInterval = setInterval(() => {
                const metrics = {
                    bulkhead: this.bulkhead.getMetrics(),
                    retry: this.retry.getMetrics(),
                    circuitBreaker: this.circuitBreaker.getState(),
                };
                this.#logger.debug("[Client]:: Metrics", metrics);
            }, 10_000);
        }
    }
    async close() {
        if (this.#metricsInterval != null) {
            clearInterval(this.#metricsInterval);
            this.#metricsInterval = null;
        }
    }
    abstract execute<T>(
        fn: (options: { signal: AbortSignal }) => Promise<T>,
        options: { cancelSignal: AbortSignal },
    ): Promise<T>;
}

export class LogicalOperationResilientClient extends ResilientClient {
    execute<T>(
        fn: (options: { signal: AbortSignal }) => Promise<T>,
        options: { cancelSignal: AbortSignal },
    ) {
        return this.circuitBreaker.execute(
            () =>
                this.retry.execute(
                    ({ signal }) => {
                        return this.bulkhead.execute(
                            this.withResultInspection(fn),
                            {
                                signal: signal,
                            },
                        );
                    },
                    { cancelSignal: options.cancelSignal },
                ),
            { signal: options.cancelSignal },
        );
    }
}
export class PerAttemptResilientClient extends ResilientClient {
    execute<T>(
        fn: (options: { signal: AbortSignal }) => Promise<T>,
        options: { cancelSignal: AbortSignal },
    ) {
        return this.retry.execute(
            ({ signal }) => {
                return this.circuitBreaker.execute(
                    () =>
                        this.bulkhead.execute(this.withResultInspection(fn), {
                            signal: signal,
                        }),
                    { signal },
                );
            },
            { cancelSignal: options.cancelSignal },
        );
    }
}
