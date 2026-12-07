# 安全性说明

面向静态扫描复核（例如 dsh.so 的 `vet`）和代码审阅者。下面逐条说明这个插件做什么、不做什么，以及扫描命中项为什么是设计使然。

## 它监听什么

- 默认只绑 `127.0.0.1:45871`（loopback），不对外网监听
- 只接受 `GET`（状态）与 `POST`（webhook），其他方法返回 405
- 请求体上限 1 MiB

`host` 可以改，但必须显式配置；默认值和对 `localhost` 的使用都指向本机。

## 它向外发请求吗

**不发。** 插件不向任何外部地址上报或转发数据。

隧道方向是「外部 → 本机」：`cloudflared` 建立的是入站通道，webhook 由发送方发起。

唯一的 HTTP 请求发生在桌面/网页界面里：配置页读取**自己机器上**的健康端点（`http://localhost:<port><path>`），用来显示实时地址、隧道状态和每小时用量。

## 子进程

只执行本机已安装的 `cloudflared`，两个固定调用：

```
cloudflared tunnel token <隧道名>                     # 取凭据，结果写入 ~/.cloudflared/<名字>.token (0600)
cloudflared tunnel --no-autoupdate run --token <token>  # 命名隧道
cloudflared tunnel --no-autoupdate --url http://<host>:<port>  # 匿名 quick tunnel
```

- 参数是**固定数组**，不经过 shell，不拼接任何 webhook 内容
- 不下载、不执行远程代码
- 插件停用时子进程一并结束（`SIGTERM`，5 秒后 `SIGKILL`）

## 密钥怎么存

| 凭据 | 存放 | 说明 |
|---|---|---|
| webhook 签名密钥 | DSH 凭据存储（`kind: 'api-key'`） | 首次运行自动生成，不进配置文件；重启不变 |
| 隧道 token | `~/.cloudflared/<隧道名>.token`（0600） | 由插件调用 `cloudflared tunnel token` 取回后写入 |

健康端点的暴露面：

| 请求来源 | 能读到密钥 |
|---|---|
| 本机 curl / 本机 http 页面 | 是 |
| 桌面版页面（`dsh-app://`） | 是（Origin 由浏览器填写，页面无法伪造） |
| 纯 `file://` / `Origin: null` | 否（只能读到状态） |
| 任意外部来源 | 否，且不返回 CORS 头 |

## 鉴权与限流

- 每个入站请求必须通过 `sentry-hook-signature`（HMAC-SHA256，常量时间比较）或 `?token=<密钥>`
- `?rotate=1` 轮换密钥，只接受本机请求且必须携带当前密钥
- 同一 issue 在 `cooldownMinutes`（默认 30）内只处理一次
- `maxPerHour`（默认 10）限制每小时新建会话数，超过直接 `429`

## 静态扫描命中说明

| 命中 | 类型 | 为什么是预期行为 |
|---|---|---|
| `child_process`（`spawn` cloudflared） | Warning | 隧道功能必需；固定参数、无 shell、本地二进制 |
| 向裸 IP / `localhost` 发起 HTTP | Warning | 只访问本机健康端点，用于显示运行状态 |
| `fetch` | Info | 同上 |
| 硬编码 `127.0.0.1` | Info | 默认监听地址（loopback） |

## 依赖

运行时只依赖 `@deepseek-ai/schemastery`（DSH 自带的配置校验库），没有第三方网络库或遥测 SDK。
