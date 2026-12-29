"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SummaryBuilder = exports.assertSummary = exports.SUMMARY_FUNCTIONS = exports.InvalidRequestError = void 0;
const builder_abstract_1 = require("./builder-abstract");
/** The request asked for something the builder will not turn into a query. Answer it with a 400. */
class InvalidRequestError extends Error {
    constructor(message) {
        super(message);
        this.status = 400;
        this.name = 'InvalidRequestError';
    }
}
exports.InvalidRequestError = InvalidRequestError;
/** The only functions a total may use. The name goes into the SQL as it is, so nothing else is let through. */
exports.SUMMARY_FUNCTIONS = ['count', 'sum', 'min', 'max', 'avg'];
const COLUMN_PATH = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;
/** Throws unless a total names one of the allowed functions and a plain column. */
function assertSummary(field, fn) {
    if (typeof fn !== 'string' || !exports.SUMMARY_FUNCTIONS.includes(fn)) {
        throw new InvalidRequestError(`summaryType must be one of: ${exports.SUMMARY_FUNCTIONS.join(', ')}`);
    }
    if (typeof field !== 'string' || !COLUMN_PATH.test(field)) {
        throw new InvalidRequestError('The selector of a summary must be a column name');
    }
}
exports.assertSummary = assertSummary;
class SummaryBuilder extends builder_abstract_1.BuilderAbstract {
    getQuery(key = 'totalSummary') {
        const { request } = this;
        const summaries = request[key];
        if (!Array.isArray(summaries)) {
            return {};
        }
        return summaries?.reduce((prev, summary) => {
            const name = this.Model.name;
            assertSummary(summary?.selector, summary?.summaryType);
            prev[summary.selector] = {
                field: `${name}.${summary.selector}`,
                function: summary.summaryType,
            };
            return prev;
        }, {}) || {};
    }
}
exports.SummaryBuilder = SummaryBuilder;
