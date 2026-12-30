(function () {
  "use strict";

  var API_URL = "https://sshcmvydvckqkbmvdjvj.supabase.co/functions/v1/send-verify-code?forceFunctionRegion=ap-northeast-1";
  var SESSION_KEY = "catball_account_session_v1";
  var GATE_ID = "pgGate";
  var STYLE_ID = "pgGuardStyle";
  var root = document.documentElement;
  var gate = null;
  var checking = false;
  var pollTimer = null;
  var lastData = null;

  root.classList.add("pg-pending");

  function readToken() {
    try {
      var value = JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
      if (value && typeof value.token === "string") return value.token;
    } catch (error) { /* 无会话 */ }
    return "";
  }

  function installStyles() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = [
      "html.pg-pending{visibility:hidden}",
      "body.pg-denied > *:not(#pgGate):not(#catballAccountRoot){visibility:hidden!important}",
      "#pgGate{position:fixed;inset:0;z-index:1200000;display:flex;align-items:center;justify-content:center;padding:22px;background:radial-gradient(circle at 15% 10%,#eef4ff 0,#f8fafc 42%,#eef2f7 100%);font-family:system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#0f172a}",
      "#pgGate.pg-behind{z-index:999998}",
      "#pgGate[hidden]{display:none}",
      ".pg-card{width:min(100%,470px);padding:28px 26px 24px;border:1px solid #dbe3ee;border-radius:20px;background:rgba(255,255,255,.96);box-shadow:0 24px 70px rgba(15,23,42,.16);text-align:center}",
      ".pg-kicker{display:inline-block;padding:4px 9px;border:1px solid #c7d8fb;border-radius:999px;background:#eff5ff;color:#3b63a8;font-size:10px;font-weight:800;letter-spacing:.12em}",
      ".pg-card h1{margin:14px 0 8px;font-size:24px;line-height:1.25}",
      ".pg-card p{margin:0;color:#5d6a7f;font-size:13px;line-height:1.75}",
      ".pg-actions{display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-top:20px}",
      ".pg-actions button{min-height:42px;padding:9px 12px;border-radius:10px;font:inherit;font-size:13px;font-weight:750;cursor:pointer}",
      ".pg-login{border:0;background:#7f9fe8;color:#fff}",
      ".pg-login:hover{background:#6d8ed8}",
      ".pg-apply{border:1px solid #d6dde8;background:#fff;color:#40506a}",
      ".pg-apply:hover{background:#f7f9fc}",
      ".pg-hint{margin-top:15px!important;color:#8995a8!important;font-size:11px!important}",
      "@media(max-width:520px){.pg-card{padding:24px 18px 20px}.pg-card h1{font-size:21px}.pg-actions{grid-template-columns:1fr}}"
    ].join("");
    document.head.appendChild(style);
  }

  function accountOverlayOpen() {
    var host = document.getElementById("catballAccountRoot");
    if (!host) return false;
    var overlay = host.querySelector(".cb-account-overlay");
    return Boolean(overlay && !overlay.hidden);
  }

  function ensureGate() {
    if (gate) return gate;
    installStyles();
    gate = document.createElement("div");
    gate.id = GATE_ID;
    gate.hidden = true;
    gate.innerHTML = [
      '<div class="pg-card" role="dialog" aria-modal="true" aria-labelledby="pgTitle">',
      '  <div class="pg-kicker">INSIDER PREVIEW</div>',
      '  <h1 id="pgTitle">Insider 预览空间</h1>',
      '  <p id="pgText"></p>',
      '  <div class="pg-actions">',
      '    <button class="pg-login" type="button">登录 / 注册</button>',
      '    <button class="pg-apply" type="button">申请 Insider 资格</button>',
      '  </div>',
      '  <p class="pg-hint">普通用户请在个人中心提交申请，由站长审核后开通；站长账号可直接进入。</p>',
      '</div>'
    ].join("");
    document.body.appendChild(gate);
    gate.querySelector(".pg-login").addEventListener("click", function () { openAccount("login"); });
    gate.querySelector(".pg-apply").addEventListener("click", function () { openAccount("apply"); });
    return gate;
  }

  function openAccount(mode) {
    if (!window.CatballAccount) {
      location.href = "/index.html";
      return;
    }
    if (gate) gate.classList.add("pg-behind");
    var promise;
    if (mode === "apply" && typeof window.CatballAccount.openProfile === "function") {
      promise = window.CatballAccount.openProfile();
    } else {
      promise = window.CatballAccount.ensureLogin("登录后即可申请 Insider 资格，或验证已有的预览权限。");
    }
    Promise.resolve(promise).then(function () {
      setTimeout(check, 500);
    }).catch(function () {
      setTimeout(check, 500);
    });
  }

  function showDenied(data) {
    lastData = data || {};
    root.classList.remove("pg-pending");
    var element = ensureGate();
    document.body.classList.add("pg-denied");
    element.hidden = false;
    element.classList.toggle("pg-behind", accountOverlayOpen());

    var loggedIn = Boolean(readToken()) && !data.loginRequired;
    var title = element.querySelector("#pgTitle");
    var text = element.querySelector("#pgText");
    var loginButton = element.querySelector(".pg-login");
    var applyButton = element.querySelector(".pg-apply");

    if (data.insider && !data.previewEnabled) {
      title.textContent = "预览空间暂时关闭";
    } else if (data.applicationStatus === "pending") {
      title.textContent = "申请审核中";
    } else if (!loggedIn) {
      title.textContent = "需要 Insider 资格";
    } else {
      title.textContent = "还没有预览权限";
    }
    text.textContent = data.reason || "请先登录并申请 Insider 资格。";

    loginButton.hidden = loggedIn;
    applyButton.textContent = data.insider && !data.previewEnabled
      ? "查看 Insider 状态"
      : data.applicationStatus === "pending"
        ? "查看申请状态"
        : "申请 Insider 资格";
    applyButton.hidden = false;
    if (!window.CatballAccount) {
      applyButton.hidden = true;
      loginButton.hidden = false;
      loginButton.textContent = "返回主页登录";
    }
  }

  function clearGate() {
    document.body.classList.remove("pg-denied");
    root.classList.remove("pg-pending");
    if (gate) {
      gate.hidden = true;
      gate.classList.remove("pg-behind");
    }
  }

  function check() {
    if (checking) return;
    checking = true;
    var token = readToken();
    var controller = new AbortController();
    var timeout = setTimeout(function () { controller.abort(); }, 10000);
    fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "preview-access", token: token }),
      signal: controller.signal
    }).then(function (response) {
      return response.json().catch(function () { return {}; });
    }).then(function (data) {
      if (data && data.allowed === true) clearGate();
      else showDenied(data || { reason: "预览权限验证失败，请刷新页面重试。" });
    }).catch(function () {
      showDenied({
        reason: token
          ? "暂时无法连接预览权限服务，请检查网络后刷新。"
          : "请先登录猫球小站，再验证 Insider 预览资格。",
        loginRequired: !token
      });
    }).finally(function () {
      clearTimeout(timeout);
      checking = false;
    });
  }

  function start() {
    installStyles();
    check();
    pollTimer = setInterval(check, 45000);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) check();
    });
    window.addEventListener("catball:account-state", function () {
      setTimeout(check, 450);
    });
    window.addEventListener("storage", function (event) {
      if (event.key === SESSION_KEY) setTimeout(check, 300);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
