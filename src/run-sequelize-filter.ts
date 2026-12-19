import { DataTypes, FindAndCountOptions, ModelStatic, Utils } from 'sequelize';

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

    const summaryQueries: Promise<number[]> = Promise.all(
        Object.keys(summary || {}).map((type) =>
            Model.aggregate(summary![type].field, summary![type].function, {
                where: options.where,
                distinct: summary![type].function == 'count' || options.distinct,
                logging: options.logging
            })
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

    let findAllPromise: Promise<any[]>;
    if (findOptions.where) {
        // Paginate on distinct primary keys first, so joined HasMany rows don't eat into the limit
        const distinctColumn = subQueryOptions.include ? `${Model.name}.${Model.primaryKeyField}` : Model.primaryKeyField;
        findAllPromise = Model.findAll({
            ...subQueryOptions,
            attributes: [[Model.sequelize.literal(`DISTINCT(${distinctColumn})`), 'distinct']],
            include: sanitizeIncludes(subQueryOptions.include),
            subQuery: false,
            raw: true
        }).then((preFiltered: { distinct: unknown }[]) => {
            if (preFiltered.length > 10000) {
                console.error(
                    `The query is trying to find ${preFiltered.length} records by primary key to apply pagination, this may result in poor performance. Consider optimizing the query or increasing the batch size.`
                );
                console.log(options);
                console.log(__stack);
            }
            findOptions.where = { [Model.primaryKeyField]: preFiltered.map((row) => row.distinct) };
            delete findOptions.limit;
            delete findOptions.offset;
            return Model.findAll(findOptions);
        });
    } else {
        findAllPromise = Model.findAll(findOptions);
    }

    return Promise.all([Promise.all([countRows(Model, countOptions), findAllPromise]), summaryQueries]).then(([[count, rows], summaryValues]) => ({
        count,
        rows,
        summary: summaryValues
    }));
}
