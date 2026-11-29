'use strict';
const providers = Object.freeze([
  { id: 'tierflow', name: 'TierFlow / TierSense', protocol: 'tiersense', logo: 'assets/classifier-logos/tierflow.svg', endpoint: 'https://tierflow.cn/tiersense/v1', model: 'TierSense', capabilities: ['memory', 'routing'], description: '任务难度与上下文压缩／记忆召回建议。需开通 TierSense 权限；不评审成果。', descriptionEn: 'Task difficulty and compression/recall advice. Requires TierSense access; no quality review.' },
  { id: 'custom', name: 'Custom HTTP', protocol: 'custom', logo: 'assets/agent-logos/generic.svg', endpoint: '', model: '', capabilities: ['memory', 'routing', 'quality'], description: '自定义分类服务，需实现 Bot Studio 分类 JSON 协议。', descriptionEn: 'A custom classification service implementing the Bot Studio classification JSON protocol.' }
].map(Object.freeze));
module.exports = { providers };
