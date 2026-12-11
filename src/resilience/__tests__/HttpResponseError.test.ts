import { describe, expect, it } from "vitest";
import { HttpResponseError } from "../errors/HttpResponseError";

function serviceUnavailable(body: string | null = "busy") {
    return new Response(body, {
        status: 503,
        statusText: "Service Unavailable",
        headers: { "retry-after": "2" },
    });
}

describe("HttpResponseError", () => {
    it("copies the status, status text and headers of the response", () => {
        const error = new HttpResponseError(serviceUnavailable());

        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({
            message: "HTTP 503 Service Unavailable",
            status: 503,
            statusText: "Service Unavailable",
            url: "",
        });
        expect(error.headers.get("retry-after")).toBe("2");
    });

    it("trims the message when the status text is empty", () => {
        const error = new HttpResponseError(
            new Response(null, { status: 502 }),
        );

        expect(error.message).toBe("HTTP 502");
    });

    it("keeps its own copy of the headers", () => {
        const response = serviceUnavailable();
        const error = new HttpResponseError(response);

        response.headers.set("retry-after", "60");

        expect(error.headers.get("retry-after")).toBe("2");
    });

    it("cancels an unread body to release the connection", () => {
        const response = serviceUnavailable();
        expect(response.bodyUsed).toBe(false);

        new HttpResponseError(response);

        expect(response.bodyUsed).toBe(true);
    });

    it("accepts a response whose body was already read", async () => {
        const response = serviceUnavailable();
        await response.text();

        expect(() => new HttpResponseError(response)).not.toThrow();
    });

    it("accepts a response whose body is locked by a reader", () => {
        const response = serviceUnavailable();
        response.body?.getReader();

        expect(() => new HttpResponseError(response)).not.toThrow();
    });
});
