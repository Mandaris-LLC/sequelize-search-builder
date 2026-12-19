# Admin integration (DevExtreme DataSource)

A DevExtreme `CustomStore` that drives a server built as in [nestjs.md](nestjs.md). The grid does filtering, search, sorting, paging, grouping and summaries on the server; the store only translates DevExtreme's `loadOptions` into the builder's query grammar.

This is a cleaned-up version of `createSource` in `tr-marketplace-admin/src/util/dataSource.ts`, without that project's auth refresh, demo data and hologram-URL handling.

Needs `devextreme` (written against 23.2) and `qs`.

## The store

```ts
// util/data-source.ts
import CustomStore from 'devextreme/data/custom_store';
import * as qs from 'qs';

type DxFilter = any[];

// DevExtreme filter operators the builder doesn't know under the same name
const OPERATOR_ALIASES: Record<string, string> = {
    anyof: 'in',
    noneof: 'notIn'
};

function toCondition(condition: DxFilter): Record<string, any> {
    // ['field', value] is shorthand for ['field', '=', value]
    const [field, operator, value] = condition.length === 2 ? [condition[0], '=', condition[1]] : condition;
    if (field === '_q') {
        return { _q: value };
    }
    // the builder reads the string 'null' as IS NULL / IS NOT NULL
    const serialized = value === null ? 'null' : value;
    return { [field]: { [OPERATOR_ALIASES[operator] ?? operator]: serialized } };
}

/**
 * DevExtreme filter expression to the builder's `filter` param:
 *   ['status', '=', 'paid']                      { status: { '=': 'paid' } }
 *   [['a', '>', 1], 'and', ['b', '<', 5]]        { and: [{ a: { '>': 1 } }, { b: { '<': 5 } }] }
 *   ['!', ['status', '=', 'void']]               { not: { status: { '=': 'void' } } }
 *   ['_q', 'contains', 'jordan']                 { _q: 'jordan' }
 */
export function toSearchBuilderFilter(filter?: DxFilter | null): Record<string, any> {
    if (!filter || filter.length === 0) {
        return {};
    }
    if (filter[0] === '!') {
        return { not: toSearchBuilderFilter(filter[1]) };
    }
    if (typeof filter[0] === 'string') {
        return toCondition(filter);
    }
    const clauses = filter.filter((part) => Array.isArray(part));
    if (clauses.length === 1) {
        return toSearchBuilderFilter(clauses[0]);
    }
    // a group without an explicit operator is an implicit 'and'
    const operator = filter.includes('or') ? 'or' : 'and';
    return { [operator]: clauses.map((clause) => toSearchBuilderFilter(clause)) };
}

// Lookups and SelectBoxes search with searchExpr/searchValue instead of filter
function withSearchExpr(loadOptions: any): DxFilter | undefined {
    const { filter, searchExpr, searchValue, searchOperation = 'contains' } = loadOptions;
    if (!searchExpr || !searchValue) {
        return filter;
    }
    const search: DxFilter = [];
    for (const field of [searchExpr].flat()) {
        if (search.length) {
            search.push('or');
        }
        search.push([field, searchOperation, searchValue]);
    }
    return filter ? [filter, 'and', search] : search;
}

function toOrder(sort: any): Record<string, 'asc' | 'desc'> {
    const order: Record<string, 'asc' | 'desc'> = {};
    for (const descriptor of [sort ?? []].flat()) {
        if (typeof descriptor === 'string') {
            order[descriptor] = 'asc';
        } else if (typeof descriptor?.selector === 'string') {
            order[descriptor.selector] = descriptor.desc ? 'desc' : 'asc';
        }
    }
    return order;
}

async function parseResponse(response: Response) {
    const body = await response.json();
    if (!response.ok) {
        // CustomStore shows a thrown string in the grid's error row
        throw body.message;
    }
    return body;
}

export interface CreateSourceOptions {
    /** Primary key field. Default: 'id' */
    key?: string;
    /** Sent with every load, e.g. { deleted: true } or { searchColumns: ['name', 'sku'] } */
    params?: Record<string, unknown>;
    /** Extra fetch options, e.g. an Authorization header. Called per request. */
    init?: () => RequestInit;
}

export function createSource(url: string, options: CreateSourceOptions = {}) {
    const { key = 'id', params = {}, init = (): RequestInit => ({}) } = options;

    const request = async (input: string, requestInit: RequestInit = {}) => {
        const base = init();
        const response = await fetch(input, {
            credentials: 'include',
            ...base,
            ...requestInit,
            headers: { 'content-type': 'application/json', ...base.headers, ...requestInit.headers }
        });
        return parseResponse(response);
    };

    return new CustomStore({
        key,

        load(loadOptions) {
            const query = qs.stringify({
                // forwards group, groupSummary, totalSummary and isLoadingAll unchanged
                ...loadOptions,
                offset: loadOptions.skip,
                limit: loadOptions.take,
                order: toOrder(loadOptions.sort),
                filter: toSearchBuilderFilter(withSearchExpr(loadOptions)),
                ...params,
                // already translated above
                skip: undefined,
                take: undefined,
                sort: undefined,
                searchExpr: undefined,
                searchValue: undefined,
                searchOperation: undefined
            });
            return request(`${url}?${query}`);
        },

        byKey(id) {
            return request(`${url}/${encodeURIComponent(id)}`);
        },

        insert(values) {
            return request(url, { method: 'POST', body: JSON.stringify(values) });
        },

        update(id, values) {
            return request(`${url}/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(values) });
        },

        remove(id) {
            return request(`${url}/${encodeURIComponent(id)}`, { method: 'DELETE' });
        }
    });
}
```

`byKey`, `insert`, `update` and `remove` assume plain REST routes (`GET`, `POST`, `PATCH`, `DELETE` on `/:id`). Drop the ones your endpoint doesn't have.

`qs.stringify` serializes `Date` values with `toISOString()`, which the builder turns back into a `Date` for `DATE` columns.

## Using it in a grid

```tsx
import DataGrid, { Column, Export, FilterRow, HeaderFilter, Paging, RemoteOperations, Summary, TotalItem } from 'devextreme-react/data-grid';
import DataSource from 'devextreme/data/data_source';

import { createSource } from '../util/data-source';

const API_URL = import.meta.env.VITE_ADMIN_API_URL;

// Module level (or useMemo): a new store on every render reloads the grid
const invoices = new DataSource({
    store: createSource(`${API_URL}/admin/invoices`),
    // a fixed filter for this page, sent with every load
    filter: ['status', '<>', 'void']
});
const users = createSource(`${API_URL}/admin/users`);

export function InvoicesGrid() {
    return (
        <DataGrid dataSource={invoices} onToolbarPreparing={addSearchBox} height="calc(100vh - 200px)">
            <RemoteOperations filtering paging sorting summary grouping groupPaging />
            <FilterRow visible />
            <HeaderFilter visible />
            <Paging defaultPageSize={20} />
            <Export enabled />

            <Column dataField="number" />
            <Column dataField="status" groupIndex={0} />
            {/* filters through the association: buyer.email becomes an IN (subquery) on buyer_id */}
            <Column dataField="buyer.email" caption="Buyer" />
            {/* lookup loads its own list through the same mechanism */}
            <Column dataField="seller_id" caption="Seller" lookup={{ dataSource: users, valueExpr: 'id', displayExpr: 'email' }} />
            <Column dataField="total" dataType="number" format="currency" />
            <Column dataField="created_at" dataType="date" sortOrder="desc" />

            <Summary>
                <TotalItem column="total" summaryType="sum" valueFormat="currency" />
                <TotalItem column="number" summaryType="count" />
            </Summary>
        </DataGrid>
    );
}
```

- `RemoteOperations`: turn on only what the server runs. With plain `findAndCountAll` instead of the runner ([nestjs.md](nestjs.md#without-the-runner)), use `filtering paging sorting` only.
- Grid columns on associations (`buyer.email`) need the association in the server scope's `include` to display and to sort; filtering works either way.
- Export with "all data" sends `isLoadingAll=true`, and the server drops the limit.

## Search box

DevExtreme's built-in `searchPanel` builds a `contains` filter over the visible columns only. Use the server's `_q` instead, which searches every string, UUID and number column plus the default scope's associations. Replace the panel with a toolbar text box that adds `['_q', 'contains', value]` to the grid's filter, and keeps the filter that was there before:

```ts
import type { DataGridTypes } from 'devextreme-react/data-grid';
import debounce from 'lodash/debounce';

type GridWithBaseFilter = { baseFilter?: any[] | null; baseFilterSaved?: boolean };

export function addSearchBox(e: DataGridTypes.ToolbarPreparingEvent) {
    const grid = e.component;
    const stash = grid as unknown as GridWithBaseFilter;

    const applySearch = debounce((value: string) => {
        if (!stash.baseFilterSaved) {
            stash.baseFilter = grid.filter();
            stash.baseFilterSaved = true;
        }
        if (!value) {
            grid.filter(stash.baseFilter ?? null);
            return;
        }
        const search = ['_q', 'contains', value];
        grid.filter(stash.baseFilter ? [stash.baseFilter, 'and', search] : search);
    }, 450);

    e.toolbarOptions.items?.push({
        location: 'after',
        widget: 'dxTextBox',
        options: {
            mode: 'search',
            placeholder: 'Search',
            valueChangeEvent: 'keyup',
            onValueChanged: (event: { value: string }) => applySearch(event.value)
        }
    });
}
```

To narrow what `_q` searches on one page, pass `searchColumns`:

```ts
createSource(`${API_URL}/admin/invoices`, { params: { searchColumns: ['number', 'buyer.email', 'buyer.last_name'] } });
```

## Other params

Through `params`:

| Param | Effect |
|---|---|
| `deleted: true` | include soft-deleted rows |
| `searchColumns: [...]` | limit the columns `_q` searches |
| `dataField: [...]` | select and group by only these columns (distinct values) |
| `pagination: 'off'` | no limit or offset (handled by the decorator, not the builder) |

## Without DevExtreme

The server only needs the query string, so any client works. Build the same object and stringify it with `qs`:

```ts
const query = qs.stringify({
    filter: { and: [{ status: { '=': 'paid' } }, { _q: 'jordan' }] },
    order: { created_at: 'desc' },
    limit: 20,
    offset: 0
});
const { data, totalCount } = await fetch(`${API_URL}/admin/invoices?${query}`, { credentials: 'include' }).then((r) => r.json());
```
