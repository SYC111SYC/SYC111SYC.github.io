# 题目悬赏部署说明

本功能包含三部分：

1. `supabase/migrations/20261221_problems.sql`
   - 创建 `catball_problems`（题目）与 `catball_problem_submissions`（提交记录）。
   - 开启 RLS，只允许 `service_role` 访问；浏览器拿不到数据库密钥，所有读写走 Edge Function。
   - 创建三个原子 RPC：出题扣分、提交判题、关闭退款。
2. `supabase/functions/problems/index.ts`
   - 题目悬赏 API。
3. `problems.html`
   - 前端页面，已加入首页导航「题目悬赏」。

## 当前部署状态（2026-12-21）

- `20261221_problems.sql` 已在 Supabase 执行，`catball_problems`、`catball_problem_submissions` 和三个 RPC 均已创建。
- `problems` Edge Function 已部署，状态 `ACTIVE`，`verify_jwt = false`。
- 接口 `POST /functions/v1/problems` 的 `list` / `me` 已返回 200。
- SQL 自测已完成：出题扣分、答对加分、关闭退款均通过；自测数据已清理。
- 页面 `problems.html` 与首页导航已上线。

## 上线前必须确认

- 已经存在 `catball_profiles` 表（账号云存档）和 `catball_memberships` 表（会员）。
- 站点已有 `send-verify-code` Edge Function 使用的 `CATBALL_JWT_SECRET`，且长度至少 32 位。`problems` 必须使用同一个密钥，才能校验当前登录 token。
- 站长邮箱列表环境变量 `CATBALL_ADMIN_EMAILS` 可选；未设置时默认 `syc0705@outlook.com`，多个邮箱用英文逗号分隔。
- 不要在前端放 `service_role` key；`problems` 函数内部读取 `SUPABASE_SERVICE_ROLE_KEY`。

## 方式一：Supabase CLI（推荐）

在项目根目录执行：

```bash
supabase link --project-ref sshcmvydvckqkbmvdjvj

# 只推数据库迁移。执行前先确认列表里没有不该上线的迁移。
supabase db push

# 部署函数，并关闭平台层 JWT 校验：
# 前端把登录 token 放在请求 body 里，而不是 Authorization 头。
supabase functions deploy problems \
  --project-ref sshcmvydvckqkbmvdjvj \
  --no-verify-jwt

# 如果新项目还没有这个 secret，需要设置；已有就跳过，值必须与现有函数一致。
supabase secrets set CATBALL_JWT_SECRET='<至少32位的JWT密钥>' \
  --project-ref sshcmvydvckqkbmvdjvj

# 可选：追加或覆盖站长邮箱。
supabase secrets set CATBALL_ADMIN_EMAILS='syc0705@outlook.com' \
  --project-ref sshcmvydvckqkbmvdjvj
```

部署后函数地址：

```text
https://sshcmvydvckqkbmvdjvj.supabase.co/functions/v1/problems
```

## 方式二：Supabase 控制台

1. 打开 SQL Editor，完整执行 `supabase/migrations/20261221_problems.sql`。
2. 打开 Edge Functions，创建名为 `problems` 的函数，粘贴 `supabase/functions/problems/index.ts`。
3. 在函数设置里关闭 **Enforce JWT Verification**（等价于 CLI 的 `--no-verify-jwt`）。
4. 确认项目 Secrets 中已有 `CATBALL_JWT_SECRET`（与 `send-verify-code` 相同）和 `CATBALL_ADMIN_EMAILS`。
5. 部署函数。

## 冒烟测试

访客列表：

```bash
curl -sS -X POST \
  'https://sshcmvydvckqkbmvdjvj.supabase.co/functions/v1/problems' \
  -H 'Content-Type: application/json' \
  -d '{"action":"list"}'
```

预期返回：

```json
{"ok":true,"problems":[],"authenticated":false,"isAdmin":false}
```

如果返回 `setupRequired:true`，说明 SQL 没有执行成功，或函数连到了错误的 Supabase 项目。

完整流程建议用两个账号测：

1. 用 Pro / Ultimate 账号打开 `problems.html`，发布 1 分悬赏，确认积分立即减少。
2. 用另一个普通账号提交错误答案，确认只扣一次提交机会、积分不变。
3. 再用第三个账号提交正确答案，确认第一个答对者拿到悬赏、题目变为「已揭晓」。
4. 用出题人关闭一道未解答题，确认积分退回。
5. 用共用账户 PUBLIC 测试：可以浏览，但不能出题、提交或关闭。

## 数据结构

`catball_problems`

| 字段 | 说明 |
| --- | --- |
| `id` | UUID 主键 |
| `title` / `description` | 题面，1~80 / 1~2000 字 |
| `answer` / `answer_normalized` | 标准答案与判题规范化答案，仅服务端读取 |
| `bounty` | 托管悬赏积分，1~100000 |
| `creator_email` / `creator_name` | 出题人邮箱与展示名 |
| `status` | `open` / `solved` / `closed` |
| `winner_email` / `winner_name` | 首个答对者 |
| `created_at` / `solved_at` / `closed_at` / `updated_at` | 时间戳 |

`catball_problem_submissions`

| 字段 | 说明 |
| --- | --- |
| `problem_id` / `solver_email` | 唯一约束，每题每账号只能提交一次 |
| `answer` / `is_correct` | 原始答案与判题结果 |
| `solver_name` / `created_at` | 展示名与提交时间 |

## 判题与积分规则

- 判题前做 NFKC 规范化，去掉零宽字符，折叠连续空白，去首尾空格，再转小写。
- 出题时立即从出题人积分扣除 `bounty`，由数据库行锁保证并发安全。
- 第一个提交正确答案的人获得全部悬赏；后续提交被拒绝。
- 关闭只允许 `open` 状态，积分退回出题人。
- 共用账户 `public@catball.local`（PUBLIC）禁止出题、提交和关闭。
- 普通用户看不到未揭晓题目的答案；出题人和站长可以看自己的/管理的题目答案；题目被解答后答案公开。

## 回滚

如果需要彻底移除功能：

```sql
drop function if exists public.catball_problem_create(text, text, text, text, text, bigint, boolean, text);
drop function if exists public.catball_problem_submit(text, uuid, text, text, text);
drop function if exists public.catball_problem_close(text, uuid, boolean);
drop table if exists public.catball_problem_submissions;
drop table if exists public.catball_problems;
```

回滚会丢失所有题目、提交记录和仍在托管的悬赏积分。执行前先导出两张表。
