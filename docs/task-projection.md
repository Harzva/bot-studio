# 重连后的远程任务视图

桌面现在消费 Node 的当前任务快照。它是连接级、只读的显示数据；执行与
结果仍由现有 TaskBoard、Node 和原任务轮询负责。打开桌面或恢复连接不会
因为读取快照而提交、恢复、完成或再次交付任务。

## 数据路径

1. RemoteExecution 首次连接读取当前任务；事件历史重置时直接使用完整
   快照，旧节点缺少快照则回查现有任务与屏幕接口。
2. 一批 `task:update` 只触发一次完整任务列表读取。持久通知只有元数据，
   不能当作完整结果。没有任务事件的旧节点约每十五秒读取一次。
3. 普通任务刷新发出 `execution:tasks`，不会清除当前有效审批。历史重置
   继续清理旧审批，并单独按当前授权列表恢复可处理的请求。
4. 主进程将 `execution:reset / execution:tasks` 更新到只读投影，发出
   `task:snapshot` 失效通知。preload 只提供订阅，桌面沿原 `task:list`
   重新读取并更新任务卡片；不伪造包含消息、文件或记忆的 `task:update`。

## 身份与边界

- 快照核对当前 host、连接 epoch、安全游标和 Bot 身份。只有本机明确配置
  `executionLocation=node` 且 `nodeHostId` 与当前 Node 相同的 Bot 才进入
  远程视图。异步读取后复核连接、凭据和当时的 Bot 绑定。
- 节点任务使用 host、Bot、节点任务 ID 派生的显示 ID，避免与本机任务碰撞。
  已有本机代理按同 host/Bot 的 `remoteTaskId` 或原 `requestId` 去重，保留
  本机代理原有状态、ID、取消路径与结果轮询；投影不改写其持久记录。
- 从其他入口发起、没有本机代理的节点任务显示为只读。停止按钮不提供
  操作，主进程也拒绝其 cancel/reveal；在原任务入口管理这些任务。
- 只保留有限显示字段与最多400字符的预览；不向视图复制完整 output、
  prompt、节点路径、附件、审批参数、控制会话或凭据。
- 断开时立即移除远程卡片。本机卡片保留；切换连接和重新绑定后不复用
  原远程视图。桌面共享请求代次使旧 Bot/全局查询晚到也不能覆盖新快照，
  现有实时更新序号继续防止快照覆盖新交付结果。
- 每次最多显示最新500条唯一远程记录；`task:list.remoteTruncated` 表示
  当前远程投影已截断。这是显示上限，不是 Node 权威任务列表的删除限制。

## 验证与后续

```sh
npm run test:task-projection
node test/remote-execution.test.js
npm run test:task-projection-renderer
npm run test:execution-recovery
npm test
```

Electron 验收使用临时资料和回环受控 Node API，检查实际 main/preload/
renderer 接线、只读卡片、状态替换、清除和旧请求拦截；它不代表真正的
云端任务执行、手机联调或长时间运行。源码验收不替换已安装 App/生产
节点，也未把独立实例身份、账号或运行版本合并。

Hub/手机的外部任务网关继续使用其已有任务契约。本轮没有将 Node 的
主令牌执行接口直接暴露给普通 Hub 设备；多端运行版本归属和跨主机权限
仍需后续单独整合。

结果与限制见 [验收回执](task-projection-verification.json) 和
[开发日志](WORKLOG.md)。
