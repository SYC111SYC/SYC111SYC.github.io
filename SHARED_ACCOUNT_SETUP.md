# 共用账户 PUBLIC · 部署说明

## 0. 当前部署状态（2026-12-22）

已完成并上线：

- 数据库迁移已执行，`catball_shared_gift_claims`、`is_shared`、共用积分 RPC 和 `shared_account` 设置均已存在；
- `send-verify-code`、`admin-console`、`redeem` 三个 Edge Functions 已部署；
- `js/account.js`、`index.html`、`admin.html`、`post.html`、`giftcard.html`、`connect.html` 已发布到 GitHub Pages；
- 已验证 PUBLIC / 123456 密码登录、`check-token` 身份标记、共用账户 Insider 申请拒绝、礼品码兑换拒绝。

## 1. 执行数据库迁移
在 Supabase 控制台打开 **SQL Editor**，执行：

`supabase/migrations/20261220_shared_account.sql`

会完成：

- 新建/标记共用账户 `public@catball.local`，登录名 **PUBLIC**；
- 写入固定密码 **123456** 的 bcrypt 哈希；
- 新建 `catball_shared_gift_claims`，签到 / 吉运积分直接入账；
- 新建 `catball_shared_gift_claim()`，由服务端校验开关、日期和防重复；
- 写入 `catball_site_settings.shared_account = {"enabled":true,...}`。

> 重复执行迁移会把共用账户密码重置回 `123456`。

## 2. Edge Functions

本次已部署以下函数；后续修改源码后需要重新部署：

- `supabase/functions/send-verify-code/index.ts`（必须）
  - 支持用 `PUBLIC` 走密码登录；
  - 共用账户关闭后拒绝新登录，并让已登录 Token 在下次请求时失效；
  - 阻止共用账户申请 Insider、修改密码、兑换礼品码；
  - 新增 `shared-gift-claim`，签到 / 吉运奖励直接加积分。
- `supabase/functions/admin-console/index.ts`（必须）
  - 新增 `admin-shared-status`、`admin-shared-setting`；
  - `admin-users` 返回 `shared` 标记。
- `supabase/functions/redeem/index.ts`（必须）
  - 共用账户兑换礼品码时直接拒绝。

函数名保持现有名称，在 Supabase Dashboard 的 Edge Functions 里更新源码并 Deploy。

## 3. 上传站点文件

- `js/account.js`
- `index.html`
- `admin.html`
- `post.html`
- `giftcard.html`
- `connect.html`

## 4. 站长验收

1. 打开 `admin.html`，在「共用账户 PUBLIC」卡片打开开关。
2. 退出当前账号，在登录框切到「密码登录」，输入：
   - 邮箱/用户名：`PUBLIC`
   - 密码：`123456`
3. 进入主页后检查：
   - 右下角聊天按钮不显示；
   - 连续签到按钮显示「领取积分」，不再生成礼品码；
   - 吉运奖励显示「领取积分」，中奖后直接加积分；
   - 礼品码兑换页不可用；
   - 评论区显示「共用账户不能发表评论」；
   - 个人中心不显示 Insider 申请入口。
4. 回后台关闭共用账户开关，再让 PUBLIC 刷新页面或执行任意同步操作，应被踢下线。
5. 重新开启后，PUBLIC 可重新登录。

## 5. 限制说明

- 共用账户固定密码由站长统一维护，不能自行改密码或找回密码。
- 签到 / 吉运的直接积分在服务端按北京时间每天限领一次，防止重复刷取。
- 前端隐藏聊天和评论入口；评论服务、聊天服务本身没有单独校验 `shared` 标记，直接调用接口仍可能绕过前端，但这不影响正常页面使用。
