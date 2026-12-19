import { FindAndCountOptions, ModelStatic } from 'sequelize';
export interface SummaryInfo {
    [key: string]: {
        field: string;
        function: string;
    };
}
export interface GroupInfo {
    summary: SummaryInfo;
    groups: {
        field: string;
        desc: boolean;
        isExpanded: boolean;
    }[];
}
export interface GroupItem {
    key: string;
    count: number;
    summary: number[];
    items: GroupItem[] | null;
}
export type RunSequelizeFilterResult<M> = {
    rows: M[];
    count: number;
    summary: number[];
} | {
    groups: GroupItem[];
    summary: number[];
};
export type RunSequelizeFilterOptions = Omit<FindAndCountOptions<any>, 'group'> & {
    distinct?: boolean;
};
/**
 * Runs the options built by SearchBuilder: rows with a correct total count under limit/offset, total summaries,
 * and DevExtreme style grouping with group summaries.
 *
 * - `summary`: from `getSummaryQueries()`; one aggregate per entry, returned as an array in the same order
 * - `groupInfo`: from `getGroupQuery()`; when set, returns `{ groups, summary }` instead of `{ rows, count, summary }`
 * - `options.attributes` (from `getAttributes()`): selects and groups by only those columns, returns raw rows
 */
export declare function runSequelizeFilter<M = any>(SeqModel: ModelStatic<any>, options?: RunSequelizeFilterOptions, summary?: SummaryInfo, groupInfo?: GroupInfo): Promise<RunSequelizeFilterResult<M>>;
