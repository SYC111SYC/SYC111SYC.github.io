# Insider 预览空间 · 部署说明

## 1. 先执行数据库迁移
在 Supabase 控制台打开 **SQL Editor**，按顺序执行：

1. `supabase/migrations/20261218_insider_preview.sql`
2. `supabase/migrations/20261219_preview_isolated_lottery.sql`

`20261218` 已经执行过的话，只执行 `20261219` 即可。`20261219` 会：
- 给 `catball_profiles` 增加 `preview_points`、`preview_food`、`preview_inventory`、`preview_revision`；
- 新建 `catball_lottery_rounds`、`catball_lottery_tickets`；
- 新建 `catball_preview_init()`、`catball_preview_lottery_buy()`、`catball_preview_lottery_settle()`；
- 新建 `catball_preview_economy_activity`、`catball_preview_economy_actions` 和 `catball_preview_economy_action()`；
- 让预览积分、猫粮、装扮和 PVP 物品与主站隔离，经济写入由服务端事务验证并幂等记账。

`20261218` 会：

- 给 `catball_profiles` 增加 `is_insider`、`insider_at`；
- 新建 `catball_insider_applications`（同一邮箱只能有一条待审核申请）；
- 新建 `catball_site_settings`，默认写入 `insider_preview = {"enabled": false}`；
- 新建 `catball_insider_approve()`：通过审核时在同一事务里标记账号并删除已通过的申请；
- 补齐 `service_role` 授权、RLS policy 和 PostgREST schema reload。

> 迁移只需执行一次。若之前执行过一半，重复执行也安全（`if not exists` / `or replace`）。

## 2. 重新部署 Edge Function
把这两个文件的完整内容更新到 Supabase 对应函数并 Deploy：

- `supabase/functions/send-verify-code/index.ts`（**必须重新部署**）
  - 新增 `insider-status`、`insider-apply`、`preview-access`
  - 新增 `preview-load`、`preview-sync`
  - 新增 `preview-economy-action`，服务端处理商店购买、商店抽奖、猫粮出售/喂食、装备、签到与文章奖励
  - 新增 `preview-lottery-state`、`preview-lottery-buy`、`preview-lottery-settle`
  - 所有预览存档和经济接口校验预览开关与 Insider/站长身份
  - `preview-sync` 不接受客户端提交经济状态；抽奖扣款/结算与经济操作均在数据库事务内完成并支持幂等重试
- `supabase/functions/admin-console/index.ts`（如果还没部署过 Insider 后台审核，再部署）
  - 新增 `admin-insider-overview`、`admin-insider-review`、`admin-insider-revoke`、`admin-insider-setting`
  - `admin-users` 返回 `insider` / `insiderAt`

函数名和现有项目保持一致；`notices` 函数不需要改。

## 3. 上传站点文件
需要更新/新增：

- `admin.html`
- `index.html`（预览大抽奖入口与后端调用）
- `js/account.js`（预览路径使用 `preview-load` 和 `preview-economy-action`，并暴露服务端状态应用）
- `js/preview-storage.js`（预览本地经济数据隔离）
- `js/preview-guard.js`
- `css/account.css`
- `supabase/migrations/20261218_insider_preview.sql`
- `supabase/migrations/20261219_preview_isolated_lottery.sql`
- `supabase/functions/send-verify-code/index.ts`
- `supabase/functions/admin-console/index.ts`
- `tools/build_preview.py`
- `preview/` 整个目录（或解压 `preview-site.zip` 后上传）

`preview/` 是完整小站副本，但**不包含** `admin.html`、`supabase`、备份文件和 `pvpgame copy.html`。每个 HTML 都注入了 `js/preview-guard.js`。

## 4. 站长验收流程
1. 用站长邮箱登录 `admin.html`。
2. 在「Insider 管理」里打开预览开关。
3. 用普通账号打开个人中心，填写理由并「申请 Insider 资格」。
4. 回到后台，在待审核列表点「通过」；该申请会自动删除，账号出现 `Insider` 标记。
5. 普通账号重新打开 `/preview/`，应能进入。
6. 打开预览首页的「大抽奖」：能读取预览积分、投注扣 100 预览积分、开奖后自动结算；主站积分不变。
7. 在预览首页购买猫粮或装扮、签到、出售猫粮后刷新或换设备，预览资产应由服务端恢复，主站资产不变；浏览器 localStorage 中应出现 `catball_preview_*` 键。
8. 关闭后台开关后，普通 Insider 再访问 `/preview/` 应看到“预览空间暂时关闭”；站长仍可进入。

## 5. 注意
- `/preview` 目前是**前端门禁**：页面加载时调用 `preview-access`，未登录、非 Insider 或开关关闭时隐藏原页面并显示门禁。它能挡住正常访问，但无法阻止有人直接查看 HTML 源码或禁用 JavaScript；如果要严格防直链，需要把预览内容放到 Edge Function 代理或私有存储。
- 审核通过后删除的是“已通过的申请”；被拒绝的申请会保留，方便个人中心显示拒绝理由，用户可重新申请。
- 站长账号不受预览开关限制，始终可以进入 `/preview/`。
- 所有预览积分、猫粮和库存写入都以服务端数据库状态为准；客户端 `preview-sync` 只返回 `SERVER_AUTHORITATIVE`，不能提交余额或库存。
- 无法由服务端可靠验证结果的本地小游戏、串门数学赛、PVP/皇室战争奖励，以及积分红包、礼品码兑换和跨账户转移，在预览空间不发放奖励或不提供服务；主站功能保持原样。
