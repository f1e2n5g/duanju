/*
 * 启动看门狗（普通脚本，ES5 写法，旧内核也能运行）。
 * 主程序（type=module）若加载失败或长时间没有渲染，页面会只剩深色背景（看起来“全黑”）。
 * 这里：1) 回报失败原因到 /api/v1/site/client-errors；2) 显示提示和“重新加载”按钮。
 * 主程序挂载后会设置 window.__wkkwBooted = true。
 */
(function () {
  var reported = 0;
  function report(kind, message, source) {
    if (reported >= 3) return;
    reported++;
    try {
      var body = JSON.stringify({ kind: kind, message: String(message || "").slice(0, 300), source: String(source || "").slice(0, 200), page: location.pathname });
      var x = new XMLHttpRequest();
      x.open("POST", "/api/v1/site/client-errors", true);
      x.setRequestHeader("Content-Type", "application/json");
      x.setRequestHeader("X-WKKW-Request", "1");
      x.send(body);
    } catch (e) {}
  }
  window.__wkkwReport = report;

  function showFallback(reason) {
    if (window.__wkkwBooted || document.getElementById("boot-fallback")) return;
    var root = document.getElementById("root");
    if (root && root.children.length > 0) return;
    var box = document.createElement("div");
    box.id = "boot-fallback";
    box.className = "boot-fallback";
    var p = document.createElement("p");
    p.appendChild(document.createTextNode("页面没有加载出来"));
    var small = document.createElement("p");
    small.className = "boot-fallback-hint";
    small.appendChild(document.createTextNode("可能是网络较慢或浏览器缓存了旧版本，请点下面按钮重试。若一直这样，可换用系统自带浏览器以外的浏览器（如夸克、Chrome）打开。"));
    var btn = document.createElement("button");
    btn.type = "button";
    btn.appendChild(document.createTextNode("重新加载"));
    btn.onclick = function () {
      // 带上时间参数绕过浏览器缓存的旧页面
      var u = location.pathname + (location.search ? location.search + "&" : "?") + "_r=" + Date.now();
      location.replace(u);
    };
    box.appendChild(p);
    box.appendChild(small);
    box.appendChild(btn);
    (document.body || document.documentElement).appendChild(box);
    report("boot_timeout", reason || "app not mounted", "");
  }

  // 脚本 / 样式文件加载失败（捕获阶段才能收到资源错误）
  window.addEventListener(
    "error",
    function (ev) {
      var t = ev && ev.target;
      if (t && t !== window && (t.tagName === "SCRIPT" || t.tagName === "LINK")) {
        report("resource_error", t.tagName, t.src || t.href);
        return;
      }
      if (!window.__wkkwBooted) report("js_error", ev && ev.message, (ev && ev.filename) + ":" + (ev && ev.lineno));
    },
    true
  );
  window.addEventListener("unhandledrejection", function (ev) {
    if (window.__wkkwBooted) return;
    var r = ev && ev.reason;
    report("rejection", (r && (r.message || r)) || "", "");
  });

  // 不支持 ES 模块的旧内核：type=module 脚本根本不会执行
  var s = document.createElement("script");
  if (!("noModule" in s)) report("no_module_support", "browser lacks ES modules", "");

  setTimeout(function () {
    if (!window.__wkkwBooted) showFallback("not mounted after 8s");
  }, 8000);
})();
