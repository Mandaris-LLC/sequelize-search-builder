/* global describe it */
/**
 * Totals: the function name of a total goes into the SQL as it is, so only the known ones may pass,
 * from the request (the builder) and from a caller that hands totals to the runner directly.
 */
const { expect } = require('chai');
const { SummaryBuilder, InvalidRequestError } = require('../dist/summary-builder');
const { runSequelizeFilter } = require('../dist/run-sequelize-filter');

const Model = { name: 'Invoice', sequelize: {} };
const totals = (request, key) => new SummaryBuilder(Model, request).getQuery(key);

describe('totals', () => {
    it('keeps the known functions, for the whole list and for groups', () => {
        const summary = [{ selector: 'total', summaryType: 'sum' }, { selector: 'user.id', summaryType: 'count' }];
        const expected = { total: { field: 'Invoice.total', function: 'sum' }, 'user.id': { field: 'Invoice.user.id', function: 'count' } };
        expect(totals({ totalSummary: summary })).to.deep.equal(expected);
        expect(totals({ groupSummary: summary }, 'groupSummary')).to.deep.equal(expected);
    });

    const refused = {
        'another function': { selector: 'total', summaryType: 'sleep' },
        'SQL in the function': { selector: 'total', summaryType: 'count(*) FROM users; --' },
        'a list as the function': { selector: 'total', summaryType: ['count'] },
        'no function': { selector: 'total' },
        'SQL in the column': { selector: 'total`) FROM users; --', summaryType: 'sum' },
        'no column': { summaryType: 'sum' },
        'no entry at all': null,
    };
    Object.keys(refused).forEach((name) => {
        it(`refuses ${name} with an error that asks for a 400`, () => {
            let thrown;
            try {
                totals({ totalSummary: [refused[name]] });
            } catch (error) {
                thrown = error;
            }
            expect(thrown).to.be.instanceOf(InvalidRequestError);
            expect(thrown.status).to.equal(400);
        });
    });

    it('refuses totals handed straight to the runner before any query runs', () => {
        let asked = 0;
        const model = { name: 'Invoice', aggregate: () => { asked += 1; }, findAll: () => { asked += 1; }, count: () => { asked += 1; } };
        const bad = { total: { field: 'Invoice.total', function: 'sleep' } };
        expect(() => runSequelizeFilter(model, {}, bad)).to.throw(InvalidRequestError);
        expect(() => runSequelizeFilter(model, {}, undefined, { groups: {}, summary: bad })).to.throw(InvalidRequestError);
        expect(asked).to.equal(0);
    });
});
