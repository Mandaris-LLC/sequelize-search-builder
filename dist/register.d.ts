import { ModelStatic } from 'sequelize';
import { GroupInfo, RunSequelizeFilterOptions, SummaryInfo } from './run-sequelize-filter';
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
    namespace Model {
        function runSequelizeFilter<M extends Model>(this: ModelStatic<M>, options?: RunSequelizeFilterOptions, summary?: SummaryInfo, groupInfo?: GroupInfo): Promise<{
            rows: M[];
            count: number;
            summary: number[];
        }>;
    }
}
