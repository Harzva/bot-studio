/* The showcase illustrates a workflow. It never contacts a plugin or the host.
 * Only the real catalog can supply an install, version, or trust decision. */
(function (root) {
  'use strict';
  const doc = root.document;
  const t = (zh, en) => root.OpenBotI18n?.t(zh, en) || zh;
  const sample = (tone, icon, view, title, description, labels, states) => ({tone, icon, view, title, description, labels, states});
  const guides = Object.freeze({
    'team-planner': sample('blue', 'organization', 'board',
      ['一起拆解任务，按分工推进', 'Plan work together'],
      ['选好成员，核对每个 Bot 的任务和模型。确认后再派发，按轮次查看进展。', 'Choose teammates, review their assignments and models, then confirm dispatch and follow each round.'],
      ['规划助手|研究助手|编辑助手','Planner|Researcher|Editor'],['拟定目标|整理资料|等待分工|计划完成|核对资料|撰写初稿','Outline|Research|Waiting|Planned|Review|Draft']),
    'project-media': sample('teal','folder','media',
      ['从工程里找到需要的素材','Find media in your project'],
      ['浏览已关联目录里的图片、视频和音频。预览后导出副本，原文件保持不变。','Browse images, video and audio in a linked folder. Preview and export copies while keeping the originals.'],
      ['海边成片|封面草图|旁白录音','Seaside|Cover draft|Voiceover'],['视频|图片|音频|MP4|WebP|音频','Video|Image|Audio|MP4|WebP|Audio']),
    'obsidian': sample('violet','document','notes',
      ['把对话整理进笔记库','Keep notes in Obsidian'],
      ['连接本地笔记库，查找并打开笔记。允许写入后，也可以把整理好的内容存为新笔记。','Connect a local vault to find and open notes. With write access you can also add a note.'],
      ['读书清单|项目笔记|周会记录','Reading list|Project notes|Weekly review'],['书摘|想法|记录|2 篇|3 篇|1 篇','Quotes|Ideas|Notes|2 notes|3 notes|1 note']),
    'superterminal': sample('blue','terminal','terminal',
      ['从 Bot 工作区打开终端','A terminal in your workspace'],
      ['在本机工作目录启动终端，查看输出和运行记录，按需配置常用环境。','Open a local terminal in your working folder, review output and configure your environment.'],
      ['Studio|工作目录|终端','Studio|Project|Terminal'],['~/Studio|documents|就绪|~/Studio|assets|已切换','~/Studio|documents|Ready|~/Studio|assets|Switched']),
    'desktop-capture': sample('rose','monitor','media',
      ['把屏幕上的步骤录下来','Record what happens on screen'],
      ['截图或录制桌面，配合讲解整理操作过程。实际采集前需要系统授权。','Capture a screenshot or record a walkthrough. Screen access requires system permission.'],
      ['选取画面|录制步骤|回看演示','Select screen|Record steps|Review'],['窗口|00:12|等待|窗口|00:28|已就绪','Window|00:12|Waiting|Window|00:28|Ready']),
    'openscreen': sample('rose','play','media',
      ['给录屏加字幕和标注','Caption your recordings'],
      ['从 Bot 录屏中选择素材，添加标注并另存。自动字幕需要单独准备语音模型。','Choose a Bot recording, add annotations and save a copy. Automatic captions need a speech model.'],
      ['操作演示|字幕|步骤标注','Recording|Captions|Annotations'],['00:18|原片|无|00:18|已添加|2 处','00:18|Original|None|00:18|Added|2 notes']),
    'n8n-workflows': sample('rose','dispatch','graph',
      ['把常用步骤连成工作流','Connect steps in a workflow'],
      ['在工作流编辑器里编排节点、连接步骤，再检查每一步的配置。','Arrange and connect nodes in the workflow editor, then review the settings for each step.'],
      ['手动触发|整理字段|生成摘要','Trigger|Map fields|Summarize'],['输入|处理|输出|已连接|已连接|待检查','Input|Process|Output|Linked|Linked|Review']),
    'nas': sample('teal','cloud','list',
      ['从一处查看 NAS 节点','See your NAS nodes'],
      ['浏览已登记的主机和关联 Bot，再进入所需的工作目录或远程桌面。','Browse registered hosts and associated Bots, then open a workspace or remote desktop.'],
      ['工作空间|媒体库|共享资料','Workspace|Media|Shared'],['目录|目录|目录|2 个 Bot|1 个 Bot|只读','Folder|Folder|Folder|2 Bots|1 Bot|Read only']),
    'virtual-office': sample('green','organization','office',
      ['看看团队成员都在忙什么','Walk through a virtual office'],
      ['用办公室视图查看 Bot 的位置与活动，找到要协作的成员。','See Bot activity in an office view and locate a teammate.'],
      ['研究助手|设计助手|编辑助手','Researcher|Designer|Editor'],['办公区|会议室|休息区|整理资料|讨论中|空闲','Desk|Meeting|Lounge|Research|Meeting|Idle']),
    'proactive-review': sample('amber','eye','list',
      ['让 Bot 按计划巡查','Schedule regular reviews'],
      ['查看巡查建议、定时规则和运行记录。新规则默认暂停，启用前由你确认。','Review suggestions, schedules and past runs. New rules stay paused until you confirm.'],
      ['每日巡查|每周回顾|跟进进展','Daily review|Weekly review|Follow-up'],['09:00|周五|待确认|暂停|暂停|待确认','09:00|Friday|Review|Paused|Paused|Review']),
    'asset-evolution': sample('violet','archive','list',
      ['把复盘变成可追溯的经验','Trace a lesson back to its task'],
      ['查看 Bot 的复盘和验收记录，核对原任务，按需整理为 Markdown。','Review a Bot’s lessons, verify the original task and assemble a Markdown summary.'],
      ['复盘|候选经验|验收记录','Review|Draft|Verification'],['观察|草案|待核对|已整理|已核对|可导出','Observe|Draft|Pending|Sorted|Reviewed|Export']),
    'algorithm-lab': sample('blue','board','graph',
      ['检查任务之间的依赖','Inspect task dependencies'],
      ['查看并行步骤和依赖关系，比较算法优化前后的计算结果。','Explore parallel steps and dependencies, and compare results before and after an optimization.'],
      ['读取输入|并行分析|汇总结果','Input|Analysis|Summary'],['第 1 步|第 2 步|第 3 步|1 项|3 项|1 项','Step 1|Step 2|Step 3|1 task|3 tasks|1 task']),
    'mac-computer': sample('teal','hand','list',
      ['让 Bot 协助操作 Mac','Work with a Bot on your Mac'],
      ['在你允许的范围内使用桌面工具。系统权限和 Bot 的操作审批分别管理。','Use desktop tools with consent. System permissions and Bot approvals are managed separately.'],
      ['选取窗口|核对步骤|操作确认','Window|Review|Approval'],['本机|预览|待确认|本机|已核对|待确认','Local|Preview|Pending|Local|Checked|Pending']),
    'form-draft': sample('amber','pencil','notes',
      ['先理清表单要填什么','Plan a form before filling it'],
      ['根据简述生成字段清单，也能校验粘贴的 JSON。预览不会提交表单。','Draft a field list or check pasted JSON. A preview never submits a form.'],
      ['活动名称|日期|人数','Event|Date|Guests'],['文本|日期|数字|读书会|周六|8','Text|Date|Number|Book club|Saturday|8']),
    'botbar': sample('violet','pin','office',
      ['让常用 Bot 随手可见','Keep favorite Bots close'],
      ['在桌面显示 Bot 栏，按需调整展示方式，快速找到常用助手。','Show Bots in a desktop bar and adjust how they appear.'],
      ['策划助手|研究助手|编辑助手','Planner|Researcher|Editor'],['左侧|中间|右侧|空闲|整理中|空闲','Left|Center|Right|Idle|Working|Idle']),
    'contextstudio': sample('green','context','list',
      ['掌握当前工作区的规模','Understand the workspace at a glance'],
      ['只读查看授权范围内的工程、会话、任务和执行数量。','Read the counts of projects, sessions, tasks and runs in your authorized scope.'],
      ['工程|会话|任务','Projects|Sessions|Tasks'],['2|7|8|3|9|12','2|7|8|3|9|12'])
  });
  const unknown = {tone:'blue',icon:'plug'};
  function guideFor(id) {
    return Object.prototype.hasOwnProperty.call(guides,id) ? guides[id] : unknown;
  }
  function make(tag, cls, text) {
    const el=doc.createElement(tag);
    el.className=cls;
    if (text !== undefined) el.textContent=text;
    return el;
  }
  function markFor(id) {
    const mark=make('span','ob-plugin-mark');
    mark.setAttribute('aria-hidden','true');
    if(id==='obsidian'){
      const img=doc.createElement('img');
      img.alt='';img.src='assets/app-logos/obsidian.svg';img.width=img.height=20;
      mark.appendChild(img);
    }else if(root.OpenBotIcons)mark.innerHTML=root.OpenBotIcons.svg(guideFor(id).icon,true);
    return mark;
  }
  function showSample(plugin, name, guide, step) {
    const sample=make('div','ob-plugin-showcase');
    const trigger=make('button','ob-plugin-sample');
    trigger.type='button';
    trigger.dataset.view=guide.view;
    const update=()=>{
      trigger.dataset.step=String(step);
      const scene=make('span','ob-plugin-scene');
      const heading=make('span','ob-plugin-scene-head');
      heading.append(markFor(plugin.id),make('strong','',name));
      const lines=make('span','ob-plugin-lines');
      const labels=t(...guide.labels).split('|');
      const states=t(...guide.states).split('|');
      labels.forEach((label,index)=>{
        const row=make('span','ob-plugin-line');
        if (['board','office'].includes(guide.view) && root.OpenBotAgentBrand) {
          row.appendChild(root.OpenBotAgentBrand.createBotAgentIdentity(doc,{
            bot:{name:label,avatar:['pal-sprout','pal-moon','pal-mochi'][index]}
          }));
        } else {
          const mark=make('span','ob-plugin-line-icon');
          mark.setAttribute('aria-hidden','true');
          if (root.OpenBotIcons) {
            const symbols=guide.view==='media'?['play','monitor','microphone']:
              guide.view==='terminal'?['terminal','folder','check']:
              guide.view==='notes'?['document','document','document']:['folder','context','check'];
            mark.innerHTML=root.OpenBotIcons.svg(symbols[index],true);
          }
          row.append(mark,make('span','ob-plugin-line-label',label));
        }
        row.appendChild(make('small','',states[step*3+index]));
        lines.appendChild(row);
      });
      scene.append(heading,lines);
      const hint=make('span','ob-plugin-hint',t('切换示例','Switch example')+'  '+(step+1)+' / 2');
      trigger.title=t('仅切换本地示例，不会运行插件。','Local example only. This does not run a plugin.');
      trigger.replaceChildren(scene,hint);
    };
    update();
    trigger.addEventListener('click',()=>{
      step=1-step;
      update();
    });
    sample.appendChild(trigger);
    return sample;
  }
  function decorate(row,plugin,name,featured){
    const guide=guideFor(plugin.id);
    row.dataset.tone=guide.tone;
    const identity=row.querySelector('.desktop-plugin-identity');
    identity.prepend(markFor(plugin.id));
    if(!guide.title)return;
    if(!featured){
      row.querySelector('.desktop-plugin-row-top').after(make('p','desktop-plugin-installed-summary',t(...guide.title)));
      return;
    }
    const story=make('div','ob-plugin-story');
    story.append(...Array.from(row.childNodes));
    story.querySelector('.desktop-plugin-row-top').after(make('strong','ob-plugin-title',t(...guide.title)),
      make('p','ob-plugin-description',t(...guide.description)));
    row.classList.add('ob-plugin-feature');
    row.append(showSample(plugin,name,guide,0),story);
  }
  function choices(plugins,selected,nameOf,choose){
    const list=make('div','ob-plugin-choices');
    list.setAttribute('role','group');
    list.setAttribute('aria-label',t('选择插件预览','Choose a plugin to preview'));
    plugins.forEach((plugin,index)=>{
      const guide=guideFor(plugin.id);
      const choice=make('button','ob-plugin-choice');
      choice.type='button';
      choice.dataset.tone=guide.tone;
      choice.dataset.showPlugin=plugin.id;
      choice.setAttribute('aria-pressed',String(plugin===selected));
      choice.setAttribute('aria-controls','desktop-plugin-preview');
      const copy=make('span','ob-plugin-choice-copy');
      copy.appendChild(make('strong','',nameOf(plugin)));
      if(guide.title)copy.appendChild(make('small','',t(...guide.title)));
      choice.append(markFor(plugin.id),copy);
      choice.addEventListener('click',()=>choose(plugin,index));
      list.appendChild(choice);
    });
    return list;
  }
  function matches(plugin,name,query){
    const guide=guideFor(plugin.id);
    const text=[name,plugin.id,plugin.name,...(guide.title||[]),...(guide.description||[])].join(' ').toLocaleLowerCase();
    return query.toLocaleLowerCase().split(/\s+/).every(term=>text.includes(term));
  }
  root.OpenBotPluginShowcase=Object.freeze({decorate,choices,matches});
})(window);
