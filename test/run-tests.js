#!/usr/bin/env node
/**
 * 单元测试入口：node test/run-tests.js
 * 覆盖四层上下文组装 + 模型调用层 + Telegram 客户端 + 渠道运行时 + 虚拟屏幕 + 异构智能体 + 派单队列
 *    + 共享仓库 + Fleet 配置包 + 凭据网关 + 自托管节点 + Tailscale 探路
 * （全部打本地假服务器，不花 token、不联网）
 */
'use strict';

const contextTest = require('./context.test');
const llmTest = require('./llm.test');
const telegramTest = require('./telegram.test');
const channelTest = require('./channel-hub.test');
const channelShutdownTest = require('./channel-shutdown.test');
const screenTest = require('./screen.test');
const agentsTest = require('./agents.test');
const tasksTest = require('./tasks.test');
const toolsTest = require('./tools.test');
const piAgentTest = require('./pi-agent.test');
const agentHealthTest = require('./agent-health.test');
const botHealthTest = require('./bot-health.test');
const botHealthCenterTest = require('./bot-health-center.test');
const runtimeTest = require('./agent-runtime.test');
const releaseTest = require('./release.test');
const environmentTest = require('./environment.test');
const vaultTest = require('./vault.test');
const fleetTest = require('./fleet.test');
const keysTest = require('./keys.test');
const nodeTest = require('./node.test');
const nodeFilesTest = require('./node-files.test');
const tailscaleTest = require('./tailscale.test');
const remoteTest = require('./remote.test');
const toolHistoryTest = require('./tool-history.test');
const desktopToolsTest = require('./desktop-tools.test');
const toolFailureTest = require('./tool-failure.test');
const mainControlsTest = require('./main-controls.test');
const providersTest = require('./providers.test');
const actionLedgerTest = require('./action-ledger.test');
const actionBudgetTest = require('./action-budget.test');
const actionCompletionTest = require('./action-completion.test');
const actionContractTest = require('./action-contract.test');
const actionMainTest = require('./action-main.test');
const executionHostTest = require('./execution-hosts.test');
const screenDriverTest = require('./screen-driver.test');
const executionLineageTest = require('./execution-lineage.test');
const nativePermissionTest = require('./native-permission.test');
const botLifecycleTest = require('./bot-lifecycle.test');
const chatIntentTest = require('./chat-intent.test');
const botApiRoutingTest = require('./bot-api-routing.test');
const connectionRoutingTest = require('./connection-routing.test');
const fleetHygieneTest = require('./fleet-hygiene.test');
const fleetHygieneIntegrationTest = require('./fleet-hygiene-integration.test');
const profileStateTest = require('./profile-state.test');
const taskResultPersistenceTest = require('./task-result-persistence.test');
const delegationGraphTest = require('./delegation-graph.test');
const delegationProvenanceTest = require('./delegation-provenance.test');
const apiDelegationTest = require('./api-delegation.test');
const organizationTest = require('./organization.test');
const workerBrowserTest = require('./worker-browser.test');
const actionAllocationTest = require('./action-allocation.test');
const toolPermissionCatalogTest = require('./tool-permission-catalog.test');
const remoteExecutionTest = require('./remote-execution.test');
const nodeBrowserWindowTest = require('./node-browser-window.test');
const nodeExecutionTest = require('./node-execution.test');
const externalExecutorTest = require('./external-executor.test');
const externalBrowserTest = require('./external-browser.test');

// A pending Promise alone does not keep Node alive. Keep a bounded failure
// guard so an unfulfilled fixture cannot silently exit 0 without a summary.
const watchdog = setTimeout(() => { console.error('FATAL: unit suite did not finish within 120 seconds'); process.exit(1); }, 120000);
(async () => {
  let all = [];
  all = all.concat(await externalExecutorTest.run());
  all = all.concat(await externalBrowserTest.run());
  all = all.concat(await remoteExecutionTest.run());
  all = all.concat(await nodeBrowserWindowTest.run());
  all = all.concat(await nodeExecutionTest.run());
  all = all.concat(contextTest.run());
  all = all.concat(await llmTest.run());
  all = all.concat(await telegramTest.run());
  all = all.concat(await channelTest.run());
  all = all.concat(await channelShutdownTest.run());
  all = all.concat(await screenTest.run());
  all = all.concat(await agentsTest.run());
  all = all.concat(await tasksTest.run());
  all = all.concat(await toolsTest.run());
  all = all.concat(await piAgentTest.run());
  all = all.concat(await agentHealthTest.run());
  all = all.concat(await botHealthTest.run());
  all = all.concat(await botHealthCenterTest.run());
  all = all.concat(await runtimeTest.run());
  all = all.concat(await releaseTest.run());
  all = all.concat(await environmentTest.run());
  all = all.concat(await vaultTest.run());
  all = all.concat(await fleetTest.run());
  all = all.concat(await keysTest.run());
  all = all.concat(await nodeTest.run());
  all = all.concat(await nodeFilesTest.run());
  all = all.concat(await tailscaleTest.run());
  all = all.concat(await remoteTest.run());
  all = all.concat(await toolHistoryTest.run());
  all = all.concat(await desktopToolsTest.run());
  all = all.concat(await toolFailureTest.run());
  all = all.concat(await mainControlsTest.run());
  all = all.concat(await providersTest.run());
  all = all.concat(await actionLedgerTest.run());
  all = all.concat(await actionBudgetTest.run());
  all = all.concat(await actionCompletionTest.run());
  all = all.concat(actionContractTest.run());
  all = all.concat(actionMainTest.run());
  all = all.concat(await executionHostTest.run());
  all = all.concat(await screenDriverTest.run());
  all = all.concat(await executionLineageTest.run());
  all = all.concat(await nativePermissionTest.run());
  all = all.concat(await botLifecycleTest.run());
  all = all.concat(await chatIntentTest.run());
  all = all.concat(await botApiRoutingTest.run());
  all = all.concat(await connectionRoutingTest.run());
  all = all.concat(await fleetHygieneTest.run());
  all = all.concat(await fleetHygieneIntegrationTest.run());
  all = all.concat(await profileStateTest.run());
  all = all.concat(await taskResultPersistenceTest.run());
  all = all.concat(delegationGraphTest.run());
  all = all.concat(await delegationProvenanceTest.run());
  all = all.concat(await apiDelegationTest.run());
  all = all.concat(await organizationTest.run());
  all = all.concat(await workerBrowserTest.run());
  all = all.concat(await actionAllocationTest.run());
  all = all.concat(await toolPermissionCatalogTest.run());

  const fails = all.filter((r) => r.startsWith('FAIL'));
  console.log(all.join('\n'));
  console.log('\n' + (all.length - fails.length) + '/' + all.length + ' passed');
  if (fails.length) process.exit(1);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(2);
}).finally(() => clearTimeout(watchdog));
