# Sequelize Search Builder

Turns an HTTP query string (or a parsed `qs` object) into Sequelize `where`, `order`, `limit` and `offset` options, plus grouping and summary instructions for a DevExtreme DataGrid.

This is the Mandaris fork of [segemun/sequelize-search-builder](https://github.com/segemun/sequelize-search-builder). It has diverged a lot from upstream: the filter grammar, search across associations, grouping and summaries are all fork-only. Don't use the upstream docs.

- [Server integration (NestJS)](docs/nestjs.md): decorator, runner, response interceptor.
- [Admin integration (DevExtreme DataSource)](docs/admin-datasource.md): a `CustomStore` that talks to the server.

## Installation

The package is not on npm. Install it from GitHub (needs read access to `Mandaris-LLC/sequelize-search-builder`):

```bash
yarn add sequelize-search-builder@github:Mandaris-LLC/sequelize-search-builder
```

This tracks `master`. Changes on `master` stay backwards compatible, so `yarn upgrade sequelize-search-builder` is safe.

`dist/` is committed, so the package works without a build step on install. When you change `src/`, run `yarn build` and commit `dist/` with it.

### Requirements

- **Sequelize 6**, as a peer dependency (version range in `package.json`). The builder and the runner call private Model methods (`_injectScope`, `_conformIncludes`, `_expandIncludeAll`, `_validateIncludedElements`) and Sequelize's query generator, so check a Sequelize upgrade against a consuming project before relying on it.
- **MySQL or Postgres.** Both run in production through the marketplace API.
- `qs`, to parse on the server and serialize on the client.

## Quick start

```ts
import { SearchBuilder } from 'sequelize-search-builder';

const search = new SearchBuilder(Product, req.query, { 'filter-includes': true });

const products = await Product.findAll({
    where: search.getWhereQuery() ?? undefined,
    order: search.getOrderQuery() ?? undefined,
    limit: search.getLimitQuery() ?? undefined,
    offset: search.getOffsetQuery() ?? undefined
});
```

The second argument can also be a raw query string (`'?filter[name][=]=John'`); it is parsed with `qs` (depth 10000, parameter limit 100000).

`getWhereQuery()` and `getOrderQuery()` return `null` when the request has nothing for them. Convert to `undefined` before handing them to Sequelize.

## API

| Method | Returns | Source param |
|---|---|---|
| `getWhereQuery()` | Sequelize `where` object, or `null` | `filter` |
| `getOrderQuery()` | Sequelize `order` array, or `null` | `order` |
| `getLimitQuery()` | number, or `null` for no limit | `limit`, `isLoadingAll` |
| `getOffsetQuery()` | number, or `null` | `offset` |
| `getGroupQuery()` | `{ groups, summary }`, or `undefined` | `group`, `groupSummary` |
| `getSummaryQueries()` | `{ [selector]: { field, function } }` | `totalSummary` |
| `getAttributes()` | `string[]`, or `undefined` | `dataField` |
| `getParanoid()` | `false` to include soft-deleted rows, else `undefined` | `deleted` |
| `getFullQuery()` | `{ where, order, limit, offset }` | the four above |

`getGroupQuery()`, `getSummaryQueries()` and `getAttributes()` only describe what to compute. `runSequelizeFilter` runs them:

```ts
import { runSequelizeFilter } from 'sequelize-search-builder';

const result = await runSequelizeFilter(Invoice.scope('admin'), {
    attributes: search.getAttributes(),
    where: search.getWhereQuery() ?? undefined,
    order: search.getOrderQuery() ?? undefined,
    limit: search.getLimitQuery() ?? undefined,
    offset: search.getOffsetQuery() ?? undefined,
    paranoid: search.getParanoid()
}, search.getSummaryQueries(), search.getGroupQuery());
// { rows, count, summary }, or { groups, summary } when grouping
```

Or as a static method on every model, after one side-effect import at startup:

```ts
import 'sequelize-search-builder/register';

Invoice.scope('admin').runSequelizeFilter(options, summary, groupInfo);
```

What it does is described in [docs/nestjs.md](docs/nestjs.md#4-the-runner).

### Config

The third constructor argument overrides the defaults:

```ts
{
    logging: false,
    fields: {
        filter: 'filter',
        order: 'order',
        limit: 'limit',
        offset: 'offset',
        loadingAll: 'isLoadingAll'
    },
    'filter-includes': false,   // allow filtering and _q search through associations
    'default-limit': 10         // currently unused: no `limit` param means no limit
}
```

**The config is process-wide.** The constructor merges your config into the shared default object (lodash `merge` mutates it), so the first `new SearchBuilder(Model, query, { 'filter-includes': true })` turns association filtering on for every later builder in the process. Nested builders depend on this: they are created with an empty config and inherit `filter-includes` from the mutated default. Pass the same config everywhere, ideally from one helper (see the decorator in [docs/nestjs.md](docs/nestjs.md)).

## Query grammar

Examples show the parsed `req.query` object. On the wire it is whatever `qs.stringify` makes of it.

### Filter on a column

One operator per field:

```ts
{ filter: { status: { '=': 'active' } } }
// ?filter[status][=]=active
// where: { status: { [Op.eq]: 'active' } }
```

A bare value is plain equality: `{ filter: { status: 'active' } }`.

Values are coerced by column type: `BOOLEAN` becomes `value === 'true'`, `INTEGER` and `FLOAT` become `Number(value)`, `DATE` becomes `new Date(value)`, everything else is passed through.

| Operator | Alias | Result |
|---|---|---|
| `=` | `eq` | `Op.eq`. An array value becomes `Op.in`. The string `'null'` becomes `IS NULL` |
| `<>` | `ne` | `Op.ne`. The string `'null'` becomes `IS NOT NULL` |
| `>` `>=` `<` `<=` | `gt` `gte` `lt` `lte` | comparison |
| `in` | | `Op.in` (array, or qs object with numeric keys) |
| `notIn` | | `Op.notIn` |
| `between` | | `Op.between`, value is `[from, to]` |
| `is` | | `'null'` only: `IS NULL` |
| `not` | | `'null'` only: `IS NOT NULL` |
| `contains` | `like` | `LIKE '%value%'` (`%` and `_` in the value are escaped) |
| `notcontains` | | `NOT LIKE '%value%'` |
| `startswith` | | `LIKE 'value%'` |
| `endswith` | | `LIKE '%value'` |

A field with two operators (`{ age: { gt: 1, lt: 5 } }`) is not supported. Combine with `and` instead. Keys that are neither a column nor an association path are ignored.

### Compare against another column

A value starting with `$.` is a column reference:

```ts
{ filter: { paid_amount: { '<': '$.total_amount' } } }
// where: { paid_amount: { [Op.lt]: col('total_amount') } }
```

### and, or, not

```ts
{
    filter: {
        or: [
            { status: { '=': 'draft' } },
            { and: [{ status: { '=': 'active' } }, { total: { '>': '100' } }] }
        ]
    }
}

{ filter: { not: { status: { '=': 'cancelled' } } } }
```

Arrays can arrive as objects with numeric keys (`{ '0': ..., '1': ... }`) after a `qs` round trip; the builder accepts both. The upstream `_condition` key is not supported.

### Filter through associations

Needs `'filter-includes': true`. Use the association alias and a dot:

```ts
{ filter: { 'buyer.email': { contains: '@mandaris' } } }
// where: { buyer_id: { [Op.in]: literal('(SELECT id FROM users WHERE email LIKE ...)') } }
```

- Any direct association of the model can be used, not only those in its default scope.
- Deeper paths (`invoice.buyer.email`) only resolve when the nested include is part of the model's default scope.
- Each dotted filter becomes an `IN (subquery)` on the key, so the main query needs no include and pagination stays correct. `BelongsTo`, `HasOne`, `HasMany` and `BelongsToMany` are handled.
- `{ 'buyer.id': { is: 'null' } }` and `{ 'buyer.id': { not: 'null' } }` check the foreign key directly.
- Inside an `and` array, clauses on the same alias (`intakes.location_id`, `intakes.is_latest`) are merged into one subquery, so both must hold on the same associated row. Several `=` clauses on the same column collapse into `IN`. This merging handles one level (`alias.column`) only.

### Search: `_q`

```ts
{ filter: { _q: 'jordan' } }
```

Builds one `OR` over:

- every `STRING` column: `LIKE '%jordan%'` (`TEXT`, `ENUM` and `JSON` columns are skipped)
- every `UUID` or `CHAR(36)` column: exact match
- every `NUMBER`, `INTEGER` or `DECIMAL` column: exact match, only when the term is numeric
- with `filter-includes`, the same search on each association in the model's **default scope** (except `through` tables), as `IN (subquery)`. Each model is visited once, so association cycles stop.

Restrict the searched columns with a top-level `searchColumns` param:

```ts
{ searchColumns: ['name', 'sku', 'buyer.email'], filter: { _q: 'jordan' } }
```

Plain names apply to the root model, `alias.column` to that association. Once `searchColumns` is set, an association with no listed columns matches nothing.

`_q` can sit anywhere a filter clause can, for example `{ and: [{ status: { '=': 'active' } }, { _q: 'jordan' }] }`. That is what the admin search box sends.

### Order

```ts
{ order: { created_at: 'desc', 'buyer.last_name': 'asc' } }
// order: [['created_at', 'desc'], ['buyer', 'last_name', 'asc']]
```

A dotted key is an association path; the association has to be in the query's `include` for Sequelize to resolve it. When the first segment is a `JSON` column the key is kept whole (`['meta.score', 'desc']`).

### Pagination

- `limit` and `offset`: non-negative integers. Anything else is ignored.
- No `limit`, `limit=-1` or `isLoadingAll=true`: no limit. DevExtreme sets `isLoadingAll` when exporting all rows.

### Grouping and summaries (DevExtreme)

These params match DevExtreme's `loadOptions`, so a `CustomStore` can forward them unchanged:

```ts
{
    group: [{ selector: 'status', desc: 'false', isExpanded: 'false' }],
    groupSummary: [{ selector: 'total', summaryType: 'sum' }],
    totalSummary: [{ selector: 'total', summaryType: 'sum' }, { selector: 'id', summaryType: 'count' }]
}
```

- Group selectors without a dot are prefixed with the model name (`Invoice.status`).
- Summary functions go to SQL as-is (`sum`, `count`, `min`, `max`, `avg`). `count` counts distinct values.

### Other params

- `dataField`: one column name or an array. Returned by `getAttributes()`; the runner selects only those columns, groups by them and returns raw rows. Useful for distinct-value lists such as header filters and lookups. With `dataField` and no `limit` there is no limit. On a scope with `separate: true` includes, see the caveat in [docs/nestjs.md](docs/nestjs.md#4-the-runner).
- `deleted=true`: `getParanoid()` returns `false`, so soft-deleted rows are included.

## Security notes

The builder lets the caller filter, order and search on **any** column of the model and of any association reachable from it, including `$.column` references. Don't expose it on models with columns the caller must not see or probe (password hashes, tokens, other tenants' rows). Restrict what the caller may see with model scopes and the server's own `where`; the builder's conditions are added on top of those.

Values go through Sequelize's escaping. The association subqueries are generated by Sequelize's query generator and inlined as literals.

## Development

```bash
yarn
yarn build      # tsc: src/ to dist/
```

`test/` is the upstream test suite and does not run against the fork. Verify changes in a consuming project.
