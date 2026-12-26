# 题目悬赏部署说明

2026-12-26 新增「提问讨论」模式：任何登录用户都能发问并托管积分，回答与讨论公开，提问者采纳一个回答后把奖励积分转给该回答者。对应迁移为 `supabase/migrations/20261226_problems_questions.sql`，接口仍走同一个 `problems` Edge Function。

本功能包含四部分：

1. `supabase/migrations/20261221_problems.sql`
   - 创建 `catball_problems`（题目）与 `catball_problem_submissions`（提交记录）。
   - 开启 RLS，只允许 `service_role` 访问；浏览器拿不到数据库密钥，所有读写走 Edge Function。
   - 创建三个原子 RPC：出题扣分、提交判题、关闭退款。
2. `supabase/migrations/20261226_problems_questions.sql`
   - 新增 `catball_questions`、`catball_question_answers`、`catball_question_comments`。
   - 新增提问、回答、讨论、采纳和关闭退款五个 RPC。
3. `supabase/functions/problems/index.ts`
   - 题目悬赏与提问讨论 API。
4. `problems.html` / `preview/problems.html`
   - 双模式前端页面，已加入首页导航「题目悬赏」。

## 当前部署状态

截至 2026-12-26：

- `20261221_problems.sql` 已在 Supabase 执行，原有题目悬赏的 `list` / `me` 正常。
- `20261226_problems_questions.sql` 已执行，三张提问表和五个 RPC 均已创建。
- `problems` Edge Function 已重新部署，项目 `sshcmvydvckqkbmvdjvj`，`verify_jwt = false`。
- 线上 `questions` 返回 200；`questionDetail` 对不存在的问题返回 `NOT_FOUND`，新 action 已生效。
- 真实账号端到端已验证：提问扣托管积分 → 回答 → 回答下讨论 → 采纳加分 → 关闭退款；测试数据已清理。
- `problems.html` 与 `preview/problems.html` 已推送并生效。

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

1. 打开 SQL Editor，依次完整执行 `supabase/migrations/20261221_problems.sql` 和 `supabase/migrations/20261226_problems_questions.sql`。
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

## 提问讨论（2026-12-26）

### 规则

- 任何有云端存档的登录用户都可以提问，不再限制 Pro / Ultimate / 站长。
- 提问时立即从提问者积分中扣除 `bounty` 并托管。
- 提问者不能回答自己的问题；每位用户对同一问题只能发布一条回答。
- 所有人可以查看回答；登录用户可以围绕问题或某条回答继续讨论。
- 只有提问者可以采纳回答；采纳后托管积分立即转给回答者，问题状态变为 `accepted`。
- 未采纳就关闭时，提问者或站长可以关闭问题，托管积分全额退回提问者。
- PUBLIC 共用账户可以浏览，但不能提问、回答、讨论、采纳或关闭。

### 新增数据表

`catball_questions`：提问主表，包含 `title`、`description`、`bounty`、`asker_email`、`status`（`open` / `accepted` / `closed`）、`accepted_answer_id`、`accepted_name` 和时间戳。

`catball_question_answers`：回答表，`(question_id, author_email)` 唯一，保证每人每题一条回答；`is_accepted` 标记最终被采纳的回答。

`catball_question_comments`：讨论表，`answer_id` 可为空；为空时评论问题本身，否则评论指定回答。

### 新增 RPC

| RPC | 作用 |
| --- | --- |
| `catball_question_create` | 校验云端存档与积分，扣托管积分并创建问题 |
| `catball_question_answer` | 校验提问者不能自答、每人一条，写入回答 |
| `catball_question_comment` | 写入问题讨论或回答评论 |
| `catball_question_accept` | 仅提问者采纳，原子地把积分转给回答者 |
| `catball_question_close` | 未采纳时关闭并退款 |

### 新增接口 action

同一个 `POST /functions/v1/problems`：

- `questions`：读取提问列表（可匿名）。
- `questionDetail`：读取问题、回答和讨论（可匿名）。
- `ask`：发布提问。
- `answer`：发布回答。
- `comment`：发布讨论。
- `acceptAnswer`：采纳回答。
- `closeQuestion`：关闭问题并退款。

### 部署

```bash
supabase db push
supabase functions deploy problems \
  --project-ref sshcmvydvckqkbmvdjvj \
  --no-verify-jwt
```

部署后先执行一次 `questions` 和 `questionDetail` 冒烟测试；如果返回 `SETUP_REQUIRED`，说明新迁移没有执行成功。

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

-- 提问讨论
drop function if exists public.catball_question_close(text, uuid, boolean);
drop function if exists public.catball_question_accept(text, uuid, uuid);
drop function if exists public.catball_question_comment(text, uuid, uuid, text, text);
drop function if exists public.catball_question_answer(text, uuid, text, text);
drop function if exists public.catball_question_create(text, text, text, bigint, text);
drop table if exists public.catball_question_comments;
drop table if exists public.catball_question_answers;
drop table if exists public.catball_questions;
```

回滚会丢失所有题目、提交记录和仍在托管的悬赏积分。执行前先导出两张表。
