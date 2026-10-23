'use strict';
// A standalone view of authenticated overview snapshots. No tokens, raw sources or remote requests.
const escape=value=>String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const size=bytes=>bytes==null?'未知':bytes<1024?bytes+' B':(bytes/1024).toFixed(1)+' KiB';
const statusName={'online':'在线','offline':'离线','never-seen':'尚未联系'};
function renderOverview(snapshots){
  if(!Array.isArray(snapshots)||!snapshots.length||snapshots.some(item=>item.data?.schema!=='zhitro-wave.overview/1'))throw Error('ZW_OVERVIEW_REQUIRED');
  const stages=snapshots.map(({label,data},index)=>{
    const p=data.progress,types=data.dataTypes,max=Math.max(1,...types.map(type=>type.records));
    const rows=data.deviceRows.map(row=>{const p=row.progress;return `<tr data-device-status="${escape(row.status)}"><td>${escape(row.employeeName)}</td><td>${escape(row.label)}<span class="secondary">${escape(row.platform==='unknown'?'系统未登记':row.platform)}</span></td><td>${escape(statusName[row.status])}</td><td>${row.lastSeen?`<time datetime="${escape(row.lastSeen)}">${escape(new Date(row.lastSeen).toISOString().replace('T',' ').replace('.000Z',' UTC'))}</time>`:'未知'}</td><td>${p&&p.total?`<progress max="${p.total}" value="${p.confirmed}" aria-label="${escape(row.label)}已入库 ${p.confirmed} / ${p.total}"></progress><span>${p.confirmed} / ${p.total}（${p.percent}%）</span>`:'未上报清单或暂无资料'}</td><td>${p?`${p.pending} / ${p.uploading} / ${p.unknown} / ${p.rejected}`:'未知'}</td></tr>`;}).join('');
    return `<section data-stage="${index}" ${index===Math.min(1,snapshots.length-1)?'':'hidden'} aria-label="${escape(label)}">
      <p class="summary">在线 Mac <strong>${data.devices.onlineMacs} / ${data.devices.macs}</strong><span>有 Mac 在线的员工 <strong>${data.employees.withOnlineMacs} / ${data.employees.members}</strong></span><span>尚未联系的设备 <strong>${data.devices.neverSeen}</strong></span><span>未登记设备的员工 <strong>${data.employees.members-data.employees.withRegisteredDevices}</strong></span></p>
      <h2>上传进度</h2><p>已上报清单入库 <strong>${p.confirmed} / ${p.total}</strong>${p.percent===null?'（总量未知或清单为空）':`（${p.percent}%）`}；另有 <strong>${p.unreportedDevices}</strong> 台设备未上报清单。</p>
      <progress class="overall" max="${Math.max(1,p.total)}" value="${p.confirmed}" aria-label="已上报清单入库 ${p.confirmed} / ${p.total}"></progress>
      <p class="secondary">待上传 ${p.pending} · 传输中 ${p.uploading} · 状态未知 ${p.unknown} · 失败 ${p.rejected}。已确认资料包 ${size(p.confirmedBytes)} / ${p.unknownByteItems?'总大小未知':size(p.totalBytes)}。${p.metadataMismatches?`${p.metadataMismatches} 项清单声明已按入库回执校正。`:''}</p>
      <div class="table-scroll"><table><thead><tr><th>员工</th><th>设备</th><th>联系状态</th><th>最近心跳</th><th>本机清单已入库</th><th>待传 / 传输 / 未知 / 失败</th></tr></thead><tbody>${rows||'<tr><td colspan="6">尚无登记设备</td></tr>'}</tbody></table></div>
      <h2>数据种类</h2><p class="secondary">当前有效资料 ${types.reduce((sum,type)=>sum+type.records,0)} 份；会话按份计数，不等于消息条数。修订覆盖和已删除资料不重复计入。</p>
      <div class="types">${types.map(type=>`<div><span>${escape(type.label)}</span><progress max="${max}" value="${type.records}" aria-label="${escape(type.label)} ${type.records}份"></progress><span>${type.records} 份</span><span class="secondary">${size(type.bytes)}</span></div>`).join('')}</div>
      <p class="secondary">快照时间 <time datetime="${escape(data.generatedAt)}">${escape(data.generatedAt)}</time></p>
    </section>`;
  }).join('');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>智拓巨浪 · 公司同步总览</title>
<style>
:root{color-scheme:light dark;--bg:light-dark(#fafafa,#171717);--fg:light-dark(#212529,#f1f1f1);--muted:light-dark(#555b61,#b4b7bb);--line:light-dark(#dedede,#3b3b3b);--accent:light-dark(#0f766e,#5bbdae)}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 -apple-system,BlinkMacSystemFont,system-ui,sans-serif}main{max-width:1240px;margin:auto;padding:24px}h1{font-size:22px;font-weight:600;margin:8px 0}h2{font-size:17px;font-weight:600;margin:24px 0 8px}p{margin:8px 0}.secondary{color:var(--muted);font-size:13px}td .secondary{display:block}.controls,.summary{display:flex;gap:24px;flex-wrap:wrap;align-items:center}.controls{margin:20px 0}select{font:inherit;padding:4px 8px;background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:4px}label{display:flex;gap:8px;align-items:center}.summary{border-block:1px solid var(--line);padding:16px 0}.summary strong{font-size:20px;font-weight:600;font-variant-numeric:tabular-nums;margin-left:8px}progress{accent-color:var(--accent);border:0;width:130px;height:10px;vertical-align:middle;margin-right:8px}.overall{width:100%;height:12px;margin-top:8px}.table-scroll{overflow:auto;margin-top:16px}table{border-collapse:collapse;width:100%;text-align:left;white-space:nowrap}th,td{border-bottom:1px solid var(--line);padding:10px 12px 10px 0;font-size:13px}th{font-weight:600}td:last-child{font-variant-numeric:tabular-nums}time{font-size:12px}.types{max-width:720px}.types>div{display:grid;grid-template-columns:110px minmax(100px,1fr) 70px 90px;gap:12px;align-items:center;padding:7px 0}.types progress{width:100%}[hidden]{display:none!important}output{font-size:13px;color:var(--muted)}@media(max-width:560px){main{padding:16px}.controls{gap:12px}.types>div{grid-template-columns:90px minmax(70px,1fr) 55px}.types>div>span:last-child{display:none}}
</style></head><body><main><header><p class="secondary">智拓巨浪 / OpenBot</p><h1>公司同步总览</h1><p>合成演示快照。在线表示最近 90 秒内收到 OpenBot 心跳；离线原因可能是休眠、断网或应用关闭。</p></header>
<div class="controls"><label for="stage">演示阶段<select id="stage">${snapshots.map(({label},index)=>`<option value="${index}" ${index===Math.min(1,snapshots.length-1)?'selected':''}>${escape(label)}</option>`).join('')}</select></label><label for="status">设备状态<select id="status"><option value="all">全部设备</option><option value="online">在线</option><option value="offline">离线</option><option value="never-seen">尚未联系</option></select></label><output id="visible-count" aria-live="polite"></output></div>
${stages}<footer><p class="secondary">此视图展示统计，不包含聊天或汇报正文。本次清单包含资料修订与删除；未上报设备的待传总量未知。公司知识、SOP和技能候选按审核流程另行管理。</p></footer></main>
<script>
const stage=document.getElementById('stage'),status=document.getElementById('status');
function update(){let count=0;for(const panel of document.querySelectorAll('[data-stage]')){panel.hidden=panel.dataset.stage!==stage.value;for(const row of panel.querySelectorAll('[data-device-status]')){row.hidden=status.value!=='all'&&row.dataset.deviceStatus!==status.value;if(!panel.hidden&&!row.hidden)count++;}}document.getElementById('visible-count').textContent='显示 '+count+' 台设备';}
stage.addEventListener('change',update);status.addEventListener('change',update);update();
</script></body></html>\n`;
}
module.exports={renderOverview};
