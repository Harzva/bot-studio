export type PlatformCard = {
  id: 'macos' | 'windows' | 'android' | 'ios'
  name: string
  status: 'preview' | 'development' | 'planned'
  statusLabel: string
  description: string
  detail: string
  action: { label: string; href: string; external?: boolean }
}

// One source for the product and docs cards, on Wave and GitHub Pages alike.
// Public binary state checked against Harzva/openbot releases on 2026-10-21.
// Source-only v0.10.9 and private installed candidates are not download assets.
export const platformCards: readonly PlatformCard[] = [
  {
    id: 'macos', name: 'macOS', status: 'preview', statusLabel: '公开预览',
    description: '在自己的 Mac 上管理 Bot，连接模型与本机智能体。',
    detail: '公开安装包 v0.9.3 · Apple Silicon',
    action: { label: '查看 Mac 预览版下载', href: 'https://github.com/Harzva/openbot/releases/tag/v0.9.3', external: true },
  },
  {
    id: 'windows', name: 'Windows', status: 'planned', statusLabel: '计划中',
    description: '把 Bot 工作空间带到 Windows，复用熟悉的操作方式。',
    detail: '安装包与实机适配待完成',
    action: { label: '查看 Windows 计划', href: '/guide/platforms.html#windows' },
  },
  {
    id: 'android', name: 'Android', status: 'development', statusLabel: '开发中',
    description: '从手机交办任务、查看进度，接收电脑或节点的结果。',
    detail: '已有预览验证，尚无公开安装包',
    action: { label: '查看 Android 进展', href: '/guide/platforms.html#android' },
  },
  {
    id: 'ios', name: 'iOS', status: 'planned', statusLabel: '计划中',
    description: '在 iPhone 上连接自己的 Bot，随时查看工作结果。',
    detail: '客户端与分发渠道规划中',
    action: { label: '查看 iOS 计划', href: '/guide/platforms.html#ios' },
  },
]

// Browser-only hint source for the download center: mark the card that
// matches the visitor's actual system. Unknown systems stay unmarked and
// every card remains visible, so no platform is ever hidden or promoted.
export function detectPlatformId(input: {
  userAgent: string
  platform: string
  maxTouchPoints?: number
  userAgentDataPlatform?: string
}): PlatformCard['id'] | null {
  const declared = input.userAgentDataPlatform || input.platform || ''
  if (/android/i.test(input.userAgent)) return 'android'
  if (/iphone|ipod|ipad/i.test(input.userAgent)) return 'ios'
  // iPadOS 13+ reports itself as desktop macOS; multi-touch gives it away.
  if ((input.maxTouchPoints ?? 0) > 1 && /mac/i.test(declared)) return 'ios'
  if (/win/i.test(declared)) return 'windows'
  if (/mac/i.test(declared)) return 'macos'
  return null
}
