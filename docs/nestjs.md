# Server integration (NestJS)

How the marketplace API (`tr-marketplace-api`) wires the builder into its admin endpoints. Copy these pieces into a new project; together they give you list endpoints a DevExtreme DataGrid can drive directly: filtering, search, sorting, paging, grouping and summaries.

The flow for one request:

```
GET /admin/invoices?filter[...]&order[...]&limit=20&offset=40&totalSummary[...]
  -> @SequelizeFilter(Invoice)       query string to SequelizeFilterResult
  -> service                         Invoice.scope('admin').runSequelizeFilter(...)
  -> AdminPaginationInterceptor      { rows, count, summary } to DevExtreme's shape
```

In `tr-marketplace-api`, these live in:

| Piece | File |
|---|---|
| Result interface | `src/common/interfaces/sequelize-filter.interface.ts` |
| Decorator and `buildSequelizeFilter` | `src/common/decorators/sequelize-filter.decorator.ts` |
| Response interceptor | `src/common/interceptors/admin-pagination.interceptor.ts` |
| Runner registration | `src/extensions.ts` (`import 'sequelize-search-builder/register'`) |

## 1. Result interface

```ts
// common/interfaces/sequelize-filter.interface.ts
export interface SequelizeFilterResult {
    whereQuery: any;
    orderQuery: any;
    limitQuery?: number;
    offsetQuery?: number;
    summary?: {
        [key: string]: { field: string; function: string };
    };
    groupInfo?: {
        summary: {
            [key: string]: { field: string; function: string };
        };
        groups: { field: string; desc: boolean; isExpanded: boolean }[];
    };
    attributes?: string[];
    paranoid?: boolean;
}
```

## 2. Decorator

`buildSequelizeFilter` is the one place that constructs a `SearchBuilder`, so the config (see "The config is process-wide" in the README) is the same everywhere. It is exported separately so services can run the same filter outside a request, for example a global quick search over several models.

```ts
// common/decorators/sequelize-filter.decorator.ts
import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { ParsedQs } from 'qs';
import { ModelCtor } from 'sequelize';
import { SearchBuilder } from 'sequelize-search-builder';
import { Model } from 'sequelize-typescript';

import { SequelizeFilterResult } from '../interfaces';

type WithRequired<T, K extends keyof T> = T & { [P in K]-?: T[P] };

export function buildSequelizeFilter<T extends Model = any>(Model: ModelCtor<T> | (() => ModelCtor<T>), query: ParsedQs): SequelizeFilterResult {
    // Accepts a thunk, for models that would otherwise create a circular import
    const ActualModel = typeof (Model as any).tableName === 'string' ? Model : (Model as any)();

    // Model not registered with a Sequelize instance in this process (e.g. a warehouse model in an env without the warehouse)
    if ((ActualModel as any).isInitialized === false) {
        return {
            whereQuery: {},
            orderQuery: []
        };
    }

    const search = new SearchBuilder(ActualModel as WithRequired<ModelCtor<any>, 'sequelize'>, query, { 'filter-includes': true }),
        whereQuery = search.getWhereQuery(),
        orderQuery = search.getOrderQuery(),
        groupQuery = search.getGroupQuery();
    let limitQuery = search.getLimitQuery(),
        offsetQuery = search.getOffsetQuery();

    // ?pagination=off returns every row
    if (query.pagination == 'off') {
        limitQuery = null;
        offsetQuery = 0;
    }
    return {
        whereQuery,
        orderQuery,
        limitQuery: limitQuery === null ? undefined : limitQuery,
        offsetQuery: offsetQuery === null ? undefined : offsetQuery,
        groupInfo: groupQuery,
        summary: search.getSummaryQueries(),
        attributes: search.getAttributes(),
        paranoid: search.getParanoid()
    };
}

export const SequelizeFilter = createParamDecorator(
    <T extends Model = any>(Model: ModelCtor<T> | (() => ModelCtor<T>), ctx: ExecutionContext): SequelizeFilterResult => {
        const req = ctx.switchToHttp().getRequest();
        return buildSequelizeFilter(Model, req.query);
    }
);
```

The Express query parser must produce nested objects. NestJS on Express does this by default (`qs` with the `extended` parser). If the app sets `query parser` to `simple`, switch it back.

## 3. Controller and service

```ts
// modules/admin/invoices/invoices.controller.ts
@Controller('admin/invoices')
export class InvoicesController {
    constructor(private readonly service: InvoicesService) {}

    @Get()
    @UseInterceptors(AdminPaginationInterceptor)
    findAll(@SequelizeFilter(InvoicesService.Model) filter: SequelizeFilterResult) {
        return this.service.findAll(filter);
    }
}

// modules/admin/invoices/invoices.service.ts
@Injectable()
export class InvoicesService {
    static Model = Invoice;

    findAll(filter: SequelizeFilterResult) {
        return Invoice.scope('admin').runSequelizeFilter(
            {
                attributes: filter.attributes,
                where: filter.whereQuery,
                order: filter.orderQuery,
                limit: filter.limitQuery,
                offset: filter.offsetQuery,
                paranoid: filter.paranoid
            },
            filter.summary,
            filter.groupInfo
        );
    }
}
```

The decorator gets the **unscoped** model class: `_q` searches through the associations of the model's default scope. The service queries a scope (`admin` here) that carries the includes the grid displays. Associations used in `order` must be in that scope's `include`.

To add your own conditions, combine them with the builder's instead of replacing it:

```ts
const where: Record<string, any> = { partner_id: partner.id };
if (filter.whereQuery) {
    where[Op.and] = [filter.whereQuery];
}
```

## 4. The runner

`runSequelizeFilter` ships with this package. Use it as a function:

```ts
import { runSequelizeFilter } from 'sequelize-search-builder';

return runSequelizeFilter(Invoice.scope('admin'), options, filter.summary, filter.groupInfo);
```

or register it once as a static method on every model, which is what the service above uses. Import it at the very start of every entry point (app, worker, scripts) that calls it. The marketplace API does this in `src/extensions.ts`, which `main.ts` and `worker.ts` import first:

```ts
import 'sequelize-search-builder/register';
```

The static is typed as `Promise<{ rows; count; summary }>`. With `groupInfo.groups` set it resolves to `{ groups, summary }`; the function export has the exact union type, `RunSequelizeFilterResult`.

What it does:

- **No grouping, with a `where`:** first selects the primary keys with the `where`, the scope's includes (columns stripped), `order`, `limit` and `offset`, then loads the full rows for those keys. This keeps `limit` correct when `HasMany` includes multiply rows. When a remaining include can repeat a row (anything but a `BelongsTo` on the target's primary key) the query is grouped by primary key and ordered by the `MIN()` (ascending) or `MAX()` (descending) of each order column, which Postgres and MySQL with `ONLY_FULL_GROUP_BY` accept. It logs a warning with a stack trace when more than 10,000 keys come back.
- **No grouping, no `where`:** a plain `findAll`.
- In both cases it runs a distinct `count` and one aggregate per `totalSummary` entry in parallel. Returns `{ rows, count, summary }`, `summary` being an array in the order of `totalSummary`.
- **Joins that are not needed:** the primary key query and the count leave out every optional include that neither the `where` nor the `order` refers to, in itself or in an include below it (the count goes by the `where` alone). Such a join cannot change which rows match, and joining each row to it before `LIMIT` is what makes a large table slow. An include with `required: true` always stays, and an include that stays keeps everything below it. With no include left the count is a plain `COUNT(*)`. The query that loads the full rows of the page keeps every include. If the reduced query fails, the query with every include runs in its place.
- **Totals are checked:** a `totalSummary` or `groupSummary` entry may use `count`, `sum`, `min`, `max` or `avg` on a plain column name. The function name goes into the SQL as it is, so anything else throws an `InvalidRequestError` (exported, `status` 400) from `getSummaryQueries()` and `getGroupQuery()`, and from `runSequelizeFilter` for totals that were built by hand. Catch it where the filter is built and answer with a 400.
- **`dataField` set:** selects and groups by only those columns, returns raw nested rows.
- **Grouping:** one `GROUP BY` over the group fields with a count and the `groupSummary` aggregates, nested into DevExtreme group objects `{ key, count, summary, items }`. On Postgres, `order` columns are wrapped in `MAX()` / `MIN()` so they are valid with `GROUP BY`. Returns `{ groups, summary }`.

The count qualifies its column with the model name whenever the scope has includes (`COUNT(DISTINCT(Invoice.id))`), so counts on scopes with joins aren't ambiguous.

**Caveat, `dataField` on scopes with `separate: true` includes:** Sequelize adds the include's source key to the selected attributes, which breaks the `GROUP BY` (MySQL `ONLY_FULL_GROUP_BY`, Postgres). The marketplace API patches this in Sequelize (`&& !options.raw` in `_validateIncludedElement`, `patches/sequelize+6.32.1.patch`). Without that patch, use a scope without `separate` includes for those endpoints.

### Without the runner

If you only need filtering, sorting and paging, `findAndCountAll` is enough:

```ts
async findAll(filter: SequelizeFilterResult) {
    const { rows, count } = await Invoice.scope('admin').findAndCountAll({
        where: filter.whereQuery ?? undefined,
        order: filter.orderQuery ?? undefined,
        limit: filter.limitQuery,
        offset: filter.offsetQuery,
        paranoid: filter.paranoid,
        distinct: true
    });
    return { rows, count };
}
```

Grouping, summaries and `dataField` are then ignored, so turn them off in the grid (`<RemoteOperations filtering paging sorting />`).

## 5. Response interceptor

DevExtreme's `CustomStore.load` expects `{ data, totalCount, summary }` for flat data and `{ data, groupCount, totalCount, summary }` for grouped data. The interceptor maps the runner's result to that and passes anything else through unchanged:

```ts
// common/interceptors/admin-pagination.interceptor.ts
import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

@Injectable()
export class AdminPaginationInterceptor implements NestInterceptor {
    intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
        const req = context.switchToHttp().getRequest();
        const offset = Number(req.query.offset) || 0;
        const limit = Number(req.query.limit) || 10;

        function getTotalCount(data: any[]): number {
            let total = 0;

            const traverse = (group: any) => {
                if (group.items) {
                    for (const item of group.items) {
                        traverse(item);
                    }
                } else {
                    total += group.count;
                }
            };

            for (const group of data) {
                traverse(group);
            }

            return total;
        }

        return next.handle().pipe(
            map((data) => {
                if (data?.count !== undefined && Array.isArray(data.rows)) {
                    return {
                        data: data.rows,
                        count: data.rows.length,
                        total: data.count,
                        totalCount: data.count,
                        page: offset / limit + 1,
                        pageCount: Math.ceil(data.count / limit),
                        summary: data.summary
                    };
                } else if (data.groups) {
                    return {
                        data: data.groups,
                        totalCount: getTotalCount(data.groups),
                        groupCount: data.groups.length,
                        page: offset / limit + 1,
                        summary: data.summary
                    };
                }
                return data;
            })
        );
    }
}
```

Example responses:

```jsonc
// flat
{ "data": [{ "id": "…", "total": 1200 }], "count": 20, "total": 342, "totalCount": 342, "page": 3, "pageCount": 18, "summary": [410000] }

// grouped by status
{ "data": [{ "key": "paid", "count": 300, "summary": [380000], "items": null }], "totalCount": 342, "groupCount": 2, "page": 1, "summary": [410000] }
```

The flat response also works for clients that aren't DevExtreme: `data`, `total`, `page` and `pageCount` are there for them.
