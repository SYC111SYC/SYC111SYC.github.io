# 无邮箱用户名账号与邮箱账号激活码

更新时间：2026-12-26

## 功能

- 访客可注册只有「用户名 + 密码」的猫球小站账号，不需要邮箱。
- 注册时必须输入一个由绑定邮箱账号生成的激活码；激活码一次性使用，有效期 7 天。
- 激活码生成额度按签发邮箱的滚动 7 天计算：
  - 普通邮箱账号：1 个 / 7 天
  - 有效会员（Super / Pro / Ultimate）：5 个 / 7 天
  - 站长（`CATBALL_ADMIN_EMAILS`）：不限
- 共用账户 `PUBLIC` 和无邮箱用户名账号不能生成激活码；只有绑定邮箱的账号可以生成。
- 用户名账号使用内部保留邮箱（`u-...@users.catball.local`）在 `catball_profiles` 中保存云端存档，用户看到的账号名仍是用户名，不会暴露内部标识。
- 用户名 3~20 个字符，支持汉字、字母、数字、下划线、短横线；不区分大小写；保留名不能使用。

## 数据表

迁移文件：`supabase/migrations/20261227_username_accounts.sql`

- `catball_username_accounts`：用户名、内部邮箱、激活状态、使用的激活码。
- `catball_activation_codes`：激活码、签发邮箱、签发名称、创建/过期/使用信息。
- `catball_activation_code_issue(...)`：带 advisory lock 的签发 RPC，服务端原子校验周额度。
- `catball_username_register(...)`：带激活码行锁的注册 RPC，一次性核销并创建用户名账号。

## Edge Function

`supabase/functions/send-verify-code/index.ts` 新增：

- `register-username`：用户名 + 密码 + 激活码注册，成功后直接签发登录 token。
- `login-username`：用户名 + 密码登录；密码错误与用户名不存在返回同一提示。
- `set-username-password`：用户名账号修改密码。
- `activation-code-status`：读取额度、剩余次数和当前有效未使用激活码。
- `activation-code-issue`：签发激活码，服务端校验管理员/会员/普通额度。
- `check-token`、`login-password`、`verify`：补充 `accountType`、`isAdmin` 等账号信息。

## 前端

- `js/account.js` / `css/account.css`
- `preview/js/account.js` / `preview/css/account.css`

账号弹窗新增「用户名注册」页签；密码登录支持输入用户名；个人中心为绑定邮箱账号显示激活码额度、生成按钮、已生成有效码和复制按钮。无邮箱账号不显示该区域。

## 部署记录

- 数据库迁移已通过 Supabase Management API 执行到项目 `sshcmvydvckqkbmvdjvj`。
- `send-verify-code` 已通过 `supabase functions deploy` 部署。
- 已验证普通账号 1 个/7 天、会员 5 个/7 天、激活码一次性核销、用户名注册/登录/改密、普通邮箱账号登录回归。
- 临时测试账号和激活码已清理；线上表当前没有测试用户名账号或测试激活码。
