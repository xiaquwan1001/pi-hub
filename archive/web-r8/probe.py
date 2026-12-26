#!/usr/bin/env python3
"""R8-W1 真 SPA 取证（无头 Firefox + geckodriver，不在用户 :0 建窗）。

用法：python3 probe.py <base-url-with-code> <outdir>

取证项：
  01 分组展开（折叠前，含列表高度）
  02 第一个工作区分组折叠（折叠后高度 + 「N 个会话」）
  03 刷新后折叠态保持（localStorage 按 cwd）
  04 桌面折叠态 56px 图标栏（回归）
  05 rail ⋯ 的菜单贴着 rail 按钮（F1：菜单在按钮右侧，不是右上角）
  06 新建会话展开（▾ + 可点收起）
  07 新建会话收起（▸）
  08 无 model_change 的会话：模型选择器显示「默认」（F4）
  09 右键 .ctx-menu（回归）
另外打印：菜单销毁路径、用量脚注是否单行、53/56px 图标栏宽度。
"""
import base64
import json
import os
import subprocess
import sys
import time
import urllib.request

BASE = sys.argv[1]
OUT = sys.argv[2]
os.makedirs(OUT, exist_ok=True)
PORT = 4471
proc = subprocess.Popen(
    ["geckodriver", "--port", str(PORT), "--log", "error"],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.PIPE,
)


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        f"http://127.0.0.1:{PORT}{path}",
        data=data,
        method=method,
        headers={"content-type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=180) as res:
        return json.loads(res.read().decode())


def main():
    for _ in range(60):
        try:
            call("GET", "/status")
            break
        except Exception:
            time.sleep(0.5)
    sid = call(
        "POST",
        "/session",
        {"capabilities": {"alwaysMatch": {"browserName": "firefox",
                                          "moz:firefoxOptions": {"args": ["-headless", "--width", "1440", "--height", "900"]}}}},
    )["value"]["sessionId"]
    root = f"/session/{sid}"

    def js(script, args=None):
        return call("POST", f"{root}/execute/sync", {"script": script, "args": args or []})["value"]

    def shot(name):
        b64 = call("GET", f"{root}/screenshot")["value"]
        path = os.path.join(OUT, name)
        with open(path, "wb") as fh:
            fh.write(base64.b64decode(b64))
        print("shot", path, os.path.getsize(path))

    def wait(script, timeout=25):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if js(script):
                return True
            time.sleep(0.4)
        raise RuntimeError("timeout: " + script[:80])

    call("POST", f"{root}/url", {"url": BASE})
    call("POST", f"{root}/window/rect", {"width": 1440, "height": 900})
    wait("return document.querySelectorAll('.session-group .session-item').length >= 8")
    time.sleep(1.0)

    groups_js = """
      const list = document.getElementById('session-list');
      return [...document.querySelectorAll('.group-toggle')].map((t) => {
        const rows = document.getElementById(t.getAttribute('aria-controls'));
        const count = t.querySelector('.count');
        return {
          cwd: t.dataset.cwd,
          tag: t.tagName,
          expanded: t.getAttribute('aria-expanded'),
          rowsHidden: rows.hidden,
          countText: count.textContent,
          countVisible: getComputedStyle(count).display !== 'none',
          rows: rows.querySelectorAll('.session-item').length,
        };
      });
    """
    # 抽屉里的内容高度：`.session-list` 撑满视口时 scrollHeight 恒等于 clientHeight，
    # 所以直接量「组头 + 各组会话行」的盒子高度和（折叠后必须等量消失）
    heights_js = """
      const list = document.getElementById('session-list');
      const boxes = [...list.querySelectorAll('.group-title, .session-group')];
      const alpha = document.querySelector('.group-toggle').getAttribute('aria-controls');
      return {contentHeight: Math.round(boxes.reduce((n, e) => n + e.getBoundingClientRect().height, 0)),
              collapsedRowsHeight: Math.round(document.getElementById(alpha).getBoundingClientRect().height),
              listScrollHeight: Math.round(list.scrollHeight),
              listClientHeight: Math.round(list.clientHeight)};
    """
    before = js(groups_js)
    shot("01-groups-expanded.png")
    list_h_before = js(heights_js)

    # F3：点第一个工作区分组头折叠
    js("document.querySelector('.group-toggle').click(); return true;")
    time.sleep(0.4)
    after = js(groups_js)
    list_h_after = js(heights_js)
    shot("02-group-collapsed.png")

    # 刷新后仍折叠（状态按 cwd 存 localStorage）
    call("POST", f"{root}/url", {"url": BASE})
    wait("return document.querySelectorAll('.group-toggle').length >= 3")
    time.sleep(1.0)
    reloaded = js(groups_js)
    shot("03-group-collapsed-reload.png")
    # 还原成展开（后面截图不被它影响）
    js("document.querySelectorAll('.group-toggle[aria-expanded=\"false\"]').forEach((t) => t.click()); return true;")
    time.sleep(0.4)

    # 回归：桌面折叠态 56px 图标栏
    js("document.getElementById('btn-drawer-close').click(); return true;")
    time.sleep(0.6)
    rail = js("""
      const r = document.getElementById('btn-rail-more').getBoundingClientRect();
      const d = document.getElementById('drawer').getBoundingClientRect();
      const a = document.getElementById('app').getBoundingClientRect();
      return {railWidth: Math.round(d.width), appLeft: Math.round(a.left),
              railBtn: {left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom)}};
    """)
    shot("04-rail-56.png")

    # F1：rail ⋯ 的菜单必须贴在按钮右侧
    js("document.getElementById('btn-rail-more').click(); return true;")
    time.sleep(0.5)
    menu = js("""
      const m = document.getElementById('menu');
      const r = m.getBoundingClientRect();
      const b = document.getElementById('btn-rail-more').getBoundingClientRect();
      return {hidden: m.hidden, placement: m.dataset.placement || null, anchor: m.dataset.anchor || null,
              menu: {left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), height: Math.round(r.height), width: Math.round(r.width)},
              btn: {left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), bottom: Math.round(b.bottom)},
              viewport: {width: window.innerWidth, height: window.innerHeight}};
    """)
    shot("05-rail-menu.png")
    esc = js("""
      const m = document.getElementById('menu');
      document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
      return m.hidden;
    """)
    outside = js("""
      const m = document.getElementById('menu');
      document.getElementById('btn-rail-more').click();
      const open = !m.hidden;
      document.getElementById('prompt').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
      return {reopened: open, closedByOutsideClick: m.hidden};
    """)
    scroll = js("""
      const m = document.getElementById('menu');
      document.getElementById('btn-rail-more').click();
      const open = !m.hidden;
      window.dispatchEvent(new Event('scroll', {bubbles: false}));
      return {reopened: open, closedByScroll: m.hidden};
    """)
    blur = js("""
      const m = document.getElementById('menu');
      document.getElementById('btn-rail-more').click();
      const open = !m.hidden;
      window.dispatchEvent(new Event('blur'));
      return {reopened: open, closedByBlur: m.hidden};
    """)

    # F2：新建会话面板的 ▾/▸ 与 aria-expanded
    js("document.getElementById('btn-rail-expand').click(); return true;")
    time.sleep(0.6)
    js("document.getElementById('btn-new-session-toggle').click(); return true;")
    time.sleep(0.5)
    ns_open = js("""
      const t = document.getElementById('btn-new-session-toggle');
      const caret = t.querySelector('.caret');
      return {expanded: t.getAttribute('aria-expanded'),
              caret: getComputedStyle(caret, '::before').content,
              formHidden: document.getElementById('new-session').hidden,
              caretLabel: caret.textContent};
    """)
    shot("06-new-session-open.png")
    js("document.getElementById('btn-new-session-toggle').click(); return true;")
    time.sleep(0.4)
    ns_closed = js("""
      const t = document.getElementById('btn-new-session-toggle');
      const caret = t.querySelector('.caret');
      return {expanded: t.getAttribute('aria-expanded'),
              caret: getComputedStyle(caret, '::before').content,
              formHidden: document.getElementById('new-session').hidden};
    """)
    shot("07-new-session-collapsed.png")

    # F4：没有 model_change 的会话（/state 的 model=null、历史也没有）⇒ 占位「默认」
    js("""
      const rows = [...document.querySelectorAll('.session-item')];
      const target = rows.find((r) => r.textContent.includes('没有 model_change'));
      target.click();
      return true;
    """)
    time.sleep(2.5)
    model = js("""
      const s = document.getElementById('model-select');
      return {value: s.value, selectedText: s.options[s.selectedIndex].textContent,
              placeholderText: s.options[0].textContent, sub: document.getElementById('session-sub').textContent,
              usageFull: document.getElementById('usage-full').textContent,
              usageHidden: document.getElementById('usage-bar').hidden};
    """)
    shot("08-model-placeholder.png")

    # F4 反向：有 model_change 的会话必须选中真模型（不是「默认」）
    js("""
      const rows = [...document.querySelectorAll('.session-item')];
      rows.find((r) => r.textContent.includes('alpha 第 1 个会话')).click();
      return true;
    """)
    time.sleep(2.5)
    model_known = js("""
      const s = document.getElementById('model-select');
      return {value: s.value, selectedText: s.options[s.selectedIndex].textContent,
              sub: document.getElementById('session-sub').textContent};
    """)
    shot("10-model-from-state.png")

    # 回归：右键 .ctx-menu（真鼠标右键）
    box = js("""
      const el = document.querySelector('.msg.assistant');
      el.scrollIntoView({block: 'center'});
      const r = el.getBoundingClientRect();
      return {x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)};
    """)
    call("POST", f"{root}/actions", {"actions": [{
        "type": "pointer", "id": "mouse1", "parameters": {"pointerType": "mouse"},
        "actions": [
            {"type": "pointerMove", "duration": 0, "origin": "viewport", "x": box["x"], "y": box["y"]},
            {"type": "pointerDown", "button": 2},
            {"type": "pointerUp", "button": 2},
        ]}]})
    time.sleep(0.6)
    ctx = js("""
      const m = document.getElementById('ctx-menu');
      if (!m) return {exists: false};
      const r = m.getBoundingClientRect();
      return {exists: true, hidden: m.hidden, items: [...m.querySelectorAll('[data-act]')].map((b) => b.textContent),
              rect: {left: Math.round(r.left), top: Math.round(r.top)}};
    """)
    shot("09-ctx-menu.png")

    # 回归：用量脚注单行（inline span 的 client rect 数 = 1）
    usage = js("""
      const full = document.getElementById('usage-full');
      const bar = document.getElementById('usage-bar');
      return {text: full.textContent, rects: full.getClientRects().length,
              lineHeight: getComputedStyle(full).lineHeight,
              barHeight: Math.round(bar.getBoundingClientRect().height)};
    """)

    print("GROUPS-BEFORE:", json.dumps(before, ensure_ascii=False))
    print("GROUPS-AFTER:", json.dumps(after, ensure_ascii=False))
    print("LIST-HEIGHT:", json.dumps({"expanded": list_h_before, "collapsed": list_h_after,
                                      "deltaContent": list_h_before["contentHeight"] - list_h_after["contentHeight"],
                                      "deltaRows": list_h_before["collapsedRowsHeight"] - list_h_after["collapsedRowsHeight"]},
                                     ensure_ascii=False))
    print("GROUPS-AFTER-RELOAD:", json.dumps(reloaded, ensure_ascii=False))
    print("RAIL:", json.dumps(rail, ensure_ascii=False))
    print("RAIL-MENU:", json.dumps(menu, ensure_ascii=False))
    print("MENU-CLOSE:", json.dumps({"escape": esc, "outside": outside, "scroll": scroll, "blur": blur}, ensure_ascii=False))
    print("NEW-SESSION:", json.dumps({"open": ns_open, "closed": ns_closed}, ensure_ascii=False))
    print("MODEL:", json.dumps(model, ensure_ascii=False))
    print("MODEL-KNOWN:", json.dumps(model_known, ensure_ascii=False))
    print("CTX-MENU:", json.dumps(ctx, ensure_ascii=False))
    print("USAGE:", json.dumps(usage, ensure_ascii=False))

    call("DELETE", f"/session/{sid}")
    return 0


rc = 1
try:
    rc = main()
finally:
    proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
sys.exit(rc)
