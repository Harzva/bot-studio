# 配置参考

配置保存在各自运行环境的数据目录。桌面与 Node 独立保存配置；Fleet 包不携带模型凭据或活动浏览器会话，但可以包含记忆与摘要等资料。显式导入配置包与持续的多端同步是不同流程。

## 数据目录

| 环境 | 配置方式 |
| --- | --- |
| Mac App | 默认使用应用支持目录中的 `openbot` 数据目录 |
| 源码开发 | 使用 `OPENBOT_USERDATA` 指定独立目录 |
| Node CLI | 使用 `OPENBOT_HOME` 或 `--home` |
| Docker Node | 默认挂载 `/var/lib/openbot` |

升级前备份整个数据目录。回退旧版本时恢复与该版本配套的整套状态，避免混用不同代的任务与动作账本。

## 模型连接

`config.json` 中的命名 API 连接使用以下主要字段：

| 字段 | 含义 |
| --- | --- |
| `id` | 连接的稳定标识，供 Bot 引用 |
| `name` | 用户可读名称 |
| `baseUrl` | 模型服务的兼容接口地址 |
| `apiKey` | 该连接的私有模型凭据 |
| `model` | 连接默认模型 |

```json
{
  "profiles": [
    {
      "id": "my-provider",
      "name": "我的模型服务",
      "baseUrl": "https://api.example.com/v1",
      "apiKey": "YOUR_PROVIDER_KEY",
      "model": "YOUR_MODEL_NAME"
    }
  ],
  "activeProfileId": "my-provider"
}
```

这是字段示例，`example.com` 不提供模型服务。请在应用中配置真实服务商信息；不要把真实 Key 放进源码或公开文档。

## 每个 Bot 的执行选择

| 字段 | 可用值与作用 |
| --- | --- |
| `id` | Bot 的稳定 ID，节点与桌面配置需明确对应 |
| `providerId` | 引用命名 API 连接 |
| `model` | 显式模型；留空继承所选连接默认模型 |
| `harness` | `pi`、`legacy`；留空跟随应用默认 |
| `executionLocation` | `local` 或 `node`，用于任务与屏幕 |
| `toolsEnabled` | 是否明确启用现有工具，不由模型或文档自动开启 |
| `agent` | 已绑定的 CLI/ACP 执行器配置，沿用独立路径 |

工具轮次开始时固定模型、温度、地址与凭据，中途修改只影响后续轮次。缺少有效模型时明确失败，不临时换成别的模型。

## Node 连接

桌面保存 Node 地址与私有令牌。当前推荐地址为通过 SSH 转发后的 `http://127.0.0.1:14718`。

Node 主令牌保存在节点数据目录的 `node.json`，不是模型 API Key，也不是用户账号会话。默认启动日志不打印令牌，需要时在自己的节点终端显式执行 `token` 命令。

凭据目前保存在受权限保护的本地配置文件，而非系统钥匙串。私有目录使用0700，凭据文件使用0600；备份也需要保留对应保护。

## Docker 运行配置

`/etc/openbot/node.env` 指定已经校验的镜像 ID、数据目录和 Chromium 可执行文件。它不应携带模型 Key。

```ini
OPENBOT_IMAGE=sha256:<VERIFIED_IMAGE_ID>
OPENBOT_DATA_DIR=/var/lib/openbot
OPENBOT_BROWSER_EXECUTABLE=/ms-playwright/chromium-1234/chrome-linux64/chrome
```

完整安装、版本切换与回滚见[部署 Linux Node](/deployment/self-host)。


## Node 浏览器资源策略（高级）

云节点开发分支支持以下环境变量，由部署脚本传入容器。它们是静态上限，不是自动内存压力调度。

| 变量 | 默认值 | 范围 |
| --- | --- | --- |
| `OPENBOT_MAX_ACTIVE_BROWSERS` | `2` | 整数 1–32 |
| `OPENBOT_BROWSER_IDLE_MS` | `300000` | 整数 100–86400000，单位毫秒 |

修改前结合模型任务与真实网站压测。浏览器名额与任务并发分别约束；已有人工接管与未完成输入继续受保护。节点描述中的 `resources` 只读返回活跃、关闭中、预留名额和空闲时间等汇总。
