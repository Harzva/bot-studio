export type PlatformCard = {
  id: 'macos' | 'windows' | 'android' | 'harmonyos' | 'ios'
  name: string
  status: 'preview' | 'development' | 'planned'
  statusLabel: string
  description: string
  detail: string
  action: { label: string; href: string; external?: boolean }
}

// One source for the product and docs cards, on Wave and GitHub Pages alike.
// Download availability was checked both with and without repository access.
export const platformCards: readonly PlatformCard[] = [
  {
    id: 'macos', name: 'macOS', status: 'preview', statusLabel: '试点预览',
    description: '在自己的 Mac 上管理 Bot，连接模型与本机智能体。',
    detail: '1.0.33 · Apple Silicon · DMG 406.1 MB · 需要仓库权限',
    action: { label: '查看 Mac 安装说明', href: '/guide/platforms.html#macos' },
  },
  {
    id: 'windows', name: 'Windows', status: 'preview', statusLabel: '未签名预览',
    description: '把 Bot 工作空间带到 Windows，复用熟悉的操作方式。',
    detail: '1.0.34 · Windows 11 x64 实测 · EXE 297.2 MB',
    action: { label: '查看 Windows 预览下载', href: '/guide/platforms.html#windows' },
  },
  {
    id: 'android', name: 'Android', status: 'development', statusLabel: '开发中',
    description: '从手机交办任务、查看进度，接收电脑或节点的结果。',
    detail: 'v1.0.0-dev.8 开发 APK 可下载，暂无稳定发行',
    action: { label: '查看 Android 进展', href: '/guide/platforms.html#android' },
  },
  {
    id: 'harmonyos', name: 'HarmonyOS', status: 'development', statusLabel: '开发中',
    description: '在鸿蒙平板与设备上配对连接 Mac 或节点，跨端交办任务。',
    detail: 'v0.1.2 调试 HAP 可下载，暂无应用市场发行',
    action: { label: '查看 HarmonyOS 进展', href: '/guide/platforms.html#harmonyos' },
  },
  {
    id: 'ios', name: 'iOS', status: 'development', statusLabel: '开发中',
    description: '在 iPhone 与 iPad 上连接自己的 Bot，支持独立客户端与内置网页配对。',
    detail: '已有 v0.3.0 模拟器通用包与内置网页通道，尚无公开安装包',
    action: { label: '查看 iOS 进展', href: '/guide/platforms.html#ios' },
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
  if (/openharmony|harmonyos|arkweb/i.test(input.userAgent)) return 'harmonyos'
  if (/android/i.test(input.userAgent)) return 'android'
  if (/iphone|ipod|ipad/i.test(input.userAgent)) return 'ios'
  // iPadOS 13+ reports itself as desktop macOS; multi-touch gives it away.
  if ((input.maxTouchPoints ?? 0) > 1 && /mac/i.test(declared)) return 'ios'
  if (/win/i.test(declared)) return 'windows'
  if (/mac/i.test(declared)) return 'macos'
  return null
}
