# Ask Me 本机登录

| 本机登录资料 | 值 |
|---|---|
| PolyU 邮箱 | `{{ownerEmail}}` |
| 本机初始密码（改密后请使用新密码） | `{{ownerPassword}}` |

1. [普通聊天登录]({{origin}}/?view=signin) 使用上方邮箱和本机试用密码。登录后可以按合作者权限提问、看自己的历史。
2. [管理员登录]({{origin}}/admin?view=signin) 使用同一组邮箱和密码，登录后进入 Users，可以修改账户类别、模型和每日上限。

忘记密码时，在管理员登录页点 **Forgot password?** 并填入上方的邮箱。然后打开本机 [.local/owner-password-reset.md](owner-password-reset.md) 中的链接设置新密码。链接有效期为 30 分钟。

这两个入口可以在同一浏览器中同时打开。本机试用使用模拟回复和邮件。

## 访客会看到什么

| 页面 | 可试用的内容 |
|---|---|
| [公众登录]({{origin}}/?view=signin) · [申请账号]({{origin}}/?view=request) | 访客可以登录、申请或重置密码。点击登录链接即可查看邮箱和密码表单。 |
| [你的新对话]({{origin}}/?view=chat) | 选择 Quick、Standard、Research 或 Deep Research，写下感兴趣的问题。 |

## 管理员会看到什么

| 页面 | 可试用的内容 |
|---|---|
| [概况]({{origin}}/admin?view=overview) | 查看赠额、使用情况和待审批数。 |
| [申请审批]({{origin}}/admin?view=requests) | 审核通过邮箱验证的申请，分配类别和权限。 |
| [用户]({{origin}}/admin?view=users) | 点 Edit limits 调整个人模型、提问次数、token 和费用上限。 |
| [全部对话]({{origin}}/admin?view=records) | 按类别和人展开文件夹，点击标题查看原文。 |
| [日报]({{origin}}/admin?view=reports) | 查看昨天谁聊了什么，点击 Open conversation 回到原文。 |
| [用量与预算]({{origin}}/admin?view=budget) | 查看本机模拟的额度和 token 用量。真实到账金额可在页面上的 OpenAI Credit Grants 链接核对。 |
| [模型设置]({{origin}}/admin?view=models) | 查看和更换各档位的模型。 |
| [资料库]({{origin}}/admin?view=library) | 管理可引用的公开资料。 |
| [学校域名]({{origin}}/admin?view=domains) | 管理受理申请的学校邮箱域名。 |
| [模拟邮箱]({{origin}}/admin?view=inbox) | 查看本机模拟的申请验证码、开通链接和通知。 |

应用和试用资料位于网站的 `assistant-app/` 子目录。本页保存在本机的 `.local/` 下。你在本机试聊的内容存入 `.local/postgres/`，下次启动还能续聊。浏览器验收使用独立的临时数据库。正式服务将真实对话存入独立的 PostgreSQL 数据库。
