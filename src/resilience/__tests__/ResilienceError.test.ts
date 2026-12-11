import { describe, expect, it } from "vitest";
import {
    BulkheadAcquisitionAbortedError,
    BulkheadRejectedError,
    BulkheadTimeoutError,
    CircuitBreakerHalfOpenError,
    CircuitBreakerOpenError,
    CustomTimeoutError,
    GlobalTimeoutError,
    RESILIENCE_ERROR_DEFINITIONS,
    ResilienceError,
    ResilienceErrorCodes,
} from "../errors/ResilienceError";

describe("ResilienceError", () => {
    it("builds an error from named options", () => {
        const cause = new Error("root cause");

        const error = new ResilienceError({
            message: "service unavailable",
            code: "ERR_CUSTOM",
            isRetryable: true,
            isCircuitBreakerFailure: false,
            cause,
            httpStatus: 503,
        });

        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({
            message: "service unavailable",
            code: "ERR_CUSTOM",
            isRetryable: true,
            isCircuitBreakerFailure: false,
            httpStatus: 503,
            cause,
        });
    });

    it("defaults the cause and the HTTP status to null", () => {
        const error = new ResilienceError({
            message: "boom",
            code: "ERR_CUSTOM",
            isRetryable: false,
            isCircuitBreakerFailure: false,
        });

        expect(error.cause).toBeNull();
        expect(error.httpStatus).toBeNull();
    });

    it("reads an internal error definition from the table", () => {
        const cause = new Error("aborted");

        expect(
            ResilienceError.definitionOf(
                ResilienceErrorCodes.ATTEMPT_TIMEOUT,
                cause,
            ),
        ).toEqual({
            code: "ERR_ATTEMPT_TIMEOUT",
            message: "Attempt timedout",
            isRetryable: true,
            isCircuitBreakerFailure: true,
            cause,
        });
    });
});

describe.each([
    [
        "CustomTimeoutError",
        () => new CustomTimeoutError(),
        ResilienceErrorCodes.ATTEMPT_TIMEOUT,
    ],
    [
        "GlobalTimeoutError",
        () => new GlobalTimeoutError(),
        ResilienceErrorCodes.OPERATION_TIMEOUT,
    ],
    [
        "CircuitBreakerOpenError",
        () => new CircuitBreakerOpenError(),
        ResilienceErrorCodes.CIRCUIT_BREAKER_OPEN,
    ],
    [
        "CircuitBreakerHalfOpenError",
        () => new CircuitBreakerHalfOpenError(),
        ResilienceErrorCodes.CIRCUIT_BREAKER_HALF_OPEN,
    ],
    [
        "BulkheadRejectedError",
        () => new BulkheadRejectedError("api", 10, 20),
        ResilienceErrorCodes.BULKHEAD_REJECTED,
    ],
    [
        "BulkheadTimeoutError",
        () => new BulkheadTimeoutError("api", 1_000),
        ResilienceErrorCodes.BULKHEAD_TIMED_OUT,
    ],
    [
        "BulkheadAcquisitionAbortedError",
        () => new BulkheadAcquisitionAbortedError("stop"),
        ResilienceErrorCodes.BULKHEAD_ACQUISITION_ABORTED,
    ],
] as const)("%s", (_name, create, code) => {
    it("is a ResilienceError matching its table definition", () => {
        const error = create();

        expect(error).toBeInstanceOf(ResilienceError);
        expect(error).toMatchObject({
            code,
            ...RESILIENCE_ERROR_DEFINITIONS[code],
            httpStatus: null,
        });
    });
});

describe("Bulkhead errors details", () => {
    it("exposes the rejection details", () => {
        expect(new BulkheadRejectedError("api", 10, 20).details).toEqual({
            name: "api",
            maxConcurrent: 10,
            waitLength: 20,
        });
    });

    it("exposes the timeout details", () => {
        expect(new BulkheadTimeoutError("api", 1_000).details).toEqual({
            name: "api",
            timeout: 1_000,
        });
    });

    it("keeps the abort reason as cause", () => {
        expect(new BulkheadAcquisitionAbortedError("stop").cause).toBe("stop");
    });
});

describe("RESILIENCE_ERROR_DEFINITIONS", () => {
    it("marks only the attempt timeout as retryable and as a breaker failure", () => {
        const transientCodes = Object.entries(RESILIENCE_ERROR_DEFINITIONS)
            .filter(
                ([, definition]) =>
                    definition.isRetryable ||
                    definition.isCircuitBreakerFailure,
            )
            .map(([code]) => code);

        expect(transientCodes).toEqual([ResilienceErrorCodes.ATTEMPT_TIMEOUT]);
    });
});
