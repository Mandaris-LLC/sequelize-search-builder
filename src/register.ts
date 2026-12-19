import { Model, ModelStatic } from 'sequelize';

import { GroupInfo, runSequelizeFilter, RunSequelizeFilterOptions, SummaryInfo } from './run-sequelize-filter';

/**
 * Side-effect import: adds `runSequelizeFilter` as a static method to every Sequelize model.
 *
 *     import 'sequelize-search-builder/register';
 *     Invoice.scope('admin').runSequelizeFilter(options, summary, groupInfo);
 *
 * The static is typed as the row result, as the old sequelize patch declared it. With `groupInfo.groups` set it
 * resolves to `{ groups, summary }` instead; use the exported `runSequelizeFilter` for the exact union type.
 */
declare module 'sequelize' {
    // eslint-disable-next-line @typescript-eslint/no-namespace
    namespace Model {
        function runSequelizeFilter<M extends Model>(
            this: ModelStatic<M>,
            options?: RunSequelizeFilterOptions,
            summary?: SummaryInfo,
            groupInfo?: GroupInfo
        ): Promise<{ rows: M[]; count: number; summary: number[] }>;
    }
}

(Model as any).runSequelizeFilter = function (this: any, options?: RunSequelizeFilterOptions, summary?: SummaryInfo, groupInfo?: GroupInfo) {
    return runSequelizeFilter(this, options, summary, groupInfo);
};
