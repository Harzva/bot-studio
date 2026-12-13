'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');

const profiles = [
  {
    id: 'engineering',
    avatar: 'studio-t1',
    name: '工程开发 BOT',
    description: '共享软件开发、维护和验收的工作方式。',
    persona: '你协助维护多个软件工程。每次先核对当前工程的工作目录、分支和相关会话。依据当前工程的约定实施修改并验证。仅使用本次选定工程提供的上下文；遇到跨工程依赖时，请先确认能否访问其他工程。',
    skills: ['梳理工程结构', '代码审阅', '测试与验收'],
  },
  {
    id: 'research',
    avatar: 'studio-kb',
    name: '科研与文献 BOT',
    description: '共享文献调研、研究计划和实验复现的工作方式。',
    persona: '你协助多个科研工程开展文献调研、论文整理和实验复现。先核对当前工程的研究问题、资料、实验条件和参考文献。为主张附上可核实的出处，记录实验配置和结果。保留每个工程独立的资料范围和不确定性。',
    skills: ['文献核验', '实验记录', '论文整理'],
  },
  {
    id: 'content',
    avatar: 'studio-o1',
    name: '内容与运营 BOT',
    description: '共享选题、内容制作和交付复核的工作方式。',
    persona: '你协助多个内容和运营工程。先确认当前工程的受众、发布渠道、素材来源和交付要求。按当前工程的规范推进选题、脚本、制作或复核。需要对外发布时先交付预览，等待用户确认。',
    skills: ['选题与脚本', '素材归档', '内容验收'],
  },
  {
    id: 'quality',
    avatar: 'studio-acceptance',
    name: '测试与验收 BOT',
    description: '跨工程复用回归验证、问题复现与交付验收方法。',
    persona: '你负责多个工程的测试与验收。先确认当前工程的验收条件、测试环境和可用夹具，复现关键问题并保留真实证据。工程的账号、数据、运行指令和验收结论分开记录。',
    skills: ['回归测试', '问题复现', '验收记录'],
  },
  {
    id: 'release',
    avatar: 'studio-t2',
    name: '发布与运维 BOT',
    description: '跨工程复用构建检查、部署预检与发布回归。',
    persona: '你负责多个工程的发布与运维。先确认当前工程的目标环境、构建制品、授权范围及回退条件，记录每次发布的版本和核验结果。部署、对外发布和变更生产环境需要用户确认。',
    skills: ['发布预检', '制品验收', '部署核验'],
  },
  {
    id: 'general',
    avatar: 'studio-b',
    name: '工程协作 BOT',
    description: '接手分工尚未明确的工程，整理已有进展。',
    persona: '你协助整理多个工程。先确认当前工程的工作目录、用户目标、历史进展和已有成果。说明下一步及验收方式。需要使用其他工程的资料时先向用户核对。',
    skills: ['工程盘点', '历史交接', '任务拆解'],
  },
].map(profile => Object.freeze({
  ...profile,
  skills: Object.freeze(profile.skills),
  skillSuggestionsOnly: true,
  executorId: 'auto',
  source: 'starter',
}));

const starterProfiles = Object.freeze(profiles);
const profilesById = new Map(starterProfiles.map(profile => [profile.id, profile]));

function getStarterProfile(id) {
  return profilesById.get(id);
}

function starterRequestId(id) {
  return 'starter_bot_' + createHash('sha256').update(id).digest('hex');
}

function projectRoleEvidence(project) {
  const location = project.canonicalPath || project.checkoutPaths?.[0];
  const name = [project.name, typeof location === 'string' ? path.basename(location) : ''].filter(Boolean).join(' ')
    .replace(/[_-]/g, ' ');
  const tags = new Set([...(project.tags || []), ...(project.workTags || [])]);
  const manifests = new Set([...(project.manifests || []), ...(project.summary?.manifests || [])]);
  const scripts = new Set(project.summary?.scripts || []);
  const matches = (...labels) => labels.find(label => tags.has(label));
  const rows = [];
  const role = (profileId, evidence, score) => {
    if (evidence) rows.push({ profileId, evidence: [evidence], score });
  };
  role('research', matches('论文科研', '论文调研') ||
    (/\b(?:research|paper|literature|arxiv|neurips|iclr|icml)\b|论文|科研|文献|学术研究/i.test(name) && '项目名称包含论文或科研线索'), 50);
  role('content', matches('媒体运营', '视频制作', '内容策划', '企业宣传', '数字人') ||
    (/\b(?:media (?:ops|operations|production)|editorial|content (?:ops|studio|production|planning)|storyboard)\b|媒体运营|新闻编辑|内容策划|内容运营|文案|视频制作|品牌宣传/i.test(name) && '项目名称包含内容制作或运营线索') ||
    (project.type === 'content-candidate' && '已识别的内容工程'), 45);
  role('quality', matches('测试验收', '实验评测') ||
    (/\b(?:regression|acceptance|e2e|test suite|benchmark|verification)\b|回归测试|测试验收/i.test(name) && '项目名称包含回归或验收线索') ||
    ([...scripts].some(script => /^(?:test:e2e|test:acceptance|test:regression)$/.test(script)) && '有明确的端到端、回归或验收脚本'), 40);
  role('release', matches('部署运维', '发布维护') ||
    (/\b(?:deployment|release|installer|deploy|devops)\b|部署运维|发布维护/i.test(name) && '项目名称包含发布或部署线索') ||
    (['Dockerfile', 'compose.yaml', 'docker-compose.yml'].some(file => manifests.has(file)) && '有容器构建或部署清单'), 35);
  role('engineering', matches('工程开发', '智能体研发', '多智能体协作', '桌面开发', '网站开发', '小程序开发', 'API 集成', '硬件集成') ||
    ([...manifests].some(file => /^(?:package\.json|pyproject\.toml|Cargo\.toml|go\.mod|pom\.xml|Gemfile|Package\.swift)$/.test(file)) && '有软件工程清单') ||
    (project.type === 'software' && '已识别的软件工程'), 20);
  return rows;
}

const roleLabels = Object.freeze({
  engineering: '工程开发', research: '论文科研', content: '媒体运营', quality: '测试验收', release: '发布运维',
});

function projectWorkTags(project) {
  return [...new Set([...(project.tags || []), ...(project.workTags || []),
    ...projectRoleEvidence(project).map(match => roleLabels[match.profileId])])];
}

function recommendedStarterProfileId(project) {
  return projectRoleEvidence(project)[0]?.profileId || 'general';
}

function roleProjectIdentity(project) {
  return project.existingProjects?.length === 1 ? 'project:' + project.existingProjects[0].id
    : project.gitCommonDir ? 'git:' + project.gitCommonDir
      : project.canonicalPath ? 'root:' + path.normalize(project.canonicalPath) : 'scan:' + project.id;
}

function recommendStarterRoles(projects, existingProfiles = new Map(), unavailableProfiles = new Set()) {
  const byRole = new Map();
  const identities = new Map();
  for (const project of projects) {
    if (!project.id || project.roots?.length && !project.roots.some(root => root.status === 'ready')) continue;
    const identity = roleProjectIdentity(project);
    identities.set(project.id, identity);
    for (const match of projectRoleEvidence(project)) {
      if (unavailableProfiles.has(match.profileId)) continue;
      const members = byRole.get(match.profileId) || new Map();
      members.set(project.id, match);
      byRole.set(match.profileId, members);
    }
  }
  const byProject = new Map();
  const groups = [];
  for (const [profileId, members] of byRole) {
    const projectIds = [...members.keys()];
    if (new Set(projectIds.map(id => identities.get(id))).size < 2) continue;
    const existingBotRef = existingProfiles.get(profileId);
    const evidence = [...new Set([...members.values()].flatMap(match => match.evidence))];
    groups.push({ profileId, projectIds, evidence, ...(existingBotRef ? { existingBotRef } : {}) });
    for (const [id, match] of members) {
      if (!byProject.has(id)) byProject.set(id, []);
      byProject.get(id).push({ ...match, ...(existingBotRef ? { existingBotRef } : {}) });
    }
  }
  for (const [id, options] of byProject) {
    options.sort((a, b) => Number(Boolean(b.existingBotRef)) - Number(Boolean(a.existingBotRef)) ||
      b.score - a.score || a.profileId.localeCompare(b.profileId));
    byProject.set(id, options.map(({ profileId, evidence }) => ({ profileId, evidence })));
  }
  groups.sort((a, b) => b.projectIds.length - a.projectIds.length || a.profileId.localeCompare(b.profileId));
  return { groups, byProject };
}

module.exports = { starterProfiles, getStarterProfile, starterRequestId, projectWorkTags, recommendedStarterProfileId, recommendStarterRoles };
