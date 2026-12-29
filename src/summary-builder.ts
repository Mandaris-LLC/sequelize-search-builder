import { BuilderAbstract } from "./builder-abstract";

/** The request asked for something the builder will not turn into a query. Answer it with a 400. */
export class InvalidRequestError extends Error {
    readonly status = 400;

    constructor(message: string) {
        super(message);
        this.name = 'InvalidRequestError';
    }
}

/** The only functions a total may use. The name goes into the SQL as it is, so nothing else is let through. */
export const SUMMARY_FUNCTIONS = ['count', 'sum', 'min', 'max', 'avg'];

const COLUMN_PATH = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;

/** Throws unless a total names one of the allowed functions and a plain column. */
export function assertSummary(field: unknown, fn: unknown) {
    if (typeof fn !== 'string' || !SUMMARY_FUNCTIONS.includes(fn)) {
        throw new InvalidRequestError(`summaryType must be one of: ${SUMMARY_FUNCTIONS.join(', ')}`);
    }
    if (typeof field !== 'string' || !COLUMN_PATH.test(field)) {
        throw new InvalidRequestError('The selector of a summary must be a column name');
    }
}

export class SummaryBuilder extends BuilderAbstract {

    getQuery(key = 'totalSummary') {
        const { request } = this;
        const summaries = request[key] as { selector: string, summaryType: string }[]
        if (!Array.isArray(summaries)) {
            return {};
        }
        return summaries?.reduce((prev, summary) => {
            const name = this.Model.name
            assertSummary(summary?.selector, summary?.summaryType);
            prev[summary.selector] = {
                field: `${name}.${summary.selector}`,
                function: summary.summaryType,
            }
            return prev;
        }, {} as { [key: string]: { field: string, function: string } }) || {}
    }

}
