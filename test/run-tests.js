#!/usr/bin/env node
/**
 * 单元测试入口：node test/run-tests.js
 * 覆盖四层上下文组装 + 模型调用层 + Telegram 客户端 + 渠道运行时 + 虚拟屏幕 + 异构智能体 + 派单队列
 *    + 共享仓库 + Fleet 配置包 + 凭据网关 + 自托管节点 + Tailscale 探路 + 渠道连接器（含 Telegram 双向）
 *    + 诚实降级（缺模型 / 缺执行器 / 缺渠道）
 * （全部打本地假服务器，不花 token、不联网）
 */
'use strict';

const contextTest = require('./context.test');
const llmTest = require('./llm.test');
const telegramTest = require('./telegram.test');
const channelTest = require('./channel-hub.test');
const screenTest = require('./screen.test');
const agentsTest = require('./agents.test');
const tasksTest = require('./tasks.test');
const toolsTest = require('./tools.test');
const actionBudgetTest = require('./action-budget.test');
const postconditionTest = require('./postcondition.test');
const screenInspectTest = require('./screen-inspect.test');
const piAgentTest = require('./pi-agent.test');
const agentHealthTest = require('./agent-health.test');
const botHealthTest = require('./bot-health.test');
const runtimeTest = require('./agent-runtime.test');
const releaseTest = require('./release.test');
const environmentTest = require('./environment.test');
const vaultTest = require('./vault.test');
const fleetTest = require('./fleet.test');
const keysTest = require('./keys.test');
const nodeTest = require('./node.test');
const tailscaleTest = require('./tailscale.test');
const remoteTest = require('./remote.test');
const toolHistoryTest = require('./tool-history.test');
const desktopToolsTest = require('./desktop-tools.test');
const toolFailureTest = require('./tool-failure.test');
const mainControlsTest = require('./main-controls.test');
const providersTest = require('./providers.test');
const connectorsTest = require('./connectors.test');
const telegramConnectorTest = require('./telegram-connector.test');
const webhookChannelTest = require('./webhook-channel.test');
const taskPushTest = require('./task-push.test');
const pushRouteTest = require('./push-route.test');
const pushOutboxTest = require('./push-outbox.test');
const pushRetryTest = require('./push-retry.test');
const pushBatchTest = require('./push-batch.test');
const primaryTest = require('./primary.test');
const channelAdoptTest = require('./channel-adopt.test');
const jarvisTest = require('./jarvis.test');
const usageTest = require('./usage.test');
const runSummaryTest = require('./run-summary.test');
const spendViewTest = require('./spend-view.test');
const onboardingTest = require('./onboarding.test');
const sidebarGroupsTest = require('./sidebar-groups.test');
const mobileFirstScreenTest = require('./mobile-first-screen.test');
const primaryConsoleTest = require('./primary-console.test');
const degradationTest = require('./degradation.test');
const planTest = require('./plan.test');
const buildPreflightTest = require('./build-preflight.test');

(async () => {
  let all = [];
  all = all.concat(contextTest.run());
  all = all.concat(await llmTest.run());
  all = all.concat(await telegramTest.run());
  all = all.concat(await channelTest.run());
  all = all.concat(await screenTest.run());
  all = all.concat(await agentsTest.run());
  all = all.concat(await tasksTest.run());
  all = all.concat(await toolsTest.run());
  all = all.concat(await actionBudgetTest.run());
  all = all.concat(await postconditionTest.run());
  all = all.concat(await screenInspectTest.run());
  all = all.concat(await piAgentTest.run());
  all = all.concat(await agentHealthTest.run());
  all = all.concat(await botHealthTest.run());
  all = all.concat(await runtimeTest.run());
  all = all.concat(await releaseTest.run());
  all = all.concat(await environmentTest.run());
  all = all.concat(await vaultTest.run());
  all = all.concat(await fleetTest.run());
  all = all.concat(await keysTest.run());
  all = all.concat(await nodeTest.run());
  all = all.concat(await tailscaleTest.run());
  all = all.concat(await remoteTest.run());
  all = all.concat(await toolHistoryTest.run());
  all = all.concat(await desktopToolsTest.run());
  all = all.concat(await toolFailureTest.run());
  all = all.concat(await mainControlsTest.run());
  all = all.concat(await providersTest.run());
  all = all.concat(await connectorsTest.run());
  all = all.concat(await telegramConnectorTest.run());
  all = all.concat(await webhookChannelTest.run());
  all = all.concat(await taskPushTest.run());
  all = all.concat(await pushRouteTest.run());
  all = all.concat(await pushOutboxTest.run());
  all = all.concat(await pushRetryTest.run());
  all = all.concat(await pushBatchTest.run());
  all = all.concat(await primaryTest.run());
  all = all.concat(await channelAdoptTest.run());
  all = all.concat(await jarvisTest.run());
  all = all.concat(await usageTest.run());
  all = all.concat(await runSummaryTest.run());
  all = all.concat(await spendViewTest.run());
  all = all.concat(await onboardingTest.run());
  all = all.concat(await sidebarGroupsTest.run());
  all = all.concat(await mobileFirstScreenTest.run());
  all = all.concat(await primaryConsoleTest.run());
  all = all.concat(await degradationTest.run());
  all = all.concat(await planTest.run());
  all = all.concat(await buildPreflightTest.run());

  const fails = all.filter((r) => r.startsWith('FAIL'));
  console.log(all.join('\n'));
  console.log('\n' + (all.length - fails.length) + '/' + all.length + ' passed');
  if (fails.length) process.exit(1);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(2);
});
