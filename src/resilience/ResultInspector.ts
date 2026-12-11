import type { ErrorClassifier } from "./errors/ErrorClassifier";
import { HttpResponseError } from "./errors/HttpResponseError";

export type InspectResult = (result: unknown) => Error | null;

export class ResultInspector {
    static toError(
        result: unknown,
        classifier: ErrorClassifier,
        inspectResult?: InspectResult,
    ): Error | null {
        if (ResultInspector.#isTransientResponse(result, classifier)) {
            return new HttpResponseError(result);
        }
        return inspectResult?.(result) ?? null;
    }

    static #isTransientResponse(
        result: unknown,
        classifier: ErrorClassifier,
    ): result is Response {
        if (!(result instanceof Response) || result.ok) return false;
        const classification = classifier.classify(result);
        return (
            classification.isRetryable || classification.isCircuitBreakerFailure
        );
    }
}
