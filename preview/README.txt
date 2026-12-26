这是 Insider 预览空间的静态副本，由 tools/build_preview.py 生成。
所有 HTML 页面都注入了 js/preview-guard.js：未登录、非 Insider 或开关关闭时会显示门禁。
预览空间的积分、猫粮和库存与主站隔离，并由服务端经济操作记账；客户端不能直接同步余额。
无法由服务端验证结果的本地游戏奖励、积分红包、礼品码兑换和跨账户转移在预览空间不可用。
admin.html、supabase 与备份文件不会复制到这里。
