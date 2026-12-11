import { describe, expect, it } from "vitest";
import { ErrorClassifier } from "../errors/ErrorClassifier";
import { HttpResponseError } from "../errors/HttpResponseError";
import { CustomTimeoutError, ResilienceError } from "../errors/ResilienceError";

const TRANSIENT = { isRetryable: true, isCircuitBreakerFailure: true };
const NOT_RETRYABLE = { isRetryable: false, isCircuitBreakerFailure: false };

function httpResponse(status: number, statusText = "") {
    return new Response(null, { status, statusText });
}

function systemError(code: string) {
    return new Error("network", { cause: { code } });
}

describe("ErrorClassifier.classify", () => {
    const classifier = new ErrorClassifier();

    it.each(ErrorClassifier.DEFAULT_RETRYABLE_STATUS_CODES)(
        "classifies an HTTP %i as transient",
        status => {
            expect(
                classifier.classify(
                    new HttpResponseError(httpResponse(status)),
                ),
            ).toEqual(TRANSIENT);
        },
    );

    it.each([400, 401, 403, 404, 409, 422])(
        "classifies an HTTP %i as not retryable",
        status => {
            expect(
                classifier.classify(
                    new HttpResponseError(httpResponse(status)),
                ),
            ).toEqual(NOT_RETRYABLE);
        },
    );

    it.each(ErrorClassifier.DEFAULT_RETRYABLE_ERRORS)(
        "classifies a %s system error as transient",
        code => {
            expect(classifier.classify(systemError(code))).toEqual(TRANSIENT);
        },
    );

    it("reads the status of an HttpResponseError used as cause", () => {
        const error = new Error("upstream", {
            cause: new HttpResponseError(httpResponse(503)),
        });

        expect(classifier.classify(error)).toEqual(TRANSIENT);
    });

    it("reads the status of a Response used as cause", () => {
        const error = new Error("upstream", { cause: httpResponse(503) });

        expect(classifier.classify(error)).toEqual(TRANSIENT);
    });

    it("reads the status of a Response", () => {
        expect(classifier.classify(httpResponse(429))).toEqual(TRANSIENT);
    });

    it("keeps the flags of a ResilienceError", () => {
        const error = new ResilienceError({
            message: "custom",
            code: "ERR_CUSTOM",
            isRetryable: false,
            isCircuitBreakerFailure: true,
        });

        expect(classifier.classify(error)).toEqual({
            isRetryable: false,
            isCircuitBreakerFailure: true,
        });
    });

    it("ignores a code inherited from the cause prototype", () => {
        const cause = Object.create({ code: "ECONNRESET" }) as object;

        expect(classifier.classify(new Error("x", { cause }))).toEqual(
            NOT_RETRYABLE,
        );
    });

    it("classifies an unknown error as not retryable", () => {
        expect(classifier.classify(new Error("boom"))).toEqual(NOT_RETRYABLE);
        expect(classifier.classify("boom")).toEqual(NOT_RETRYABLE);
    });

    it("adds the configured codes and statuses to the defaults", () => {
        const customClassifier = new ErrorClassifier({
            retryableErrors: ["ECUSTOM"],
            retryableStatusCodes: [418],
        });

        expect(customClassifier.classify(systemError("ECUSTOM"))).toEqual(
            TRANSIENT,
        );
        expect(
            customClassifier.classify(new HttpResponseError(httpResponse(418))),
        ).toEqual(TRANSIENT);
        expect(customClassifier.classify(systemError("ECONNRESET"))).toEqual(
            TRANSIENT,
        );
        expect(classifier.classify(systemError("ECUSTOM"))).toEqual(
            NOT_RETRYABLE,
        );
    });
});

describe("ErrorClassifier.wrap", () => {
    const classifier = new ErrorClassifier();

    it("returns a ResilienceError unchanged", () => {
        const error = new CustomTimeoutError();

        expect(classifier.wrap(error, NOT_RETRYABLE)).toBe(error);
    });

    it("applies the given classification to the wrapped error", () => {
        const error = new Error("aborted", { cause: "reason" });

        expect(classifier.wrap(error, TRANSIENT)).toMatchObject({
            message: "aborted",
            code: "ERR_UNEXPECTED_ERROR",
            ...TRANSIENT,
            cause: error,
            httpStatus: null,
        });
    });
});

describe("ErrorClassifier.toResilienceError", () => {
    const classifier = new ErrorClassifier();

    it("wraps a thrown HttpResponseError with its status", () => {
        const error = new HttpResponseError(
            httpResponse(503, "Service Unavailable"),
        );

        expect(classifier.toResilienceError(error)).toMatchObject({
            message: "HTTP 503 Service Unavailable",
            code: "Service Unavailable",
            ...TRANSIENT,
            httpStatus: 503,
            cause: error,
        });
    });

    it("keeps a non-retryable HTTP status on the error", () => {
        const error = new HttpResponseError(httpResponse(404, "Not Found"));

        expect(classifier.toResilienceError(error)).toMatchObject({
            ...NOT_RETRYABLE,
            httpStatus: 404,
        });
    });

    it("supports the legacy Response cause convention", () => {
        const error = new Error("upstream", {
            cause: httpResponse(502, "Bad Gateway"),
        });

        expect(classifier.toResilienceError(error)).toMatchObject({
            code: "Bad Gateway",
            ...TRANSIENT,
            httpStatus: 502,
            cause: error,
        });
    });

    it("uses ERR_UNEXPECTED_ERROR without an HTTP response", () => {
        const error = systemError("ECONNRESET");

        expect(classifier.toResilienceError(error)).toMatchObject({
            message: "network",
            code: "ERR_UNEXPECTED_ERROR",
            ...TRANSIENT,
            httpStatus: null,
            cause: error,
        });
    });

    it("returns a ResilienceError unchanged", () => {
        const error = new CustomTimeoutError();

        expect(classifier.toResilienceError(error)).toBe(error);
    });

    it("converts a non-Error value", () => {
        const error = classifier.toResilienceError({ reason: "stop" });

        expect(error).toBeInstanceOf(ResilienceError);
        expect(error).toMatchObject({
            message: '{"reason":"stop"}',
            ...NOT_RETRYABLE,
        });
    });

    it("converts a value that cannot be serialized", () => {
        const circular: Record<string, unknown> = {};
        circular.self = circular;

        expect(classifier.toResilienceError(circular).message).toBe("");
    });
});
