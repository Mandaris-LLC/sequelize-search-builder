/* global describe it */
/**
 * runSequelizeFilter: which joins the count and the primary key query of a page keep.
 * The model is a stand-in that records what it is asked, with the few statics of a
 * Sequelize model the runner calls. No database.
 */
const { expect } = require('chai');
const { runSequelizeFilter } = require('../dist/run-sequelize-filter');

const copy = (includes) => includes.map((include) => ({ ...include, include: include.include ? copy(include.include) : undefined }));

// The includes of a typical admin scope: three optional ones, one of them nested, and one that filters.
const defaultIncludes = () => [
    { as: 'athlete' },
    { as: 'team' },
    { as: 'game', include: [{ as: 'home_team' }] },
    { as: 'owner', required: true },
];

function standIn({ failReduced = false, dialect = 'mysql', scopeIncludes = defaultIncludes } = {}) {
    const asked = [];
    const keyQueries = [];
    const totals = [];
    const names = (includes = []) => includes.map((include) => (include.include && include.include.length ? `${include.as}(${names(include.include)})` : include.as)).join(',');
    const make = (scoped) => ({
        name: 'Item',
        primaryKeyField: 'id',
        rawAttributes: { id: {}, created_at: {}, status: { field: 'item_status' } },
        _scope: scoped ? { include: scopeIncludes() } : {},
        sequelize: { col: (col) => ({ col }), fn: (fn, ...args) => ({ fn, args }), constructor: {}, options: { dialect } },
        _injectScope(options) {
            if (scoped) {
                // As Sequelize does: what the options name already stays, the scope adds the rest.
                const named = (options.include || []).map((include) => include.as);
                // eslint-disable-next-line no-param-reassign
                options.include = [...(options.include || []), ...copy(scopeIncludes()).filter((include) => !named.includes(include.as))];
            }
        },
        _conformIncludes() {},
        _expandIncludeAll() {},
        _validateIncludedElements() {},
        runHooks: () => Promise.resolve(),
        unscoped: () => make(false),
        findAll(options) {
            const keys = Array.isArray(options.attributes) && Array.isArray(options.attributes[0]);
            if (keys) {
                asked.push({ query: 'keys', scoped, joins: names(options.include) });
                keyQueries.push(options);
                if (failReduced && !scoped) {
                    return Promise.reject(new Error("Unknown column 'name' in 'where clause'"));
                }
                return Promise.resolve([{ key: 1 }, { key: 2 }]);
            }
            asked.push({ query: 'rows', scoped, where: options.where });
            return Promise.resolve([{ id: 1 }, { id: 2 }]);
        },
        aggregate(column, fn, options) {
            if (fn !== 'count') {
                totals.push(options);
                return Promise.resolve(7);
            }
            const copyOptions = { ...options };
            this._injectScope(copyOptions);
            asked.push({ query: 'count', scoped, column, distinct: Boolean(options.distinct), joins: names(copyOptions.include) });
            if (failReduced && !scoped) {
                return Promise.reject(new Error("Unknown column 'name' in 'where clause'"));
            }
            return Promise.resolve(2);
        },
    });
    return { Model: make(true), asked, keyQueries, totals, of: (query) => asked.filter((entry) => entry.query === query) };
}

describe('runSequelizeFilter', () => {
    describe('joins of the count and the primary key query', () => {
        it('keeps only the join that filters when the where and the order name no joined table', async () => {
            const { Model, of } = standIn();
            const result = await runSequelizeFilter(Model, { where: { status: 'open' }, order: [['created_at', 'DESC']], limit: 50 });

            expect(of('keys').map((entry) => entry.joins)).to.deep.equal(['owner']);
            expect(of('count').map((entry) => entry.joins)).to.deep.equal(['owner']);
            // The rows of the page are loaded by key, on the scoped model, so every column a grid shows is there.
            expect(of('rows')).to.deep.equal([{ query: 'rows', scoped: true, where: { id: [1, 2] } }]);
            expect(result.count).to.equal(2);
        });

        it('keeps a join the where names, as a $path$ key or inside raw SQL', async () => {
            const byKey = standIn();
            await runSequelizeFilter(byKey.Model, { where: { '$athlete.name$': 'Ada' }, limit: 50 });
            expect(byKey.of('keys')[0].joins).to.equal('athlete,owner');
            expect(byKey.of('count')[0].joins).to.equal('athlete,owner');

            const raw = standIn();
            await runSequelizeFilter(raw.Model, { where: { [Symbol.for('and')]: [{ val: '`team`.`name` LIKE \'%a%\'' }] }, limit: 50 });
            expect(raw.of('keys')[0].joins).to.equal('team,owner');
        });

        it('keeps a join the order names for the keys, with all below it, and leaves it out of the count', async () => {
            const { Model, of } = standIn();
            await runSequelizeFilter(Model, { where: {}, order: [['game', 'home_team', 'name', 'DESC']], limit: 50 });

            expect(of('keys')[0].joins).to.equal('game(home_team),owner');
            expect(of('count')[0].joins).to.equal('owner');
        });

        it('keeps a parent whose nested join is named', async () => {
            const { Model, of } = standIn();
            await runSequelizeFilter(Model, { where: { '$game.home_team.name$': 'Aces' }, limit: 50 });
            expect(of('keys')[0].joins).to.equal('game(home_team),owner');
        });

        it('keeps every join when an order entry names a model, which has no text to go by', async () => {
            const { Model, of } = standIn();
            class Athlete {}
            await runSequelizeFilter(Model, { where: {}, order: [[Athlete, 'name', 'ASC']], limit: 50 });
            expect(of('keys')[0]).to.deep.equal({ query: 'keys', scoped: true, joins: 'athlete,team,game(home_team),owner' });
        });

        it('runs the query with every join when the reduced one fails', async () => {
            const { Model, of } = standIn({ failReduced: true });
            const result = await runSequelizeFilter(Model, { where: { status: 'open' }, limit: 50 });

            expect(of('keys').map((entry) => entry.scoped)).to.deep.equal([false, true]);
            expect(of('keys')[1].joins).to.equal('athlete,team,game(home_team),owner');
            expect(of('count').map((entry) => entry.scoped)).to.deep.equal([false, true]);
            expect(result.rows).to.have.length(2);
        });
    });

    describe('the primary key query of a page', () => {
        const category = { primaryKeyAttribute: 'id', rawAttributes: { name: {} } };
        const belongsTo = () => [{ as: 'category', required: true, model: category, association: { associationType: 'BelongsTo', targetKey: 'id', target: category } }];
        const hasMany = () => [{ as: 'tags', required: true, model: { rawAttributes: { label: { field: 'tag_label' } } }, association: { associationType: 'HasMany' } }];
        const order = [['status', 'desc'], ['created_at', 'ASC']];

        it('keeps the order and does not group when no join can repeat a row', async () => {
            const { Model, keyQueries } = standIn({ scopeIncludes: belongsTo });
            await runSequelizeFilter(Model, { where: {}, order, limit: 50 });

            expect(keyQueries[0].attributes).to.deep.equal([[{ col: 'Item.id' }, 'key']]);
            expect(keyQueries[0].group).to.equal(undefined);
            expect(keyQueries[0].order).to.deep.equal(order);
        });

        it('groups by the key and orders by one value per key when a join can repeat a row', async () => {
            const { Model, keyQueries } = standIn({ scopeIncludes: hasMany });
            const raw = { val: 'RAND()' };
            await runSequelizeFilter(Model, { where: {}, order: [...order, ['tags', 'label', 'desc'], raw], limit: 50 });

            expect(keyQueries[0].group).to.deep.equal([{ col: 'Item.id' }]);
            expect(keyQueries[0].order).to.deep.equal([
                [{ fn: 'MAX', args: [{ col: 'Item.item_status' }] }, 'desc'],
                [{ fn: 'MIN', args: [{ col: 'Item.created_at' }] }, 'ASC'],
                [{ fn: 'MAX', args: [{ col: 'tags.tag_label' }] }, 'desc'],
                raw,
            ]);
        });

        it("leaves the model's own columns as they are on Postgres", async () => {
            const { Model, keyQueries } = standIn({ dialect: 'postgres', scopeIncludes: hasMany });
            await runSequelizeFilter(Model, { where: {}, order: [...order, ['tags', 'label', 'asc']], limit: 50 });

            expect(keyQueries[0].order).to.deep.equal([...order, [{ fn: 'MIN', args: [{ col: 'tags.tag_label' }] }, 'asc']]);
        });
    });

    it('leaves the columns of the joins out of a total', async () => {
        const { Model, totals } = standIn();
        const result = await runSequelizeFilter(Model, { limit: 50 }, { total: { field: 'Item.total', function: 'sum' } });

        expect(totals[0].includeIgnoreAttributes).to.equal(false);
        expect(result.summary).to.deep.equal([7]);
    });

    describe('count without joins', () => {
        it('is a plain count, not a distinct one, when no join is left', async () => {
            const asked = [];
            const Model = {
                name: 'Tag',
                primaryKeyField: 'id',
                _scope: {},
                sequelize: { col: (col) => ({ col }), constructor: {}, options: { dialect: 'mysql' } },
                _injectScope() {},
                _conformIncludes() {},
                runHooks: () => Promise.resolve(),
                unscoped() { return this; },
                findAll: () => Promise.resolve([]),
                aggregate(column, fn, options) {
                    asked.push({ column, distinct: Boolean(options.distinct) });
                    return Promise.resolve(511007);
                },
            };
            const result = await runSequelizeFilter(Model, { where: {}, limit: 50 });

            expect(asked).to.deep.equal([{ column: '*', distinct: false }]);
            expect(result.count).to.equal(511007);
        });
    });
});
