import { JitterStatuses } from "./constants";
import type { Logger } from "./logger";
export interface ErrorClassification {
    readonly isRetryable: boolean;
    readonly isCircuitBreakerFailure: boolean;
}

export interface RetryOptions {
    readonly maxAttempts: number;
    readonly initialDelay: number;
    readonly maxDelay: number;
    readonly factor: number;
    readonly jitter: JitterStatuses;
    readonly timeout: number;
    readonly retryableErrors: Array<string>;
    readonly retryableStatusCodes: Array<number>;
}
export interface BulkheadOptions {
    readonly name: string;
    readonly maxConcurrent: number;
    readonly maxWaiting: number;
    readonly timeoutMS: number;
}
export interface CircuitBreakerOptions {
    readonly failureThreshold: number;
    readonly resetTimeout: number;
    readonly halfOpenRequests: number;
}
export interface ResilienceClientConfig {
    readonly retryOptions: Partial<RetryOptions>;
    readonly circuitBreakerOptions: Partial<CircuitBreakerOptions>;
    readonly bulkheadOptions: Partial<BulkheadOptions>;
    readonly inspectResult?: (result: unknown) => Error | null;
    readonly logger?: Logger;
}
