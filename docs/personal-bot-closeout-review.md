# Personal Bot 参考审计：只做一处收尾

日期：2026-10-20。审计对象是本机 `oss-agents` 目录中的四个源码软链，未拉取远端更新、运行外部项目或复制其代码。以下是**本地固定快照**，不是各项目的最新版本声明。

| 项目 | 固定快照 | 许可证 | 本轮结论 |
| --- | --- | --- | --- |
| [TencentCloud/Octop](https://github.com/TencentCloud/Octop/tree/dd9dce470844c25d59effb50615bb3c667ea25cd) | `dd9dce470844c25d59effb50615bb3c667ea25cd` | MIT | 保留为产品与部署研究，本轮不引入另一套运行时 |
| [nano-muse/nanoMuse](https://github.com/nano-muse/nanoMuse/tree/2ffa1f98224e52e38c9d66b39754cd7b75339fc4) | `2ffa1f98224e52e38c9d66b39754cd7b75339fc4` | GPL-3.0-or-later | 扫码入口只作行为参考；OpenBot已有二维码加独立设备批准，不复制代码 |
| [elie222/rakazo](https://github.com/elie222/rakazo/tree/535de9600bdd90530aa7cd954bf2d29b4a083aaf) | `535de9600bdd90530aa7cd954bf2d29b4a083aaf`，来源清单记录，无本地Git历史 | Apache-2.0 | 采纳“响应内容符合协议才算连接成功”的检查方式 |
| [CopilotKit/OpenBot](https://github.com/CopilotKit/OpenBot/tree/e8bb27368ff436958b614292ae91283e51d5a813) | `e8bb27368ff436958b614292ae91283e51d5a813` | MIT | 初轮仅作行为参考；用户随后指定的接管/授权/取消定向核查见[取舍记录](copilotkit-reference-review.md)，停止等待的副作用按状态区分 |

Rakazo的[手机endpoint检查](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/lib/endpoint.ts#L62)在有限请求后检查健康响应结构。OpenBot的连接向导原来只认`/api/hub/me`的HTTP 200/401；错误服务返回任意JSON也可能被认为可达。现有测试甚至允许`200 + {ok:false}`，因此这是可以复现的误报，并非为了借鉴而增加功能。

适配方式：沿用OpenBot自己的Hub协议、已有请求客户端与错误码。未登录响应必须为`401 + {ok:false,code:"HUB_UNAUTHORIZED"}`；已登录响应需要有效会话元数据及匹配当前地址的issuer；无效JSON、其他结构或错误issuer统一报告`HUB_RESPONSE_UNEXPECTED`。不输出服务响应正文，不读取凭据，不新增端口/健康服务或依赖。修前失败、修后通过与真实Hub兼容性分别留档。

Rakazo的会话代次隔离、有限等待、只读恢复，OpenBot手机页面已有对应机制；nanoMuse的二维码也不需要再做一套。保留已有实现，优先补齐真实手机联动，避免增加另一套账号、前端或后台。

`oss-agents/README.md`与`COMPARISON.md`内的OpenBot版本/比较针对旧`grok-bot-desktop/0.0.13`，只作历史索引。其中旧版审批、幂等和恢复结论不能套用到当前原生主线。源码研究也不能替代[手机联动实测矩阵](phone-link-status.md)。
