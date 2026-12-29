import { DataTypes, FindAndCountOptions, ModelStatic, Utils } from 'sequelize';

import { assertSummary } from './summary-builder';

export interface SummaryInfo {
    [key: string]: { field: string; function: string };
}

export interface GroupInfo {
    summary: SummaryInfo;
    groups: { field: string; desc: boolean; isExpanded: boolean }[];
}

export interface GroupItem {
    key: string;
    count: number;
    summary: number[];
    items: GroupItem[] | null;
}

export type RunSequelizeFilterResult<M> = { rows: M[]; count: number; summary: number[] } | { groups: GroupItem[]; summary: number[] };

export type RunSequelizeFilterOptions = Omit<FindAndCountOptions<any>, 'group'> & { distinct?: boolean };

/**
 * Model.count() with two changes:
 * - the count column is qualified with the model name when the model's scope has includes, not only when options.include is set
 * - `keepOrder` keeps options.order, needed for grouped counts
 */
async function countRows(Model: any, _options: any, keepOrder = false) {
    const options = Utils.cloneDeep(_options);
    if (options.hooks === undefined) {
        options.hooks = true;
    }
    if (options.transaction === undefined && Model.sequelize.constructor._cls) {
        const transaction = Model.sequelize.constructor._cls.get('transaction');
        if (transaction) {
            options.transaction = transaction;
        }
    }
    options.raw = true;
    if (options.hooks) {
        await Model.runHooks('beforeCount', options);
    }
    let col = options.col || '*';
    if (options.include || Model._scope?.include) {
        col = `${Model.name}.${options.col || Model.primaryKeyField}`;
    }
    if (options.distinct && col === '*') {
        col = Model.primaryKeyField;
    }
    options.plain = !options.group;
    options.dataType = new DataTypes.INTEGER();
    options.includeIgnoreAttributes = false;
    options.limit = null;
    options.offset = null;
    if (!keepOrder) {
        options.order = null;
    }
    const result = await Model.aggregate(col, 'count', options);
    if (Array.isArray(result)) {
        return result.map((item: any) => ({ ...item, count: Number(item.count) }));
    }
    return result;
}

function buildGroupedData(groups: GroupInfo['groups'], results: any[], level = 0): GroupItem[] {
    const field = groups[level]?.field?.split('.').pop();
    if (!field) {
        return [];
    }

    const groupedMap = new Map<string, any[]>();
    for (const row of results) {
        const key = String(row[field]);
        if (!groupedMap.has(key)) {
            groupedMap.set(key, []);
        }
        groupedMap.get(key)!.push(row);
    }

    const items: GroupItem[] = [];
    for (const [key, groupRows] of groupedMap) {
        const count = groupRows.reduce((sum, row) => sum + row.count, 0);
        const summary = groupRows
            .map((row) => row.summary || [])
            .reduce((merged: number[], current: any[]) => {
                for (let i = 0; i < current.length; i++) {
                    merged[i] = (merged[i] || 0) + Number(current[i] || 0);
                }
                return merged;
            }, []);

        const item: GroupItem = { key, count: groups[level].isExpanded ? groupRows.length : count, summary, items: null };
        if (groups[level].isExpanded && level + 1 < groups.length) {
            item.items = buildGroupedData(groups, groupRows, level + 1);
        }
        items.push(item);
    }
    return items;
}

function sanitizeIncludes(includes: any[] = []): any[] {
    return includes.map((include) => {
        const clean = { ...include, attributes: [] };
        if (include.through) {
            clean.through = { ...include.through, attributes: [] };
        }
        if (include.include) {
            clean.include = sanitizeIncludes(include.include);
        }
        return clean;
    });
}

const MAX_REFERENCE_DEPTH = 8;

/**
 * Collects every piece of text a where or an order can name a joined table with: keys such as `$athlete.name$`,
 * column references, raw SQL and the parts of an order entry. Returns false when a part cannot be read as text
 * (a model class in an order entry), so the caller keeps every join.
 */
function collectReferences(value: any, into: string[], depth = 0): boolean {
    if (value === null || value === undefined || depth > MAX_REFERENCE_DEPTH) {
        return true;
    }
    if (typeof value === 'string') {
        into.push(value);
        return true;
    }
    if (typeof value === 'function') {
        return false;
    }
    if (typeof value !== 'object' || value instanceof Date || Buffer.isBuffer(value)) {
        return true;
    }
    if (Array.isArray(value)) {
        // An order entry such as ['game', 'home_team', 'name', 'DESC'] names the join by its path
        into.push(value.filter((part) => typeof part === 'string').join('.'));
        return value.every((part) => collectReferences(part, into, depth + 1));
    }
    if (typeof value.as === 'string') {
        // An include or an association used in an order entry
        into.push(`${value.as}.`);
        return true;
    }
    const keys: (string | symbol)[] = [...Object.keys(value), ...Object.getOwnPropertySymbols(value)];
    return keys.every((key) => {
        if (typeof key === 'string') {
            into.push(key);
        }
        return collectReferences(value[key], into, depth + 1);
    });
}

const NAME_CHARACTER = 'A-Za-z0-9_';

/** Whether the text names the join: its path as a whole name, followed by a column. `home_team.name` does not name `team`. */
function isReferenced(path: string[], text: string) {
    return [path.join('.'), path.join('->')].some((alias) => {
        const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(^|[^${NAME_CHARACTER}])${escaped}[.\`]`).test(text);
    });
}

/**
 * Drops the joins that cannot change which rows match: optional ones that nothing in `clauses` (the where, the order)
 * refers to, in themselves or in a join below them. Used for the count and for the query that picks the primary keys
 * of a page, where the joined columns themselves are not read. A join that stays keeps everything below it: Sequelize
 * would add a missing nested join back from the scope of the joined model, with all its columns.
 */
function neededIncludes(includes: any[] | undefined, clauses: any[]): any[] | undefined {
    if (!includes?.length) {
        return includes;
    }
    const parts: string[] = [];
    const readable = clauses.every((clause) => collectReferences(clause, parts));
    if (!readable) {
        return includes;
    }
    const text = parts.join('\n');
    const isNeeded = (include: any, parents: string[]): boolean => {
        const path = [...parents, include.as];
        if (include.required || include.right || !include.as || isReferenced(path, text)) {
            return true;
        }
        return (include.include || []).some((nested: any) => isNeeded(nested, path));
    };
    return includes.filter((include) => isNeeded(include, []));
}

function countIncludes(includes: any[] = []): number {
    return includes.reduce((total, include) => total + 1 + countIncludes(include.include), 0);
}

/**
 * Whether a join can return a row of the model more than once. Only a BelongsTo on the primary key of its target
 * cannot. A HasOne can: nothing in the database stops a second row.
 */
function canRepeatRows(includes: any[] = []): boolean {
    return includes.some((include) => {
        if (include.separate) {
            return false;
        }
        const { association } = include;
        const isSingle = association?.associationType === 'BelongsTo' && association.targetKey === association.target?.primaryKeyAttribute;
        return !isSingle || canRepeatRows(include.include);
    });
}

/**
 * The order for a query grouped by primary key. A column has to be reduced to one value per key there: the lowest
 * when ascending, the highest when descending. Entries that are not plain column names (raw SQL, functions, models,
 * JSON paths) stay as they are.
 */
function orderPerKey(Model: any, order: any, includes: any[] = []): any {
    if (!Array.isArray(order)) {
        return order;
    }
    const { sequelize } = Model;
    return order.map((entry: any) => {
        const parts = Array.isArray(entry) ? [...entry] : [entry];
        if (!parts.length || !parts.every((part) => typeof part === 'string')) {
            return entry;
        }
        const direction = parts.length > 1 && /^(asc|desc)$/i.test(parts[parts.length - 1]) ? parts.pop() : 'ASC';
        const column = parts.pop();

        let target = Model;
        let level = includes;
        for (const as of parts) {
            const include = level.find((candidate) => candidate.as === as);
            if (!include) {
                return entry;
            }
            target = include.model;
            level = include.include || [];
        }
        const attribute = target?.rawAttributes?.[column];
        if (!attribute) {
            return entry;
        }
        if (!parts.length && sequelize.options.dialect === 'postgres') {
            // Postgres accepts the model's own columns next to its primary key, and has no MIN() for booleans or uuids
            return entry;
        }
        const alias = parts.length ? parts.join('->') : Model.name;
        const reduce = /^desc$/i.test(direction) ? 'MAX' : 'MIN';
        return [sequelize.fn(reduce, sequelize.col(`${alias}.${attribute.field || column}`)), direction];
    });
}

function runGrouped(Model: any, options: any, groupInfo: GroupInfo, summaryQueries: Promise<number[]>) {
    const { groups, summary: groupSummary } = groupInfo;
    const { sequelize } = Model;

    const findOptions = Utils.cloneDeep(options);
    findOptions.attributes = Object.values(groups).map((group) => sequelize.col(group.field));
    Object.keys(groupSummary || {}).forEach((type, i) => {
        const { field, function: fn } = groupSummary[type];
        const column = fn == 'count' || options.distinct ? sequelize.fn('DISTINCT', sequelize.col(field)) : sequelize.col(field);
        findOptions.attributes.push([sequelize.fn(fn, column), `__sum${i}`]);
    });
    findOptions.group = Object.values(groups).map((group) => sequelize.col(group.field));
    findOptions.distinct = true;

    if (findOptions.order && sequelize.options.dialect === 'postgres') {
        // Postgres needs ordered columns to be aggregated when grouping: order by MAX(col) and pseudo-select it
        const orderFlat = findOptions.order.flatMap((entry: any[]) => {
            const last = entry[entry.length - 1];
            const isDirection = typeof last === 'string' && ['asc', 'desc'].includes(last.toLowerCase());
            const parts = isDirection ? entry.slice(0, -1) : entry;
            const direction = isDirection ? last : 'asc';
            return [parts.join('.'), direction];
        });
        findOptions.order = [];
        orderFlat.forEach((currentValue: string, index: number) => {
            if (index % 2 === 0 && currentValue) {
                const nextValue = orderFlat[index + 1]?.toLowerCase();
                findOptions.order.push([sequelize.fn('MAX', sequelize.col(currentValue)), nextValue]);
                if (nextValue === 'desc') {
                    findOptions.attributes.push(sequelize.fn('MAX', sequelize.col(currentValue)));
                } else if (nextValue === 'asc') {
                    findOptions.attributes.push(sequelize.fn('MIN', sequelize.col(currentValue)));
                }
            }
        });
    }
    findOptions.order = findOptions.order || [];
    findOptions.order.splice(0, 0, ...Object.values(groups).map((group) => [sequelize.col(group.field), group.desc ? 'DESC' : 'ASC']));

    const countAggregation = countRows(Model, findOptions, true).then((counts: any[]) => {
        const groupsWithSummaries = counts.map((groupCount) => {
            const summary: any[] = [];
            const fields = Object.keys(groupCount)
                .filter((key) => key.startsWith('__sum'))
                .sort();
            fields.forEach((field, i) => {
                summary[i] = groupCount[field];
                delete groupCount[field];
            });
            return { ...groupCount, summary };
        });
        return buildGroupedData(groups, groupsWithSummaries);
    });

    return Promise.all([countAggregation, summaryQueries]).then(([groupItems, summary]) => ({ groups: groupItems, summary }));
}

/**
 * Runs the options built by SearchBuilder: rows with a correct total count under limit/offset, total summaries,
 * and DevExtreme style grouping with group summaries.
 *
 * - `summary`: from `getSummaryQueries()`; one aggregate per entry, returned as an array in the same order
 * - `groupInfo`: from `getGroupQuery()`; when set, returns `{ groups, summary }` instead of `{ rows, count, summary }`
 * - `options.attributes` (from `getAttributes()`): selects and groups by only those columns, returns raw rows
 */
export function runSequelizeFilter<M = any>(
    SeqModel: ModelStatic<any>,
    options: RunSequelizeFilterOptions = {},
    summary?: SummaryInfo,
    groupInfo?: GroupInfo
): Promise<RunSequelizeFilterResult<M>> {
    const Model = SeqModel as any;

    const __limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 100;
    const __stack = new Error().stack;
    Error.stackTraceLimit = __limit;

    // Checked here too: a caller can hand over totals that never went through the builder, and the function name goes into the SQL as it is.
    for (const total of [...Object.values(summary || {}), ...Object.values(groupInfo?.summary || {})]) {
        assertSummary(total.field, total.function);
    }

    const summaryQueries: Promise<number[]> = Promise.all(
        Object.keys(summary || {}).map((type) =>
            Model.aggregate(summary![type].field, summary![type].function, {
                where: options.where,
                distinct: summary![type].function == 'count' || options.distinct,
                logging: options.logging,
                // The scope's joins stay, their columns do not: next to an aggregate, Postgres and strict MySQL refuse them
                includeIgnoreAttributes: false
            } as any)
        )
    );

    if (groupInfo?.groups) {
        return runGrouped(Model, options, groupInfo, summaryQueries) as Promise<RunSequelizeFilterResult<M>>;
    }

    const findOptions: any = Utils.cloneDeep(options);
    const subQueryOptions: any = Utils.cloneDeep(findOptions);
    Model._injectScope(subQueryOptions);
    Model._conformIncludes(subQueryOptions, Model);
    if (subQueryOptions.include) {
        Model._expandIncludeAll(subQueryOptions);
        Model._validateIncludedElements(subQueryOptions);
    }

    if (findOptions.attributes && Array.isArray(findOptions.attributes)) {
        findOptions.group = findOptions.attributes.map((attribute: any) => {
            if (typeof attribute === 'string' && !attribute.includes('.') && subQueryOptions.include) {
                return `${Model.name}.${attribute}`;
            }
            return attribute;
        });
        findOptions.raw = true;
        findOptions.nest = true;
    }

    const countOptions = Utils.cloneDeep(findOptions);
    if (countOptions.attributes) {
        countOptions.attributes = undefined;
    }
    countOptions.distinct = true;

    // The count and the primary key query read no joined column, so they leave out the joins nothing refers to.
    // They run on the unscoped model with the scope already merged in, or the scope would add its joins back.
    const Unscoped = Model.unscoped();
    const joined = countIncludes(subQueryOptions.include);
    const countInclude = neededIncludes(subQueryOptions.include, [subQueryOptions.where, subQueryOptions.having]);
    const pageInclude = neededIncludes(subQueryOptions.include, [subQueryOptions.where, subQueryOptions.having, subQueryOptions.order]);
    const countAll = () => countRows(Model, countOptions);
    let countPromise: Promise<any>;
    if (countIncludes(countInclude) === 0 && !countOptions.group) {
        // Nothing joined, so each row is counted once: a plain count, DISTINCT is slow over a large table
        countPromise = countRows(Unscoped, { ...countOptions, where: subQueryOptions.where, include: undefined, distinct: false }).catch(countAll);
    } else if (countIncludes(countInclude) < joined) {
        // Falls back to every join if a clause named a joined column in a way that was not recognised
        countPromise = countRows(Unscoped, { ...countOptions, where: subQueryOptions.where, include: sanitizeIncludes(countInclude) }).catch(countAll);
    } else {
        countPromise = countAll();
    }

    let findAllPromise: Promise<any[]>;
    if (findOptions.where) {
        // Paginate on primary keys first, so joined HasMany rows don't eat into the limit. Grouped rather than DISTINCT:
        // Postgres and strict MySQL refuse to order a DISTINCT query by a column it does not select.
        const keyColumn = Model.sequelize.col(`${Model.name}.${Model.primaryKeyField}`);
        const primaryKeys = (PageModel: any, include: any[] | undefined): Promise<{ key: unknown }[]> =>
            PageModel.findAll({
                ...subQueryOptions,
                ...(canRepeatRows(include) ? { group: [keyColumn], order: orderPerKey(Model, subQueryOptions.order, include) } : {}),
                attributes: [[keyColumn, 'key']],
                include: sanitizeIncludes(include),
                subQuery: false,
                raw: true
            });
        const allJoins = () => primaryKeys(Model, subQueryOptions.include);
        let primaryKeyPromise: Promise<{ key: unknown }[]>;
        if (countIncludes(pageInclude) < joined) {
            primaryKeyPromise = primaryKeys(Unscoped, pageInclude).catch(allJoins);
        } else {
            primaryKeyPromise = allJoins();
        }
        findAllPromise = primaryKeyPromise.then((preFiltered: { key: unknown }[]) => {
            if (preFiltered.length > 10000) {
                console.error(
                    `The query is trying to find ${preFiltered.length} records by primary key to apply pagination, this may result in poor performance. Consider optimizing the query or increasing the batch size.`
                );
                console.log(options);
                console.log(__stack);
            }
            findOptions.where = { [Model.primaryKeyField]: preFiltered.map((row) => row.key) };
            delete findOptions.limit;
            delete findOptions.offset;
            return Model.findAll(findOptions);
        });
    } else {
        findAllPromise = Model.findAll(findOptions);
    }

    return Promise.all([Promise.all([countPromise, findAllPromise]), summaryQueries]).then(([[count, rows], summaryValues]) => ({
        count,
        rows,
        summary: summaryValues
    }));
}
