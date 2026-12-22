#!/usr/bin/env node
// B-37 摘录图片分享卡片渲染测试（Node 无浏览器）：用假 Canvas 2D 上下文跑真实 share-card.js
// drawShareCardCanvas，验证统一排版（品牌/引号/正文/摘录日期/AI 声明）被画到 Canvas 且尺寸按 layout.scale。
// 阴控：把上下文改成「吞掉 fillText/不记录」时同一断言必红。
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..", "..", "pi-hub-web");

// 给 share-card.js 的 i18n 运行时提供 zh-CN 字典（Node 无 DOM/document：share-card.js 顶层不访问 document）。
const zh = await import(pathToFileURL(path.join(WEB, "i18n.zh-CN.js")).href);
const shareCard = await import(pathToFileURL(path.join(WEB, "share-card.js")).href);
const modelMod = await import(pathToFileURL(path.join(WEB, "model-share-card.js")).href);
const { t } = await import(pathToFileURL(path.join(WEB, "i18n.js")).href);

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

function makeCtx({ recordText = true } = {}) {
  const calls = [];
  const ctx = {
    font: "",
    fillStyle: "",
    textAlign: "",
    textBaseline: "",
    globalAlpha: 1,
    calls,
    setTransform() {},
    clearRect() {},
    fillRect(x, y, w, h) { calls.push({ op: "fillRect", x, y, w, h }); },
    beginPath() {},
    moveTo() {},
    arcTo() {},
    closePath() {},
    fill() { calls.push({ op: "fill" }); },
    save() {},
    restore() {},
    measureText(text) { return { width: String(text).length * 9 }; },
    fillText(text, x, y) { if (recordText) calls.push({ op: "fillText", text: String(text), x, y }); },
  };
  return ctx;
}

function makeCanvas(ctx) {
  return {
    width: 0,
    height: 0,
    style: {},
    getContext(kind) { return kind === "2d" ? ctx : null; },
    toBlob(cb) { cb(new Blob(["png"], { type: "image/png" })); },
  };
}

function runValidation(ctx) {
  const model = modelMod.shareCardModel({ text: "简单说：这是一次代码评审\n第二行摘录", date: "2026-12-22" });
  const canvas = makeCanvas(ctx);
  const size = shareCard.drawShareCardCanvas(canvas, model);
  const layout = modelMod.shareCardLayout();
  const texts = ctx.calls.filter((c) => c.op === "fillText").map((c) => c.text);
  const bodyJoined = texts.join("|");
  const expectedDate = t("shareCard.excerptDate", { date: "2026-12-22" });
  const expectedDisc = t("shareCard.disclaimer");
  return {
    size,
    layout,
    canvas,
    checks: {
      model: Boolean(model) && model.text.includes("第二行摘录"),
      canvasSize: canvas.width === Math.round(size.width * layout.scale) && canvas.height === Math.round(size.height * layout.scale),
      aspect: String(canvas.style.aspectRatio) === `${size.width} / ${size.height}`,
      brand: texts.includes(layout.brand) && texts.includes("π"),
      quote: texts.includes("”"),
      body: bodyJoined.includes("简单说：这是一次代码评审") && bodyJoined.includes("第二行摘录"),
      date: texts.includes(expectedDate),
      disclaimer: texts.includes(expectedDisc),
      background: ctx.calls.some((c) => c.op === "fillRect" && c.w === size.width && c.h === size.height),
    },
  };
}

const real = runValidation(makeCtx());
check("B-37 模型：摘录归一后进入渲染（多行保留）", real.checks.model);
check("B-37 Canvas 尺寸：按统一排版 width/height × scale 设置真实像素", real.checks.canvasSize, JSON.stringify(real.size));
check("B-37 Canvas 画布宽高比：CSS aspect-ratio 与逻辑尺寸一致", real.checks.aspect, real.canvas.style.aspectRatio);
check("B-37 统一排版：绘制品牌 π + π pi-hub 与右上背景引号", real.checks.brand && real.checks.quote);
check("B-37 统一结构：正文（用户摘录原文）逐行绘制", real.checks.body);
check("B-37 统一结构：摘录日期与 AI 仅供参考声明按 i18n 文案绘制", real.checks.date && real.checks.disclaimer);
check("B-37 背景填满整张图（非透明预览图）", real.checks.background);

// 长文本会增高图片（高度随正文行数自适应）
const longModel = modelMod.shareCardModel({ text: "很长的摘录".repeat(80), date: "2026-12-22" });
const longCanvas = makeCanvas(makeCtx());
const longSize = shareCard.drawShareCardCanvas(longCanvas, longModel);
check("B-37 长摘录：图片高度随正文行数增高（不截断布局）", longSize.height > real.size.height, `${real.size.height}→${longSize.height}`);

// 阴控：把 Canvas 文本记录吞掉（模拟不画内容）⇒ 同一断言必须红
const bad = runValidation(makeCtx({ recordText: false }));
const redCount = Object.values(bad.checks).filter((ok) => !ok).length;
check("B-37 阴控：Canvas 不绘制文本 ⇒ 断言必红", redCount >= 2, `red=${redCount}`);

console.log(failures ? `\nSHARE-CARD-RENDER: FAIL (${failures})` : "\nSHARE-CARD-RENDER: OK");
process.exit(failures ? 1 : 0);
