"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const sequelize_1 = require("sequelize");
const run_sequelize_filter_1 = require("./run-sequelize-filter");
sequelize_1.Model.runSequelizeFilter = function (options, summary, groupInfo) {
    return (0, run_sequelize_filter_1.runSequelizeFilter)(this, options, summary, groupInfo);
};
