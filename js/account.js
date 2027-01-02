(() => {
  "use strict";

  const API_URL = "https://sshcmvydvckqkbmvdjvj.supabase.co/functions/v1/send-verify-code?forceFunctionRegion=ap-northeast-1";
  const IS_PREVIEW = /^\/preview(?:\/|$)/.test(location.pathname);
  const STATE_ACTION = IS_PREVIEW ? "preview-load" : "load";
  const SYNC_ACTION = IS_PREVIEW ? "preview-sync" : "sync";
  const REDEEM_URL = "https://sshcmvydvckqkbmvdjvj.supabase.co/functions/v1/redeem?forceFunctionRegion=ap-northeast-1";
  const NOTICES_URL = "https://sshcmvydvckqkbmvdjvj.supabase.co/functions/v1/notices?forceFunctionRegion=ap-northeast-1";
  const NOTICE_SEEN_KEY = "catball_notice_seen_v1";
  const SESSION_KEY = "catball_account_session_v1";
  const SHARED_DEFAULT_EMAIL = "public@catball.local";
  const SHARED_USERNAME = "PUBLIC";
  const ACCOUNT_UI_KEY = "catball_account_ui_v1";
  const GUEST_BACKUP_KEY = "catball_account_guest_backup_v1";
  const PENDING_GIFTS_KEY = "catball_pending_gifts_v1";
  const ECONOMY_KEY = "catball_economy_v1";
  const FOOD_KEY = "catball_food_v1";
  const NAME_KEY = "catball_pet_name_v1";
  const DEVICE_KEY = "catball_device_id_v1";
  const GUEST_TRANSFER_KEY = "catball_guest_transfer_pending_v1";
  const GUEST_TRANSFER_BACKUP_KEY = "catball_guest_transfer_backup_v1";
  const DEFAULT_INVENTORY = {
    signUntil: 0,
    scooterUntil: 0,
    speedPotionUntil: 0,
    ingotUntil: 0,
    glassesUntil: 0,
    vipUntil: 0,
    brushOwned: false,
    equipped: "",
    pvpBag: [],
    pvpProfessions: [],
    catballFightLicense: false,
    catballFightLicenseSince: 0,
    catballFightDlcWenyan: false,
    catballFightDlcWenyanSince: 0,
    catballFightDlcCs: false,
    catballFightDlcCsSince: 0,
    catballFightTrialUsed: false,
    catballFightTrialStartedAt: 0,
    catballFightTrialUntil: 0
  };

  let session = readSession();
  let snapshot = null;
  let revision = 0;
  let hydrated = false;
  let dirty = false;
  let changeVersion = 0;
  let syncTimer = null;
  let syncPromise = null;
  let syncRetryTimer = null;
  let syncFailureCount = 0;
  let cloudRetryTimer = null;
  let cloudFailureCount = 0;
  let hydrationPromise = null;
  let nickname = "";
  let authMode = "code";
  let panelOpenedAt = 0;
  let overlayPointerDown = false;
  let pendingSessionReload = false;
  let resetOrigin = "login";
  let resetCountdown = 0;
  let resetCountdownTimer = null;
  let transferCountdown = 0;
  let transferCountdownTimer = null;
  let transferToken = "";
  let transferVerifiedEmail = "";
  let transferInitialized = false;
  let syncStatus = session ? "正在检查登录状态" : "未登录";
  let loginPromise = null;
  let resolveLogin = null;
  let importResolver = null;
  let countdown = 0;
  let countdownTimer = null;
  let toastTimer = null;
  let ui = {};
  let readyResolve;
  const ready = new Promise(resolve => { readyResolve = resolve; });
  let noticeStarted = false;
  let noticeLoading = false;
  let noticeQueue = [];
  let noticeActive = null;
  let noticeRoot = null;
  let noticePreviousFocus = null;
  let noticePreviousOverflow = "";
  let noticePollTimer = null;
  let noticeRefreshTimer = null;
  let insiderStatusData = null;
  let membershipState = {
    active: false,
    tier: "",
    expiresAt: "",
    trialUsed: false,
    trialAvailable: false,
    pvpBonusSeconds: 0
  };

  function storageGet(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }

  function storageSet(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (error) {
      console.error("猫球账号无法写入本地存档", error);
      return false;
    }
  }

  function storageRemove(key) {
    try { localStorage.removeItem(key); } catch { /* 浏览器禁用存储时忽略 */ }
  }

  function getDeviceId() {
    let id = storageGet(DEVICE_KEY);
    if (id && /^[A-Za-z0-9_-]{16,64}$/.test(id)) return id;
    id = (typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`).replace(/[^A-Za-z0-9_-]/g, "");
    if (id.length < 16) id = `${id}${Math.random().toString(36).slice(2, 12)}`.slice(0, 64);
    storageSet(DEVICE_KEY, id);
    return id;
  }

  function readGuestTransferPending() {
    try {
      const value = JSON.parse(storageGet(GUEST_TRANSFER_KEY) || "null");
      return value && typeof value.code === "string" ? value : null;
    } catch {
      return null;
    }
  }

  function saveGuestTransferPending(value) {
    if (value) storageSet(GUEST_TRANSFER_KEY, JSON.stringify(value));
    else storageRemove(GUEST_TRANSFER_KEY);
  }

  function clearGuestAssets() {
    if (session) return;
    const current = readLocalState();
    applyLocalState({ petName: current.petName, points: 0, food: 0, inventory: {} });
    emit("guest-transfer-cleared");
  }

  function restoreGuestTransferBackup() {
    if (session) return false;
    const raw = storageGet(GUEST_TRANSFER_BACKUP_KEY);
    if (!raw) return false;
    try {
      const backup = normalizeState(JSON.parse(raw));
      const current = readLocalState();
      const inventory = { ...backup.inventory };
      for (const key of [
        "signUntil",
        "scooterUntil",
        "speedPotionUntil",
        "ingotUntil",
        "glassesUntil",
        "vipUntil",
        "magnifierUntil",
        "luckyUntil"
      ]) {
        inventory[key] = Math.max(Number(backup.inventory[key]) || 0, Number(current.inventory[key]) || 0);
      }
      inventory.luckyPermanent = Boolean(backup.inventory.luckyPermanent || current.inventory.luckyPermanent);
      inventory.brushOwned = Boolean(backup.inventory.brushOwned || current.inventory.brushOwned);
      inventory.catballFightDlcWenyan = Boolean(backup.inventory.catballFightDlcWenyan || current.inventory.catballFightDlcWenyan);
      inventory.catballFightDlcWenyanSince = Math.max(
        Number(backup.inventory.catballFightDlcWenyanSince) || 0,
        Number(current.inventory.catballFightDlcWenyanSince) || 0
      );
      inventory.catballFightDlcCs = Boolean(backup.inventory.catballFightDlcCs || current.inventory.catballFightDlcCs);
      inventory.catballFightDlcCsSince = Math.max(
        Number(backup.inventory.catballFightDlcCsSince) || 0,
        Number(current.inventory.catballFightDlcCsSince) || 0
      );
      inventory.equipped = current.inventory.equipped || backup.inventory.equipped || "";
      const bag = [...(current.inventory.pvpBag || []), ...(backup.inventory.pvpBag || [])];
      const uniqueBag = [];
      for (const item of bag) {
        if (!uniqueBag.some((existing) => existing.id === item.id)) uniqueBag.push(item);
      }
      inventory.pvpBag = uniqueBag.slice(0, 8);
      applyLocalState({
        petName: current.petName || backup.petName,
        points: current.points + backup.points,
        food: current.food + backup.food,
        inventory
      });
      storageRemove(GUEST_TRANSFER_BACKUP_KEY);
      emit("guest-transfer-restored");
      notify("转移码未成功领取，本机资产已恢复");
      return true;
    } catch {
      storageRemove(GUEST_TRANSFER_BACKUP_KEY);
      return false;
    }
  }

  function readSession() {
    try {
      const value = JSON.parse(storageGet(SESSION_KEY) || "null");
      if (value && typeof value.token === "string" && typeof value.email === "string") {
        return {
          token: value.token,
          email: value.email,
          displayEmail: typeof value.displayEmail === "string" ? value.displayEmail : value.email,
          username: typeof value.username === "string" ? value.username : "",
          accountType: value.accountType === "username" ? "username" : "email",
          isAdmin: Boolean(value.isAdmin),
          shared: Boolean(value.shared),
          insider: Boolean(value.insider)
        };
      }
    } catch { /* 无效会话按未登录处理 */ }
    return null;
  }

  function saveSession() {
    if (session) storageSet(SESSION_KEY, JSON.stringify({
      token: session.token,
      email: session.email,
      displayEmail: session.displayEmail || session.email,
      username: session.username || "",
      accountType: session.accountType === "username" ? "username" : "email",
      isAdmin: Boolean(session.isAdmin),
      shared: Boolean(session.shared),
      insider: Boolean(session.insider)
    }));
    else storageRemove(SESSION_KEY);
  }

  function normalizeState(value) {
    const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    const points = Number(source.points);
    const food = Number(source.food);
    const inventory = source.inventory && typeof source.inventory === "object" && !Array.isArray(source.inventory)
      ? { ...DEFAULT_INVENTORY, ...source.inventory }
      : { ...DEFAULT_INVENTORY };
    inventory.pvpBag = Array.isArray(inventory.pvpBag) ? inventory.pvpBag : [];
    inventory.pvpProfessions = Array.isArray(inventory.pvpProfessions) ? inventory.pvpProfessions : [];
    return {
      petName: String(source.petName || "猫球").trim().slice(0, 16) || "猫球",
      food: Number.isSafeInteger(food) && food >= 0 ? food : 0,
      points: Number.isSafeInteger(points) && points >= 0 ? points : 0,
      inventory
    };
  }

  function readLocalState() {
    let economy = {};
    try {
      const parsed = JSON.parse(storageGet(ECONOMY_KEY) || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) economy = parsed;
    } catch { /* 损坏的经济数据使用默认值 */ }
    return normalizeState({
      petName: storageGet(NAME_KEY) || "猫球",
      food: Number.parseInt(storageGet(FOOD_KEY) || "0", 10),
      points: economy.points,
      inventory: economy.inventory
    });
  }

  function applyLocalState(value) {
    const state = normalizeState(value);
    const results = [
      storageSet(NAME_KEY, state.petName),
      storageSet(FOOD_KEY, String(state.food)),
      storageSet(ECONOMY_KEY, JSON.stringify({ points: state.points, inventory: state.inventory }))
    ];
    if (results.includes(false)) notify("浏览器存储失败，请检查可用空间");
  }

  function captureGuestState() {
    if (!storageGet(GUEST_BACKUP_KEY)) storageSet(GUEST_BACKUP_KEY, JSON.stringify(readLocalState()));
  }

  function restoreGuestState() {
    const backup = storageGet(GUEST_BACKUP_KEY);
    if (backup) {
      try { applyLocalState(JSON.parse(backup)); } catch { applyLocalState(null); }
    }
    storageRemove(GUEST_BACKUP_KEY);
  }

  // 登录失效时本机不再保留任何账号积分，避免旧快照/游客备份叠加出双倍或异常数值。
  // 重新登录后由 hydrate() 从云端重新拉取真正的积分。
  function clearPointsOnExpiry() {
    const current = readLocalState();
    applyLocalState({
      petName: current.petName,
      points: 0,
      food: current.food,
      inventory: current.inventory
    });
    storageRemove(GUEST_BACKUP_KEY);
  }

  function emit(reason) {
    window.dispatchEvent(new CustomEvent("catball:account-state", {
      detail: { reason, user: getUser(), snapshot: getSnapshot(), syncStatus, membership: getMembership() }
    }));
  }

  function getUser() {
    return session ? {
      email: session.displayEmail || session.email,
      accountEmail: session.email,
      username: session.username || "",
      accountType: session.accountType || "email",
      isAdmin: Boolean(session.isAdmin),
      shared: Boolean(session.shared),
      nickname: nickname || "",
      insider: Boolean(session.insider)
    } : null;
  }

  function getSnapshot() {
    return snapshot ? { state: JSON.parse(JSON.stringify(snapshot)), revision } : null;
  }

  function getMembership() {
    return {
      active: Boolean(membershipState.active),
      tier: membershipState.active ? membershipState.tier : "",
      expiresAt: membershipState.expiresAt || "",
      trialUsed: Boolean(membershipState.trialUsed),
      trialAvailable: Boolean(membershipState.trialAvailable),
      pvpBonusSeconds: Number(membershipState.pvpBonusSeconds) || 0
    };
  }

  function resetMembership() {
    membershipState = {
      active: false,
      tier: "",
      expiresAt: "",
      trialUsed: false,
      trialAvailable: false,
      pvpBonusSeconds: 0
    };
  }

  async function loadMembership(notifyChange = true) {
    if (!session) {
      resetMembership();
      if (notifyChange) emit("membership-guest");
      return { ok: false, msg: "未登录" };
    }
    try {
      const data = await request("membership-status", { token: session.token });
      if (data.code === "UNAUTHORIZED") {
        expireSession();
        return data;
      }
      if (data.ok) {
        membershipState = {
          active: Boolean(data.active),
          tier: typeof data.tier === "string" ? data.tier : "",
          expiresAt: typeof data.expiresAt === "string" ? data.expiresAt : "",
          trialUsed: Boolean(data.trialUsed),
          trialAvailable: Boolean(data.trialAvailable),
          pvpBonusSeconds: Number(data.pvpBonusSeconds) || 0
        };
        if (notifyChange) emit("membership");
      }
      return data;
    } catch (error) {
      console.error("会员状态读取失败", error);
      return { ok: false, msg: networkMessage(error) };
    }
  }

  async function buyMembership(tier, months) {
    if (!session) return { ok: false, code: "UNAUTHORIZED", msg: "请先登录后再购买会员" };
    const data = await request("membership-purchase", {
      token: session.token,
      tier,
      months
    });
    if (data.code === "UNAUTHORIZED") {
      expireSession();
      return data;
    }
    if (data.ok) {
      if (data.state && Number.isSafeInteger(Number(data.revision))) {
        applyRemoteState(data.state, Number(data.revision), "membership-purchased");
      }
      await loadMembership(false);
      emit("membership");
    }
    return data;
  }

  async function startMembershipTrial() {
    if (!session) return { ok: false, code: "UNAUTHORIZED", msg: "请先登录后再领取会员试用" };
    const data = await request("membership-trial", { token: session.token });
    if (data.code === "UNAUTHORIZED") {
      expireSession();
      return data;
    }
    if (data.ok) {
      if (data.state && Number.isSafeInteger(Number(data.revision))) {
        applyRemoteState(data.state, Number(data.revision), "membership-trial");
      }
      await loadMembership(false);
      emit("membership");
    }
    return data;
  }

  async function purchaseDlc(dlcId) {
    if (!session) return { ok: false, code: "UNAUTHORIZED", msg: "请先登录后再购买 DLC" };
    const id = typeof dlcId === "string" ? dlcId.trim() : "";
    if (!id) return { ok: false, msg: "DLC 标识无效" };
    const data = await request("purchase-dlc", { token: session.token, dlcId: id });
    if (data.code === "UNAUTHORIZED") {
      expireSession();
      return data;
    }
    if (data.state && Number.isSafeInteger(Number(data.revision))) {
      applyRemoteState(data.state, Number(data.revision), data.ok ? "dlc-purchased" : "dlc-purchase-rejected");
    }
    return data;
  }

  function setSyncStatus(value) {
    syncStatus = value;
    if (ui.sync) ui.sync.textContent = value;
    if (ui.launcher) ui.launcher.title = session ? `${session.displayEmail || session.email}\n${value}` : "登录后同步猫球数据";
  }

  function notify(message) {
    if (!ui.toast) return;
    clearTimeout(toastTimer);
    ui.toast.textContent = String(message || "");
    ui.toast.hidden = !message;
    if (message) toastTimer = setTimeout(() => { ui.toast.hidden = true; }, 4200);
  }

  function updateUi() {
    if (!ui.launcher) return;
    const displayName = session ? (nickname || session.displayEmail || session.email) : "登录 / 注册";
    const avatarSource = session ? (nickname || session.displayEmail || session.email) : "猫";
    const avatarText = Array.from(avatarSource)[0] || "猫";
    ui.launcher.classList.toggle("authenticated", Boolean(session));
    ui.label.textContent = displayName;
    ui.avatar.textContent = avatarText.toUpperCase();
    ui.profileAvatar.textContent = avatarText.toUpperCase();
    ui.profileNickname.textContent = session ? (nickname || "未设置昵称") : "";
    ui.accountEmail.textContent = session ? (session.displayEmail || session.email) : "";
    if (ui.nicknameInput && document.activeElement !== ui.nicknameInput) ui.nicknameInput.value = nickname;
    ui.sync.textContent = syncStatus;
    if (ui.transferCurrentEmail) ui.transferCurrentEmail.textContent = session ? (session.displayEmail || session.email) : "未登录";
    if (ui.guestCreateBlock) ui.guestCreateBlock.hidden = Boolean(session);
    if (ui.guestClaimBlock) ui.guestClaimBlock.hidden = !session;
    if (ui.guestClaimDivider) ui.guestClaimDivider.hidden = !session;
    if (ui.guestSummary && !session) updateGuestSummary();
  }

  function buildUi() {
    const root = document.createElement("div");
    root.id = "catballAccountRoot";
    root.innerHTML = `
      <button class="cb-account-launcher" type="button" aria-haspopup="dialog" aria-label="账号与个人中心">
        <span class="cb-account-avatar" aria-hidden="true">猫</span>
        <span class="cb-account-label">登录 / 注册</span>
      </button>
      <div class="cb-account-overlay" hidden>
        <section class="cb-account-dialog" role="dialog" aria-modal="true" aria-labelledby="cbAccountTitle">
          <div class="cb-account-head">
            <h2 class="cb-account-title" id="cbAccountTitle">猫球账号</h2>
            <button class="cb-account-close" type="button" aria-label="关闭">×</button>
          </div>
          <form class="cb-account-login" novalidate>
            <div class="cb-account-tabs" role="tablist" aria-label="登录方式">
              <button class="cb-account-tab active" type="button" data-auth-mode="code" role="tab">验证码登录</button>
              <button class="cb-account-tab" type="button" data-auth-mode="password" role="tab">密码登录</button>
              <button class="cb-account-tab" type="button" data-auth-mode="register" role="tab">用户名注册</button>
            </div>
            <p class="cb-account-description cb-account-reason">邮箱验证码即可注册或登录，猫球数据会同步到云端。</p>
            <div class="cb-account-code-mode">
              <label class="cb-account-field">邮箱
                <span class="cb-account-input-row">
                  <input class="cb-account-input" name="email" type="email" inputmode="email" autocomplete="email" maxlength="254" placeholder="name@example.com">
                  <button class="cb-account-send" type="button">获取验证码</button>
                </span>
              </label>
              <label class="cb-account-field">6 位数字验证码
                <input class="cb-account-input" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="000000">
              </label>
            </div>
            <div class="cb-account-password-mode" hidden>
              <label class="cb-account-field">邮箱 / 用户名
                <input class="cb-account-input" name="passwordEmail" type="text" inputmode="text" autocomplete="username" maxlength="254" placeholder="邮箱、用户名或共用账户名 PUBLIC">
              </label>
              <label class="cb-account-field">密码
                <input class="cb-account-input" name="loginPassword" type="password" autocomplete="current-password" minlength="6" maxlength="72" placeholder="输入密码">
              </label>
              <button class="cb-account-link cb-account-forgot" type="button">忘记密码？</button>
              <p class="cb-account-hint">邮箱账号可用邮箱验证码登录后设置密码；无邮箱用户名账号直接在左侧输入用户名和密码。</p>
            </div>
            <div class="cb-account-register-mode" hidden>
              <p class="cb-account-description">无邮箱账号需要绑定邮箱账号提供的激活码才能激活。普通邮箱账号每 7 天可生成 1 个，有效会员 5 个，站长不限。</p>
              <label class="cb-account-field">用户名（3~20 个字符）
                <input class="cb-account-input" name="regUsername" type="text" autocomplete="username" maxlength="20" placeholder="例如 catball_syc">
              </label>
              <label class="cb-account-field">密码
                <input class="cb-account-input" name="regPassword" type="password" autocomplete="new-password" minlength="6" maxlength="72" placeholder="6~72 位密码">
              </label>
              <label class="cb-account-field">确认密码
                <input class="cb-account-input" name="regPasswordConfirm" type="password" autocomplete="new-password" minlength="6" maxlength="72" placeholder="再次输入密码">
              </label>
              <label class="cb-account-field">邮箱账号授权码
                <input class="cb-account-input" name="registerCode" type="text" autocomplete="off" maxlength="16" placeholder="AC-XXXX-XXXX">
              </label>
              <p class="cb-account-hint">用户名注册后不能修改；这种账号没有邮箱，忘记密码将无法通过邮箱找回。</p>
            </div>
            <button class="cb-account-primary cb-account-login-submit" type="submit">验证并登录</button>
            <p class="cb-account-message" role="status"></p>
            <button class="cb-account-link cb-account-open-transfer" type="button">账号财产转移 · 旧账户 → 新账户</button>
          </form>
          <div class="cb-account-profile" hidden>
            <div class="cb-account-profile-head">
              <span class="cb-account-avatar cb-account-avatar-large" aria-hidden="true">猫</span>
              <div class="cb-account-profile-identity">
                <strong class="cb-account-profile-nickname">未设置昵称</strong>
                <p class="cb-account-email"></p>
              </div>
            </div>
            <form class="cb-account-nickname-form" novalidate>
              <label class="cb-account-field">账号昵称（与猫球名字分开）
                <span class="cb-account-input-row">
                  <input class="cb-account-input" name="nickname" type="text" maxlength="16" placeholder="输入 1~16 个字符">
                  <button class="cb-account-send" type="submit">保存昵称</button>
                </span>
              </label>
            </form>
            <p class="cb-account-sync"></p>
            <section class="cb-pvp-quota-card" aria-label="PVP 联机额度">
              <div class="cb-pvp-quota-head">
                <div>
                  <strong class="cb-pvp-quota-title">PVP 联机额度</strong>
                  <p class="cb-pvp-quota-desc">每个自然月 4 分 10 秒（250 秒），仅联机对局消耗；额度用完不会打断正在进行的一局。</p>
                </div>
                <span class="cb-pvp-quota-percent">--</span>
              </div>
              <div class="cb-pvp-quota-track" role="progressbar" aria-valuemin="0" aria-valuemax="250" aria-valuenow="0">
                <span class="cb-pvp-quota-fill"></span>
              </div>
              <div class="cb-pvp-quota-foot">
                <span class="cb-pvp-quota-copy">正在读取…</span>
                <button class="cb-account-link cb-pvp-quota-refresh" type="button">刷新</button>
              </div>
              <p class="cb-pvp-quota-message" role="status"></p>
            </section>
            <div class="cb-account-actions">
              <button class="cb-account-secondary cb-account-refresh" type="button">刷新云端</button>
              <button class="cb-account-primary cb-account-logout" type="button">退出登录</button>
            </div>
            <button class="cb-account-secondary cb-account-wide-action cb-account-open-set-password" type="button">设置 / 修改密码</button>
            <button class="cb-account-secondary cb-account-wide-action cb-account-open-transfer" type="button">账号财产转移</button>
            <section class="cb-activation-card" hidden>
              <div class="cb-activation-head">
                <div>
                  <strong class="cb-activation-title">无邮箱账号激活码</strong>
                  <p class="cb-activation-desc">把激活码发给要注册无邮箱用户名账号的人。普通邮箱账号每 7 天 1 个，有效会员 5 个，站长不限。</p>
                </div>
                <span class="cb-activation-badge">每周额度</span>
              </div>
              <p class="cb-activation-status">正在读取额度…</p>
              <div class="cb-activation-result" hidden>
                <span class="cb-activation-result-label">新激活码</span>
                <code class="cb-activation-code"></code>
                <button class="cb-account-secondary cb-activation-copy" type="button">复制激活码</button>
              </div>
              <div class="cb-activation-list" hidden></div>
              <button class="cb-account-primary cb-activation-issue" type="button">生成激活码</button>
              <p class="cb-account-message cb-activation-message" role="status"></p>
            </section>
            <section class="cb-insider-card">
              <div class="cb-insider-head">
                <div>
                  <strong class="cb-insider-title">Insider 预览空间</strong>
                  <p class="cb-insider-desc">申请通过后可以访问 /preview 的完整站点预览。基础审核费 150 积分，会员价：Super 120 / Pro 45 / Ultimate 15；积分不足对应费用时无法通过。站长账号始终可以进入。</p>
                </div>
                <span class="cb-insider-badge" hidden>INSIDER</span>
              </div>
              <p class="cb-insider-status">正在读取资格…</p>
              <textarea class="cb-insider-input" rows="2" maxlength="500" placeholder="申请理由（可选，最多 500 字）"></textarea>
              <div class="cb-insider-actions">
                <button class="cb-account-primary cb-insider-apply" type="button">申请 Insider 资格（150 积分起）</button>
                <button class="cb-account-secondary cb-insider-preview" type="button" hidden>进入 Insider 预览空间</button>
              </div>
              <p class="cb-account-message cb-insider-message" role="status"></p>
            </section>
            <p class="cb-account-message cb-account-profile-message" role="status"></p>
          </div>
          <form class="cb-account-reset" novalidate hidden>
            <p class="cb-account-description">通过邮箱验证码重置密码，验证码 5 分钟内有效。</p>
            <label class="cb-account-field">邮箱
              <span class="cb-account-input-row">
                <input class="cb-account-input" name="resetEmail" type="email" inputmode="email" autocomplete="email" maxlength="254" placeholder="name@example.com">
                <button class="cb-account-send cb-account-reset-send" type="button">获取重置码</button>
              </span>
            </label>
            <label class="cb-account-field">6 位重置验证码
              <input class="cb-account-input" name="resetCode" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000">
            </label>
            <label class="cb-account-field">新密码
              <input class="cb-account-input" name="newPassword" type="password" autocomplete="new-password" minlength="6" maxlength="72" placeholder="6~72 位密码">
            </label>
            <label class="cb-account-field">确认新密码
              <input class="cb-account-input" name="confirmNewPassword" type="password" autocomplete="new-password" minlength="6" maxlength="72" placeholder="再次输入新密码">
            </label>
            <button class="cb-account-primary" type="submit">确认重置密码</button>
            <button class="cb-account-secondary cb-account-wide-action cb-account-reset-back" type="button">返回</button>
            <p class="cb-account-message cb-account-reset-message" role="status"></p>
          </form>
          <form class="cb-account-set-password" novalidate hidden>
            <p class="cb-account-description">邮箱账号可以在这里设置密码；无邮箱用户名账号也可以在这里修改密码。</p>
            <label class="cb-account-field">新密码
              <input class="cb-account-input" name="setPassword" type="password" autocomplete="new-password" minlength="6" maxlength="72" placeholder="6~72 位密码">
            </label>
            <label class="cb-account-field">确认新密码
              <input class="cb-account-input" name="setPasswordConfirm" type="password" autocomplete="new-password" minlength="6" maxlength="72" placeholder="再次输入新密码">
            </label>
            <button class="cb-account-primary" type="submit">保存密码</button>
            <button class="cb-account-link cb-account-set-to-reset" type="button">已设置过密码？用邮箱验证码修改</button>
            <button class="cb-account-secondary cb-account-wide-action cb-account-set-back" type="button">返回个人中心</button>
            <p class="cb-account-message cb-account-set-message" role="status"></p>
          </form>
          <div class="cb-account-transfer" hidden>
            <p class="cb-account-description">把旧账户的积分、猫粮、装扮和 PVP 物品一次性转移到新账户。旧账户必须完成邮箱验证，双方都要签署转移同意书；领取成功后旧账户资产立即清零，不能撤回。转移以旧账户的云端存档为准，发起前请先在旧设备刷新云端。</p>
            <section class="cb-transfer-agreement" aria-labelledby="cbTransferAgreementTitle">
              <h3 class="cb-transfer-agreement-title" id="cbTransferAgreementTitle">账号财产转移同意书</h3>
              <div class="cb-transfer-agreement-body" tabindex="0">
                <p><strong>一、转移目的</strong><br>本人确认，本次账号财产转移仅用于将本人名下旧账户的积分、猫粮、装扮及 PVP 物品迁移至本人控制的新账户，属于正常的个人资产整理，不涉及任何交易、代持、出租或变现行为。</p>
                <p><strong>二、真实性承诺</strong><br>本人承诺：旧账户与新账户均为本人所有，或本人已取得账户所有人的明确授权；转移过程中的邮箱验证均由本人亲自完成，不代替他人操作；所转移的积分、猫粮及物品均通过站内正常途径获得，来源合法合规。</p>
                <p><strong>三、禁止作弊</strong><br>本人保证不存在且不会实施刷分、刷猫粮、利用漏洞重复领取、脚本批量注册、盗用他人账号、洗积分、倒卖资产等任何作弊或违规行为，也不会借账号转移规避风控、封禁或核查。</p>
                <p><strong>四、违约后果</strong><br>一经发现本人存在上述作弊、欺诈或违规行为，站方有权立即取消本次转移、追回已转移的资产、冻结或永久封禁相关账户，并保留进一步追究责任的权利；由此产生的一切损失由本人自行承担。</p>
                <p><strong>五、不可撤回与风险自担</strong><br>本人已了解：转移码一经使用即失效，旧账户的积分、猫粮、装扮及 PVP 物品将立即清零且无法恢复；转移码泄露、误填新账户邮箱、设备丢失等风险由本人承担。</p>
                <p><strong>六、记录留存</strong><br>本人同意站方记录本次转移的旧账户邮箱、新账户邮箱、同意书版本及签署时间，用于安全审计与争议处理。</p>
              </div>
            </section>
            <div class="cb-transfer-block">
              <h3 class="cb-transfer-title">第一步 · 在旧设备生成转移码</h3>
              <label class="cb-account-field">旧账户邮箱
                <span class="cb-account-input-row">
                  <input class="cb-account-input" name="transferOldEmail" type="email" inputmode="email" autocomplete="email" maxlength="254" placeholder="旧账户邮箱">
                  <button class="cb-account-send cb-transfer-send" type="button">发送验证</button>
                </span>
              </label>
              <label class="cb-account-field">旧账户邮箱验证码
                <input class="cb-account-input" name="transferCode" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6 位验证码">
              </label>
              <button class="cb-account-secondary cb-transfer-verify" type="button">验证旧账户邮箱</button>
              <label class="cb-account-field cb-transfer-target-field">新账户邮箱
                <input class="cb-account-input" name="transferTargetEmail" type="email" inputmode="email" maxlength="254" placeholder="接收财产的新账户邮箱">
              </label>
              <label class="cb-account-consent">
                <input type="checkbox" name="transferAgreeCreate">
                <span>我已阅读并同意上方《账号财产转移同意书》，确认本次转移仅用于本人资产整理，并保证上述承诺真实有效；转移成功后，旧账户的积分、猫粮、装扮和 PVP 物品全部清零，资产归新账户所有，操作不可撤回。</span>
              </label>
              <button class="cb-account-primary cb-transfer-create" type="button">签署同意书并生成转移码</button>
              <div class="cb-transfer-result" hidden>
                <strong>转移码</strong>
                <code class="cb-transfer-code"></code>
                <button class="cb-account-secondary cb-transfer-copy" type="button">复制转移码</button>
                <p class="cb-transfer-expire"></p>
              </div>
            </div>
            <div class="cb-transfer-block cb-transfer-guest-create" hidden>
              <h3 class="cb-transfer-title">没有登录账户的设备？</h3>
              <p class="cb-account-description">这台设备上的猫球数据还没有绑定账号，也可以直接转给一个账户。生成本机资产转移码后，在目标账户登录的设备上领取即可。</p>
              <div class="cb-transfer-guest-summary"></div>
              <label class="cb-account-field">目标账户邮箱
                <input class="cb-account-input" name="guestTargetEmail" type="email" inputmode="email" maxlength="254" placeholder="接收本机财产的账户邮箱">
              </label>
              <label class="cb-account-consent">
                <input type="checkbox" name="guestAgreeCreate">
                <span>我确认这台设备上的积分、猫粮、装扮和 PVP 物品属于本人，并同意把它们并入上方目标账户；转移码只能使用一次。</span>
              </label>
              <button class="cb-account-primary cb-guest-create" type="button">生成本机资产转移码</button>
              <div class="cb-transfer-result cb-guest-result" hidden>
                <strong>本机资产转移码</strong>
                <code class="cb-guest-code"></code>
                <button class="cb-account-secondary cb-guest-copy" type="button">复制转移码</button>
                <p class="cb-guest-expire"></p>
              </div>
            </div>
            <div class="cb-transfer-divider"><span>然后在新设备登录新账户领取</span></div>
            <div class="cb-transfer-block">
              <h3 class="cb-transfer-title">第二步 · 在新设备领取</h3>
              <p class="cb-transfer-current">当前登录：<strong class="cb-transfer-current-email">未登录</strong></p>
              <label class="cb-account-field">转移码
                <input class="cb-account-input" name="transferClaimCode" type="text" maxlength="13" placeholder="TR-XXXX-XXXX" autocomplete="off">
              </label>
              <label class="cb-account-consent">
                <input type="checkbox" name="transferAgreeClaim">
                <span>我已阅读并同意上方《账号财产转移同意书》，确认由当前登录的新账户接收这些财产，并承诺不存在刷分、作弊或规避风控的意图；旧账户资产在领取后立即清零。</span>
              </label>
              <button class="cb-account-primary cb-transfer-claim" type="button">领取财产并清零旧账户</button>
            </div>
            <div class="cb-transfer-divider cb-transfer-guest-claim-divider"><span>或者领取没有账号设备的财产</span></div>
            <div class="cb-transfer-block cb-transfer-guest-claim" hidden>
              <h3 class="cb-transfer-title">领取本机游客资产</h3>
              <label class="cb-account-field">本机资产转移码
                <input class="cb-account-input" name="guestClaimCode" type="text" maxlength="13" placeholder="GT-XXXX-XXXX" autocomplete="off">
              </label>
              <label class="cb-account-consent">
                <input type="checkbox" name="guestAgreeClaim">
                <span>我确认由当前登录账户接收这台设备的本机资产，并同意该转移码领取后立即失效。</span>
              </label>
              <button class="cb-account-primary cb-guest-claim" type="button">领取到当前账户</button>
            </div>
            <button class="cb-account-secondary cb-account-wide-action cb-transfer-back" type="button">返回</button>
            <p class="cb-account-message cb-transfer-message" role="status"></p>
            <details class="cb-transfer-history" hidden>
              <summary>转移记录<span class="cb-transfer-history-count"></span><small>仅站长可见</small></summary>
              <div class="cb-transfer-history-list" role="status">正在加载转移记录…</div>
            </details>
          </div>
          <div class="cb-account-import" hidden>
            <p class="cb-account-description">这个账号还没有云端存档。是否把当前浏览器的猫球数据作为初始存档？不会与云端数据相加。</p>
            <div class="cb-account-import-summary"></div>
            <div class="cb-account-import-options">
              <button class="cb-account-primary cb-account-import-local" type="button">导入本机数据并登录</button>
              <button class="cb-account-secondary cb-account-import-empty" type="button">使用空存档并登录</button>
            </div>
            <button class="cb-account-cancel" type="button">取消</button>
          </div>
        </section>
      </div>
      <div class="cb-account-toast" role="status" hidden></div>`;
    document.body.appendChild(root);
    ui = {
      launcher: root.querySelector(".cb-account-launcher"),
      label: root.querySelector(".cb-account-label"),
      avatar: root.querySelector(".cb-account-launcher .cb-account-avatar"),
      profileAvatar: root.querySelector(".cb-account-avatar-large"),
      profileNickname: root.querySelector(".cb-account-profile-nickname"),
      overlay: root.querySelector(".cb-account-overlay"),
      close: root.querySelector(".cb-account-close"),
      title: root.querySelector(".cb-account-title"),
      login: root.querySelector(".cb-account-login"),
      tabs: [...root.querySelectorAll("[data-auth-mode]")],
      codeMode: root.querySelector(".cb-account-code-mode"),
      passwordMode: root.querySelector(".cb-account-password-mode"),
      email: root.querySelector("input[name=email]"),
      code: root.querySelector("input[name=code]"),
      send: root.querySelector(".cb-account-code-mode .cb-account-send"),
      passwordEmail: root.querySelector("input[name=passwordEmail]"),
      loginPassword: root.querySelector("input[name=loginPassword]"),
      registerMode: root.querySelector(".cb-account-register-mode"),
      regUsername: root.querySelector("input[name=regUsername]"),
      regPassword: root.querySelector("input[name=regPassword]"),
      regPasswordConfirm: root.querySelector("input[name=regPasswordConfirm]"),
      registerCode: root.querySelector("input[name=registerCode]"),
      loginSubmit: root.querySelector(".cb-account-login-submit"),
      forgot: root.querySelector(".cb-account-forgot"),
      reason: root.querySelector(".cb-account-reason"),
      message: root.querySelector(".cb-account-login .cb-account-message"),
      profile: root.querySelector(".cb-account-profile"),
      accountEmail: root.querySelector(".cb-account-email"),
      nicknameForm: root.querySelector(".cb-account-nickname-form"),
      nicknameInput: root.querySelector("input[name=nickname]"),
      sync: root.querySelector(".cb-account-sync"),
      pvpQuotaCard: root.querySelector(".cb-pvp-quota-card"),
      pvpQuotaPercent: root.querySelector(".cb-pvp-quota-percent"),
      pvpQuotaTrack: root.querySelector(".cb-pvp-quota-track"),
      pvpQuotaFill: root.querySelector(".cb-pvp-quota-fill"),
      pvpQuotaDesc: root.querySelector(".cb-pvp-quota-desc"),
      pvpQuotaCopy: root.querySelector(".cb-pvp-quota-copy"),
      pvpQuotaRefresh: root.querySelector(".cb-pvp-quota-refresh"),
      pvpQuotaMessage: root.querySelector(".cb-pvp-quota-message"),
      refresh: root.querySelector(".cb-account-refresh"),
      logout: root.querySelector(".cb-account-logout"),
      openSetPassword: root.querySelector(".cb-account-open-set-password"),
      activationCard: root.querySelector(".cb-activation-card"),
      activationStatus: root.querySelector(".cb-activation-status"),
      activationBadge: root.querySelector(".cb-activation-badge"),
      activationResult: root.querySelector(".cb-activation-result"),
      activationCode: root.querySelector(".cb-activation-code"),
      activationCopy: root.querySelector(".cb-activation-copy"),
      activationList: root.querySelector(".cb-activation-list"),
      activationIssue: root.querySelector(".cb-activation-issue"),
      activationMessage: root.querySelector(".cb-activation-message"),
      insiderBadge: root.querySelector(".cb-insider-badge"),
      insiderStatus: root.querySelector(".cb-insider-status"),
      insiderInput: root.querySelector(".cb-insider-input"),
      insiderApply: root.querySelector(".cb-insider-apply"),
      insiderPreview: root.querySelector(".cb-insider-preview"),
      insiderMessage: root.querySelector(".cb-insider-message"),
      profileMessage: root.querySelector(".cb-account-profile-message"),
      reset: root.querySelector(".cb-account-reset"),
      resetEmail: root.querySelector("input[name=resetEmail]"),
      resetCode: root.querySelector("input[name=resetCode]"),
      resetSend: root.querySelector(".cb-account-reset-send"),
      newPassword: root.querySelector("input[name=newPassword]"),
      confirmNewPassword: root.querySelector("input[name=confirmNewPassword]"),
      resetBack: root.querySelector(".cb-account-reset-back"),
      resetMessage: root.querySelector(".cb-account-reset-message"),
      setPassword: root.querySelector(".cb-account-set-password"),
      setPasswordInput: root.querySelector("input[name=setPassword]"),
      setPasswordConfirm: root.querySelector("input[name=setPasswordConfirm]"),
      setToReset: root.querySelector(".cb-account-set-to-reset"),
      setBack: root.querySelector(".cb-account-set-back"),
      setMessage: root.querySelector(".cb-account-set-message"),
      importPanel: root.querySelector(".cb-account-import"),
      importSummary: root.querySelector(".cb-account-import-summary"),
      importLocal: root.querySelector(".cb-account-import-local"),
      importEmpty: root.querySelector(".cb-account-import-empty"),
      importCancel: root.querySelector(".cb-account-cancel"),
      transferPanel: root.querySelector(".cb-account-transfer"),
      openTransferButtons: [...root.querySelectorAll(".cb-account-open-transfer")],
      transferOldEmail: root.querySelector("input[name=transferOldEmail]"),
      transferSend: root.querySelector(".cb-transfer-send"),
      transferCodeInput: root.querySelector("input[name=transferCode]"),
      transferVerify: root.querySelector(".cb-transfer-verify"),
      transferTargetEmail: root.querySelector("input[name=transferTargetEmail]"),
      transferAgreeCreate: root.querySelector("input[name=transferAgreeCreate]"),
      transferCreate: root.querySelector(".cb-transfer-create"),
      transferResult: root.querySelector(".cb-transfer-result"),
      transferCodeOutput: root.querySelector(".cb-transfer-code"),
      transferExpire: root.querySelector(".cb-transfer-expire"),
      transferCopy: root.querySelector(".cb-transfer-copy"),
      transferCurrentEmail: root.querySelector(".cb-transfer-current-email"),
      transferClaimCode: root.querySelector("input[name=transferClaimCode]"),
      transferAgreeClaim: root.querySelector("input[name=transferAgreeClaim]"),
      transferClaim: root.querySelector(".cb-transfer-claim"),
      transferBack: root.querySelector(".cb-transfer-back"),
      transferMessage: root.querySelector(".cb-transfer-message"),
      guestCreateBlock: root.querySelector(".cb-transfer-guest-create"),
      guestSummary: root.querySelector(".cb-transfer-guest-summary"),
      guestTargetEmail: root.querySelector("input[name=guestTargetEmail]"),
      guestAgreeCreate: root.querySelector("input[name=guestAgreeCreate]"),
      guestCreate: root.querySelector(".cb-guest-create"),
      guestResult: root.querySelector(".cb-guest-result"),
      guestCodeOutput: root.querySelector(".cb-guest-code"),
      guestExpire: root.querySelector(".cb-guest-expire"),
      guestCopy: root.querySelector(".cb-guest-copy"),
      guestClaimBlock: root.querySelector(".cb-transfer-guest-claim"),
      guestClaimDivider: root.querySelector(".cb-transfer-guest-claim-divider"),
      guestClaimCode: root.querySelector("input[name=guestClaimCode]"),
      guestAgreeClaim: root.querySelector("input[name=guestAgreeClaim]"),
      guestClaim: root.querySelector(".cb-guest-claim"),
      transferHistory: root.querySelector(".cb-transfer-history"),
      transferHistoryList: root.querySelector(".cb-transfer-history-list"),
      transferHistoryCount: root.querySelector(".cb-transfer-history-count"),
      toast: root.querySelector(".cb-account-toast")
    };
    bindUi();
    updateUi();
  }

  function bindUi() {
    ui.launcher.addEventListener("click", () => {
      if (session) {
        openPanel("profile");
        loadNickname();
      } else {
        ensureLogin("登录后可同步猫球装扮、猫粮、积分与 PVP 背包。");
      }
    });
    ui.close.addEventListener("click", closeModal);
    ui.overlay.addEventListener("pointerdown", event => {
      overlayPointerDown = event.target === ui.overlay;
    });
    ui.overlay.addEventListener("click", event => {
      if (event.target !== ui.overlay || !overlayPointerDown) return;
      overlayPointerDown = false;
      if (Date.now() - panelOpenedAt < 700) return;
      closeModal();
    });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && !ui.overlay.hidden && !noticeActive) closeModal();
    });
    ui.code.addEventListener("input", () => {
      ui.code.value = ui.code.value.replace(/\D/g, "").slice(0, 6);
    });
    ui.resetCode.addEventListener("input", () => {
      ui.resetCode.value = ui.resetCode.value.replace(/\D/g, "").slice(0, 6);
    });
    ui.email.addEventListener("input", () => { if (!ui.login.hidden) rememberAccountUi("login"); });
    ui.passwordEmail.addEventListener("input", () => { if (!ui.login.hidden) rememberAccountUi("login"); });
    ui.regUsername.addEventListener("input", () => { if (!ui.login.hidden) rememberAccountUi("login"); });
    ui.registerCode.addEventListener("input", () => {
      const raw = ui.registerCode.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
      const code = raw.length > 8 && raw.startsWith("AC") ? raw.slice(2) : raw;
      ui.registerCode.value = code.length > 8 ? code.slice(0, 8) : code;
    });
    ui.resetEmail.addEventListener("input", () => { if (!ui.reset.hidden) rememberAccountUi("reset"); });
    ui.tabs.forEach(tab => tab.addEventListener("click", () => {
      setAuthMode(tab.dataset.authMode);
      if (!ui.login.hidden) rememberAccountUi("login");
    }));
    ui.send.addEventListener("click", sendCode);
    ui.login.addEventListener("submit", verifyLogin);
    ui.forgot.addEventListener("click", () => {
      const loginId = ui.passwordEmail.value.trim();
      if (!validEmail(loginId)) {
        setLoginMessage("无邮箱用户名账号无法通过邮箱找回密码；如果还记得当前密码，可以登录后在个人中心修改。", true);
        return;
      }
      openResetPanel("login");
    });
    ui.resetSend.addEventListener("click", sendResetCode);
    ui.reset.addEventListener("submit", resetPassword);
    ui.resetBack.addEventListener("click", () => {
      if (resetOrigin === "set") openPanel("set-password");
      else if (resetOrigin === "profile") openPanel("profile");
      else openPanel("login");
    });
    ui.nicknameForm.addEventListener("submit", saveNickname);
    ui.openSetPassword.addEventListener("click", () => openPanel("set-password"));
    ui.activationIssue.addEventListener("click", issueActivationCode);
    ui.activationCopy.addEventListener("click", copyActivationCode);
    ui.activationList.addEventListener("click", event => {
      const button = event.target.closest("[data-activation-copy]");
      if (!button) return;
      copyActivationCodeValue(button.dataset.activationCopy || "");
    });
    ui.insiderApply.addEventListener("click", applyInsider);
    ui.insiderPreview.addEventListener("click", openPreview);
    ui.setPassword.addEventListener("submit", setAccountPassword);
    ui.setToReset.addEventListener("click", () => openResetPanel("set"));
    ui.setBack.addEventListener("click", () => openPanel("profile"));
    if (ui.pvpQuotaRefresh) ui.pvpQuotaRefresh.addEventListener("click", () => loadPvpQuota());

    ui.refresh.addEventListener("click", async () => {
      ui.refresh.disabled = true;
      ui.profileMessage.textContent = "正在读取云端存档…";
      const ok = await refresh();
      ui.profileMessage.textContent = ok ? "已加载最新云端存档。" : "读取失败，请检查网络后重试。";
      ui.refresh.disabled = false;
    });
    ui.logout.addEventListener("click", async () => {
      if (!window.confirm("退出后会恢复登录前的本机游客数据，确定退出吗？")) return;
      ui.logout.disabled = true;
      const ok = await signOut();
      if (!ok) ui.profileMessage.textContent = "当前修改尚未同步，请恢复网络后再退出。";
      ui.logout.disabled = false;
    });
    ui.importLocal.addEventListener("click", () => finishImport("import"));
    ui.importEmpty.addEventListener("click", () => finishImport("empty"));
    ui.importCancel.addEventListener("click", () => finishImport("cancel"));
    ui.openTransferButtons.forEach(button => button.addEventListener("click", openTransferPanel));
    ui.transferSend.addEventListener("click", sendTransferVerification);
    ui.transferVerify.addEventListener("click", verifyTransferOldEmail);
    ui.transferCreate.addEventListener("click", createTransferCode);
    ui.transferClaim.addEventListener("click", claimTransfer);
    ui.transferCopy.addEventListener("click", copyTransferCode);
    ui.transferBack.addEventListener("click", () => {
      if (session) openPanel("profile");
      else openPanel("login");
    });
    ui.transferOldEmail.addEventListener("input", () => {
      const email = ui.transferOldEmail.value.trim().toLowerCase();
      if (email !== transferVerifiedEmail) {
        transferToken = "";
        transferVerifiedEmail = "";
      }
    });
    ui.transferCodeInput.addEventListener("input", () => {
      ui.transferCodeInput.value = ui.transferCodeInput.value.replace(/\D/g, "").slice(0, 6);
    });
    ui.transferClaimCode.addEventListener("input", () => {
      ui.transferClaimCode.value = ui.transferClaimCode.value.toUpperCase().replace(/[^A-Z2-9-]/g, "").slice(0, 13);
    });
    ui.guestCreate.addEventListener("click", createGuestTransferCode);
    ui.guestCopy.addEventListener("click", copyGuestTransferCode);
    ui.guestClaim.addEventListener("click", claimGuestTransfer);
    ui.guestClaimCode.addEventListener("input", () => {
      ui.guestClaimCode.value = ui.guestClaimCode.value.toUpperCase().replace(/[^A-Z2-9-]/g, "").slice(0, 13);
    });
    window.addEventListener("online", () => {
      if (session && hydrated) {
        (dirty ? syncNow() : refresh()).then(() => flushPendingGifts());
      }
    });
    window.addEventListener("focus", () => {
      if (session && hydrated) {
        (dirty ? syncNow() : refresh()).then(() => flushPendingGifts());
      } else if (!session && readGuestTransferPending()) {
        checkGuestTransferStatus(true);
      }
    });
    window.addEventListener("storage", event => {
      if (event.key !== SESSION_KEY || event.newValue === event.oldValue) return;
      if (!ui.overlay.hidden) {
        pendingSessionReload = true;
        notify("账号状态已在其他页面更新，关闭当前窗口后会自动刷新。");
        return;
      }
      window.location.reload();
    });
  }

  function setAuthMode(mode) {
    authMode = ["password", "register"].includes(mode) ? mode : "code";
    if (authMode === "password" && !ui.passwordEmail.value) ui.passwordEmail.value = ui.email.value;
    if (authMode === "code" && !ui.email.value) ui.email.value = ui.passwordEmail.value;
    ui.codeMode.hidden = authMode !== "code";
    ui.passwordMode.hidden = authMode !== "password";
    ui.registerMode.hidden = authMode !== "register";
    ui.loginSubmit.textContent = authMode === "password"
      ? "使用密码登录"
      : authMode === "register"
        ? "使用激活码注册并登录"
        : "验证并登录";
    ui.tabs.forEach(tab => {
      const active = tab.dataset.authMode === authMode;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
    });
  }

  function openResetPanel(origin) {
    resetOrigin = origin;
    const currentEmail = session && origin !== "login" ? session.email : ui.passwordEmail.value || ui.email.value;
    ui.resetEmail.value = currentEmail.trim();
    ui.resetEmail.readOnly = Boolean(session && origin !== "login");
    ui.resetCode.value = "";
    ui.newPassword.value = "";
    ui.confirmNewPassword.value = "";
    openPanel("reset");
  }

  function clearAccountUiState() {
    try { sessionStorage.removeItem(ACCOUNT_UI_KEY); } catch { /* 忽略存储不可用 */ }
  }

  function rememberAccountUi(panel) {
    if (!ui || !ui.overlay || ui.overlay.hidden) return;
    if (!["login", "reset", "profile", "set-password"].includes(panel)) {
      clearAccountUiState();
      return;
    }
    try {
      const field = panel === "reset"
        ? ui.resetEmail
        : authMode === "password"
          ? ui.passwordEmail
          : authMode === "register"
            ? ui.regUsername
            : ui.email;
      const email = String(field && field.value || "").trim() || (session ? session.email : "");
      sessionStorage.setItem(ACCOUNT_UI_KEY, JSON.stringify({
        panel: panel,
        origin: resetOrigin,
        mode: authMode,
        email: email,
        at: Date.now()
      }));
    } catch { /* 忽略存储不可用 */ }
  }

  function readAccountUiState() {
    try {
      const value = JSON.parse(sessionStorage.getItem(ACCOUNT_UI_KEY) || "null");
      if (!value || !["login", "reset", "profile", "set-password"].includes(value.panel)) return null;
      if (!Number.isFinite(value.at) || Date.now() - value.at > 6 * 60 * 60 * 1000) {
        clearAccountUiState();
        return null;
      }
      return value;
    } catch { return null; }
  }

  function shouldRestoreAccountUi() {
    try {
      const navigation = performance.getEntriesByType("navigation")[0];
      if (navigation && navigation.type) return navigation.type === "reload";
      return performance.navigation && performance.navigation.type === 1;
    } catch { return false; }
  }

  function restoreAccountUiState() {
    const saved = readAccountUiState();
    if (!saved) return;
    if (!shouldRestoreAccountUi()) {
      clearAccountUiState();
      return;
    }
    ready.then(() => {
      if (!ui.overlay.hidden) return;
      authMode = ["password", "register"].includes(saved.mode) ? saved.mode : "code";
      if (saved.email) {
        ui.email.value = saved.email;
        ui.passwordEmail.value = saved.email;
        ui.resetEmail.value = saved.email;
        if (authMode === "register") ui.regUsername.value = saved.email;
      }
      if (saved.panel === "reset") {
        const origin = session && (saved.origin === "profile" || saved.origin === "set") ? saved.origin : "login";
        openResetPanel(origin);
      } else if ((saved.panel === "profile" || saved.panel === "set-password") && session) {
        openPanel(saved.panel);
        if (saved.panel === "profile") loadNickname();
      } else {
        openPanel("login", "登录已过期，请重新登录。");
      }
    });
  }

  function reloadAfterClosingIfNeeded() {
    if (!pendingSessionReload) return;
    pendingSessionReload = false;
    window.location.reload();
  }

  function openPanel(panel, reason) {
    ui.login.hidden = panel !== "login";
    ui.profile.hidden = panel !== "profile";
    ui.reset.hidden = panel !== "reset";
    ui.setPassword.hidden = panel !== "set-password";
    ui.importPanel.hidden = panel !== "import";
    ui.transferPanel.hidden = panel !== "transfer";
    const titles = {
      profile: "个人中心",
      import: "初始化云存档",
      reset: "重置密码",
      "set-password": "设置密码",
      transfer: "账号财产转移",
      login: "登录 / 注册"
    };
    ui.title.textContent = titles[panel] || "猫球账号";
    if (reason) ui.reason.textContent = reason;
    ui.message.textContent = "";
    ui.profileMessage.textContent = "";
    ui.resetMessage.textContent = "";
    ui.setMessage.textContent = "";
    ui.transferMessage.textContent = "";
    ui.insiderMessage.textContent = "";
    ui.overlay.hidden = false;
    panelOpenedAt = Date.now();
    updateUi();
    setAuthMode(authMode);
    rememberAccountUi(panel);
    if (panel === "login") setTimeout(() => {
      if (authMode === "password") ui.passwordEmail.focus();
      else if (authMode === "register") ui.regUsername.focus();
      else ui.email.focus();
    }, 0);
    if (panel === "reset") setTimeout(() => ui.resetEmail.focus(), 0);
    if (panel === "set-password") setTimeout(() => ui.setPasswordInput.focus(), 0);
    if (panel === "transfer") setTimeout(() => ui.transferOldEmail.focus(), 0);
    if (panel === "profile" && session) {
      loadInsiderStatus();
      loadPvpQuota();
      loadActivationStatus();
    }
  }

  function closeModal() {
    if (importResolver) finishImport("cancel");
    ui.overlay.hidden = true;
    clearAccountUiState();
    finishLogin(false);
    reloadAfterClosingIfNeeded();
  }

  function finishLogin(result) {
    if (!resolveLogin) return;
    const resolve = resolveLogin;
    resolveLogin = null;
    loginPromise = null;
    resolve(result);
  }

  function finishImport(choice) {
    if (!importResolver) return;
    const resolve = importResolver;
    importResolver = null;
    resolve(choice);
  }

  function setTransferMessage(message, error = false) {
    ui.transferMessage.textContent = message || "";
    ui.transferMessage.classList.toggle("error", error);
  }

  function updateGuestSummary() {
    if (!ui.guestSummary) return;
    const state = readLocalState();
    const gearCount = Object.keys(state.inventory || {}).filter((key) => {
      if (key === "equipped") return false;
      if (key === "luckyPermanent" || key === "brushOwned" || key === "catballFightDlcWenyan" || key === "catballFightDlcCs") return state.inventory[key] === true;
      return key.endsWith("Until") && Number(state.inventory[key]) > 0;
    }).length;
    ui.guestSummary.textContent =
      `本机待转移：${state.points} 积分、${state.food} 份猫粮、${gearCount} 项装扮或权益、${(state.inventory.pvpBag || []).length} 件 PVP 物品。`;
  }

  function openTransferPanel() {
    if (!transferInitialized) {
      ui.transferOldEmail.value = "";
      ui.transferCodeInput.value = "";
      ui.transferTargetEmail.value = "";
      ui.transferClaimCode.value = "";
      ui.transferAgreeCreate.checked = false;
      ui.transferAgreeClaim.checked = false;
      ui.guestTargetEmail.value = "";
      ui.guestAgreeCreate.checked = false;
      ui.guestResult.hidden = true;
      ui.guestCodeOutput.textContent = "";
      ui.guestExpire.textContent = "";
      ui.guestClaimCode.value = "";
      ui.guestAgreeClaim.checked = false;
      ui.transferResult.hidden = true;
      ui.transferCodeOutput.textContent = "";
      ui.transferExpire.textContent = "";
      transferToken = "";
      transferVerifiedEmail = "";
      transferInitialized = true;
    }
    openPanel("transfer");
    loadTransferHistory();
    if (!session) {
      checkGuestTransferStatus(true);
      if (readGuestTransferPending()) startGuestStatusPolling();
    }
  }

  function startTransferCountdown() {
    clearInterval(transferCountdownTimer);
    transferCountdown = 60;
    ui.transferSend.disabled = true;
    ui.transferSend.textContent = `${transferCountdown}s 后重发`;
    transferCountdownTimer = setInterval(() => {
      transferCountdown -= 1;
      ui.transferSend.textContent = transferCountdown > 0 ? `${transferCountdown}s 后重发` : "发送验证";
      if (transferCountdown <= 0) {
        clearInterval(transferCountdownTimer);
        ui.transferSend.disabled = false;
      }
    }, 1000);
  }

  async function sendTransferVerification() {
    const email = ui.transferOldEmail.value.trim().toLowerCase();
    if (!validEmail(email)) {
      setTransferMessage("请输入正确的旧账户邮箱。", true);
      ui.transferOldEmail.focus();
      return;
    }
    if (transferCountdown > 0) return;
    ui.transferSend.disabled = true;
    setTransferMessage("正在向旧账户邮箱发送验证码…");
    try {
      const data = await request("transfer-send-code", { email });
      setTransferMessage(data.msg || (data.ok ? "验证码已发送" : "发送失败"), !data.ok);
      if (data.ok) startTransferCountdown();
    } catch (error) {
      setTransferMessage(networkMessage(error), true);
    } finally {
      if (transferCountdown <= 0) ui.transferSend.disabled = false;
    }
  }

  async function verifyTransferOldEmail() {
    const email = ui.transferOldEmail.value.trim().toLowerCase();
    const code = ui.transferCodeInput.value.trim();
    if (!validEmail(email) || !/^\d{6}$/.test(code)) {
      setTransferMessage("请输入旧账户邮箱和 6 位验证码。", true);
      return;
    }
    ui.transferVerify.disabled = true;
    setTransferMessage("正在验证旧账户邮箱…");
    try {
      const data = await request("transfer-verify", { email, code });
      if (!data.ok || !data.transferToken) {
        setTransferMessage(data.msg || "旧账户邮箱验证失败", true);
        return;
      }
      transferToken = data.transferToken;
      transferVerifiedEmail = email;
      setTransferMessage("旧账户邮箱验证成功，可以生成转移码。");
      ui.transferTargetEmail.focus();
    } catch (error) {
      setTransferMessage(networkMessage(error), true);
    } finally {
      ui.transferVerify.disabled = false;
    }
  }

  async function createTransferCode() {
    const email = ui.transferOldEmail.value.trim().toLowerCase();
    const target = ui.transferTargetEmail.value.trim().toLowerCase();
    if (!transferToken || transferVerifiedEmail !== email) {
      setTransferMessage("请先完成旧账户邮箱验证。", true);
      return;
    }
    if (!validEmail(target)) {
      setTransferMessage("请输入正确的新账户邮箱。", true);
      ui.transferTargetEmail.focus();
      return;
    }
    if (target === email) {
      setTransferMessage("不能把账户转移给自己。", true);
      return;
    }
    if (!ui.transferAgreeCreate.checked) {
      setTransferMessage("请先勾选并同意财产转移条款。", true);
      return;
    }
    ui.transferCreate.disabled = true;
    setTransferMessage("正在生成转移码…");
    try {
      const data = await request("transfer-create", {
        transferToken,
        toEmail: target,
        agreed: true,
        agreementVersion: "2026-12-10-v1"
      });
      if (!data.ok || !data.code) {
        setTransferMessage(data.msg || "转移码生成失败", true);
        return;
      }
      ui.transferCodeOutput.textContent = data.code;
      const expires = data.expiresAt ? new Date(data.expiresAt).toLocaleString("zh-CN") : "24 小时后";
      ui.transferExpire.textContent = `有效期至 ${expires}，只能领取一次。`;
      ui.transferResult.hidden = false;
      const points = Number(data.fromPoints || 0);
      const food = Number(data.fromFood || 0);
      setTransferMessage(`转移码已生成：本次将转出 ${points} 积分和 ${food} 份猫粮，实际以领取时云端为准。`);
      notify("转移码已生成，24 小时内有效");
    } catch (error) {
      setTransferMessage(networkMessage(error), true);
    } finally {
      ui.transferCreate.disabled = false;
    }
  }

  async function copyTransferCode() {
    const code = ui.transferCodeOutput.textContent.trim();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setTransferMessage("转移码已复制。");
    } catch {
      setTransferMessage("当前浏览器不允许自动复制，请长按转移码手动复制。", true);
    }
  }

  async function createGuestTransferCode() {
    if (session) {
      setTransferMessage("当前设备已登录账户，不需要本机资产转移。", true);
      return;
    }
    const target = ui.guestTargetEmail.value.trim().toLowerCase();
    if (!validEmail(target)) {
      setTransferMessage("请输入正确的目标账户邮箱。", true);
      ui.guestTargetEmail.focus();
      return;
    }
    if (!ui.guestAgreeCreate.checked) {
      setTransferMessage("请先勾选并同意本机资产转移条款。", true);
      return;
    }
    const state = readLocalState();
    if (state.points === 0 && state.food === 0 &&
      !(state.inventory.pvpBag || []).length &&
      !Object.keys(state.inventory).some((key) =>
        (key === "luckyPermanent" || key === "brushOwned" || key === "catballFightDlcWenyan" || key === "catballFightDlcCs") ? state.inventory[key] === true
          : key.endsWith("Until") && Number(state.inventory[key]) > 0)) {
      setTransferMessage("本机没有可转移的积分、猫粮或装扮。", true);
      return;
    }
    const confirmed = window.confirm(
      "生成转移码后，本机积分、猫粮、装扮和 PVP 物品会立即清零，用来转入目标账户。\n\n" +
      "请先保存好转移码；如果转移码过期且没有被领取，本机资产会自动恢复。\n\n确定继续生成吗？"
    );
    if (!confirmed) {
      setTransferMessage("已取消生成转移码，本机资产没有变化。");
      return;
    }
    ui.guestCreate.disabled = true;
    setTransferMessage("正在生成资产快照和转移码…");
    try {
      const data = await request("guest-transfer-create", {
        toEmail: target,
        state,
        deviceId: getDeviceId(),
        agreed: true,
        agreementVersion: "2026-12-10-v1"
      });
      if (!data.ok || !data.code) {
        setTransferMessage(data.msg || "本机资产转移码生成失败", true);
        return;
      }
      ui.guestCodeOutput.textContent = data.code;
      const expires = data.expiresAt ? new Date(data.expiresAt).toLocaleString("zh-CN") : "24 小时后";
      storageSet(GUEST_TRANSFER_BACKUP_KEY, JSON.stringify(state));
      saveGuestTransferPending({
        code: data.code,
        deviceId: getDeviceId(),
        expiresAt: data.expiresAt || "",
        points: state.points,
        food: state.food
      });
      clearGuestAssets();
      ui.guestExpire.textContent = `有效期至 ${expires}，只能领取一次；本机资产已清零。`;
      ui.guestResult.hidden = false;
      setTransferMessage(`已生成 ${data.code}，本机资产已清零，请在目标账户登录的设备上领取。`);
      notify("本机资产转移码已生成");
      startGuestStatusPolling();
    } catch (error) {
      setTransferMessage(networkMessage(error), true);
    } finally {
      ui.guestCreate.disabled = false;
    }
  }

  async function copyGuestTransferCode() {
    const code = ui.guestCodeOutput.textContent.trim();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setTransferMessage("本机资产转移码已复制。");
    } catch {
      setTransferMessage("当前浏览器不允许自动复制，请长按转移码手动复制。", true);
    }
  }

  let guestStatusTimer = null;

  function startGuestStatusPolling() {
    clearInterval(guestStatusTimer);
    guestStatusTimer = setInterval(() => checkGuestTransferStatus(false), 20000);
  }

  async function checkGuestTransferStatus(showMessage = false) {
    const pending = readGuestTransferPending();
    if (!pending) return;
    try {
      const data = await request("guest-transfer-status", {
        code: pending.code,
        deviceId: getDeviceId()
      });
      if (!data.ok) {
        if (showMessage) setTransferMessage(data.msg || "读取本机资产转移状态失败", true);
        return;
      }
      if (data.status === "completed") {
        saveGuestTransferPending(null);
        // 清除登录时备份的游客数据，避免退出登录后又把已转走的资产恢复出来
        storageRemove(GUEST_BACKUP_KEY);
        storageRemove(GUEST_TRANSFER_BACKUP_KEY);
        clearGuestAssets();
        ui.guestResult.hidden = true;
        ui.guestCodeOutput.textContent = "";
        ui.guestExpire.textContent = "";
        setTransferMessage(`本机资产已成功转入目标账户，本机积分和猫粮已清零。`);
        notify("本机资产转移完成，已清零");
        clearInterval(guestStatusTimer);
        guestStatusTimer = null;
        return;
      }
      if (["expired", "cancelled", "failed"].includes(data.status)) {
        saveGuestTransferPending(null);
        const restored = restoreGuestTransferBackup();
        clearInterval(guestStatusTimer);
        guestStatusTimer = null;
        if (showMessage) {
          const label = data.status === "expired" ? "已过期" : data.status === "cancelled" ? "已被取消" : "转移失败";
          setTransferMessage(
            `本机资产转移码${label}，${restored ? "本机资产已恢复，可以重新生成。" : "本机资产未发生变化。"}`,
            true
          );
        }
        return;
      }
      if (showMessage) {
        setTransferMessage(`转移码 ${pending.code} 还在等待目标账户领取，领取成功后本机会自动清零。`);
      }
    } catch (error) {
      if (showMessage) setTransferMessage(networkMessage(error), true);
    }
  }

  async function loadTransferHistory() {
    if (!ui.transferHistory) return;
    ui.transferHistory.hidden = true;
    if (!session) return;
    try {
      const data = await request("transfer-history", { token: session.token });
      if (!data.ok || !Array.isArray(data.records)) return;
      const records = data.records;
      ui.transferHistoryList.textContent = "";
      ui.transferHistoryCount.textContent = records.length ? `（${records.length}）` : "";
      if (!records.length) {
        ui.transferHistoryList.textContent = "暂无转移记录。";
      } else {
        const statusLabels = {
          pending: "待领取",
          completed: "已完成",
          cancelled: "已取消",
          expired: "已过期",
          failed: "失败"
        };
        for (const record of records) {
          const item = document.createElement("article");
          item.className = "cb-transfer-history-item";
          const head = document.createElement("div");
          head.className = "cb-transfer-history-item-head";
          const route = document.createElement("strong");
          route.textContent = `${record.type === "guest" ? "本机设备" : (record.from || "未知")} → ${record.to || "未知"}`;
          const status = document.createElement("span");
          status.className = `cb-transfer-history-status ${record.status || ""}`;
          status.textContent = statusLabels[record.status] || record.status || "未知";
          head.append(route, status);
          const meta = document.createElement("div");
          meta.className = "cb-transfer-history-meta";
          const created = record.createdAt ? new Date(record.createdAt).toLocaleString("zh-CN") : "未知时间";
          const amountText = record.status === "pending"
            ? "待领取，完成后记录实际数额"
            : `+${Number(record.points || 0)} 积分 / +${Number(record.food || 0)} 猫粮`;
          let text = `${record.code || ""} · ${created} · ${amountText}`;
          if (record.type === "guest" && record.deviceId) text += ` · 设备 ${record.deviceId}`;
          meta.textContent = text;
          item.append(head, meta);
          ui.transferHistoryList.appendChild(item);
        }
      }
      ui.transferHistory.hidden = false;
    } catch (error) {
      console.error("读取转移记录失败", error);
    }
  }

  async function claimGuestTransfer() {
    if (!session) {
      setTransferMessage("请先登录接收财产的账户，再回来领取。", true);
      return;
    }
    const code = ui.guestClaimCode.value.trim().toUpperCase();
    if (!/^GT-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code)) {
      setTransferMessage("请输入正确的本机资产转移码，例如 GT-ABCD-2345。", true);
      ui.guestClaimCode.focus();
      return;
    }
    if (!ui.guestAgreeClaim.checked) {
      setTransferMessage("请先勾选并同意接收条款。", true);
      return;
    }
    if (!hydrated) {
      const loaded = await refresh();
      if (!loaded) {
        setTransferMessage("当前账户云端存档读取失败，请刷新后重试。", true);
        return;
      }
    }
    if (dirty && !await syncNow()) {
      setTransferMessage("当前设备还有修改未同步，请联网同步后再领取。", true);
      return;
    }
    ui.guestClaim.disabled = true;
    setTransferMessage("正在领取本机资产…");
    try {
      const data = await request("guest-transfer-claim", {
        token: session.token,
        code,
        agreed: true,
        agreementVersion: "2026-12-10-v1"
      });
      if (data.code === "UNAUTHORIZED") {
        expireSession();
        setTransferMessage("登录已过期，请重新登录账户。", true);
        return;
      }
      if (!data.ok) {
        setTransferMessage(data.msg || "领取本机资产失败", true);
        return;
      }
      if (data.state) applyRemoteState(data.state, data.revision, "guest-transfer-claimed");
      const points = Number(data.transferredPoints || 0);
      const food = Number(data.transferredFood || 0);
      setTransferMessage(`领取成功：本机设备的 ${points} 积分和 ${food} 份猫粮已并入当前账户。`);
      ui.guestClaimCode.value = "";
      ui.guestAgreeClaim.checked = false;
      notify("本机资产已并入当前账户");
      loadTransferHistory();
      checkGuestTransferStatus(false);
    } catch (error) {
      setTransferMessage(networkMessage(error), true);
    } finally {
      ui.guestClaim.disabled = false;
    }
  }

  async function claimTransfer() {
    if (!session) {
      setTransferMessage("请先登录接收财产的新账户，再回来领取。", true);
      notify("请先登录新账户");
      return;
    }
    const code = ui.transferClaimCode.value.trim().toUpperCase();
    if (!/^TR-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code)) {
      setTransferMessage("请输入正确的转移码，例如 TR-ABCD-2345。", true);
      ui.transferClaimCode.focus();
      return;
    }
    if (!ui.transferAgreeClaim.checked) {
      setTransferMessage("请先勾选并同意接收条款。", true);
      return;
    }
    if (!hydrated) {
      const loaded = await refresh();
      if (!loaded) {
        setTransferMessage("新账户云端存档读取失败，请刷新后重试。", true);
        return;
      }
    }
    if (dirty && !await syncNow()) {
      setTransferMessage("当前设备还有修改未同步，请联网同步后再领取。", true);
      return;
    }
    ui.transferClaim.disabled = true;
    setTransferMessage("正在领取并合并财产…");
    try {
      const data = await request("transfer-claim", {
        token: session.token,
        code,
        agreed: true,
        agreementVersion: "2026-12-10-v1"
      });
      if (data.code === "UNAUTHORIZED") {
        expireSession();
        setTransferMessage("登录已过期，请重新登录新账户。", true);
        return;
      }
      if (!data.ok) {
        setTransferMessage(data.msg || "转移失败", true);
        return;
      }
      if (data.state) applyRemoteState(data.state, data.revision, "transfer-claimed");
      const points = Number(data.transferredPoints || 0);
      const food = Number(data.transferredFood || 0);
      setTransferMessage(`转移成功：旧账户的 ${points} 积分和 ${food} 份猫粮已并入当前账户，旧账户资产已清零。`);
      ui.transferClaimCode.value = "";
      ui.transferAgreeClaim.checked = false;
      notify("财产转移成功，旧账户已清零");
      loadTransferHistory();
    } catch (error) {
      setTransferMessage(networkMessage(error), true);
    } finally {
      ui.transferClaim.disabled = false;
    }
  }

  function setLoginMessage(message, error = false) {
    ui.message.textContent = message || "";
    ui.message.classList.toggle("error", error);
  }

  function validEmail(value) {
    return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  }

  async function pvpQuotaRequest(type, payload = {}) {
    if (!session) return { ok: false, code: "UNAUTHORIZED", msg: "请先登录后再使用联机额度" };
    return request(type, { token: session.token, ...payload });
  }

  const READ_RETRY_ACTIONS = new Set([
    "check-token",
    "activation-code-status",
    "membership-status",
    "get-nickname",
    "insider-status",
    "transfer-history",
    "guest-transfer-status",
    "pvp-quota-status",
    STATE_ACTION
  ]);
  const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504]);
  // 登录/验证码要走 SMTP，给邮件服务留出建连时间；普通同步仍保持较短超时，失败后由后台自动重试。
  const REQUEST_TIMEOUT_MS = 35000;
  const READ_TIMEOUT_MS = 18000;
  const LONG_ACTION_TIMEOUT_MS = 45000;
  const LONG_TIMEOUT_ACTIONS = new Set([
    "send",
    "send-reset-code",
    "verify",
    "login-password",
    "login-username",
    "register",
    "register-username",
    "reset-password",
    "set-username-password",
    "transfer-send-code",
    "transfer-verify"
  ]);

  function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function isTransientRequestError(error) {
    if (!error) return false;
    if (error.name === "AbortError") return true;
    if (error.name === "TypeError") return true;
    return RETRYABLE_HTTP_STATUS.has(Number(error.status));
  }

  async function request(type, payload = {}, options = {}) {
    const readOnly = READ_RETRY_ACTIONS.has(type);
    const attempts = Number.isInteger(options.attempts) ? options.attempts : (readOnly ? 1 : 0);
    const timeoutMs = Number(options.timeoutMs) || (LONG_TIMEOUT_ACTIONS.has(type)
      ? LONG_ACTION_TIMEOUT_MS
      : (readOnly ? READ_TIMEOUT_MS : REQUEST_TIMEOUT_MS));
    let lastError = null;
    for (let attempt = 0; attempt <= attempts; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(API_URL, {
          method: "POST",
          // text/plain 是 CORS 简单请求，可省掉一次 OPTIONS 预检，弱网下更稳。
          headers: { "Content-Type": "text/plain;charset=UTF-8" },
          body: JSON.stringify({ type, ...payload }),
          signal: controller.signal
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok && !data.msg) {
          const error = new Error(`服务器返回 ${response.status}`);
          error.status = response.status;
          throw error;
        }
        if (data && (data.code === "BANNED" || data.code === "SHARED_DISABLED")) {
          const message = data.msg || (data.code === "SHARED_DISABLED" ? "共用账户已被站长关闭" : "账号已被封禁，请联系站长");
          expireSession();
          notify(message);
        }
        return data;
      } catch (error) {
        lastError = error;
        if (error && typeof error === "object" && Object.isExtensible(error)) error.requestType = type;
        if (attempt >= attempts || !isTransientRequestError(error)) throw error;
        // 冷启动或线路抖动：退避后重试，读请求最多重试一次。
        await wait(800 + attempt * 700);
      } finally {
        clearTimeout(timeout);
      }
    }
    throw lastError || new Error("网络请求失败");
  }

  function networkMessage(error) {
    const type = error && error.requestType;
    if (error && error.name === "AbortError") {
      if (type === "send" || type === "send-reset-code") {
        return "验证码发送超时，请检查网络后重试；已注册用户可以直接使用密码登录";
      }
      if (type === STATE_ACTION || type === SYNC_ACTION) {
        return "云存档连接超时，修改已保存在本机，恢复网络后会自动重试同步";
      }
      return "云端响应超时，请重试；如果仍然失败，请切换 Wi‑Fi/移动数据后再试";
    }
    if (type === STATE_ACTION || type === SYNC_ACTION) {
      return "云存档连接失败，修改已保存在本机，联网后会自动重试";
    }
    return "网络连接失败，请检查网络后重试（必要时切换 Wi‑Fi/移动数据）";
  }

  async function sendCode() {
    const email = ui.email.value.trim().toLowerCase();
    if (email === SHARED_USERNAME.toLowerCase()) {
      setAuthMode("password");
      setLoginMessage("共用账户请使用密码登录，不需要验证码。", true);
      ui.loginPassword.focus();
      return;
    }
    if (!validEmail(email)) {
      setLoginMessage("请输入正确的邮箱地址。", true);
      ui.email.focus();
      return;
    }
    if (countdown > 0) return;
    ui.send.disabled = true;
    setLoginMessage("正在发送验证码…");
    const slowTimer = setTimeout(() => {
      setLoginMessage("邮件服务响应较慢，仍在发送，请不要关闭弹窗…");
    }, 8000);
    try {
      const data = await request("send", { email });
      setLoginMessage(data.msg || (data.ok ? "验证码已发送，请查收（垃圾箱也看一下）" : "发送失败"), !data.ok);
      if (data.ok) startCountdown();
    } catch (error) {
      setLoginMessage(networkMessage(error), true);
    } finally {
      clearTimeout(slowTimer);
      ui.send.disabled = countdown > 0;
    }
  }

  function startCountdown() {
    clearInterval(countdownTimer);
    countdown = 60;
    ui.send.disabled = true;
    ui.send.textContent = `${countdown}s 后重发`;
    countdownTimer = setInterval(() => {
      countdown -= 1;
      ui.send.textContent = countdown > 0 ? `${countdown}s 后重发` : "获取验证码";
      if (countdown <= 0) {
        clearInterval(countdownTimer);
        ui.send.disabled = false;
      }
    }, 1000);
  }

  function validUsername(value) {
    const reserved = new Set(["public", "admin", "root", "system", "catball", "站长", "猫球"]);
    return /^[A-Za-z0-9_\-\u4e00-\u9fff]{3,20}$/u.test(value) && !reserved.has(value.toLowerCase());
  }

  function normalizeRegisterCode(value) {
    const raw = String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return raw.length > 8 && raw.startsWith("AC") ? raw.slice(2) : raw;
  }

  async function registerUsername(event) {
    event.preventDefault();
    const username = ui.regUsername.value.trim();
    const password = ui.regPassword.value;
    const code = normalizeRegisterCode(ui.registerCode.value);
    if (!validUsername(username)) {
      return setLoginMessage("用户名需为 3~20 个汉字、字母、数字、下划线或短横线，且不能使用保留名。", true);
    }
    if (password.length < 6 || password.length > 72) {
      return setLoginMessage("密码长度需为 6~72 位。", true);
    }
    if (password !== ui.regPasswordConfirm.value) {
      return setLoginMessage("两次输入的密码不一致。", true);
    }
    if (!/^[A-Z2-9]{8}$/.test(code)) {
      return setLoginMessage("请输入 8 位激活码，例如 AC-XXXX-XXXX。", true);
    }
    ui.loginSubmit.disabled = true;
    setLoginMessage("正在验证激活码并注册…");
    const slowTimer = setTimeout(() => {
      setLoginMessage("云端响应较慢，仍在连接，请不要关闭弹窗…");
    }, 8000);
    try {
      const data = await request("register-username", { username, password, code });
      if (!data.ok) {
        setLoginMessage(data.msg || "注册失败，请检查激活码。", true);
        return;
      }
      await completeAuthentication(data, data.email || "");
    } catch (error) {
      console.error("用户名注册失败", error);
      setLoginMessage(networkMessage(error), true);
    } finally {
      clearTimeout(slowTimer);
      ui.loginSubmit.disabled = false;
    }
  }

  async function verifyLogin(event) {
    event.preventDefault();
    if (authMode === "register") return registerUsername(event);
    const passwordLogin = authMode === "password";
    const rawLogin = (passwordLogin ? ui.passwordEmail.value : ui.email.value).trim();
    const loginId = rawLogin.toLowerCase();
    const isUsernameLogin = passwordLogin && !validEmail(loginId) && validUsername(rawLogin);
    const email = passwordLogin && loginId === SHARED_USERNAME.toLowerCase() ? SHARED_DEFAULT_EMAIL : loginId;
    const code = ui.code.value.trim();
    const password = ui.loginPassword.value;
    if (!passwordLogin && !validEmail(email)) return setLoginMessage("请输入正确的邮箱地址。", true);
    if (passwordLogin && !validEmail(loginId) && !isUsernameLogin && loginId !== SHARED_USERNAME.toLowerCase()) {
      return setLoginMessage("请输入正确的邮箱、用户名，或输入共用账户名 PUBLIC。", true);
    }
    if (passwordLogin && (password.length < 6 || password.length > 72)) {
      return setLoginMessage("密码长度需为 6~72 位。", true);
    }
    if (!passwordLogin && !/^\d{6}$/.test(code)) return setLoginMessage("验证码必须是 6 位数字。", true);
    ui.loginSubmit.disabled = true;
    setLoginMessage(passwordLogin ? "正在使用密码登录…" : "正在验证…");
    const slowTimer = setTimeout(() => {
      setLoginMessage("云端响应较慢，仍在连接，请不要关闭弹窗…");
    }, 8000);
    try {
      let data;
      if (isUsernameLogin) {
        data = await request("login-username", { username: rawLogin, password });
      } else {
        data = await request(passwordLogin ? "login-password" : "verify", passwordLogin
          ? { email, password }
          : { email, code });
      }
      await completeAuthentication(data, data.email || email);
    } catch (error) {
      console.error("登录或云存档读取失败", error);
      setLoginMessage(error.message === "UNAUTHORIZED" ? "登录状态无效，请重新验证" : networkMessage(error), true);
    } finally {
      clearTimeout(slowTimer);
      ui.loginSubmit.disabled = false;
    }
  }

  async function completeAuthentication(data, email) {
    if (!data.ok || !data.token) {
      setLoginMessage(data.msg || "登录失败", true);
      return false;
    }
    captureGuestState();
    session = {
      token: data.token,
      email: data.email || email,
      displayEmail: data.displayEmail || (data.shared ? SHARED_USERNAME : (data.email || email)),
      username: data.username || (data.shared ? SHARED_USERNAME : ""),
      accountType: data.accountType === "username" ? "username" : "email",
      isAdmin: Boolean(data.isAdmin),
      shared: Boolean(data.shared),
      insider: Boolean(data.insider)
    };
    nickname = "";
    transferInitialized = false;
    transferToken = "";
    transferVerifiedEmail = "";
    saveSession();
    hydrated = false;
    updateUi();
    setLoginMessage("登录成功，正在读取云存档…");
    let loaded = false;
    try {
      loaded = await hydrate(true);
    } catch (error) {
      // 登录令牌已经有效，不能因为云存档读取超时把用户退回未登录状态。
      console.error("登录成功但云存档读取失败", error);
      hydrated = false;
      if (!snapshot) applyLocalState(readLocalState());
      setSyncStatus("已登录，云端存档将在网络恢复后自动读取");
      updateUi();
      notify("登录成功；云端存档读取较慢，稍后会自动同步");
      ui.overlay.hidden = true;
      clearAccountUiState();
      finishLogin(true);
      scheduleCloudInitRetry();
      return true;
    }
    if (!loaded) {
      session = null;
      hydrated = false;
      saveSession();
      restoreGuestState();
      emit("login-cancelled");
      setLoginMessage("已取消登录。", true);
      updateUi();
      finishLogin(false);
      return false;
    }
    await Promise.all([loadNickname(), loadMembership(false)]);
    ui.loginPassword.value = "";
    ui.overlay.hidden = true;
    clearAccountUiState();
    notify("登录成功，猫球数据已同步");
    await flushPendingGifts();
    finishLogin(true);
    return true;
  }

  function showResetMessage(message, error = false) {
    ui.resetMessage.textContent = message || "";
    ui.resetMessage.classList.toggle("error", error);
  }

  function startResetCountdown() {
    clearInterval(resetCountdownTimer);
    resetCountdown = 60;
    ui.resetSend.disabled = true;
    ui.resetSend.textContent = `${resetCountdown}s 后重发`;
    resetCountdownTimer = setInterval(() => {
      resetCountdown -= 1;
      ui.resetSend.textContent = resetCountdown > 0 ? `${resetCountdown}s 后重发` : "获取重置码";
      if (resetCountdown <= 0) {
        clearInterval(resetCountdownTimer);
        ui.resetSend.disabled = false;
      }
    }, 1000);
  }

  async function sendResetCode() {
    const email = ui.resetEmail.value.trim().toLowerCase();
    if (!validEmail(email)) return showResetMessage("请输入正确的邮箱地址。", true);
    if (resetCountdown > 0) return;
    ui.resetSend.disabled = true;
    showResetMessage("正在发送重置验证码…");
    try {
      const data = await request("send-reset-code", { email });
      showResetMessage(data.msg || "重置验证码已发送，请查收", !data.ok);
      if (data.ok) startResetCountdown();
    } catch (error) {
      showResetMessage(networkMessage(error), true);
    } finally {
      ui.resetSend.disabled = resetCountdown > 0;
    }
  }

  async function resetPassword(event) {
    event.preventDefault();
    const email = ui.resetEmail.value.trim().toLowerCase();
    const code = ui.resetCode.value.trim();
    const newPassword = ui.newPassword.value;
    if (!validEmail(email) || !/^\d{6}$/.test(code)) {
      return showResetMessage("请输入正确邮箱和 6 位重置验证码。", true);
    }
    if (newPassword.length < 6 || newPassword.length > 72) {
      return showResetMessage("新密码长度需为 6~72 位。", true);
    }
    if (newPassword !== ui.confirmNewPassword.value) return showResetMessage("两次输入的新密码不一致。", true);
    const submit = ui.reset.querySelector("button[type=submit]");
    submit.disabled = true;
    showResetMessage("正在重置密码…");
    try {
      const data = await request("reset-password", { email, code, newPassword });
      showResetMessage(data.msg || "密码重置失败", !data.ok);
      if (data.ok) {
        ui.newPassword.value = "";
        ui.confirmNewPassword.value = "";
        ui.resetCode.value = "";
        notify(data.msg || "密码重置成功");
        if (session) {
          openPanel("profile");
        } else {
          ui.passwordEmail.value = email;
          setAuthMode("password");
          openPanel("login");
        }
      }
    } catch (error) {
      showResetMessage(networkMessage(error), true);
    } finally {
      submit.disabled = false;
    }
  }

  async function setAccountPassword(event) {
    event.preventDefault();
    if (!session) {
      openPanel("login");
      return;
    }
    const password = ui.setPasswordInput.value;
    if (password.length < 6 || password.length > 72) {
      ui.setMessage.textContent = "密码长度需为 6~72 位。";
      ui.setMessage.classList.add("error");
      return;
    }
    if (password !== ui.setPasswordConfirm.value) {
      ui.setMessage.textContent = "两次输入的密码不一致。";
      ui.setMessage.classList.add("error");
      return;
    }
    const submit = ui.setPassword.querySelector("button[type=submit]");
    submit.disabled = true;
    ui.setMessage.textContent = "正在保存密码…";
    ui.setMessage.classList.remove("error");
    try {
      const isUsernameAccount = session.accountType === "username";
      const data = await request(isUsernameAccount ? "set-username-password" : "register", isUsernameAccount
        ? { token: session.token, password }
        : { email: session.email, password });
      ui.setMessage.textContent = data.msg || "密码保存失败";
      ui.setMessage.classList.toggle("error", !data.ok);
      if (data.ok) {
        ui.setPasswordInput.value = "";
        ui.setPasswordConfirm.value = "";
        notify(isUsernameAccount ? "用户名账号密码已更新" : "密码设置成功，下次可以使用邮箱和密码登录");
        openPanel("profile");
      }
    } catch (error) {
      ui.setMessage.textContent = networkMessage(error);
      ui.setMessage.classList.add("error");
    } finally {
      submit.disabled = false;
    }
  }

  async function loadNickname() {
    if (!session) return false;
    try {
      const data = await request("get-nickname", { token: session.token });
      if (data.code === "UNAUTHORIZED") {
        expireSession();
        return false;
      }
      if (!data.ok) return false;
      nickname = typeof data.nickname === "string" ? data.nickname : "";
      updateUi();
      return true;
    } catch (error) {
      console.error("账号昵称读取失败", error);
      return false;
    }
  }

  function activationDate(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  function setActivationMessage(message, error = false) {
    if (!ui.activationMessage) return;
    ui.activationMessage.textContent = message || "";
    ui.activationMessage.classList.toggle("error", Boolean(error));
  }

  function renderActivationCodes(codes) {
    if (!ui.activationList) return;
    ui.activationList.replaceChildren();
    const list = Array.isArray(codes) ? codes : [];
    if (!list.length) {
      ui.activationList.hidden = true;
      return;
    }
    const title = document.createElement("p");
    title.className = "cb-activation-list-title";
    title.textContent = "当前有效的激活码";
    ui.activationList.appendChild(title);
    list.forEach(item => {
      const row = document.createElement("div");
      row.className = "cb-activation-item";
      const code = document.createElement("code");
      code.textContent = String(item.displayCode || item.code || "");
      const meta = document.createElement("span");
      meta.textContent = item.expiresAt ? `有效至 ${activationDate(item.expiresAt)}` : "";
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "cb-account-link";
      copy.dataset.activationCopy = String(item.displayCode || item.code || "");
      copy.textContent = "复制";
      row.append(code, meta, copy);
      ui.activationList.appendChild(row);
    });
    ui.activationList.hidden = false;
  }

  async function loadActivationStatus() {
    if (!ui.activationCard) return;
    if (!session) {
      ui.activationCard.hidden = true;
      return;
    }
    if (session.accountType === "username" || session.shared) {
      ui.activationCard.hidden = true;
      return;
    }
    ui.activationCard.hidden = false;
    ui.activationIssue.disabled = true;
    ui.activationStatus.textContent = "正在读取额度…";
    setActivationMessage("");
    try {
      const data = await request("activation-code-status", { token: session.token });
      if (data.code === "UNAUTHORIZED") {
        expireSession();
        return;
      }
      if (!data.ok) {
        ui.activationCard.hidden = true;
        return;
      }
      if (!data.eligible) {
        ui.activationCard.hidden = true;
        return;
      }
      const unlimited = Boolean(data.unlimited);
      const limit = Number(data.limit) || 1;
      const used = Number(data.used) || 0;
      const remaining = Number(data.remaining);
      ui.activationBadge.textContent = unlimited ? "站长不限" : (data.member ? "会员 5 个/周" : "普通 1 个/周");
      ui.activationStatus.textContent = unlimited
        ? `站长账号可以无限生成；当前有效未使用激活码 ${Array.isArray(data.codes) ? data.codes.length : 0} 个。`
        : `滚动 7 天已生成 ${used} / ${limit} 个，剩余 ${Number.isFinite(remaining) ? remaining : Math.max(limit - used, 0)} 个。${data.nextAvailableAt ? `下次额度恢复：${activationDate(data.nextAvailableAt)}` : ""}`;
      ui.activationIssue.disabled = !unlimited && remaining <= 0;
      renderActivationCodes(data.codes);
    } catch (error) {
      console.error("激活码额度读取失败", error);
      ui.activationCard.hidden = false;
      ui.activationStatus.textContent = networkMessage(error);
      ui.activationIssue.disabled = true;
    }
  }

  async function issueActivationCode() {
    if (!session) return openPanel("login");
    ui.activationIssue.disabled = true;
    setActivationMessage("正在生成激活码…");
    const slowTimer = setTimeout(() => setActivationMessage("云端响应较慢，仍在生成，请不要关闭…"), 8000);
    try {
      const data = await request("activation-code-issue", { token: session.token });
      if (data.code === "UNAUTHORIZED") {
        expireSession();
        return;
      }
      if (!data.ok) {
        setActivationMessage(data.msg || "激活码生成失败。", true);
        ui.activationIssue.disabled = Number.isFinite(Number(data.remaining)) && Number(data.remaining) <= 0;
        return;
      }
      ui.activationCode.textContent = data.displayCode || data.code || "";
      ui.activationResult.hidden = false;
      await loadActivationStatus();
      setActivationMessage(`激活码已生成，${activationDate(data.expiresAt)} 前有效，且只能使用一次。`);
    } catch (error) {
      console.error("激活码生成失败", error);
      setActivationMessage(networkMessage(error), true);
      ui.activationIssue.disabled = false;
    } finally {
      clearTimeout(slowTimer);
    }
  }

  async function copyActivationCodeValue(value) {
    const code = String(value || "").trim();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      notify("激活码已复制");
    } catch {
      notify("复制失败，请手动选择激活码");
    }
  }

  function copyActivationCode() {
    return copyActivationCodeValue(ui.activationCode.textContent);
  }

  function setInsiderMessage(message, error = false) {
    if (!ui.insiderMessage) return;
    ui.insiderMessage.textContent = message || "";
    ui.insiderMessage.classList.toggle("error", Boolean(error));
  }

  function formatInsiderTime(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleString("zh-CN", { hour12: false });
  }

  function renderInsider(data) {
    if (!ui.insiderStatus) return;
    const isAdmin = Boolean(data.isAdmin);
    const isInsider = Boolean(data.insider);
    const application = data.application || null;
    const pending = application && application.status === "pending";
    const rejected = application && application.status === "rejected";
    const canApply = Boolean(data.canApply) && !data.setupRequired;
    const previewAllowed = Boolean(data.previewEnabled);

    ui.insiderBadge.hidden = !isInsider;
    ui.insiderBadge.textContent = isAdmin ? "站长" : "INSIDER";
    ui.insiderInput.hidden = !canApply;
    ui.insiderApply.hidden = !canApply;
    ui.insiderApply.disabled = false;
    ui.insiderPreview.hidden = !isInsider;
    ui.insiderPreview.disabled = !previewAllowed;
    ui.insiderPreview.textContent = previewAllowed
      ? "进入 Insider 预览空间"
      : "Insider 预览空间暂未开放";

    if (data.setupRequired) {
      ui.insiderStatus.textContent = "Insider 系统尚未初始化，请联系站长执行最新数据库迁移。";
      ui.insiderApply.hidden = true;
      ui.insiderInput.hidden = true;
      ui.insiderPreview.hidden = true;
      return;
    }
    if (data.shared) {
      ui.insiderStatus.textContent = data.applyBlockedReason || "共用账户不能申请 Insider 资格。";
      ui.insiderApply.hidden = true;
      ui.insiderInput.hidden = true;
      ui.insiderPreview.hidden = true;
      return;
    }
    if (isAdmin) {
      ui.insiderStatus.textContent = "站长账号 · 可直接访问预览空间，不需要申请。";
      return;
    }
    if (isInsider) {
      ui.insiderStatus.textContent = "你已拥有 Insider 资格，可以进入预览空间。";
      if (!previewAllowed) ui.insiderStatus.textContent += " 目前预览空间由站长暂时关闭。";
      return;
    }
    if (pending) {
      const created = formatInsiderTime(application.createdAt);
      ui.insiderStatus.textContent = `申请审核中${created ? " · 提交于 " + created : ""}，请耐心等待站长处理。`;
      return;
    }
    if (rejected) {
      const reviewed = formatInsiderTime(application.reviewedAt);
      const note = application.reviewNote ? ` · 理由：${application.reviewNote}` : "";
      ui.insiderStatus.textContent = `上次申请未通过${reviewed ? " · " + reviewed : ""}${note}。可以修改理由后重新申请。`;
      return;
    }
    ui.insiderStatus.textContent = previewAllowed
      ? "还没有 Insider 资格，可以提交申请，通过后即可访问预览空间。"
      : "还没有 Insider 资格；预览空间目前也未对外开放。";
  }

  async function loadInsiderStatus() {
    if (!session) return false;
    if (ui.insiderStatus) ui.insiderStatus.textContent = "正在读取资格…";
    setInsiderMessage("");
    try {
      const data = await request("insider-status", { token: session.token });
      if (data.code === "UNAUTHORIZED") {
        expireSession();
        return false;
      }
      if (!data.ok) {
        setInsiderMessage(data.msg || "Insider 状态读取失败", true);
        return false;
      }
      insiderStatusData = data;
      if (Boolean(session.insider) !== Boolean(data.insider)) {
        session.insider = Boolean(data.insider);
        saveSession();
        updateUi();
      }
      renderInsider(data);
      return true;
    } catch (error) {
      console.error("Insider 状态读取失败", error);
      setInsiderMessage(networkMessage(error), true);
      if (ui.insiderStatus) ui.insiderStatus.textContent = "Insider 状态暂时无法读取。";
      return false;
    }
  }

  async function applyInsider() {
    if (!session) {
      await openProfile();
      return;
    }
    if (!ui.insiderApply) return;
    if (session.shared) {
      setInsiderMessage("共用账户不能申请 Insider 资格。", true);
      return;
    }
    if (!window.confirm("Insider 申请通过后会按会员等级扣除 150 / 120 / 45 / 15 积分；积分不足对应费用时无法通过。确定提交申请吗？")) return;
    ui.insiderApply.disabled = true;
    setInsiderMessage("正在提交申请…");
    try {
      const message = ui.insiderInput.value.trim();
      const data = await request("insider-apply", { token: session.token, message });
      if (data.code === "UNAUTHORIZED") {
        expireSession();
        return;
      }
      if (!data.ok) {
        setInsiderMessage(data.msg || "申请提交失败", true);
        return;
      }
      ui.insiderInput.value = "";
      await loadInsiderStatus();
      setInsiderMessage(data.msg || "申请已提交，等待站长审核。");
      notify("Insider 申请已提交");
      emit("insider-application");
    } catch (error) {
      setInsiderMessage(networkMessage(error), true);
    } finally {
      if (ui.insiderApply) ui.insiderApply.disabled = false;
    }
  }

  function openPreview() {
    window.open("/preview/", "_blank", "noopener,noreferrer");
  }


  function formatQuotaClock(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
  }

  function renderPvpQuota(data) {
    if (!ui.pvpQuotaFill) return;
    const limit = Math.max(1, Number(data.limitSeconds) || 250);
    const used = Math.max(0, Number(data.usedSeconds) || 0);
    const remaining = Math.max(0, Number(data.remainingSeconds) || 0);
    const percent = Math.min(100, used / limit * 100);
    ui.pvpQuotaFill.style.width = `${percent}%`;
    ui.pvpQuotaFill.classList.toggle("over", used > limit);
    if (ui.pvpQuotaPercent) ui.pvpQuotaPercent.textContent = `${Math.round(percent)}%`;
    if (ui.pvpQuotaTrack) {
      ui.pvpQuotaTrack.setAttribute("aria-valuemax", String(limit));
      ui.pvpQuotaTrack.setAttribute("aria-valuenow", String(Math.min(used, limit)));
    }
    if (ui.pvpQuotaDesc) {
      const bonus = Math.max(0, Number(data.membershipBonusSeconds) || 0);
      const tier = String(data.membershipTier || "");
      const tierName = tier === "ultimate" ? "Ultimate" : tier === "pro" ? "Pro" : tier === "super" ? "Super" : "";
      ui.pvpQuotaDesc.textContent = bonus > 0
        ? `基础 250 秒 + ${tierName} 会员 ${bonus} 秒，本月共 ${formatQuotaClock(limit)}；仅联机对局消耗，额度用完不会打断正在进行的一局。`
        : "每个自然月 4 分 10 秒（250 秒），仅联机对局消耗；额度用完不会打断正在进行的一局。";
    }
    if (ui.pvpQuotaCopy) {
      const month = String(data.month || "").replace("-", " 年 ") + " 月";
      const active = data.active ? " · 联机中" : "";
      ui.pvpQuotaCopy.textContent = used > limit
        ? `已用 ${formatQuotaClock(used)} / ${formatQuotaClock(limit)} · 已超出 ${formatQuotaClock(used - limit)}（本月最后一局已完成）${active}`
        : remaining > 0
          ? `${month}：已用 ${formatQuotaClock(used)} / ${formatQuotaClock(limit)} · 剩余 ${formatQuotaClock(remaining)}${active}`
          : `${month}：额度已用完，下月 1 日恢复${active}`;
    }
    if (ui.pvpQuotaMessage) {
      ui.pvpQuotaMessage.textContent = "";
      ui.pvpQuotaMessage.classList.remove("error");
    }
  }

  async function loadPvpQuota() {
    if (!session || !ui.pvpQuotaCopy) return;
    ui.pvpQuotaCopy.textContent = "正在读取联机额度…";
    ui.pvpQuotaMessage.textContent = "";
    ui.pvpQuotaMessage.classList.remove("error");
    try {
      const data = await pvpQuotaRequest("pvp-quota-status");
      if (data.code === "UNAUTHORIZED") {
        expireSession();
        return;
      }
      if (!data.ok) {
        if (ui.pvpQuotaMessage) {
          ui.pvpQuotaMessage.textContent = data.msg || "联机额度读取失败";
          ui.pvpQuotaMessage.classList.add("error");
        }
        return;
      }
      renderPvpQuota(data);
    } catch (error) {
      if (ui.pvpQuotaMessage) {
        ui.pvpQuotaMessage.textContent = networkMessage(error);
        ui.pvpQuotaMessage.classList.add("error");
      }
    }
  }

  async function openProfile() {
    const ok = await ensureLogin("登录后可以申请 Insider 资格并进入预览空间。");
    if (!ok) return false;
    openPanel("profile");
    await loadNickname();
    return true;
  }

  function isInsider() {
    return Boolean(session && session.insider);
  }

  async function saveNickname(event) {
    event.preventDefault();
    if (!session) return;
    const value = ui.nicknameInput.value.trim();
    if (!value || Array.from(value).length > 16) {
      ui.profileMessage.textContent = "昵称需为 1~16 个字符。";
      ui.profileMessage.classList.add("error");
      return;
    }
    const submit = ui.nicknameForm.querySelector("button[type=submit]");
    submit.disabled = true;
    ui.profileMessage.textContent = "正在保存昵称…";
    ui.profileMessage.classList.remove("error");
    try {
      const data = await request("set-nickname", { token: session.token, nickname: value });
      if (data.code === "UNAUTHORIZED") {
        expireSession();
        return;
      }
      ui.profileMessage.textContent = data.msg || "昵称保存失败";
      ui.profileMessage.classList.toggle("error", !data.ok);
      if (data.ok) {
        nickname = data.nickname || value;
        updateUi();
        emit("nickname-updated");
        notify("账号昵称已同步");
      }
    } catch (error) {
      ui.profileMessage.textContent = networkMessage(error);
      ui.profileMessage.classList.add("error");
    } finally {
      submit.disabled = false;
    }
  }

  function askImport(localState) {
    ui.importSummary.textContent = `本机数据：${localState.petName} · 猫粮 ${localState.food} · 积分 ${localState.points}`;
    openPanel("import");
    return new Promise(resolve => { importResolver = resolve; });
  }

  function applyRemoteState(state, nextRevision, reason = "cloud") {
    clearTimeout(syncTimer);
    clearTimeout(syncRetryTimer);
    clearTimeout(cloudRetryTimer);
    syncFailureCount = 0;
    cloudFailureCount = 0;
    snapshot = normalizeState(state);
    revision = Number.isSafeInteger(Number(nextRevision)) ? Number(nextRevision) : 0;
    dirty = false;
    changeVersion += 1;
    hydrated = true;
    applyLocalState(snapshot);
    setSyncStatus("云端存档已同步");
    updateUi();
    emit(reason);
  }

  function applyServerState(state, nextRevision, reason = "server-state") {
    applyRemoteState(state, nextRevision, reason);
  }

  function hydrate(allowImport) {
    if (hydrationPromise) return hydrationPromise;
    hydrationPromise = performHydration(allowImport).finally(() => { hydrationPromise = null; });
    return hydrationPromise;
  }

  async function performHydration(allowImport) {
    const data = await request(STATE_ACTION, { token: session.token });
    if (data.code === "UNAUTHORIZED") {
      expireSession();
      return false;
    }
    if (!data.ok) throw new Error(data.msg || "云端存档读取失败");
    if (data.state) {
      applyRemoteState(data.state, data.revision, "cloud-loaded");
      return true;
    }
    revision = 0;
    if (!allowImport) return false;
    const localState = readLocalState();
    const choice = await askImport(localState);
    if (choice === "cancel") {
      ui.overlay.hidden = true;
      clearAccountUiState();
      return false;
    }
    const initialState = choice === "import" ? localState : normalizeState(null);
    applyLocalState(initialState);
    setSyncStatus("正在创建云端存档…");
    const synced = await pushState(initialState, 0);
    if (!synced) {
      if (hydrated) return true;
      throw new Error(syncStatus || "云存档创建失败");
    }
    hydrated = true;
    updateUi();
    emit("cloud-created");
    return true;
  }

  function expireSession() {
    clearTimeout(syncTimer);
    clearTimeout(syncRetryTimer);
    clearTimeout(cloudRetryTimer);
    syncFailureCount = 0;
    cloudFailureCount = 0;
    session = null;
    snapshot = null;
    revision = 0;
    hydrated = false;
    dirty = false;
    nickname = "";
    transferInitialized = false;
    transferToken = "";
    transferVerifiedEmail = "";
    resetMembership();
    saveSession();
    clearPointsOnExpiry();
    setSyncStatus("登录已过期 · 本机积分已清零");
    updateUi();
    if (!ui.overlay.hidden && !ui.profile.hidden) openPanel("login", "登录已过期，请重新登录。");
    else if (!ui.overlay.hidden && !ui.setPassword.hidden) openPanel("login", "登录已过期，请重新登录。");
    emit("expired");
    notify("登录已过期，本机积分已清零；重新登录后会从云端同步");
  }

  async function ensureLogin(reason = "此操作需要先登录猫球账号。") {
    await ready;
    if (session && hydrated) return true;
    if (session) {
      try {
        const loaded = await hydrate(true);
        if (loaded) return true;
      } catch (error) {
        console.error("云存档初始化失败", error);
        notify(error.message || networkMessage(error));
        return false;
      }
    }
    if (loginPromise) return loginPromise;
    openPanel("login", reason);
    loginPromise = new Promise(resolve => { resolveLogin = resolve; });
    return loginPromise;
  }

  function markDirty() {
    if (!session || !hydrated) return;
    dirty = true;
    changeVersion += 1;
    setSyncStatus("有修改等待同步");
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncNow, 800);
  }

  async function pushState(state, baseRevision) {
    const data = await request(SYNC_ACTION, { token: session.token, state, baseRevision });
    if (data.code === "UNAUTHORIZED") {
      expireSession();
      return false;
    }
    if (data.code === "REVISION_CONFLICT") {
      if (data.state) applyRemoteState(data.state, data.revision, "revision-conflict");
      setSyncStatus("已加载其他设备的最新存档");
      notify("检测到其他设备的修改，已加载最新云端存档，本次未覆盖云端");
      return false;
    }
    if (!data.ok) {
      setSyncStatus(data.msg || "同步失败");
      return false;
    }
    snapshot = normalizeState(data.state || state);
    revision = Number(data.revision);
    setSyncStatus("云端存档已同步");
    return true;
  }

  function scheduleCloudInitRetry() {
    if (!session || hydrated) return;
    clearTimeout(cloudRetryTimer);
    if (cloudFailureCount >= 6) return;
    const delay = Math.min(30000, 3000 * Math.pow(2, Math.min(cloudFailureCount, 4)));
    cloudFailureCount += 1;
    cloudRetryTimer = setTimeout(() => {
      if (!session || hydrated) return;
      // 自动重试不弹“导入本机存档”，避免网络恢复后突然打断用户。
      refresh(false).then((ok) => {
        if (!ok && session && !hydrated) scheduleCloudInitRetry();
      });
    }, delay);
  }

  function scheduleSyncRetry() {
    if (!session || !hydrated || !dirty) return;
    clearTimeout(syncRetryTimer);
    // 2s、4s、8s、16s、30s 退避；恢复网络或页面重新可见时也会立刻触发。
    const delay = Math.min(30000, 2000 * Math.pow(2, Math.min(syncFailureCount, 4)));
    syncFailureCount += 1;
    syncRetryTimer = setTimeout(() => {
      if (session && hydrated && dirty) syncNow();
    }, delay);
  }

  function syncNow() {
    if (!session || !hydrated) return Promise.resolve(false);
    if (syncPromise) return syncPromise;
    if (!dirty) {
      clearTimeout(syncRetryTimer);
      syncFailureCount = 0;
      return Promise.resolve(true);
    }
    clearTimeout(syncTimer);
    const versionAtStart = changeVersion;
    const state = readLocalState();
    setSyncStatus("正在同步…");
    syncPromise = (async () => {
      try {
        const ok = await pushState(state, revision);
        if (ok) {
          syncFailureCount = 0;
          clearTimeout(syncRetryTimer);
          dirty = changeVersion !== versionAtStart;
          if (dirty) syncTimer = setTimeout(syncNow, 800);
        } else if (dirty) {
          scheduleSyncRetry();
        }
        return ok;
      } catch (error) {
        dirty = true;
        setSyncStatus("同步失败，修改已保存在本机，将自动重试");
        console.error("猫球云存档同步失败", error);
        scheduleSyncRetry();
        return false;
      } finally {
        syncPromise = null;
      }
    })();
    return syncPromise;
  }

  async function refresh(allowImport = true) {
    if (!session) return false;
    if (!hydrated) {
      try {
        const loaded = await hydrate(allowImport);
        if (loaded) await loadNickname();
        if (loaded) await loadMembership(false);
        return loaded;
      } catch { return false; }
    }
    if (dirty && !await syncNow()) return false;
    try {
      const data = await request(STATE_ACTION, { token: session.token });
      if (data.code === "UNAUTHORIZED") {
        expireSession();
        return false;
      }
      if (!data.ok) throw new Error(data.msg || "读取失败");
      if (data.state) applyRemoteState(data.state, data.revision, "cloud-refreshed");
      await loadNickname();
      await loadMembership(false);
      emit("membership");
      return Boolean(data.state);
    } catch (error) {
      console.error("猫球云存档刷新失败", error);
      setSyncStatus("云端刷新失败");
      return false;
    }
  }

  async function signOut() {
    if (!session) return true;
    if (dirty && !await syncNow()) return false;
    const token = session.token;
    try { await request("logout", { token }); } catch { /* 无状态 JWT 可直接在本机退出 */ }
    clearTimeout(syncTimer);
    session = null;
    snapshot = null;
    revision = 0;
    hydrated = false;
    dirty = false;
    nickname = "";
    transferInitialized = false;
    transferToken = "";
    transferVerifiedEmail = "";
    resetMembership();
    saveSession();
    restoreGuestState();
    setSyncStatus("未登录");
    updateUi();
    ui.overlay.hidden = true;
    clearAccountUiState();
    emit("logout");
    notify("已退出登录，已恢复本机游客数据");
    return true;
  }

  // ---------- 未登录礼品码：先存本机，登录后自动同步 ----------
  function makeRequestId() {
    return window.crypto && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  }

  function readPendingGifts() {
    try {
      const list = JSON.parse(storageGet(PENDING_GIFTS_KEY) || "[]");
      return Array.isArray(list) ? list.filter(item => item && typeof item.code === "string") : [];
    } catch {
      return [];
    }
  }

  function writePendingGifts(list) {
    if (list.length) storageSet(PENDING_GIFTS_KEY, JSON.stringify(list.slice(0, 50)));
    else storageRemove(PENDING_GIFTS_KEY);
  }

  function getPendingGiftCount() {
    return readPendingGifts().length;
  }

  function queueGift(code) {
    const list = readPendingGifts();
    if (list.some(item => item.code === code)) return false;
    list.push({ code, requestId: makeRequestId(), savedAt: Date.now() });
    writePendingGifts(list);
    emit("pending-gift-queued");
    return true;
  }

  // 登录后把本机暂存的礼品码逐个交给兑换接口并入账
  async function flushPendingGifts() {
    if (!session) return 0;
    const list = readPendingGifts();
    if (!list.length) return 0;
    const remain = [];
    const failed = [];
    let credited = 0;
    let needsLocalSync = false;
    for (const item of list) {
      try {
        const data = await redeemOnServer(item.code, item.requestId);
        if (data.success) {
          credited += Number(data.points) || 0;
          if (!applyRedeemResult(data)) needsLocalSync = true;
        } else {
          // 无效或已兑换的礼品码不再重试，只提示用户
          failed.push(`${item.code}（${data.message || "无法兑换"}）`);
        }
      } catch (error) {
        remain.push(item);
      }
    }
    writePendingGifts(remain);
    if (needsLocalSync) {
      creditPoints(credited);
      const synced = await syncNow();
      if (!synced) notify("礼品码已核销，但积分同步失败，请检查网络后刷新页面");
    }
    if (failed.length) notify(`礼品码同步失败：${failed.join("；")}`);
    else if (credited > 0) notify(`本机礼品码已同步，共 +${credited} 积分`);
    else if (remain.length) notify(`还有 ${remain.length} 个礼品码等待同步`);
    return credited;
  }

  // 调用独立的 redeem 函数：新版服务端会直接入账并回传 state，旧版只回传 points
  async function redeemOnServer(code, requestId) {
    // 游客兑换也需要带本机标识，服务端按“码 + 设备”限制每个游客只能兑换一次；
    // 登录用户按“码 + 邮箱”限制，并直接由服务端入账。
    const payload = { code, requestId: requestId || makeRequestId() };
    if (session && session.email) payload.email = session.email;
    else {
      payload.email = "guest@local";
      payload.guestId = getDeviceId();
    }
    const res = await fetch(REDEEM_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    return data && typeof data === "object" ? data : {};
  }

  // 服务端返回了最新存档时直接采用，避免本地加积分后再同步产生覆盖或延迟丢分
  function applyRedeemResult(data) {
    if (!data || !data.state || !Number.isSafeInteger(Number(data.revision))) return false;
    applyRemoteState(data.state, Number(data.revision), "gift-redeemed");
    return true;
  }

  // 兑换成功后把积分写入本地存档并触发云同步
  function creditPoints(amount) {
    const value = Math.floor(Number(amount) || 0);
    if (value <= 0) return;
    const state = readLocalState();
    state.points = Math.max(0, Number(state.points) || 0) + value;
    applyLocalState(state);
    snapshot = normalizeState(state);
    emit("points-credited");
    markDirty();
  }

  function dropPendingGift(code) {
    const list = readPendingGifts();
    const remain = list.filter(item => item.code !== code);
    if (remain.length !== list.length) {
      writePendingGifts(remain);
      emit("pending-gift-queued");
    }
  }

  async function claimSharedGift(kind, level) {
    const normalizedKind = kind === "sign" ? "sign" : kind === "fortune" ? "fortune" : "";
    if (!normalizedKind) return { ok: false, msg: "奖励类型不正确" };
    await ready;
    if (!session || !session.token) return { ok: false, msg: "请先登录共用账户" };
    if (!session.shared) return { ok: false, msg: "只有共用账户可以直接领取积分" };
    const payload = { token: session.token, kind: normalizedKind };
    if (normalizedKind === "fortune") payload.level = String(level || "");
    const data = await request("shared-gift-claim", payload);
    if (data && data.ok === true && data.state) {
      applyServerState(data.state, Number(data.revision) || 0, "shared-gift");
    }
    return {
      ok: Boolean(data && data.ok),
      awarded: Boolean(data && data.awarded),
      points: Number(data && data.awarded ? data.points : 0) || 0,
      msg: String((data && data.msg) || "领取失败"),
      data,
    };
  }

  async function redeem(code) {
    const normalized = String(code || "").trim().toUpperCase();
    if (!/^[A-Z0-9_-]{1,64}$/.test(normalized)) return { ok: false, msg: "礼品码格式无效" };
    await ready;
    if (session && session.shared) {
      return { ok: false, msg: "共用账户不兑换礼品码；签到和吉运奖励会直接到账积分" };
    }
    // 未登录也能直接兑换：不要求账号，服务端核销后把积分加进本机存档
    if (!session) {
      try {
        const data = await redeemOnServer(normalized);
        if (!data.success) return { ok: false, msg: data.message || "兑换失败" };
        const points = Number(data.awarded ?? data.points) || 0;
        if (points > 0) creditPoints(points);
        dropPendingGift(normalized);
        return {
          ok: true,
          anonymous: true,
          msg: data.message || `兑换成功，获得 ${points} 积分（已加到本机）`,
          points
        };
      } catch (error) {
        console.error("游客礼品码兑换失败", error);
        return { ok: false, msg: networkMessage(error) };
      }
    }
    // 云存档没就绪时先不要核销礼品码，否则服务端已烧码、本地却无法入账
    if (!hydrated) {
      try {
        const loaded = await hydrate(true);
        if (!loaded) return { ok: false, msg: "云端存档尚未就绪，请刷新页面后再兑换" };
      } catch (error) {
        console.error("礼品码兑换前云存档初始化失败", error);
        return { ok: false, msg: "云端存档连接失败，请检查网络后刷新页面" };
      }
    }
    if (dirty && !await syncNow()) return { ok: false, msg: "请先让当前修改同步到云端，再兑换礼品码" };
    try {
      const data = await redeemOnServer(normalized, makeRequestId());
      if (!data.success) return { ok: false, msg: data.message || "兑换失败" };
      const points = Number(data.awarded ?? data.points) || 0;
      if (applyRedeemResult(data)) {
        if (data.membership) {
          await loadMembership(false);
          emit("membership-gift");
        }
        return { ok: true, msg: data.message || `兑换成功，获得 ${points} 积分`, points };
      }
      // 旧版兑换接口只核销、不带最新存档：本地入账后必须等待云同步完成再返回
      creditPoints(points);
      const synced = await syncNow();
      return {
        ok: true,
        msg: synced
          ? (data.message || `兑换成功，获得 ${points} 积分`)
          : `兑换成功，但积分同步失败，请检查网络后刷新页面（+${points} 积分）`,
        points,
        syncFailed: !synced
      };
    } catch (error) {
      console.error("礼品码兑换失败", error);
      return { ok: false, msg: networkMessage(error) };
    }
  }

  async function initialize() {
    warmCloudConnection();
    if (!session) {
      setSyncStatus("未登录");
      updateUi();
      emit("ready");
      readyResolve(true);
      checkGuestTransferStatus(false);
      if (readGuestTransferPending()) startGuestStatusPolling();
      return;
    }
    try {
      const checked = await request("check-token", { token: session.token });
      if (!checked.ok) {
        expireSession();
        readyResolve(false);
        return;
      }
      session.email = checked.email || session.email;
      session.displayEmail = checked.displayEmail || (checked.shared ? SHARED_USERNAME : session.email);
      session.username = checked.username || (checked.shared ? SHARED_USERNAME : "");
      session.accountType = checked.accountType === "username" ? "username" : "email";
      session.isAdmin = Boolean(checked.isAdmin);
      session.shared = Boolean(checked.shared);
      session.insider = Boolean(checked.insider);
      saveSession();
      setSyncStatus("正在读取云存档…");
      updateUi();
      const loaded = await hydrate(true);
      if (loaded) await Promise.all([loadNickname(), loadMembership(false)]);
      if (loaded) await flushPendingGifts();
      emit("ready");
      readyResolve(loaded);
    } catch (error) {
      console.error("账号初始化失败", error);
      setSyncStatus("暂时无法连接云端，修改会在恢复后同步");
      updateUi();
      emit("offline");
      readyResolve(true);
      scheduleCloudInitRetry();
    }
  }

  let cloudWarmed = false;
  function warmCloudConnection() {
    if (cloudWarmed) return;
    cloudWarmed = true;
    // 页面打开后先把 TLS 和 Edge 实例预热；真正登录时少等一次冷启动。
    setTimeout(() => {
      request("ping", {}, { attempts: 0, timeoutMs: 10000 }).catch(() => {});
    }, 300);
  }

  // ---------- 站长弹窗通知：全服 + 定向 ----------
  function readSeenNotices() {
    try {
      const value = JSON.parse(storageGet(NOTICE_SEEN_KEY) || "[]");
      return Array.isArray(value) ? value.filter(item => typeof item === "string") : [];
    } catch {
      return [];
    }
  }

  function markNoticeSeen(id) {
    if (!id) return;
    const seen = readSeenNotices();
    if (seen.includes(id)) return;
    seen.push(id);
    while (seen.length > 300) seen.shift();
    storageSet(NOTICE_SEEN_KEY, JSON.stringify(seen));
  }

  function ensureNoticeStyles() {
    if (document.getElementById("cbNoticeStyles")) return;
    const style = document.createElement("style");
    style.id = "cbNoticeStyles";
    style.textContent = `
      .cb-notice-layer{position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;padding:18px}
      .cb-notice-layer[hidden]{display:none!important}
      .cb-notice-mask{position:absolute;inset:0;background:rgba(15,23,42,.56);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px)}
      .cb-notice-card{position:relative;width:min(430px,calc(100vw - 28px));max-height:calc(100vh - 36px);display:flex;flex-direction:column;background:#fff;border-radius:18px;box-shadow:0 24px 70px rgba(15,23,42,.34);overflow:hidden;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;animation:cbNoticeIn .2s ease-out}
      .cb-notice-accent{height:5px;background:var(--notice-accent,#2563eb);flex:none}
      .cb-notice-head{display:flex;align-items:center;gap:8px;padding:14px 18px 0;flex:none}
      .cb-notice-badge{font-size:12px;font-weight:750;line-height:1;border-radius:999px;padding:6px 10px;background:var(--notice-soft,#eff6ff);color:var(--notice-accent,#2563eb)}
      .cb-notice-close{margin-left:auto;width:30px;height:30px;border:0;border-radius:50%;background:#f1f5f9;color:#64748b;font-size:18px;line-height:1;cursor:pointer}
      .cb-notice-close:hover{background:#e2e8f0;color:#334155}
      .cb-notice-close:focus{outline:none}
      .cb-notice-close:focus-visible{box-shadow:0 0 0 2px rgba(37,99,235,.35)}
      .cb-notice-title{font-size:19px;line-height:1.45;color:#0f172a;padding:12px 18px 0;margin:0;word-break:break-word}
      .cb-notice-body{padding:10px 18px 4px;font-size:14px;line-height:1.75;color:#334155;white-space:pre-wrap;word-break:break-word;overflow:auto;max-height:min(48vh,320px)}
      .cb-notice-foot{padding:8px 18px 0;color:#94a3b8;font-size:11px;line-height:1.5;flex:none}
      .cb-notice-ok{margin:14px 18px 18px;border:0;border-radius:11px;padding:11px 16px;background:var(--notice-accent,#2563eb);color:#fff;font-size:14px;font-weight:750;cursor:pointer;flex:none}
      .cb-notice-ok:focus{outline:none}
      .cb-notice-ok:focus-visible{box-shadow:0 0 0 3px rgba(255,255,255,.72)}
      .cb-notice-ok:active{transform:translateY(1px)}
      @keyframes cbNoticeIn{from{opacity:0;transform:translateY(8px) scale(.985)}to{opacity:1;transform:none}}
      @media(max-width:480px){.cb-notice-layer{padding:12px}.cb-notice-card{width:calc(100vw - 20px);border-radius:16px}.cb-notice-title{font-size:18px}.cb-notice-body{font-size:14px}}
    `;
    document.head.appendChild(style);
  }

  function buildNoticeUi() {
    if (noticeRoot) return noticeRoot;
    ensureNoticeStyles();
    const root = document.createElement("div");
    root.className = "cb-notice-layer";
    root.id = "cbNoticeLayer";
    root.hidden = true;
    root.innerHTML = `
      <div class="cb-notice-mask" data-cb-notice-close></div>
      <div class="cb-notice-card" role="dialog" aria-modal="true" aria-labelledby="cbNoticeTitle">
        <div class="cb-notice-accent"></div>
        <div class="cb-notice-head">
          <span class="cb-notice-badge" id="cbNoticeBadge">站长公告</span>
          <button class="cb-notice-close" type="button" data-cb-notice-close aria-label="关闭通知">×</button>
        </div>
        <h2 class="cb-notice-title" id="cbNoticeTitle"></h2>
        <div class="cb-notice-body" id="cbNoticeBody"></div>
        <div class="cb-notice-foot" id="cbNoticeFoot">猫球小站 · 站长通知</div>
        <button class="cb-notice-ok" type="button" data-cb-notice-close>知道了</button>
      </div>
    `;
    root.addEventListener("click", event => {
      if (event.target.closest("[data-cb-notice-close]")) closeNotice();
    });
    document.body.appendChild(root);
    noticeRoot = root;
    return root;
  }

  function noticeDateText(value) {
    const date = new Date(value || 0);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  function closeNotice() {
    if (!noticeActive || !noticeRoot) return;
    noticeRoot.hidden = true;
    document.body.style.overflow = noticePreviousOverflow;
    noticeActive = null;
    if (noticePreviousFocus && typeof noticePreviousFocus.focus === "function") {
      try { noticePreviousFocus.focus({ preventScroll: true }); } catch { /* 忽略焦点恢复失败 */ }
    }
    noticePreviousFocus = null;
    setTimeout(showNextNotice, 180);
  }

  function showNextNotice() {
    if (noticeActive || !noticeQueue.length) return;
    const root = buildNoticeUi();
    let next = null;
    while (noticeQueue.length) {
      const candidate = noticeQueue.shift();
      if (!candidate || !candidate.id) continue;
      if (readSeenNotices().includes(candidate.id)) continue;
      next = candidate;
      break;
    }
    if (!next) return;

    markNoticeSeen(next.id);
    noticeActive = next;
    const level = next.level === "warning" ? "warning" : next.level === "important" ? "important" : "info";
    const isUser = next.scope === "user";
    const colors = isUser
      ? { accent: "#7c3aed", soft: "#f5f3ff", badge: "给你的通知" }
      : level === "warning"
        ? { accent: "#dc2626", soft: "#fff1f2", badge: "紧急通知" }
        : level === "important"
          ? { accent: "#d97706", soft: "#fffbeb", badge: "重要通知" }
          : { accent: "#2563eb", soft: "#eff6ff", badge: "全服公告" };
    const card = root.querySelector(".cb-notice-card");
    card.style.setProperty("--notice-accent", colors.accent);
    card.style.setProperty("--notice-soft", colors.soft);
    root.querySelector("#cbNoticeBadge").textContent = colors.badge;
    root.querySelector("#cbNoticeTitle").textContent = String(next.title || "站长通知");
    root.querySelector("#cbNoticeBody").textContent = String(next.body || "");
    const stamp = noticeDateText(next.createdAt);
    root.querySelector("#cbNoticeFoot").textContent = [
      isUser ? "仅发送给你的账号" : "全服公告 · 游客可见",
      stamp,
      "猫球小站"
    ].filter(Boolean).join(" · ");

    noticePreviousFocus = document.activeElement;
    noticePreviousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    root.hidden = false;
    const ok = root.querySelector(".cb-notice-ok");
    if (ok) ok.focus({ preventScroll: true });
  }

  function queueNotices(list) {
    if (!Array.isArray(list) || !list.length) return;
    const known = new Set(noticeQueue.map(item => item && item.id).filter(Boolean));
    if (noticeActive && noticeActive.id) known.add(noticeActive.id);
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const id = typeof item.id === "string" ? item.id : "";
      if (!id || known.has(id)) continue;
      known.add(id);
      noticeQueue.push({
        id,
        scope: item.scope === "user" ? "user" : "global",
        title: String(item.title || "").slice(0, 80),
        body: String(item.body || "").slice(0, 2000),
        level: item.level,
        createdAt: item.createdAt
      });
    }
    showNextNotice();
  }

  async function refreshNotices() {
    if (noticeLoading || document.hidden) return;
    noticeLoading = true;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 12000) : null;
    try {
      const response = await fetch(NOTICES_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: session ? session.token : "" }),
        signal: controller ? controller.signal : undefined
      });
      if (!response.ok) return;
      const data = await response.json().catch(() => ({}));
      if (data && Array.isArray(data.notices)) queueNotices(data.notices);
    } catch (error) {
      if (!error || error.name !== "AbortError") console.warn("弹窗通知读取失败", error);
    } finally {
      if (timer) clearTimeout(timer);
      noticeLoading = false;
    }
  }

  function scheduleNoticeRefresh(delay = 700) {
    clearTimeout(noticeRefreshTimer);
    noticeRefreshTimer = setTimeout(refreshNotices, delay);
  }

  function startNoticeCenter() {
    if (noticeStarted) return;
    noticeStarted = true;
    ready.then(() => {
      scheduleNoticeRefresh(260);
      noticePollTimer = setInterval(refreshNotices, 30000);
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) scheduleNoticeRefresh(180);
      });
      window.addEventListener("catball:account-state", () => scheduleNoticeRefresh(900));
      document.addEventListener("keydown", event => {
        if (event.key === "Escape" && noticeActive) closeNotice();
      });
    });
  }

  window.CatballAccount = {
    ready,
    ensureLogin,
    getUser,
    getSnapshot,
    markDirty,
    syncNow,
    applyState: applyServerState,
    refresh,
    signOut,
    redeem,
    claimSharedGift,
    getPendingGiftCount,
    openTransfer: openTransferPanel,
    openProfile,
    openPreview,
    isInsider,
    refreshInsider: loadInsiderStatus,
    hasSession: () => Boolean(session && session.token),
    getToken: () => (session ? session.token : ""),
    getPvpQuota: () => pvpQuotaRequest("pvp-quota-status"),
    startPvpQuota: () => pvpQuotaRequest("pvp-quota-start"),
    heartbeatPvpQuota: sessionId => pvpQuotaRequest("pvp-quota-heartbeat", { sessionId }),
    endPvpQuota: sessionId => pvpQuotaRequest("pvp-quota-end", { sessionId }),
    beaconPvpQuota: sessionId => {
      if (!session || !sessionId || typeof navigator.sendBeacon !== "function") return false;
      try {
        const body = new Blob([JSON.stringify({ type: "pvp-quota-end", token: session.token, sessionId })], { type: "application/json" });
        return navigator.sendBeacon(API_URL, body);
      } catch (error) {
        return false;
      }
    },
    loadPvpQuota,
    getMembership,
    refreshMembership: () => loadMembership(),
    startMembershipTrial,
    buyMembership,
    purchaseDlc
  };

  function start() {
    buildUi();
    initialize();
    startNoticeCenter();
    restoreAccountUiState();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
