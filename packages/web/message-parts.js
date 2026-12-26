// 消息块的纯文本小件：工具卡正文分段与思考块折叠头字数提示（从 messages.js 拆出）。

import { toolInputText } from "./model.js";
import { t } from "./i18n.js";

/** 卡片正文分「参数 / 输出」两段；空段不画。 */
export function toolSections(tool) {
  const sections = [];
  const input = toolInputText(tool);
  if (input) sections.push({ title: t("messageParts.params"), text: input, isError: false });
  if (tool.preview) sections.push({ title: tool.isError ? t("messageParts.errorOutput") : t("messageParts.output"), text: tool.preview, isError: Boolean(tool.isError) });
  return sections;
}

export function thinkingHint(item) {
  if (item.streaming) return t("messageParts.thinking");
  const chars = [...(item.thinking ?? "")].length;
  return chars ? t("messageParts.chars", { chars }) : "";
}
