// 首次运行引导纯函数（dual-client-align-r2 B-23；R-6：web 抽 model-firstrun.js，android 补 FirstRun.kt）。
// 纯叶：判定与文案分离——firstRunGuide 给共享夹具口径，firstRunGuideView 给网页弹窗渲染文案。
"use strict";

import { t } from "./i18n.js";

/**
 * 首运引导判定（共享夹具口径）：firstRun===true 且未 dismissed 才显示；
 * 返回 `{show, lineCount, tutorial}`（show=false 时 lineCount=0 / tutorial=false）。
 * @param {{firstRun?:boolean, dismissed?:boolean}} [reach]
 * @returns {{show:boolean, lineCount:number, tutorial:boolean}}
 */
export function firstRunGuide(reach) {
  const show = reach?.firstRun === true && reach?.dismissed !== true;
  return { show, lineCount: show ? 3 : 0, tutorial: show };
}

/**
 * 首运引导弹窗文案（`/v1/reach` → `{title, lines, tutorialUrl}`）：地址全部来自服务端实测候选
 * （usable 的入口；回环地址单独提示），网页不猜局域网 IP。
 * @param {{firstRun?:boolean, port?:number, candidates?:Array<{usable?:boolean,mode?:string,url?:string}>}} [reach]
 * @returns {{title:string, lines:string[], tutorialUrl:string}}
 */
export function firstRunGuideView(reach) {
  const usable = (reach?.candidates ?? []).filter((c) => c.usable);
  const phoneUrls = usable.filter((c) => c.mode !== "loopback").map((c) => c.url);
  const loopbackUrl = usable.find((c) => c.mode === "loopback")?.url ?? `http://127.0.0.1:${reach?.port ?? 6768}`;
  const separator = t("modelUpdate.orSeparator");
  return {
    title: t("modelUpdate.guideTitle"),
    lines: [
      t("modelUpdate.guideLocal", { url: loopbackUrl }),
      phoneUrls.length
        ? t("modelUpdate.guidePhone", { urls: phoneUrls.join(separator) })
        : t("modelUpdate.guidePhoneLoopback", { url: loopbackUrl }),
      t("modelUpdate.guideRemote"),
    ],
    tutorialUrl: "/tutorial.html",
  };
}
