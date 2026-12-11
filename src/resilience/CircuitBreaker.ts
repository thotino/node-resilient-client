/**
 * @see https://oneuptime.com/blog/post/2026-01-06-nodejs-retry-exponential-backoff/view#circuit-breaker-pattern
 */

import { ErrorClassifier } from "./errors/ErrorClassifier";
import { InvalidCircuitBreakerOptionError } from "./errors/InvalidOptionError";
import {
    CircuitBreakerHalfOpenError,
    CircuitBreakerOpenError,
    ResilienceError,
} from "./errors/ResilienceError";
import { noopLogger } from "./logger";
import type { Logger } from "./logger";
import { raceWithSignal } from "./signals";
import type { CircuitBreakerOptions } from "./types";

enum CircuitBreakerStates {
    CLOSED = "closed",
    OPEN = "open",
    HALF_OPEN = "half-open",
}
enum CallOutcomes {
    SUCCESS = "success",
    FAILURE = "failure",
    NEUTRAL = "neutral",
}
const DEFAULT_CIRCUIT_BREAKER_OPTIONS: CircuitBreakerOptions = {
    failureThreshold: 1,
    resetTimeout: 30_000,
    halfOpenRequests: 1,
};

export class CircuitBreaker {
    #failureThreshold: number;
    #resetTimeout: number;
    #halfOpenRequests: number;
    #state = CircuitBreakerStates.CLOSED;
    #failures: number = 0;
    #successes: number = 0;
    #lastFailure: number | null = null;
    #halfOpenAttemps = 0;
    #stateInterval: NodeJS.Timeout | null = null;
    readonly #classifier: ErrorClassifier;
    readonly #logger: Logger;
    constructor(
        options: Partial<CircuitBreakerOptions>,
        classifier: ErrorClassifier = ErrorClassifier.DEFAULT,
        logger: Logger = noopLogger,
    ) {
        this.#classifier = classifier;
        this.#logger = logger;
        const resolvedOptions = {
            ...DEFAULT_CIRCUIT_BREAKER_OPTIONS,
            ...options,
        };
        if (
            resolvedOptions.failureThreshold < 1 ||
            resolvedOptions.halfOpenRequests < 1 ||
            resolvedOptions.resetTimeout <= 0
        ) {
            throw new InvalidCircuitBreakerOptionError();
        }
        this.#failureThreshold = resolvedOptions.failureThreshold;
        this.#resetTimeout = resolvedOptions.resetTimeout;
        this.#halfOpenRequests = resolvedOptions.halfOpenRequests;
    }
    async connect() {
        if (this.#stateInterval == null) {
            this.#stateInterval = setInterval(() => {
                this.#logger.debug(
                    "[CircuitBreaker]:: Metrics",
                    this.getState(),
                );
            }, 10_000);
        }
    }
    async close() {
        if (this.#stateInterval != null) {
            clearInterval(this.#stateInterval);
            this.#stateInterval = null;
        }
    }

    async execute<T>(
        fn: () => Promise<T>,
        options: { signal?: AbortSignal } = {},
    ) {
        if (this.#state === CircuitBreakerStates.OPEN) {
            if (
                this.#lastFailure !== null &&
                Date.now() - this.#lastFailure > this.#resetTimeout
            ) {
                this.#transitionTo(CircuitBreakerStates.HALF_OPEN);
            } else {
                throw new CircuitBreakerOpenError();
            }
        }
        if (
            this.#state === CircuitBreakerStates.HALF_OPEN &&
            this.#halfOpenAttemps >= this.#halfOpenRequests
        ) {
            throw new CircuitBreakerHalfOpenError();
        }
        const isProbe = this.#state === CircuitBreakerStates.HALF_OPEN;
        if (isProbe) {
            this.#halfOpenAttemps++;
        }
        try {
            const result = await (options.signal == null
                ? fn()
                : raceWithSignal(fn(), options.signal));
            this.#settle(isProbe, CallOutcomes.SUCCESS);
            return result;
        } catch (err) {
            this.#logger.error("[CircuitBreaker]", { error: err });
            const normalizedError = this.#classifier.toResilienceError(err);
            this.#settle(
                isProbe,
                CircuitBreaker.#isFailure(normalizedError)
                    ? CallOutcomes.FAILURE
                    : CallOutcomes.NEUTRAL,
            );
            throw normalizedError;
        }
    }

    /**
     * Applies a call outcome to the circuit state. A probe only counts while
     * the circuit is still half-open; an ordinary call only counts while it
     * is still closed. Calls that settle in another state are ignored.
     */
    #settle(isProbe: boolean, outcome: CallOutcomes) {
        const expectedState = isProbe
            ? CircuitBreakerStates.HALF_OPEN
            : CircuitBreakerStates.CLOSED;
        if (this.#state !== expectedState) return;
        switch (outcome) {
            case CallOutcomes.SUCCESS:
                this.#onSuccess();
                break;
            case CallOutcomes.FAILURE:
                this.#onFailure();
                break;
            case CallOutcomes.NEUTRAL:
                if (isProbe) {
                    this.#halfOpenAttemps--;
                }
                break;
        }
    }

    #transitionTo(next: CircuitBreakerStates) {
        if (this.#state === next) return;
        this.#logger.debug(`[CircuitBreaker]: ${this.#state} -> ${next}`);
        this.#state = next;
        switch (next) {
            case CircuitBreakerStates.HALF_OPEN:
                this.#halfOpenAttemps = 0;
                this.#successes = 0;
                break;
            case CircuitBreakerStates.CLOSED:
                this.#failures = 0;
                this.#successes = 0;
                break;
            case CircuitBreakerStates.OPEN:
                this.#successes = 0;
                break;
        }
    }

    #onSuccess() {
        if (this.#state === CircuitBreakerStates.HALF_OPEN) {
            this.#successes++;
            if (this.#successes >= this.#halfOpenRequests) {
                this.#transitionTo(CircuitBreakerStates.CLOSED);
            }
        } else {
            this.#failures = 0;
        }
    }
    static #isFailure(error: ResilienceError) {
        return error.isCircuitBreakerFailure;
    }

    #onFailure() {
        this.#failures++;
        this.#lastFailure = Date.now();
        if (
            this.#state === CircuitBreakerStates.HALF_OPEN ||
            this.#failures >= this.#failureThreshold
        ) {
            this.#transitionTo(CircuitBreakerStates.OPEN);
        }
    }

    getState() {
        return {
            state: this.#state,
            failures: this.#failures,
            lastFailure: this.#lastFailure,
        };
    }
}
