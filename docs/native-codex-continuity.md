# Codex 原生会话接续与 Meta Profile 效果验收

本轮以正式0.12.5/ee80c1b为基线，独立native-meta-profile-continuity完成后按提交快进至原生主线openbot-consolidated。新版已安装至`/Users/mac/Applications/OpenBot.app`，普通重启与原资料核验完成；版本号仍为0.12.5，必须按下列source/ASAR摘要区分。正式安装状态同时记录在OPENBOT-CURRENT。

## 用户流程

工程视角先在个人空间接入智能体历史，选择Codex来源会话和绑定原工作目录的个人项目，再选择：

- 摘录接续：把明确选择的可见历史作为引用，使用DSH/deepseek-flash讨论。
- 创建原生分支：由Codex thread/fork继承旧上下文，原会话保持独立。
- 继续原生会话：由thread/resume继续同一个原生ID；若其他客户端占用，明确报忙，不偷偷新建。

选择仅建立待发送绑定；用户发送新消息时才启动原生执行。普通重启不自动重发任务。新建工程任务也可直接选择“Codex · 持续会话”。Bot原有CLI调用保持；本轮新增原生协议只进入项目任务通道，不默认为所有Bot替换执行器。

Meta Profile仍由DSH和deepseek-flash生成。Codex执行使用本机Codex登录、模型和原上下文；它是原生执行通道，不是把Codex历史全部复制给Flash。配置模型与协议实际报告模型分开，无法观测实际模型时保持未知。

## 实现边界

OpenBot Thread、NativeSessionLink、Codex thread ID和每次turn ID分别持久化。原生绑定在turn/start前保存；每轮只提交新的用户输入及本轮明确选择的宿主资料，不重复灌入整个OpenBot聊天。根目录、来源home及可执行文件身份在派发前复核，发生变化时拒绝自动恢复。审批使用现有宿主单次确认，取消、中断、超时和未知结果分开记录，不自动重放。

App Server在macOS优先使用已安装Codex/ChatGPT桌面端的二进制，未找到时使用PATH CLI；宿主可通过OPENBOT_CODEX_APP_SERVER_BIN明确指定。原普通CLI探测不受影响。此选择发生在执行前，原生恢复失败不会自动切换二进制或会话。每次NativeSessionLink保存真实程序和home身份，升级后需要明确重新建立接续。

只读历史范围仍限定个人空间。业务空间可以新建原生持续任务，但不会自动把个人历史和记忆分享给它；跨空间接管、工厂调度、自动skills安装及Kimi/WorkBuddy原生恢复不在本轮完成范围。WorkBuddy/Kimi等已有只读历史与DSH摘录接续继续保留。

## 真实效果证据

证据根：`/Volumes/酷狼/Benchmark/OpenBot/runs/20261022-meta-effectiveness`。

- discovery-live：本机ISSHF、DSH、OpenBot三真实目录，初次发现5个候选，其中2个为历史pytest夹具。真实DSH/Flash生成方案1次；用户选择路径排除夹具后，3项目/3空间/3新Bot成功初始化、重启与重复导入保持稳定。两个真实生成Bot分别准确回答OpenBot脚本和ISSHF导航资料问题（3/3、4/4），总共3次Flash调用。
- 本轮修复扫描排除.run/.pytest_cache/pytest-of-*。同样三根目录真实重扫得到3个候选，原项目ID保持，两个误识别目录消失；760目录/9517项/35文件，仍为maxDepth导致partial。该重扫0模型调用，不把旧的误荐记录改为通过。
- native-live：真实旧Codex审查会话分支，首次180秒超时保留。缩小任务并设置low后，38.1秒生成实际报告；关闭再恢复同一native ID，29.6秒修改同一报告。第二次新提示未给出目录/答案，模型正确回忆402/402、29/29和两项验收边界。独立评分13项通过，原会话与三个项目文件摘要保持。总3次真实Codex turn，后二次成功；配置gpt-6.1-sol，实际模型身份不可观测。

这些结果证明两个资料问答样本和一个原生工程接续样本通过，不能外推所有初始化Bot已经胜任全部旧工作。新建DSH角色默认关闭工具，没有自动获得工厂发布或其他Bot管理权限。

协议夹具、实际安装二进制探测、源码Electron、实际包、正常退出和视觉结果在最终机器回执分别列出，失败原始记录保留。上游AionUi代码研究见aionui-session-integration-review.md；上游能力不当作本产品已交付证据。

## 退出与版本验证

当前适配启动独立的`codex app-server`，没有使用`app-server proxy`，不冒称已经融入桌面端共享宿主。关闭时仅取消自身轮次并取消自身订阅，随后关闭自有子进程；不强制卸载其他客户端会话。真实0.163验证一次fork、零模型turn，收到unsubscribed后458ms经EOF正常退出，未发信号、PID已消失，原会话row及rollout不变。unsubscribe并不保证共享服务立即释放writer锁。

本机PATH 0.149可只读读取旧会话；resume实测因另一客户端writer占用而被拒绝，fork另遇state初始化失败，因此不把该版本完整接续标为已验。0.163真实模型接续与上述退出分别验证。源码Electron的11项完整接续流程通过；此前45秒退出超时保留，后续完整运行正常退出，尚未据此确定偶发退出耗时的根因。


## 2026-10-23 实际包补充验收

本轮实际构建source `5f2d7d78d7fabfbac8be252a4ea17de4cc1e260f30e5d396a33b86716778a523`，ASAR `5937a1228652f17594a823fbb4c2c318d90f6d9c72139ccd3b8d87f01591473b`。完整回归core986/986，27组TAP为1843pass、0fail、2既有skip；组间重叠不另相加。实际包扫描/选择/导入/去重22项通过，原生接续/重启恢复/显式摘录交接12功能项通过。两组使用受控协议夹具，单独证明宿主接线。

随后同一实际包经生产preload/main/统一工程执行通道，真实派发一次Codex旧会话fork。新提示没有给出预期数字/答案；20.7秒完成，回忆402/402/0、28条目/29版本/29签名，并正确说出真实供应商账号与Electron安装仍未验证的边界。持久化Run、NativeSessionLink、thread/turn ID匹配，原来源行、rollout与历史投影摘要保持。原词法判分要求出现OAuth字样而失败；原报告不改，独立按原审查语义复核18项通过。配置模型gpt-6-astra，实际模型未报告；不把配置当实际模型证明。此轮正常退出11.1秒、完整归档，所属进程均退出。证据`app-live/run-2026-10-22T16-35-37-208Z/semantic-score.json`。

真实调用累计为3次DSH/Flash、4次Codex（先前3轮中的首轮超时保留，实际包新增1轮）；另有零模型轮次的原生关闭验证。资料问答、文件产出/再次恢复和包内旧上下文召回是三个已验样本，不能代表全部旧工厂工作都可自动迁移。

## 尚存限制

原生夹具包验收的最终一次自动退出超过45秒，原始失败记录保留；同profile普通原生退出6.65秒、两次扫描流程退出、随后真实账号包内流程退出均成功。没有确定偶发退出的根因，也没有修改或宣称修复退出子系统。本轮是有完整备份的本机更新，不是公开发行可靠性认证。Mac arm64仍为ad-hoc签名，未公证。


## 正式安装与资料保护

2026-10-23完成本机更新与普通原生重启，最终运行PID6420/parent1，无测试或调试参数。原12Bot、12消息、7总空间、17项目及17根绑定保留；已有Meta Profile及application完整一致，没有再导入测试数据。业务workspace.db完整schema/各表行摘要与主库字节等于安装前备份；首次严格检查因文件索引扫描时间变化失败，保留原失败。独立核对确认21,798文件/17根均无增删，只有固定2根的scan_generation/updated_at和所属537文件的seen/updated_at更新，其余身份、路径、revision、signature、内容字段逐列保持；新回执明确logicalSnapshotEqual=false，仅接受这个有界启动刷新，不冒称两库逐行全同。正常重启再次核对Bot业务字段、profile、配置、任务与新包身份。

全量旧App/回滚原件及两home备份：`/Users/mac/Library/Application Support/OpenBot Backups/20261022162734537-codex-continuity-1d126d70`。永久DMG：`/Volumes/酷狼/构建产物/OpenBot/releases/OpenBot-0.12.5-codex-continuity-5f2d7d78-arm64.dmg`，SHA `de148ca7aee35517b091c16e80c60fc22385331bc50414b60ee0aa171cf385f4`。包/只读DMG完整76,147项、691生产依赖、签名均经验证。正式UI由native CXLuna通过CUA只读接受，截图在工具对话中，受API限制未独立保存PNG；隔离实际包30张截图另有永久证据。最终索引见`native-codex-continuity-verification.json`。
