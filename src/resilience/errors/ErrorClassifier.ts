import type { ErrorClassification } from "../types";
import { HttpResponseError } from "./HttpResponseError";
import { ResilienceError, ResilienceErrorCodes } from "./ResilienceError";

export type HttpResponseLike = Pick<
    Response,
    "status" | "statusText" | "headers"
>;

export interface ErrorClassifierOptions {
    readonly retryableErrors?: ReadonlyArray<string>;
    readonly retryableStatusCodes?: ReadonlyArray<number>;
}

const NOT_RETRYABLE: ErrorClassification = {
    isRetryable: false,
    isCircuitBreakerFailure: false,
};
const TRANSIENT: ErrorClassification = {
    isRetryable: true,
    isCircuitBreakerFailure: true,
};

export class ErrorClassifier {
    static readonly DEFAULT_RETRYABLE_ERRORS: ReadonlyArray<string> = [
        "ETIMEDOUT",
        "ECONNRESET",
        "ECONNREFUSED",
        "EPIPE",
        "ENOTFOUND",
        "ENETUNREACH",
        "EAI_AGAIN",
    ];
    static readonly DEFAULT_RETRYABLE_STATUS_CODES: ReadonlyArray<number> = [
        408, 429, 500, 502, 503, 504,
    ];
    static readonly DEFAULT = new ErrorClassifier();

    readonly #retryableErrors: ReadonlySet<string>;
    readonly #retryableStatusCodes: ReadonlySet<number>;

    constructor(options: ErrorClassifierOptions = {}) {
        this.#retryableErrors = new Set([
            ...ErrorClassifier.DEFAULT_RETRYABLE_ERRORS,
            ...(options.retryableErrors ?? []),
        ]);
        this.#retryableStatusCodes = new Set([
            ...ErrorClassifier.DEFAULT_RETRYABLE_STATUS_CODES,
            ...(options.retryableStatusCodes ?? []),
        ]);
    }

    classify(value: unknown): ErrorClassification {
        if (value instanceof ResilienceError) {
            return {
                isRetryable: value.isRetryable,
                isCircuitBreakerFailure: value.isCircuitBreakerFailure,
            };
        }
        const status = ErrorClassifier.findHttpResponse(value)?.status;
        if (status != null && this.#retryableStatusCodes.has(status)) {
            return TRANSIENT;
        }
        const code = ErrorClassifier.#findCauseCode(value);
        if (code != null && this.#retryableErrors.has(code)) {
            return TRANSIENT;
        }
        return NOT_RETRYABLE;
    }

    wrap(error: Error, classification: ErrorClassification): ResilienceError {
        if (error instanceof ResilienceError) return error;
        const response = ErrorClassifier.findHttpResponse(error);
        return new ResilienceError({
            message: error.message,
            code: response?.statusText ?? ResilienceErrorCodes.UNEXPECTED_ERROR,
            isRetryable: classification.isRetryable,
            isCircuitBreakerFailure: classification.isCircuitBreakerFailure,
            cause: error,
            httpStatus: response?.status ?? null,
        });
    }

    toResilienceError(value: unknown): ResilienceError {
        const error = ErrorClassifier.#ensureError(value);
        return this.wrap(error, this.classify(error));
    }

    static findHttpResponse(value: unknown): HttpResponseLike | null {
        if (ErrorClassifier.#isHttpResponse(value)) return value;
        if (
            value instanceof Error &&
            ErrorClassifier.#isHttpResponse(value.cause)
        ) {
            return value.cause;
        }
        return null;
    }

    static #isHttpResponse(value: unknown): value is HttpResponseLike {
        return value instanceof HttpResponseError || value instanceof Response;
    }

    static #findCauseCode(value: unknown): string | null {
        const cause = value instanceof Error ? value.cause : null;
        if (
            typeof cause === "object" &&
            cause != null &&
            Object.hasOwn(cause, "code") &&
            "code" in cause &&
            typeof cause.code === "string"
        ) {
            return cause.code;
        }
        return null;
    }

    static #ensureError(value: unknown): Error {
        if (value instanceof Error) return value;
        try {
            return new Error(JSON.stringify(value));
        } catch {
            return new Error("");
        }
    }
}
