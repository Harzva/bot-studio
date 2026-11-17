'use strict';

const { createHash } = require('node:crypto');
const { artifactId } = require('./dsh-hub-client');

const DEFAULT_WORKBENCH_INDEX_URL = 'https://harzva.github.io/dsh-workbench-market/index.json';
const WORKBENCH_CACHE_TTL_MS = 5 * 60 * 1000;

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const integer = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

function safeHttpsUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const u = new URL(value.trim());
    return u.protocol === 'https:' && !u.username && !u.password ? u.href.slice(0, 2048) : '';
  } catch (_) {
    return '';
  }
}

function isWorkbenchId(value) {
  return typeof value === 'string' && /^wb-[a-z0-9][a-z0-9._:-]{0,196}$/i.test(value) && !value.includes('..');
}

function slugPart(value) {
  if (typeof value !== 'string') return '';
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

function stripPackageJson(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/(?:^|\/)package\.json$/i, '').replace(/^\/+|\/+$/g, '');
}

function shortHash(entry) {
  const seed = JSON.stringify([
    entry?.repo || '',
    entry?.package || '',
    entry?.packagePath || '',
    entry?.href || '',
    entry?.name || '',
    entry?.nameEn || ''
  ]);
  return createHash('sha256').update(seed).digest('hex').slice(0, 8);
}

function computeWorkbenchId(entry, usedIds) {
  const rawIdentity = typeof entry?.identity === 'string' ? entry.identity.trim() : '';
  if (rawIdentity && isWorkbenchId(rawIdentity)) {
    try {
      const checked = artifactId(rawIdentity);
      if (!usedIds.has(checked)) return checked;
    } catch (_) {}
  }
  const repoSlug = slugPart(entry?.repo);
  const subSlug = slugPart(entry?.package) || slugPart(stripPackageJson(entry?.packagePath));
  let baseSlug = '';
  if (repoSlug && subSlug && subSlug !== repoSlug && !repoSlug.endsWith(subSlug)) {
    baseSlug = `${repoSlug}-${subSlug}`;
  } else {
    baseSlug = repoSlug || subSlug || slugPart(entry?.nameEn) || shortHash(entry);
  }
  let candidate = 'wb-' + baseSlug.replace(/^wb-/, '').slice(0, 180).replace(/[-.]+$/, '');
  if (!isWorkbenchId(candidate)) {
    candidate = 'wb-' + shortHash(entry);
  }
  if (usedIds.has(candidate)) {
    candidate = candidate.slice(0, 180) + '-' + shortHash(entry);
  }
  while (usedIds.has(candidate)) {
    candidate = candidate.slice(0, 175) + '-' + shortHash({ ...entry, salt: usedIds.size });
  }
  return artifactId(candidate);
}

function normalizeWorkbenchEntries(rawEntries) {
  if (!Array.isArray(rawEntries)) return [];
  const usedIds = new Set();
  const official = [];
  const community = [];
  for (const raw of rawEntries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    let id;
    try {
      id = computeWorkbenchId(raw, usedIds);
    } catch (_) {
      continue;
    }
    usedIds.add(id);
    const normalized = {
      id,
      identity: id,
      repo: text(raw.repo, 200),
      name: text(raw.name, 200),
      nameEn: text(raw.nameEn, 200),
      description: text(raw.description, 1000),
      category: text(raw.category, 60),
      version: text(raw.version, 64),
      source: raw.source === 'official' ? 'official' : 'community',
      href: safeHttpsUrl(raw.href),
      host: text(raw.host, 80),
      package: text(raw.package, 200),
      packagePath: text(raw.packagePath, 300),
      installs: integer(raw.stats?.installs ?? raw.installs),
      preview: raw.preview && typeof raw.preview === 'object' ? {
        url: safeHttpsUrl(raw.preview.url),
        width: integer(raw.preview.width),
        height: integer(raw.preview.height),
        alt: text(raw.preview.alt, 200)
      } : null
    };
    if (normalized.source === 'official') official.push(normalized);
    else community.push(normalized);
  }
  return [...official, ...community];
}

function workbenchMatchesQuery(entry, q) {
  if (typeof q !== 'string' || !q.trim()) return true;
  const tokens = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const fields = [
    entry.name,
    entry.nameEn,
    entry.description,
    entry.category,
    entry.repo,
    entry.package,
    entry.identity,
    entry.id
  ].map(v => String(v || '').toLowerCase());
  return tokens.every(token => fields.some(field => field.includes(token)));
}

function workbenchProjection(entry, locale = 'zh-CN') {
  const isEn = /^en/i.test(String(locale || ''));
  const displayName = text(isEn ? (entry.nameEn || entry.name || entry.id) : (entry.name || entry.nameEn || entry.id), 200) || entry.id;
  const rawSummary = (entry.category ? `[${entry.category}] ` : '') + (entry.description || '');
  const summary = text(rawSummary, 500);
  const sourceUrl = safeHttpsUrl(entry.href);
  const cleanVersion = text(entry.version, 90).replace(/^v/i, '');
  const owner = entry.repo && entry.repo.includes('/') ? text(entry.repo.split('/')[0], 120) : '';
  return {
    id: entry.id,
    kind: 'workbench',
    displayName,
    summary,
    verified: entry.source === 'official',
    deprecated: false,
    installs: integer(entry.stats?.installs ?? entry.installs),
    sourceUrl,
    license: cleanVersion ? `v${cleanVersion}` : '',
    ...(owner ? { author: { name: owner, url: sourceUrl } } : {})
  };
}

function buildWorkbenchDetail(entry, locale = 'zh-CN') {
  const item = workbenchProjection(entry, locale);
  const isEn = /^en/i.test(String(locale || ''));
  const lines = [`# ${item.displayName}`];
  if (item.summary) lines.push('', item.summary);
  const meta = [];
  if (entry.category) meta.push(isEn ? `- **Category**: ${entry.category}` : `- **分类**: ${entry.category}`);
  if (item.license) meta.push(isEn ? `- **Version**: ${item.license}` : `- **版本**: ${item.license}`);
  if (entry.repo) meta.push(isEn ? `- **Repository**: ${entry.repo}` : `- **仓库**: ${entry.repo}`);
  if (item.sourceUrl) meta.push(isEn ? `- **Source**: ${item.sourceUrl}` : `- **项目主页**: ${item.sourceUrl}`);
  if (meta.length) lines.push('', ...meta);
  const previewUrl = safeHttpsUrl(entry.preview?.url);
  if (previewUrl) {
    lines.push('', `![${entry.preview?.alt || item.displayName}](${previewUrl})`);
  }
  lines.push(
    '',
    isEn ? '## Usage in Bot Studio' : '## 在 Bot Studio 中使用',
    isEn
      ? 'Click Install to bind this Workbench descriptor to the current Bot. It will appear immediately in the right-rail Workbench panel and visual stage (`🎨 Open UI`) without executing external scripts.'
      : '点击安装后，该工作台将立即绑定到当前 Bot，并在右侧「工作台」与「🎨 展开界面」中展示，可随时发送到对话协同处理；不会执行外部安装或构建脚本。'
  );
  return {
    ...item,
    readmeMarkdown: lines.join('\n').slice(0, 80000),
    readmeLocale: isEn ? 'en' : 'zh-CN',
    readmeMachineTranslated: false,
    availableLocales: ['zh-CN', 'en']
  };
}

function projectInstalledWorkbenchesToPanels(installedWorkbenches) {
  if (!Array.isArray(installedWorkbenches)) return [];
  return installedWorkbenches
    .filter(wb => wb && typeof wb.id === 'string' && isWorkbenchId(wb.id))
    .map(wb => ({
      id: wb.id,
      title: text(wb.displayName, 200) || wb.id,
      kind: 'workbench',
      description: text(wb.summary, 500),
      version: text(wb.version, 64),
      category: text(wb.category, 60),
      sourceUrl: safeHttpsUrl(wb.sourceUrl),
      verified: wb.verified === true,
      actions: [],
      fields: []
    }));
}

const CURATED_WORKBENCH_FALLBACK = Object.freeze([
  {
    repo: '1445688048/dsh-upcv-workspace',
    name: '求职工作台',
    nameEn: 'Job Search Workbench',
    description: '在本机管理简历、模拟面试与岗位检索：14 套简历模板、题库复盘、JD 对齐，并可通过 DSH 会话采集真实岗位；AI 走宿主模型，数据保存在本机。',
    category: '效率',
    version: '0.25.5',
    source: 'official',
    href: 'https://github.com/1445688048/dsh-upcv-workspace',
    host: 'dataelem',
    identity: 'wb-1445688048-dsh-upcv-workspace',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/1445688048/dsh-upcv-workspace/main/docs/screenshots/03-editor.png',
      width: 1600,
      height: 900,
      alt: '求职工作台 截图 1'
    }
  },
  {
    repo: 'aloneatwar/dsh-explainroo',
    name: 'Explainroo 讲解视频工作台',
    nameEn: 'Explainroo Video Workbench',
    description: '在 DSH 原生对话中创作讲稿，逐场预览和编辑画面，并导出讲解视频或分镜图。',
    category: '内容',
    version: '0.8.2',
    source: 'official',
    href: 'https://github.com/AloneAtWar/dsh-explainroo',
    host: 'dataelem',
    identity: 'wb-aloneatwar-dsh-explainroo',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/AloneAtWar/dsh-explainroo/ecc0076ec820d345dbb7e567d839dbb806f4047c/.github/screenshots/workbench.jpg',
      width: 904,
      height: 905,
      alt: 'Explainroo 讲解视频工作台 截图 1'
    }
  },
  {
    repo: 'andoaidlaksldk/dsh-mind-workbench',
    name: 'DSH 思维导图工作台',
    nameEn: 'DSH Mind Workbench',
    description: '在 DSH Desktop 里创建、编辑与导出思维导图：完整画布支持节点操作、主题、结构、图标、关联线、概要、外框、标记、待办、公式、演示模式、大纲、小地图、水印与搜索替换，并提供导图文件（.smm，可再次导入）、图片（PNG）、SVG、PDF、Markdown、XMind、Txt、JSON 八种导出格式；文档保存在 DSH 数据目录，并可在会话中让 Agent 直接读写成导图。',
    category: '效率',
    version: '1.0.15',
    source: 'official',
    href: 'https://github.com/andoaidlaksldk/dsh-mind-workbench',
    host: 'dataelem',
    identity: 'wb-andoaidlaksldk-dsh-mind-workbench',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/andoaidlaksldk/dsh-mind-workbench/screenshots/docs/screenshots/overview.png',
      width: 1600,
      height: 900,
      alt: 'DSH 思维导图工作台 截图 1'
    }
  },
  {
    repo: 'andoaidlaksldk/dshdrawworkbench',
    name: 'DSH 画板',
    nameEn: 'DSH Draw Workbench',
    description: '在 DSH Desktop 里画流程图、架构图、思维导图与手绘草图：形状与连线（直线、肘线、曲线）、画笔与橡皮擦、插入图片、Mermaid 与 Markdown 转画板，导出 PNG / SVG 图片与 .drawnix 文件；多块画板保存在 DSH 数据目录，并可在会话里让 Agent 直接读写成画板。',
    category: '效率',
    version: '1.0.5',
    source: 'official',
    href: 'https://github.com/andoaidlaksldk/DSHDrawWorkbench',
    host: 'dataelem',
    identity: 'wb-andoaidlaksldk-dshdrawworkbench',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/andoaidlaksldk/DSHDrawWorkbench/main/docs/screenshots/overview.png',
      width: 1600,
      height: 900,
      alt: 'DSH 画板 截图 1'
    }
  },
  {
    repo: 'beianbai/cross-platform-account-dashboard',
    name: '跨平台账号看板',
    nameEn: 'Cross-platform Account Dashboard',
    description: '通过 Chrome、Edge、Firefox 或 macOS Safari 连接器，在本地查看小红书、抖音、哔哩哔哩和 X 的账号指标、每日趋势与累计作品库，支持定时同步及取消后继续。',
    category: '运营',
    version: '0.8.6',
    source: 'official',
    href: 'https://github.com/beianbai/cross-platform-account-dashboard',
    host: 'dataelem',
    identity: 'wb-beianbai-cross-platform-account-dashboard',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/beianbai/cross-platform-account-dashboard/main/assets/market-demo-overview.png',
      width: 1600,
      height: 1000,
      alt: '跨平台账号看板 截图 1'
    }
  },
  {
    repo: 'caisiyang123/llm-api-perf-workbench',
    name: '大模型 API 质量台',
    nameEn: 'LLM API Quality Workbench',
    description: '本地压测大模型 API 的 TTFT、TPOT、RPS、并发曲线、P99 与 SLO 边界；双端点一致性校验、10 个标准质量抽查方案、计费与混推理审计。',
    category: '开发',
    version: '1.3.2',
    source: 'official',
    href: 'https://github.com/caisiyang123/llm-api-perf-workbench',
    host: 'dataelem',
    identity: 'wb-caisiyang123-llm-api-perf-workbench',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/caisiyang123/llm-api-perf-workbench/main/docs/images/overview.png',
      width: 1600,
      height: 757,
      alt: '大模型 API 质量台 截图 1'
    }
  },
  {
    repo: 'cinderzhan/bianqu-workbench',
    name: '编曲工作台',
    nameEn: '',
    description: '随手记录旋律动机、和声走向与歌词片段的编曲灵感库，支持搜索、类型与标签筛选和归档，需要时可打开 AI 对话继续创作。',
    category: '内容',
    version: '0.1.1',
    source: 'official',
    href: 'https://github.com/cinderzhan/bianqu-workbench',
    host: 'dataelem',
    identity: 'wb-cinderzhan-bianqu-workbench',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/cinderzhan/bianqu-workbench/main/docs/images/overview.webp',
      width: 2419,
      height: 1733,
      alt: '编曲工作台 截图 1'
    }
  },
  {
    repo: 'cinderzhan/dsh-bid-workbench',
    name: '投标作战室',
    nameEn: 'Bid Management Workbench',
    description: '对齐招标要求与内部证据，集中管理合规矩阵、阻断风险、待决策事项和 48 小时行动计划。',
    category: '效率',
    version: '0.1.0',
    source: 'official',
    href: 'https://github.com/cinderzhan/dsh-bid-workbench',
    host: 'dataelem',
    identity: 'wb-cinderzhan-dsh-bid-workbench',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/cinderzhan/dsh-bid-workbench/main/docs/images/overview.png',
      width: 1600,
      height: 900,
      alt: '投标作战室 截图 1'
    }
  },
  {
    repo: 'cinderzhan/dsh-contract-review-workbench',
    name: '合同审核工作台',
    nameEn: 'Contract Review Workbench',
    description: '上传合同，选择规则与模型，查看 AI 审核问题，逐条对比修订建议；历史文档保存在本机。',
    category: '效率',
    version: '0.3.10',
    source: 'official',
    href: 'https://github.com/cinderzhan/dsh-contract-review-workbench',
    host: 'dataelem',
    identity: 'wb-cinderzhan-dsh-contract-review-workbench',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/cinderzhan/dsh-contract-review-workbench/main/docs/screenshots/comparison.jpg',
      width: 1512,
      height: 887,
      alt: '合同审核工作台 截图 1'
    }
  },
  {
    repo: 'cinderzhan/dsh-media-workbench',
    name: '内容运营工作台',
    nameEn: 'Content Operations Workbench',
    description: '管理选题、达人、Campaign 和营销日历，汇总各平台发布数据，四窗口布局中保留原生会话。',
    category: '内容',
    version: '0.12.6',
    source: 'official',
    href: 'https://github.com/cinderzhan/dsh-media-workbench',
    host: 'dataelem',
    identity: 'wb-cinderzhan-dsh-media-workbench',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/cinderzhan/dsh-media-workbench/main/docs/screenshots/media-overview.png',
      width: 1440,
      height: 900,
      alt: '内容运营工作台 截图 1'
    }
  },
  {
    repo: 'cinderzhan/dsh-zhuangxiu-workbench',
    name: '装修工作台',
    nameEn: 'Renovation Workbench',
    description: '在本机管理装修施工进度、统一待办、预算明细与灵感图片，支持 JSON/CSV 备份和按需展开 DSH 原生对话。',
    category: '效率',
    version: '0.3.1',
    source: 'official',
    href: 'https://github.com/cinderzhan/dsh-zhuangxiu-workbench',
    host: 'dataelem',
    identity: 'wb-cinderzhan-dsh-zhuangxiu-workbench',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/cinderzhan/dsh-zhuangxiu-workbench/main/docs/images/overview.jpg',
      width: 2442,
      height: 1336,
      alt: '装修工作台 截图 1'
    }
  },
  {
    repo: 'codesstar/dsh-bidread',
    name: '招标文件解读',
    nameEn: 'Tender Document Reader',
    description: '读取一个招标项目的全套资料，解读项目速览、补遗变更、废标风险、评分办法和材料清单，每条结论标注原文出处并可点回原页核对。',
    category: '效率',
    version: '0.3.0',
    source: 'official',
    href: 'https://github.com/codesstar/dsh-bidread',
    host: 'dataelem',
    identity: 'wb-codesstar-dsh-bidread',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/codesstar/dsh-bidread/main/docs/images/01-risks.png',
      width: 1743,
      height: 994,
      alt: '招标文件解读 截图 1'
    }
  },
  {
    repo: 'dadawre/dsh-desktop-run-lens',
    name: '运行透视',
    nameEn: 'Run Lens',
    description: '在 DSH Desktop 里把整段 agent 运行过程画成一张可缩放、可下钻的全景图：所有回合连成一条主链，工具调用与子代理（含嵌套层级）默认全部并入同一张图，并支持会话与时间线视图、按需加载完整内容、丝滑思考与思路偏离对照。',
    category: '开发',
    version: '0.5.6',
    source: 'official',
    href: 'https://github.com/dadawre/dsh-desktop-run-lens',
    host: 'dataelem',
    identity: 'wb-dadawre-dsh-desktop-run-lens',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/dadawre/dsh-desktop-run-lens/03872b41f4408d22dd2111ed8015b5cecb5b89f3/docs/images/overview.png',
      width: 2062,
      height: 1118,
      alt: '运行透视 截图 1'
    }
  },
  {
    repo: 'dataelement/dsh-ming-life',
    name: '玄学人生工作台',
    nameEn: 'Chinese Divination Workbench',
    description: '本地排演八字、紫微斗数、六爻、梅花易数与黄历，由 DSH 基于盘面事实和规则信号生成并写回解读。',
    category: '其他',
    version: '0.1.3',
    source: 'official',
    href: 'https://github.com/dataelement/dsh-ming-life',
    host: 'dataelem',
    identity: 'wb-dataelement-dsh-ming-life',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/dataelement/dsh-ming-life/main/docs/screenshots/reveal.png',
      width: 1440,
      height: 1000,
      alt: '玄学人生工作台 截图 1'
    }
  },
  {
    repo: 'dataelement/dsh-site-selection',
    name: '门店选址',
    nameEn: 'Store Location Selection',
    description: '在真实三维城市地图上比较候选点位、评分依据和周边铺源，并记录踩点与选址决策。',
    category: '运营',
    version: '1.2.2',
    source: 'official',
    href: 'https://github.com/dataelement/dsh-site-selection',
    host: 'dataelem',
    identity: 'wb-dataelement-dsh-site-selection',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/dataelement/dsh-site-selection/main/docs/screenshots/site-map.png',
      width: 1440,
      height: 900,
      alt: '门店选址 截图 1'
    }
  },
  {
    repo: 'gjz18342624299-arch/dsh-content-workbench',
    name: '自媒体内容创作工作台',
    nameEn: 'Social Media Content Workbench',
    description: '左侧管理选题、平台稿件与素材库，右侧把写作任务连同上下文交给 DSH 对话完成；支持公众号图文、小红书笔记、短视频脚本、知乎回答四种格式，含版本留档与发布数据复盘。',
    category: '内容',
    version: '0.2.1',
    source: 'official',
    href: 'https://github.com/gjz18342624299-arch/dsh-content-workbench',
    host: 'dataelem',
    identity: 'wb-gjz18342624299-arch-dsh-content-workbench',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/gjz18342624299-arch/dsh-content-workbench/main/docs/screenshots/overview.png',
      width: 1600,
      height: 900,
      alt: '自媒体内容创作工作台 截图 1'
    }
  },
  {
    repo: 'gjz18342624299-arch/dsh-contract-review-studio',
    name: '合同版本审查台',
    nameEn: 'Contract Revision Studio',
    description: '管理企业审查模板版本和合同回稿，并排比对 Word 原件与工作稿，恢复历史快照并导出交付文件。',
    category: '效率',
    version: '0.10.5',
    source: 'official',
    href: 'https://github.com/gjz18342624299-arch/dsh-contract-review-studio',
    host: 'dataelem',
    identity: 'wb-gjz18342624299-arch-dsh-contract-review-studio',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/gjz18342624299-arch/dsh-contract-review-studio/c291258a31a5ebb1ceaf6064eaec07d7e9a872f2/docs/images/desktop-projects-0.10.5.png',
      width: 2880,
      height: 1708,
      alt: '合同版本审查台 截图 1'
    }
  },
  {
    repo: 'gjz18342624299-arch/dsh-huaxue-workbench',
    name: '花少2 · 花学工作台',
    nameEn: 'Huashao 2 · Huaxue Workbench',
    description: '七位花学旅伴陪你工作、聊天与借个嘴：在原生会话中按角色聊天、同会话切换旅伴，并提供「第八位嘉宾」情境续演游戏。',
    category: '其他',
    version: '0.4.0-rc.1',
    source: 'official',
    href: 'https://github.com/gjz18342624299-arch/dsh-huaxue-workbench',
    host: 'dataelem',
    identity: 'wb-gjz18342624299-arch-dsh-huaxue-workbench',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/gjz18342624299-arch/dsh-huaxue-workbench/775e75cd15891417ca23ee42b85e66ea51325c37/docs/screenshots/member-picker.jpg',
      width: 1375,
      height: 1117,
      alt: '花少2 · 花学工作台 截图 1'
    }
  },
  {
    repo: 'gjz18342624299-arch/dsh-seo-geo-workbench',
    name: 'SEO/GEO 监测工作台',
    nameEn: 'SEO/GEO Monitoring Workbench',
    description: '采集 AI 平台对问题集的真实回答并核对品牌证据，导入和分析 SEO 数据，生成固定版本、可追溯的行动报告；行动页按最新报告延续 P0/P1/P2 行动与复测目标，浏览器采集通过随包扩展在用户已登录的浏览器中完成。',
    category: '运营',
    version: '0.16.8',
    source: 'official',
    href: 'https://github.com/gjz18342624299-arch/dsh-seo-geo-workbench',
    host: 'dataelem',
    identity: 'wb-gjz18342624299-arch-dsh-seo-geo-workbench',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/gjz18342624299-arch/dsh-seo-geo-workbench/main/docs/screenshots/collect.png',
      width: 1440,
      height: 1000,
      alt: 'SEO/GEO 监测工作台 截图 1'
    }
  },
  {
    repo: 'gjz18342624299-arch/dsh-shopping-workbench',
    name: '双11省钱情报局',
    nameEn: 'Double 11 Shopping Planner',
    description: '汇总公开促销线索，结合购物需求生成平台与时间建议，管理购买安排，并支持原生对话和日历导出。',
    category: '调研',
    version: '0.33.0',
    source: 'official',
    href: 'https://github.com/gjz18342624299-arch/dsh-shopping-workbench',
    host: 'dataelem',
    identity: 'wb-gjz18342624299-arch-dsh-shopping-workbench',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/gjz18342624299-arch/dsh-shopping-workbench/main/docs/screenshots/overview-v0330.png',
      width: 1635,
      height: 946,
      alt: '双11省钱情报局 截图 1'
    }
  },
  {
    repo: 'mehrocc/dsh-meeting-workspace',
    name: '会议纪要工作台',
    nameEn: 'Meeting Workspace',
    description: '在 DSH Desktop 中安排会议、采集录音与逐字稿，使用已配置的 AI 整理纪要、检索原文并跟进行动事项。',
    category: '效率',
    version: '0.16.22',
    source: 'official',
    href: 'https://github.com/mehrocc/dsh-meeting-workspace',
    host: 'dataelem',
    identity: 'wb-mehrocc-dsh-meeting-workspace',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/mehrocc/dsh-meeting-workspace/main/docs/images/overview.png',
      width: 2560,
      height: 1500,
      alt: '会议纪要工作台 截图 1'
    }
  },
  {
    repo: 'mfanoffice/text2demo',
    name: '文案转演示素材工作台',
    nameEn: 'Text to Demo Workbench',
    description: '把一段口播文案拆成分镜，生成可逐步入场的演示动画，并出视频标题、标签与文生图三比例封面；本地校验越界/字幕区/动画，支持 8 种视觉主题。',
    category: '内容',
    version: '1.0.13',
    source: 'official',
    href: 'https://github.com/mfanoffice/text2demo',
    host: 'dataelem',
    identity: 'wb-mfanoffice-text2demo',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/mfanoffice/text2demo/main/docs/screenshots/overview.webp',
      width: 2880,
      height: 1628,
      alt: '文案转演示素材工作台 截图 1'
    }
  },
  {
    repo: 'oil-oil/dsh-oil-creator',
    name: 'Oil 内容创作工作台',
    nameEn: '',
    description: '管理本地视频内容、脚本、字幕、封面和发布状态，通过原生会话推进创作流程。',
    category: '内容',
    version: '0.2.1',
    source: 'official',
    href: 'https://github.com/oil-oil/dsh-oil-creator',
    host: 'dataelem',
    identity: 'wb-oil-oil-dsh-oil-creator',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/oil-oil/dsh-oil-creator/main/docs/images/workbench-overview.jpg',
      width: 2614,
      height: 1696,
      alt: 'Oil 内容创作工作台 截图 1'
    }
  },
  {
    repo: 'oliverliy/projecthub',
    name: '项目总控台',
    nameEn: '',
    description: '把同时在跑的多个项目按模块集中管理：状态、进度、待跟进与 DDL 风险一屏看完，内置概览、模块看板、状态看板、列表、日历、时间线、待跟进七个看板维度，并支持用自然语言增删改查项目——增删改先生成可读的变更清单，确认后才写入，且可一步撤销。',
    category: '效率',
    version: '1.0.1',
    source: 'official',
    href: 'https://github.com/OliverLiy/projectHub',
    host: 'dataelem',
    identity: 'wb-oliverliy-projecthub',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/OliverLiy/projectHub/master/docs/images/overview.png',
      width: 2882,
      height: 1960,
      alt: '项目总控台 截图 1'
    }
  },
  {
    repo: 'sara2398/xiaohongshu-note-workbench',
    name: '小红书笔记创作',
    nameEn: 'Xiaohongshu Note Studio',
    description: '根据主题和素材生成小红书笔记的标题、正文与话题标签，并支持编辑、保存和复制定稿。',
    category: '内容',
    version: '0.1.1',
    source: 'official',
    href: 'https://github.com/sara2398/xiaohongshu-note-workbench',
    host: 'dataelem',
    identity: 'wb-sara2398-xiaohongshu-note-workbench',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/sara2398/xiaohongshu-note-workbench/main/docs/images/overview.png',
      width: 1920,
      height: 1020,
      alt: '小红书笔记创作 截图 1'
    }
  },
  {
    repo: 'wisdomqin/product-update-tracker',
    name: '产品更新追踪',
    nameEn: 'Product Update Tracker',
    description: '每天追踪 GitHub 仓库和公开网页的内容变化，以月历和中文日报集中呈现多个产品的更新。',
    category: '调研',
    version: '0.4.10',
    source: 'official',
    href: 'https://github.com/wisdomqin/product-update-tracker',
    host: 'dataelem',
    identity: 'wb-wisdomqin-product-update-tracker',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/wisdomqin/product-update-tracker/main/docs/images/overview.webp',
      width: 1683,
      height: 947,
      alt: '产品更新追踪 截图 1'
    }
  },
  {
    repo: 'xyb-openharness-dsh-plugins/find-museum',
    name: '寻馆',
    nameEn: 'Museum Atlas',
    description: '发现目的地及周边博物馆，收藏美食与景点，编排多日路线，导出路书或交给原生 Agent 继续完善。',
    category: '其他',
    version: '0.2.9',
    source: 'official',
    href: 'https://github.com/xyb-openharness-dsh-plugins/find-museum',
    host: 'dataelem',
    identity: 'wb-xyb-openharness-dsh-plugins-find-museum',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/xyb-openharness-dsh-plugins/find-museum/24d2aa7de6659c3341b2a708ef70a4c43e048236/demo/full/overview-0.2.4.jpg',
      width: 1958,
      height: 1101,
      alt: '寻馆 截图 1'
    }
  },
  {
    repo: 'zhaoweicmd/lawdesktop',
    name: '律案工作台',
    nameEn: 'LawCase Workbench',
    description: '把法律材料整理成可追溯的台账：材料版本、事实出处、条款级审核意见、五道验收与交付包，法律判断仍由律师作出。',
    category: '效率',
    version: '2.58.1',
    source: 'official',
    href: 'https://github.com/zhaoweicmd/lawdesktop',
    host: 'dataelem',
    identity: 'wb-zhaoweicmd-lawdesktop',
    package: '',
    preview: {
      url: 'https://raw.githubusercontent.com/zhaoweicmd/lawdesktop/main/docs/images/01-overview.png',
      width: 1600,
      height: 900,
      alt: '律案工作台 截图 1'
    }
  }
]);

module.exports = {
  DEFAULT_WORKBENCH_INDEX_URL,
  WORKBENCH_CACHE_TTL_MS,
  CURATED_WORKBENCH_FALLBACK,
  isWorkbenchId,
  safeHttpsUrl,
  normalizeWorkbenchEntries,
  workbenchMatchesQuery,
  workbenchProjection,
  buildWorkbenchDetail,
  projectInstalledWorkbenchesToPanels
};
