# 1.0.13 本机交付记录

2026-10-31：正式 `/Users/mac/Applications/OpenBot.app` 已由1.0.12升级为1.0.13，PID55221重开验收。产品冻结 `fec74a00cfedacf175c1591533ffe38badddef5f`，source `43a87089ce07b6061c11f791d0c196e6fea296de43f43a5343e82fd29afa0832`，ASAR `4b406f69de0fe0c07b8769787fabb131ab9de1118def6b13c08030fb40e751e2`，受管build.rez1de0n。

会话单行/详情、Bot统计、恢复、logo兜底与窄顶栏已合并。最终包检查：singleline28、history13、analytics5组+3次完整归档、partial breadth116截图+7logo故障检查，各自报告，不相加为全App覆盖。真实19 Bot/41消息与7表766行保持；schema1→2已知索引迁移。5处配置URL变化只为两条本机SSH隧道端口，原严格比较exit2保留并逐项调和。首次启动约163秒才观测到renderer，根因未知，性能待后续调查。

跨卷配对备份保留在 `/Volumes/T7/OpenBot/backups/app-installs/session-release-1.0.13-20261031-3rq68gj8/`。自有held旧App经80,553项完整验证后释放，正式App保持运行。本次仅ad-hoc app-only本机升级，无DMG/公证/公开发布。

Kimi实际编写并运行归档等待测试，600秒到界留下partial；root复核修正后13项提取实际close函数的fixture通过。测试新增只影响test目录，未改变已验产品指纹或ASAR；最终可移植测试未重跑原生GUI，先前最终包r2已实测相同生命周期门槛。

完整报告：[RELEASE-VERIFY.md](/Users/mac/WorkBuddy/2026-10-18-01-38-45/research/acceptance-m1-m14-20261031/RELEASE-VERIFY.md)。证据根 `/Volumes/T7/Builds/openbot-release-session/release-20261031-3rq68gj8/`。自动Harness/模型Router、通用账号registry、OpenBot Connector provider和新的状态/额度控制台仍未实现。
