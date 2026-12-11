export enum ResilienceErrorCodes {
    ATTEMPT_TIMEOUT = "ERR_ATTEMPT_TIMEOUT",
    OPERATION_TIMEOUT = "ERR_OPERATION_TIMEOUT",
    CIRCUIT_BREAKER_OPEN = "ERR_CIRCUIT_BREAKER_OPEN",
    CIRCUIT_BREAKER_HALF_OPEN = "ERR_CIRCUIT_BREAKER_HALF_OPEN",
    BULKHEAD_REJECTED = "ERR_BULKHEAD_REJECTED",
    BULKHEAD_TIMED_OUT = "ERR_BULKHEAD_TIMED_OUT",
    BULKHEAD_ACQUISITION_ABORTED = "ERR_BULKHEAD_ACQUISITION_ABORTED",
    UNEXPECTED_ERROR = "ERR_UNEXPECTED_ERROR",
}

export type InternalErrorCode = Exclude<
    ResilienceErrorCodes,
    ResilienceErrorCodes.UNEXPECTED_ERROR
>;

export interface ResilienceErrorDefinition {
    readonly message: string;
    readonly isRetryable: boolean;
    readonly isCircuitBreakerFailure: boolean;
}

export interface ResilienceErrorOptions extends ResilienceErrorDefinition {
    readonly code: string;
    readonly cause?: unknown;
    readonly httpStatus?: number | null;
}

export const RESILIENCE_ERROR_DEFINITIONS: Readonly<
    Record<InternalErrorCode, ResilienceErrorDefinition>
> = {
    [ResilienceErrorCodes.ATTEMPT_TIMEOUT]: {
        message: "Attempt timedout",
        isRetryable: true,
        isCircuitBreakerFailure: true,
    },
    [ResilienceErrorCodes.OPERATION_TIMEOUT]: {
        message: "Timeout",
        isRetryable: false,
        isCircuitBreakerFailure: false,
    },
    [ResilienceErrorCodes.CIRCUIT_BREAKER_OPEN]: {
        message: "Circuit breaker is open",
        isRetryable: false,
        isCircuitBreakerFailure: false,
    },
    [ResilienceErrorCodes.CIRCUIT_BREAKER_HALF_OPEN]: {
        message: "Circuit breaker is half open, waiting for test requests",
        isRetryable: false,
        isCircuitBreakerFailure: false,
    },
    [ResilienceErrorCodes.BULKHEAD_REJECTED]: {
        message: "Bulkhead is full",
        isRetryable: false,
        isCircuitBreakerFailure: false,
    },
    [ResilienceErrorCodes.BULKHEAD_TIMED_OUT]: {
        message: "Bulkhead timed out",
        isRetryable: false,
        isCircuitBreakerFailure: false,
    },
    [ResilienceErrorCodes.BULKHEAD_ACQUISITION_ABORTED]: {
        message: "Bulkhead acquisition aborted",
        isRetryable: false,
        isCircuitBreakerFailure: false,
    },
};

export class ResilienceError extends Error {
    readonly code: string;
    readonly isRetryable: boolean;
    readonly isCircuitBreakerFailure: boolean;
    readonly httpStatus: number | null;
    retryAfterMs: number | null = null;

    constructor(options: ResilienceErrorOptions) {
        super(options.message, { cause: options.cause ?? null });
        this.code = options.code;
        this.isRetryable = options.isRetryable;
        this.isCircuitBreakerFailure = options.isCircuitBreakerFailure;
        this.httpStatus = options.httpStatus ?? null;
    }

    static definitionOf(
        code: InternalErrorCode,
        cause: unknown = null,
    ): ResilienceErrorOptions {
        return { ...RESILIENCE_ERROR_DEFINITIONS[code], code, cause };
    }
}

export class CustomTimeoutError extends ResilienceError {
    constructor() {
        super(
            ResilienceError.definitionOf(ResilienceErrorCodes.ATTEMPT_TIMEOUT),
        );
    }
}

export class GlobalTimeoutError extends ResilienceError {
    constructor() {
        super(
            ResilienceError.definitionOf(
                ResilienceErrorCodes.OPERATION_TIMEOUT,
            ),
        );
    }
}

export class CircuitBreakerOpenError extends ResilienceError {
    constructor() {
        super(
            ResilienceError.definitionOf(
                ResilienceErrorCodes.CIRCUIT_BREAKER_OPEN,
            ),
        );
    }
}

export class CircuitBreakerHalfOpenError extends ResilienceError {
    constructor() {
        super(
            ResilienceError.definitionOf(
                ResilienceErrorCodes.CIRCUIT_BREAKER_HALF_OPEN,
            ),
        );
    }
}

export class BulkheadRejectedError extends ResilienceError {
    readonly details: {
        name: string;
        maxConcurrent: number;
        waitLength: number;
    };
    constructor(name: string, maxConcurrent: number, waitLength: number) {
        super(
            ResilienceError.definitionOf(
                ResilienceErrorCodes.BULKHEAD_REJECTED,
            ),
        );
        this.details = { name, maxConcurrent, waitLength };
    }
}

export class BulkheadTimeoutError extends ResilienceError {
    readonly details: { name: string; timeout: number };
    constructor(name: string, timeout: number) {
        super(
            ResilienceError.definitionOf(
                ResilienceErrorCodes.BULKHEAD_TIMED_OUT,
            ),
        );
        this.details = { name, timeout };
    }
}

export class BulkheadAcquisitionAbortedError extends ResilienceError {
    constructor(cause: unknown) {
        super(
            ResilienceError.definitionOf(
                ResilienceErrorCodes.BULKHEAD_ACQUISITION_ABORTED,
                cause,
            ),
        );
    }
}
