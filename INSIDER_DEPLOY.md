# Insider 预览空间 · 部署说明

## 1. 先执行数据库迁移
在 Supabase 控制台打开 **SQL Editor**，完整执行：

`supabase/migrations/20261218_insider_preview.sql`

它会：

- 给 `catball_profiles` 增加 `is_insider`、`insider_at`；
- 新建 `catball_insider_applications`（同一邮箱只能有一条待审核申请）；
- 新建 `catball_site_settings`，默认写入 `insider_preview = {"enabled": false}`；
- 新建 `catball_insider_approve()`：通过审核时在同一事务里标记账号并删除已通过的申请；
- 补齐 `service_role` 授权、RLS policy 和 PostgREST schema reload。

> 迁移只需执行一次。若之前执行过一半，重复执行也安全（`if not exists` / `or replace`）。

## 2. 重新部署两个 Edge Function
把这两个文件的完整内容更新到 Supabase 对应函数并 Deploy：

- `supabase/functions/send-verify-code/index.ts`
  - 新增 `insider-status`、`insider-apply`、`preview-access`
  - `check-token`、验证码登录、密码登录返回 `insider`
- `supabase/functions/admin-console/index.ts`
  - 新增 `admin-insider-overview`、`admin-insider-review`、`admin-insider-revoke`、`admin-insider-setting`
  - `admin-users` 返回 `insider` / `insiderAt`

函数名和现有项目保持一致；`notices` 函数不需要改。

## 3. 上传站点文件
需要更新/新增：

- `admin.html`
- `js/account.js`
- `js/preview-guard.js`
- `css/account.css`
- `supabase/migrations/20261218_insider_preview.sql`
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
6. 关闭后台开关后，普通 Insider 再访问 `/preview/` 应看到“预览空间暂时关闭”；站长仍可进入。

## 5. 注意
- `/preview` 目前是**前端门禁**：页面加载时调用 `preview-access`，未登录、非 Insider 或开关关闭时隐藏原页面并显示门禁。它能挡住正常访问，但无法阻止有人直接查看 HTML 源码或禁用 JavaScript；如果要严格防直链，需要把预览内容放到 Edge Function 代理或私有存储。
- 审核通过后删除的是“已通过的申请”；被拒绝的申请会保留，方便个人中心显示拒绝理由，用户可重新申请。
- 站长账号不受预览开关限制，始终可以进入 `/preview/`。
