# dsh-webhook-trigger

![Sentry 告警进入本地端点后自动开启排查会话](docs/preview.svg)

接收 webhook 消息，并为每条通过过滤的消息**自动开一个新会话**去处理。

默认用 `cloudflared` 把本地端点发布成一个公网地址，接收方（Sentry、GitHub、任意服务）直接往里 POST 即可。

## 它是怎么工作的

1. 收到 `POST`，先校验来源：签名（`sentry-hook-signature`）或 URL 里的 `?token=`，满足其一即可
2. 按 action / 项目过滤，再按 issue 去重、按小时限流
3. 用 `promptTemplate`（留空则默认模板）渲染一段指令，**把 webhook 原始 JSON 附在末尾**，交给新会话
4. 新会话在你指定的工作区里按指定技能处理它

所以它并不区分“Sentry 告警”和“其他 payload”：**任何请求体都会原样交给新会话**，差别只在于模板里用了哪些占位符。Sentry 的两种 payload（内嵌集成的 `data.issue`、旧版 Webhooks 插件的扁平 `id`/`message`/`url`）都能被解析成 `{{issueId}}`、`{{title}}`、`{{url}}` 等字段；解析不到时，`{{title}}` 这类占位符会回落到 payload 里的同名字段。

## 安装

1. 插件页 → **Add plugin** → 填本地绝对路径
2. 或从 GitHub 装：`dsh plugin add github:jiezhiyong/dsh-webhook-trigger`

## 配置

配置分两层：包里只有默认值，你自己的值写在 profile 覆盖层（`~/.dsh/profiles/<profile>/cordis.patch.yml`），或在 **Plugins → dsh-webhook-trigger → 该行 → 配置** 的表单里改。

```yaml
- id: webhook-trigger
  name: dsh-webhook-trigger
  config:
    cwd: /path/to/your/repo                     # 新会话的工作区（目录）
    skills: [troubleshoot, sentry-fix-issues]   # 新会话依次加载的技能
    publicHostname: https://hooks.example.com   # 可选：固定域名
    tunnelName: dsh-webhook                     # 可选：填隧道名，插件自己取 token
    promptTemplate: |
      从消息数据中提取 sentry issue id，使用 {{skill}} 做全链路排查
```

### 配置页

![配置页上半部分：接收地址、工作区、技能、隧道](docs/config-page-1.webp)

![配置页下半部分：prompt 模板、去重窗口、隧道开关](docs/config-page-2.webp)

除 `host` / `port` / `secret` / `tunnelToken` 外，表单里的字段都是 **volatile**：保存后**立即生效**，不会重启插件。隧道相关字段（`tunnel` / `cloudflared` / `tunnelName` / `tunnelTokenFile` / `publicHostname`）改动后会在 5 秒内自动重连 `cloudflared`。

### 模板与占位符

`promptTemplate` 默认就填好了一段，可以直接改，但**不能留空**。

| 占位符 | 含义 |
|---|---|
| `{{skills}}` / `{{skill}}` | 全部技能（顿号分隔）/ 第一个技能 |
| `{{now}}` | 当前北京时间 |
| `{{body}}` | webhook 原始 JSON；写了它就**不会**再自动附加 |
| `{{title}}` `{{url}}` `{{issueId}}` `{{shortId}}` `{{culprit}}` `{{project}}` `{{environment}}` `{{level}}` `{{action}}` | 从 payload 里取字段，取不到为空 |
| `{{data.issue.title}}` `{{data.events[0].message}}` | 任意字段路径（支持数组下标） |

**无论模板是否引用占位符，原始 JSON 都会附在末尾**（除非模板自带 `{{body}}`），所以只写一句自然语言也能用。

## 拿到地址和密钥

```bash
curl -s http://localhost:45871/webhook | python3 -m json.tool
```

| 字段 | 用途 |
|---|---|
| `webhookUrl` | **完整地址，已带 `?token=<密钥>`**，直接粘给发送方 |
| `publicUrl` + `secret` | 分开填「Webhook URL + Secret」，走签名校验 |

两者都**只返回给本机请求**（直接 curl 或本机页面）；经 Cloudflare 隧道的请求拿不到密钥。

轮换密钥（只允许本机 + 当前密钥）：

```bash
curl -s -X POST "http://localhost:45871/webhook?rotate=1&token=<当前secret>" | python3 -m json.tool
```

**密钥不进配置文件**：首次运行自动生成，存在 DSH 凭据存储里，重启不变。

## 固定域名（可选）

```bash
cloudflared tunnel login
cloudflared tunnel create dsh-webhook
cloudflared tunnel route dns dsh-webhook hooks.example.com
```

在 Cloudflare 后台把该隧道的 Public Hostname 指到 `http://127.0.0.1:45871`，然后配置里只填两项：

```yaml
tunnelName: dsh-webhook                  # 隧道名，不是域名
publicHostname: https://hooks.example.com
```

启动时插件会自己执行 `cloudflared tunnel token dsh-webhook`，把结果写到 `~/.cloudflared/dsh-webhook.token`（权限 600），**不需要手动重定向**。想换存放位置再填 `tunnelTokenFile`。

不填 `tunnelName` 时用匿名 quick tunnel：地址每次启动都变（形如 `https://xxx.trycloudflare.com`）。

## 限流与去重

- `cooldownMinutes`（默认 30）：同一个 issue 在窗口内重复告警只处理一次，避免一次故障刷出几十个会话；`0` 表示不去重
- `maxPerHour`（默认 10）：一小时内最多开这么多个会话，超出的请求直接返回 `429`；`0` 表示不限

## 网络与进程行为

- 监听 `127.0.0.1:45871`（可配），只接受 `GET`（状态）与 `POST`（webhook）；安全边界见 [SECURITY.md](SECURITY.md)
- 启动一个 `cloudflared` 子进程做隧道，插件停用时一并结束
- 每条被接受的消息消耗一次模型会话；`GET` 只对**本机 curl、桌面版页面（`dsh-app://`）、本机 http 页面**返回密钥，纯 `file://` 页面与外部来源读不到
- Host 未运行时到达的消息不会被接收

## 开发与测试

```bash
pnpm install
pnpm test        # node --test
```

- `test/plugin.test.js`：payload 解析（含真实 Sentry 旧版扁平样本）、模板渲染、去重键、配置归一化
- `test/render.test.js`：用 React 桩真渲染配置页，字段缺失或变量未定义会直接失败

## 许可

MIT
