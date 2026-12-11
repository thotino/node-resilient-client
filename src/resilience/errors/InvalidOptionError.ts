export type InvalidOptionComponent =
    "RETRY" | "CIRCUIT_BREAKER" | "BULKHEAD" | "RATE_LIMITER";

export class InvalidOptionError extends Error {
    readonly code: string;
    readonly component: InvalidOptionComponent;

    constructor(component: InvalidOptionComponent) {
        super("One or several options are invalid");
        this.component = component;
        this.code = `INVALID_${component}_OPTION`;
    }
}

export class InvalidRetryOptionError extends InvalidOptionError {
    constructor() {
        super("RETRY");
    }
}

export class InvalidCircuitBreakerOptionError extends InvalidOptionError {
    constructor() {
        super("CIRCUIT_BREAKER");
    }
}

export class InvalidBulkheadOptionError extends InvalidOptionError {
    constructor() {
        super("BULKHEAD");
    }
}

export class InvalidRateLimiterOptionError extends InvalidOptionError {
    constructor() {
        super("RATE_LIMITER");
    }
}
