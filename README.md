# dsh-webhook-trigger

![Sentry 告警进入本地端点后自动开启排查会话](docs/preview.svg)

接收 webhook 消息，并为每条通过过滤的消息**自动开一个新会话**去处理。

- Sentry 告警 → 按 `troubleshoot` 技能做全链路排查
- 其他 payload → 把原始 JSON 交给新会话自行判断

默认用 `cloudflared` 把本地端点发布成一个公网地址，接收方（Sentry、GitHub、任意服务）直接往里 POST 即可。

## 安装

通过插件市场和 Plugins 页安装：

1. 在 **发现** 里找到 `dsh-webhook-trigger`，安装
2. 或本地目录安装：Plugins → Add plugin → 填绝对路径
3. 或从 GitHub 装：`dsh plugin add github:jiezhiyong/dsh-webhook-trigger`

CLI 等价写法：`dsh plugin add <spec>`。

## 配置

配置分两层：包里只有默认值，你自己的值写在 profile 覆盖层（`~/.dsh/profiles/<profile>/cordis.patch.yml`），或在 **Plugins → dsh-webhook-trigger → 该行 → 配置** 的表单里改。

```yaml
- id: webhook-trigger
  name: dsh-webhook-trigger
  config:
    cwd: /path/to/your/repo          # 新会话的工作区（目录）
    skills: [troubleshoot, sentry-fix-issues]   # 新会话依次加载的技能，可多个
    publicHostname: https://hooks.example.com   # 可选：固定域名
    tunnelName: dsh-webhook                     # 可选：填隧道名，插件自己取 token
    promptTemplate: |
      从 webhook 里取出 sentry issue id，使用 {{skills}} 技能排查问题
```

`promptTemplate` 占位符：`{{title}} {{url}} {{issueId}} {{shortId}} {{culprit}} {{project}} {{environment}} {{level}} {{action}} {{skills}} {{skill}} {{now}} {{body}}`，也支持任意字段路径 `{{data.issue.title}}`、`{{data.events[0].message}}`。`{{skills}}` 是逗号列表渲染出的全部技能，`{{skill}}` 是其中第一个。

模板默认就填好了（可在配置页直接改，不能留空）。**无论模板是否引用占位符，webhook 原始 JSON 都会附在末尾**，除非模板里写了 `{{body}}`（那样只附加一次）。`{{skills}}`/`{{skill}}`/`{{now}}` 是运行信息，不算数据占位符；`{{title}}` 这类取不到 Sentry 字段时会回落到 payload 里的同名字段。

配置页里的技能字段是一行输入，**用逗号分隔可以填多个**（如 `troubleshoot, sentry-fix-issues`），保存后会存成数组。

「新会话工作区」是下拉框：列出当前 DSH 已注册的工作区（标题 + 目录），选中即把 `cwd` 指向那个目录；也可以选「手动输入路径」填一个不在列表里的目录。

## 拿到地址和密钥

插件启动后会起隧道并把地址写进日志，也可以直接查询本机端点：

```bash
curl -s http://127.0.0.1:45871/webhook | python3 -m json.tool
```

返回里有两个可直接用的字段：

- `webhookUrl` —— **完整地址，已带 `?token=<密钥>`**，直接粘到发送方即可
- `publicUrl` / `secret` —— 分开的值，适合在发送方集成里填「Webhook URL + Secret」走签名校验

两者只在**本机**访问时返回（经 Cloudflare 隧道的请求拿不到密钥）。签名校验和 token 校验满足其一即可。**`secret` 只在本机直接访问时返回**——经 Cloudflare 隧道（带 `cf-*` 头）的请求拿不到它；它也会在启动日志里打一行。

轮换密钥（只允许本机 + 当前密钥）：

```bash
curl -s -X POST "http://127.0.0.1:45871/webhook?rotate=1&token=<当前secret>" | python3 -m json.tool
```

**签名密钥不进配置文件**：首次运行自动生成，保存在 DSH 凭据存储里，重启后不变。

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

插件启动时会自己执行 `cloudflared tunnel token dsh-webhook`，把结果写到 `~/.cloudflared/dsh-webhook.token`（权限 600），**不需要你手动重定向**。想换存放位置再填 `tunnelTokenFile`。

不配置隧道 token 时用匿名 quick tunnel：地址每次启动都会变（形如 `https://xxx.trycloudflare.com`）。

## 网络与进程行为

- 监听 `127.0.0.1:45871`（可配），只接受 `GET`（健康信息）与 `POST`（webhook）
- 启动一个 `cloudflared` 子进程做隧道，插件停用时一并结束
- 每条被接受的消息会创建一次模型会话，消耗 token；重复的 issue 在 `cooldownMinutes`（默认 30 分钟）内只处理一次
- Host 未运行时到达的消息不会被接收

## 许可

MIT

## 发布到 dsh.so（提交清单）

提交入口 <https://www.dsh.so/zh/submit/> 的接受标准，本仓库已对齐：

- [x] DSH 兼容信号：`package.json` 的 `dsh.bundle.patch` 字段
- [x] README 带安装说明（本节上方）
- [x] 开源许可证：MIT（`LICENSE`）
- [x] 插件 id 规范：仓库名 `dsh-webhook-trigger` 匹配 `^[a-z0-9]+(-[a-z0-9]+)*$`
- [x] 可扫描源码：`index.js` / `client.js`
- [ ] 安全扫描：无硬编码密钥（密钥运行时生成、存凭据存储）；唯一子进程是本地 `cloudflared`，固定参数、无 shell、不下载执行代码

给仓库加 `dsh-plugin` topic 会被自动索引；声明了仓库后，星标 / fork / 许可证会从 GitHub 自动同步。

## 开发与测试

```bash
pnpm install
pnpm test        # node --test，覆盖 payload 解析、模板渲染、去重键、配置归一化
```

`test/plugin.test.js` 里保留了真实 Sentry 旧版 Webhooks 插件（扁平 `id`/`message`/`url`）和内嵌
集成（`data.issue`）两种 payload 的样本，改动解析逻辑时先跑它。
