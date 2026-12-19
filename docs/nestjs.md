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
| `runSequelizeFilter` runner | `patches/sequelize+6.32.1.patch` (patch-package) |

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

Pick one.

### Option A: paging, filtering and sorting only

No patch needed. Grouping, summaries and `dataField` are ignored.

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

Turn grouping and summaries off in the grid (`<RemoteOperations filtering paging sorting />`, no `grouping`, `groupPaging` or `summary`).

### Option B: `runSequelizeFilter` (full DevExtreme support)

`Model.runSequelizeFilter(options, summary, groupInfo)` is **not part of this package**. It is a static method added to Sequelize's `Model` by the API's patch-package patch, `tr-marketplace-api/patches/sequelize+6.32.1.patch`.

What it does:

- **No grouping:** with a `where`, it first selects `DISTINCT` primary keys with the `where`, the scope's includes (columns stripped), `order`, `limit` and `offset`, then loads the full rows for those keys. This keeps `limit` correct when `HasMany` includes multiply rows. It logs a warning with a stack trace when more than 10,000 keys come back. In parallel it runs a distinct `count` and one aggregate per `totalSummary` entry. Returns `{ rows, count, summary }`, `summary` being an array in the order of `totalSummary`.
- **`dataField` set:** selects and groups by only those columns, returns raw nested rows.
- **Grouping:** one `GROUP BY` over the group fields with a count and the `groupSummary` aggregates, nested into DevExtreme group objects `{ key, count, summary, items }`. On Postgres, `order` columns are wrapped in `MAX()` / `MIN()` so they are valid with `GROUP BY`. Returns `{ groups, summary }`.

To use it in another project, install `patch-package` (`"postinstall": "patch-package"`) and port these hunks of the patch. They are what the runner needs:

- `lib/model.js`, `count()`: `if (options.include || this._scope.include)` (qualify the count column when the scope has includes)
- `lib/model.js`, `count()`: the `countWithOrder` option (keep `order` for grouped counts)
- `lib/model.js`: the new `_buildGroupedData` and `runSequelizeFilter` static methods
- `types/model.d.ts`: the `runSequelizeFilter` declaration
- `lib/model.js`, `_validateIncludedElement`: `&& !options.raw` on the `separate` source-key push (only needed with `dataField` on models with `separate` includes)

The same patch also carries changes unrelated to the builder. Leave them out unless you want them:

- Postgres `defaultVersion` set to `8.0.2` (for Redshift)
- `scope()` copying `class-transformer` metadata to the scoped class (requires `class-transformer`)
- unique keys created by `sync()`
- `afterFind` hooks running after `separate` includes load, `include.loadWhen`, `rejectOnEmpty` not cascading into optional `separate` includes

The patch is written against Sequelize **6.32.1** exactly. Pin that version (`"sequelize": "6.32.1"`, plus a `resolutions` entry if other packages pull a different one), or patch-package fails on install.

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
