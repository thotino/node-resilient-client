export interface Logger {
    debug(message: string, meta?: Record<string, unknown>): void;
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
    error(message: string, meta?: Record<string, unknown>): void;
}

/**
 * Internal Null Object used when no logger is injected: the library stays silent.
 */
export const noopLogger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
};
