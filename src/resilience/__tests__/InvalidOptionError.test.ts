import { describe, expect, it } from "vitest";
import {
    InvalidBulkheadOptionError,
    InvalidCircuitBreakerOptionError,
    InvalidOptionError,
    InvalidRateLimiterOptionError,
    InvalidRetryOptionError,
} from "../errors/InvalidOptionError";

describe("InvalidOptionError", () => {
    it("builds its code from the component", () => {
        expect(new InvalidOptionError("RETRY")).toMatchObject({
            component: "RETRY",
            code: "INVALID_RETRY_OPTION",
            message: "One or several options are invalid",
        });
    });
});

describe.each([
    [
        "InvalidRetryOptionError",
        InvalidRetryOptionError,
        "INVALID_RETRY_OPTION",
    ],
    [
        "InvalidCircuitBreakerOptionError",
        InvalidCircuitBreakerOptionError,
        "INVALID_CIRCUIT_BREAKER_OPTION",
    ],
    [
        "InvalidBulkheadOptionError",
        InvalidBulkheadOptionError,
        "INVALID_BULKHEAD_OPTION",
    ],
    [
        "InvalidRateLimiterOptionError",
        InvalidRateLimiterOptionError,
        "INVALID_RATE_LIMITER_OPTION",
    ],
] as const)("%s", (_name, ErrorClass, code) => {
    it("keeps its historical code", () => {
        const error = new ErrorClass();

        expect(error).toBeInstanceOf(InvalidOptionError);
        expect(error.code).toBe(code);
    });
});
