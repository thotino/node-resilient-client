import { describe, expect, it, vi } from "vitest";
import type { ErrorClassifier } from "../errors/ErrorClassifier";
import { HttpResponseError } from "../errors/HttpResponseError";
import { ResultInspector } from "../ResultInspector";

function createClassifier(classification: {
    isRetryable: boolean;
    isCircuitBreakerFailure: boolean;
}) {
    const classify = vi.fn<ErrorClassifier["classify"]>(() => classification);
    return { classify, classifier: { classify } as unknown as ErrorClassifier };
}

const TRANSIENT = { isRetryable: true, isCircuitBreakerFailure: true };
const NOT_RETRYABLE = { isRetryable: false, isCircuitBreakerFailure: false };

describe("ResultInspector.toError", () => {
    it("lets a successful response through without classifying it", () => {
        const { classify, classifier } = createClassifier(TRANSIENT);

        expect(
            ResultInspector.toError(new Response("ok"), classifier),
        ).toBeNull();
        expect(classify).not.toHaveBeenCalled();
    });

    it("turns a transient response into an HttpResponseError", () => {
        const { classify, classifier } = createClassifier(TRANSIENT);
        const response = new Response(null, { status: 503 });

        const error = ResultInspector.toError(response, classifier);

        expect(classify).toHaveBeenCalledWith(response);
        expect(error).toBeInstanceOf(HttpResponseError);
        expect(error).toMatchObject({ status: 503 });
    });

    it("turns a response counted as a breaker failure into an error", () => {
        const { classifier } = createClassifier({
            isRetryable: false,
            isCircuitBreakerFailure: true,
        });

        expect(
            ResultInspector.toError(
                new Response(null, { status: 500 }),
                classifier,
            ),
        ).toBeInstanceOf(HttpResponseError);
    });

    it("lets a non-transient response through with a readable body", async () => {
        const { classifier } = createClassifier(NOT_RETRYABLE);
        const response = new Response("not found", { status: 404 });

        expect(ResultInspector.toError(response, classifier)).toBeNull();
        await expect(response.text()).resolves.toBe("not found");
    });

    it("lets a value that is not a response through", () => {
        const { classify, classifier } = createClassifier(TRANSIENT);

        expect(ResultInspector.toError({ ok: false }, classifier)).toBeNull();
        expect(classify).not.toHaveBeenCalled();
    });

    it("returns the error produced by the custom inspection", () => {
        const { classifier } = createClassifier(NOT_RETRYABLE);
        const busyError = new Error("busy");
        const inspectResult = vi.fn(() => busyError);
        const result = { ok: false };

        expect(ResultInspector.toError(result, classifier, inspectResult)).toBe(
            busyError,
        );
        expect(inspectResult).toHaveBeenCalledWith(result);
    });

    it("lets the result through when the custom inspection returns null", () => {
        const { classifier } = createClassifier(NOT_RETRYABLE);
        const inspectResult = vi.fn(() => null);

        expect(
            ResultInspector.toError("ok", classifier, inspectResult),
        ).toBeNull();
        expect(inspectResult).toHaveBeenCalledWith("ok");
    });

    it("skips the custom inspection for a transient response", () => {
        const { classifier } = createClassifier(TRANSIENT);
        const inspectResult = vi.fn(() => null);

        ResultInspector.toError(
            new Response(null, { status: 503 }),
            classifier,
            inspectResult,
        );

        expect(inspectResult).not.toHaveBeenCalled();
    });
});
