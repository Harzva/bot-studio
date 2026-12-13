/**
 * 权限总览：设置面板展示的两张清单必须和执行时用的是同一条判定。
 *
 * 这里不复制一份「什么该问」的规则清单 —— 复制的规则迟早会和真正的
 * needsApproval() 漂移，界面就会在某个版本之后开始说谎。所以断言分两类：
 *   1. 自洽：每一条的分组必须等于 needsApproval() 的答案，且全表不重不漏；
 *   2. 字面量：几个按产品语义能直接判断的工具，写死它们该在哪一组。
 *      这些字面量来自语义而不是被测实现，实现改错时会红。
 */
'use strict';

const assert = require('assert');

const { TOOLS, getTool, needsApproval, toolPermissionCatalog, RISK } = require('../src/tools');

function names(list) {
  return list.map((item) => item.name);
}

function uniqueNames() {
  const seen = new Set();
  for (const tool of TOOLS) {
    if (!tool || typeof tool.name !== 'string' || !tool.name) continue;
    seen.add(tool.name);
  }
  return seen;
}

async function run() {
  const passed = [];
  const catalog = toolPermissionCatalog();

  assert.deepStrictEqual(Object.keys(catalog).sort(), ['alwaysAsk', 'autoRun', 'delegated']);

  // 1. 全表不重不漏：合并后正好覆盖工具表里每个唯一名字一次。
  const merged = [...names(catalog.alwaysAsk), ...names(catalog.delegated), ...names(catalog.autoRun)];
  assert.strictEqual(new Set(merged).size, merged.length, '同一个工具不能同时出现在两组');
  assert.deepStrictEqual(new Set(merged), uniqueNames(), '清单必须覆盖工具表全部唯一工具');
  assert.strictEqual(merged.length, uniqueNames().size);
  passed.push('catalog covers every unique tool exactly once');

  // 2. 每条都带可展示字段，不出现空标题。
  for (const item of [...catalog.alwaysAsk, ...catalog.delegated, ...catalog.autoRun]) {
    assert.strictEqual(typeof item.name, 'string');
    assert.ok(item.name.length > 0);
    assert.strictEqual(typeof item.title, 'string');
    assert.ok(item.title.length > 0, item.name + ' 缺少可展示标题');
    assert.ok([RISK.safe, RISK.confirm, RISK.danger].includes(item.risk), item.name + ' 风险值不在已知集合内');
  }
  passed.push('every entry has a name, title and known risk');

  // 3. 自洽：分组必须等于执行时的判定，两边不许各说各话。
  for (const item of catalog.alwaysAsk) {
    assert.strictEqual(needsApproval(item.name), true, item.name + ' 在执行时不需要授权，却被列进「会先问我」');
  }
  for (const item of catalog.autoRun) {
    assert.strictEqual(needsApproval(item.name), false, item.name + ' 在执行时需要授权，却被列进「直接执行」');
  }
  // 「设置内改动」是工具层放行、服务层再校验的一类，不能被当成普通放行或普通确认。
  for (const item of catalog.delegated) {
    const tool = getTool(item.name);
    assert.strictEqual(needsApproval(item.name), false, item.name + ' 在工具层要授权，不应归入设置内改动');
    assert.strictEqual(tool.delegatedSettings, true, item.name + ' 不是委派设置工具');
    assert.notStrictEqual(item.risk, RISK.safe, item.name + ' 只读的委派工具不该占用「设置内改动」栏位');
  }
  passed.push('each group matches needsApproval()');

  // 4. 「直接执行」只应出现只读工具；会改状态的一律不许混进来。
  for (const item of catalog.autoRun) {
    const tool = getTool(item.name);
    assert.strictEqual(item.risk, RISK.safe, item.name + ' 不是只读工具，不能声称直接执行');
    assert.strictEqual(tool.risk, RISK.safe);
  }
  passed.push('runs-without-asking contains read-only tools only');

  // 5. 字面量：按语义写死的例子，防止整张表被整体挪组还自我一致。
  const always = new Set(names(catalog.alwaysAsk));
  const delegated = new Set(names(catalog.delegated));
  const auto = new Set(names(catalog.autoRun));
  for (const name of ['files_write', 'screen_click', 'browser_click']) {
    assert.ok(always.has(name), name + ' 会改动外部状态，必须出现在「会先问我」');
    assert.ok(!auto.has(name));
  }
  for (const name of ['files_read', 'browser_snapshot']) {
    assert.ok(auto.has(name), name + ' 只读，应出现在「直接执行」');
    assert.ok(!always.has(name));
  }
  // 改配置的动作在工具层没有确认卡，靠设置服务再校验；列进「直接执行」会误导。
  assert.ok(delegated.has('settings_update'), 'settings_update 由设置服务再校验，不属于直接执行');
  assert.ok(!auto.has('settings_update'));
  assert.ok(!always.has('settings_update'));
  passed.push('known tools land in the expected group');

  // 6. 目录只是投影：重复调用结果一致，不依赖调用次数或时间。
  const again = toolPermissionCatalog();
  assert.deepStrictEqual(names(again.alwaysAsk), names(catalog.alwaysAsk));
  assert.deepStrictEqual(names(again.delegated), names(catalog.delegated));
  assert.deepStrictEqual(names(again.autoRun), names(catalog.autoRun));
  passed.push('catalog is a stable projection');

  return passed;
}

module.exports = { run };

if (require.main === module) {
  run().then((passed) => {
    for (const name of passed) console.log('PASS ' + name);
    console.log(passed.length + ' checks passed');
  }).catch((error) => {
    console.error(error && error.stack || error);
    process.exitCode = 1;
  });
}
