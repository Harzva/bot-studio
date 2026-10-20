# 应用目录 Logo 来源与接入状态

本轮应用目录包含27个服务，每个服务使用本地独立标志。Telegram保留现有桌面渠道设置；微信ClawBot与飞书保留现有自建节点指南；其余24项明确标为“待接入”，展开后提供官方开发文档。Logo存在不表示OpenBot已完成该连接器、OAuth授权或账号连接。

## 资产来源与许可

- [Simple Icons](https://github.com/simple-icons/simple-icons) 固定npm16.35.0，CC0-1.0；形状保持，使用上游公布的品牌色填充单色字形。完整文本随资产保存为SIMPLE-ICONS-LICENSE.txt。
- [SVGL](https://github.com/pheralb/svgl) 固定提交f9b726cee1d1f3c697a18c880185e89d9a55bb70，MIT；Microsoft与Slack标志保留上游路径和渐变，静态style声明转换为等价SVG呈现属性。完整文本为SVGL-LICENSE.txt。
- [Ant Design Icons](https://github.com/ant-design/ant-design-icons) 固定@ant-design/icons-svg4.6.0，MIT；钉钉与QQ字形使用本地SVG，完整文本为ANT-DESIGN-LICENSE.txt。
- 飞书使用[飞书/Lark官网](https://www.larksuite.com/en_sg/)实际声明的PNG站点图标，字节保持。其著作权及商标权属于品牌权利人，不按OpenBot或图标库的开源许可证重新许可。
- 阿里云盘使用[alipan.com](https://www.alipan.com/)公开的官方512×512 apple-touch PNG；百度网盘使用[pan.baidu.com](https://pan.baidu.com/)公开的官方32×32 favicon；夸克网盘使用[pan.quark.cn](https://pan.quark.cn/)公开的官方64×64 favicon。百度与夸克的 ICO 在构建前转为本地 PNG，像素不改，运行时不请求图标源站；著作权及商标权属于相应品牌权利人，不按 OpenBot 许可重新许可。

以上商标用于识别服务，相关商标权保留；显示标志不表示品牌关联或官方背书。图标库许可证不授予第三方商标权。

所有资源均保存在renderer/assets/app-logos/，运行时不请求图标CDN。manifest.json记录每项固定来源、来源字节SHA256、实际打包字节SHA256与修改说明。SVG经过XML解析及静态元素/属性检查，禁用脚本、事件处理、外部引用和可执行内容；仅保留内部渐变引用。

## 每项来源

| 应用 | 本地文件 | 固定来源 | 许可 |
| --- | --- | --- | --- |
| Telegram | telegram.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/telegram.svg) | CC0-1.0 |
| 微信 ClawBot | weixin.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/wechat.svg) | CC0-1.0 |
| 飞书 | feishu.png | [official Lark/Feishu site icon retrieved 2026-10-19](https://p16-hera-overseas.larksuitecdn.com/tos-mya-i-lojyj5t9n9/9b87226605154fb7b8141a9c94de22e9.png~tplv-lojyj5t9n9-origin.image) | Official brand asset; trademark/copyright retained by owner |
| 钉钉 | dingtalk.svg | [@ant-design/icons-svg@4.6.0](https://cdn.jsdelivr.net/npm/@ant-design/icons-svg@4.6.0/inline-svg/outlined/dingding.svg) | MIT |
| QQ | qq.svg | [@ant-design/icons-svg@4.6.0](https://cdn.jsdelivr.net/npm/@ant-design/icons-svg@4.6.0/inline-svg/outlined/qq.svg) | MIT |
| Slack | slack.svg | [pheralb/svgl@f9b726cee1d1f3c697a18c880185e89d9a55bb70](https://raw.githubusercontent.com/pheralb/svgl/f9b726cee1d1f3c697a18c880185e89d9a55bb70/static/library/slack.svg) | MIT |
| Discord | discord.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/discord.svg) | CC0-1.0 |
| Microsoft Teams | teams.svg | [pheralb/svgl@f9b726cee1d1f3c697a18c880185e89d9a55bb70](https://raw.githubusercontent.com/pheralb/svgl/f9b726cee1d1f3c697a18c880185e89d9a55bb70/static/library/microsoft-teams.svg) | MIT |
| Notion | notion.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/notion.svg) | CC0-1.0 |
| Obsidian | obsidian.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/obsidian.svg) | CC0-1.0 |
| GitHub | github.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/github.svg) | CC0-1.0 |
| GitLab | gitlab.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/gitlab.svg) | CC0-1.0 |
| Google Drive | google-drive.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/googledrive.svg) | CC0-1.0 |
| Gmail | gmail.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/gmail.svg) | CC0-1.0 |
| Google Calendar | google-calendar.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/googlecalendar.svg) | CC0-1.0 |
| Outlook | outlook.svg | [pheralb/svgl@f9b726cee1d1f3c697a18c880185e89d9a55bb70](https://raw.githubusercontent.com/pheralb/svgl/f9b726cee1d1f3c697a18c880185e89d9a55bb70/static/library/microsoft-outlook.svg) | MIT |
| OneDrive | onedrive.svg | [pheralb/svgl@f9b726cee1d1f3c697a18c880185e89d9a55bb70](https://raw.githubusercontent.com/pheralb/svgl/f9b726cee1d1f3c697a18c880185e89d9a55bb70/static/library/microsoft-onedrive.svg) | MIT |
| Microsoft 365 | microsoft-365.svg | [pheralb/svgl@f9b726cee1d1f3c697a18c880185e89d9a55bb70](https://raw.githubusercontent.com/pheralb/svgl/f9b726cee1d1f3c697a18c880185e89d9a55bb70/static/library/microsoft-office.svg) | MIT |
| Todoist | todoist.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/todoist.svg) | CC0-1.0 |
| Dropbox | dropbox.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/dropbox.svg) | CC0-1.0 |
| Zoom | zoom.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/zoom.svg) | CC0-1.0 |
| Linear | linear.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/linear.svg) | CC0-1.0 |
| Jira | jira.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/jira.svg) | CC0-1.0 |
| Figma | figma.svg | [simple-icons@16.35.0](https://cdn.jsdelivr.net/npm/simple-icons@16.35.0/icons/figma.svg) | CC0-1.0 |
| 阿里云盘 | aliyundrive.png | [alipan.com 官方 apple-touch PNG](https://img.alicdn.com/imgextra/i2/O1CN01DOYcs71v3B6bOemVM_!!6000000006116-2-tps-512-512.png) | Official brand asset; trademark/copyright retained by owner |
| 百度网盘 | baidu-netdisk.png | [pan.baidu.com 官方 favicon](https://nd-static.bdstatic.com/m-static/wp-brand/favicon.ico) | Official brand asset; trademark/copyright retained by owner |
| 夸克网盘 | quark-drive.png | [pan.quark.cn 官方 favicon](https://pan.quark.cn/favicon.ico) | Official brand asset; trademark/copyright retained by owner |

## 维护与验收

目录定义与安装API彼此独立。新增连接器需要独立实现与授权验收，完成后再调整supportLevel；不能仅更改状态文字把待接入项变成已连接。前三个原卡片的控件、指南和事件处理保持，由App既有流程提供真实状态。mount只追加缺少的待接入卡片，重复调用不重复创建，applyExistingLogos只替换前三项的装饰图标。

新增资产或更新版本时，重新固定上游版本、保留许可与SHA256，并验证浅/深色和离线加载。官方开发文档使用HTTPS链接；2026-10-19对公开文档做过无凭据HEAD检查，部分站点网络不可达，不把网络可达性或文档存在当成已接入。

历史目录验证（2026-10-19，24项）：目录/接入状态/资产摘要/SVG安全/许可/官方链接域名/无副作用加载7项Node测试通过；隔离Electron内24个真实img.decode()全部通过。Ant Design的inline SVG起初缺少独立文件所需xmlns，导致钉钉/QQ不能解码，已补齐并重算manifest；静态测试同时加入根namespace检查。飞书官方PNG实际700×700、字节未改。运行时加载验证不表示第三方账号或连接器已授权。
