# 运行版本、构建记录与主 Bot

节点连接页现在简要显示本机与节点的软件版本。默认折叠的“运行信息”包含
两侧各自主 Bot、运行实例和有范围标记的构建摘要，方便确认正在连接哪份程序。
这些信息不改变 Bot 角色、账号、模型、权限或任务执行位置。

## 三种版本分别表示什么

| 字段 | 含义 |
| --- | --- |
| `appVersion` | 实际运行包的软件版本，例如 `0.9.2` |
| `protocol` | 执行接口协议，当前为 `1` |
| `identitySchemaVersion` | Node 身份文件的数据格式版本，当前为 `1` |

Node 的旧 `version: 1` 保留兼容，不能当成软件 `v1`。健康接口、执行描述、
会话建立和心跳现在提供明确的 `appVersion`；匿名 ping 只新增软件版本，
不会公开运行实例、构建摘要或主 Bot 信息。原有主令牌访问边界保持。

Mac 的 `app:info` 和 Node 返回同一结构的有限 `runtime` 描述：

```json
{
  "schema": 1,
  "product": "OpenBot",
  "kind": "node",
  "appVersion": "0.9.2",
  "runtimeId": "runtime_<当前启动生成的UUID>",
  "build": {
    "status": "source-snapshot",
    "scope": "node-source-v1",
    "sourceSha256": "<64位内容摘要>",
    "builtAt": null
  }
}
```

示例省略平台、架构、Node/Electron 版本与启动时间，UUID和摘要是占位说明。
不返回整个构建清单、源码路径、凭据或用户目录。身份和元数据字段只作
显示证据，执行授权仍由原宿主、Bot 绑定、租约、审批和输入版本检查决定。

## 构建摘要的范围

- `desktop-source-v1` 沿用既有桌面构建清单的文件顺序及摘要算法。
  `node-source-v1` 只覆盖节点包中的 package/lock、src、node。两者范围
  不同，不能拿 SHA 是否相等判断是否为“同一版本”。
- `source-snapshot` 是本次启动读取到的源码内容标识，源码运行忽略工作区
  可能残留的旧 build-info。它不证明所有文件均已加载、不监控后续磁盘编辑，
  也不等于已验证生产依赖或发布签名。
- 打包桌面只读内嵌 build-info 的有限声明，检查格式、产品、版本及声明
  摘要，标记 `manifest-recorded`。记录缺失或非法会明确显示；存在记录不等于
  产物、依赖或签名已通过校验。完整验收仍由既有 release-check 负责。
- Node 部署包不复制桌面 build-info。源摘要读取失败标记 unavailable，
  不套用另一台机器的构建信息。运行快照在启动时固定，返回给调用者的是副本。

## 主 Bot 和连接持续性

主角色复用 `primaryIdentity`，不按当前选中 Bot、名字、列表顺序或客户端
猜测。未配置、缺失、非法或重复身份都明确报告。Mac 与节点可能有不同
主 Bot，本轮只让差异可见，不自动切换角色或宣称已共享一个实例。

已有心跳在认证后附带当前主角色。正常角色变化只刷新显示，不清有效审批
或任务投影；Node 的原执行 guard 继续核对实际授权。显示更新有连接代次
与信息修订号，旧响应不能覆盖新身份。

已知 host 或 runtimeId 在原连接中变化时，客户端停止旧控制通道并清理旧
审批/远程视图，要求显式重新连接，不自动重开会话或重放任务。不同软件
版本可以在支持的协议上连接；显式不支持的协议在开控制会话前拒绝。旧节点
缺少新元数据时显示“未报告”，不把旧 version 数字填成软件版本。

## 验证和交接

```sh
npm run test:runtime-identity
npm run test:runtime-identity-renderer
npm run test:execution-recovery
npm test
```

纯模块、实际 Node HTTP、客户端边界和隔离源码 Electron 分开验收。测试不
调用付费模型或启动浏览器任务，不能代替安装包、云端、手机或长期运行实测。
源码升级不会自动替换已安装 App 或生产 Node。

准确命令与结果见 [验收回执](runtime-identity-verification.json)；
后续 Agent 从 [开发日志](WORKLOG.md) 的 RUNTIME-IDENTITY-20261019 继续。
