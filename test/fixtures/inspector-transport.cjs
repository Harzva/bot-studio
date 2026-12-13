'use strict';
const assert = require('node:assert/strict');
const {revealInspector}=require('../ui-helpers');

// The inspector no longer owns an editable transport selector. An admitted
// host snapshot selects the transport. A stale UI change must not rewrite it.
async function checkTransport(page, language) {
  const en=language==='en';
  const field=()=>page.getByRole('textbox',{name:en?'Execution mode':'运行方式',exact:true});
  const fixtureBinding=()=>page.evaluate(()=>{
    const bot=window.__fixture.state.bots.find(bot=>bot.id==='ui_agent');
    return [bot.agent.transport,bot.executorBinding?.transport];
  });
  const assertFixed=async(expected)=>{
    const control=field();
    assert.equal(await control.getAttribute('id'),'cfg-transport');
    assert.equal(await control.inputValue(),expected);
    assert(await control.evaluate(el=>el.readOnly&&!!document.getElementById(el.getAttribute('aria-describedby'))?.innerText.trim()));
    const old=await fixtureBinding();
    await control.focus();
    await control.press('ArrowDown');
    await control.evaluate(el=>{
      el.value=el.value==='ACP'?'cli':'acp';
      el.dispatchEvent(new Event('change',{bubbles:true}));
    });
    assert.equal(await control.inputValue(),expected);
    assert.deepEqual(await fixtureBinding(),old);
  };
  await assertFixed(en?'Binding needs review':'需要核查绑定');
  let generation=0;
  for(const transport of ['cli','acp','cli']){
    await page.evaluate(({transport,generation})=>{
      const fx=window.__fixture;
      const next=structuredClone(fx.state), bot=next.bots.find(b=>b.id==='ui_agent');
      bot.agent.transport=transport;
      bot.executorBinding={schema:1,executorId:'agent:fixture',transport,generation,revision:generation,model:''};
      next.activeId=bot.id;
      next.configOpen=true;
      fx.stateChanged(next);
    },{transport,generation:++generation});
    await revealInspector(page,'#cfg-transport');
    await assertFixed(transport.toUpperCase());
    assert.deepEqual(await fixtureBinding(),[transport,transport]);
    await field().focus();
    await page.evaluate(()=>window.__fixture.stateChanged(structuredClone(window.__fixture.state)));
    assert.equal(await field().inputValue(),transport.toUpperCase());
    assert(await field().evaluate(el=>el===document.activeElement),'Focus follows a same-value transport refresh');
  }
  assert.equal(await page.evaluate(()=>window.__fixture.state.bots.find(b=>b.id==='ui_bot').agent||null),null);
  assert.equal(await page.evaluate(()=>window.__fixture.dispatches.length+window.__fixture.tasks.length),0);
}
module.exports={checkTransport};
