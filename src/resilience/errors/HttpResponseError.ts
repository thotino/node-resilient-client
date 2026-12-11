export class HttpResponseError extends Error {
    readonly status: number;
    readonly statusText: string;
    readonly headers: Headers;
    readonly url: string;

    constructor(response: Response) {
        super(`HTTP ${response.status} ${response.statusText}`.trim());
        this.status = response.status;
        this.statusText = response.statusText;
        this.headers = new Headers(response.headers);
        this.url = response.url;
        HttpResponseError.#releaseBody(response);
    }

    static #releaseBody(response: Response) {
        if (response.bodyUsed || response.body == null) return;
        response.body.cancel().catch(() => {});
    }
}
