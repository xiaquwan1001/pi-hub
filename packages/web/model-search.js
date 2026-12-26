// 抽屉搜索状态机（dual-client-align-r2 B-18；R-1：收起保词，清空键只看 query 是否非空）。
// 纯叶：复用只读 model-view.js#searchClearVisible，node 可直接 import。
"use strict";

import { searchClearVisible } from "./model-view.js";

/**
 * 抽屉搜索状态：`{open, query, clearVisible}`。
 * 收起（open=false）不清 query（R-1：保留用户检索词）；clearVisible 只由 query 决定（空串隐藏）。
 * @param {{open?:boolean, query?:string}} [state]
 * @returns {{open:boolean, query:string, clearVisible:boolean}}
 */
export function drawerSearchState(state = {}) {
  const query = String(state?.query ?? "");
  return { open: Boolean(state?.open), query, clearVisible: searchClearVisible(query) };
}
