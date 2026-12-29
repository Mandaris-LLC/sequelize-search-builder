import { BuilderAbstract } from "./builder-abstract";
/** The request asked for something the builder will not turn into a query. Answer it with a 400. */
export declare class InvalidRequestError extends Error {
    readonly status = 400;
    constructor(message: string);
}
/** The only functions a total may use. The name goes into the SQL as it is, so nothing else is let through. */
export declare const SUMMARY_FUNCTIONS: string[];
/** Throws unless a total names one of the allowed functions and a plain column. */
export declare function assertSummary(field: unknown, fn: unknown): void;
export declare class SummaryBuilder extends BuilderAbstract {
    getQuery(key?: string): {
        [key: string]: {
            field: string;
            function: string;
        };
    };
}
