# Android 与 Mac 的局域网 HTTPS 联调

最新汇总见[手机联动实测矩阵](phone-link-status.md)：历史真机USB交办与LAN配对分别已通过，新版扫码后的真实LAN交办仍待验收，不能将独立预览资料当作日常Mac App账号。

这一入口复用现有 Node、Hub 设备授权和手机页面。它是独立开发原型，不是已安装 Mac App 的账号同步，也不是生产安装器。当前代码支持显式 IPv4 HTTPS；真实手机的最终状态见 [WORKLOG.md](WORKLOG.md) 与验收回执，不能把同网段或 ping 成功当作 HTTPS 已通过。

## Mac 准备

手机与 Mac 连接同一局域网。确定 Mac 的实际 IPv4；访客 Wi-Fi、校园网的设备隔离可能阻止互访。Node 始终只在 Mac 回环监听，只有 Hub 的明确 HTTPS 地址对局域网开放；不自动使用 0.0.0.0，不开放模型密钥或 Node 管理凭据。

用仓库外的私有目录生成开发 CA 和单地址服务器证书：

```bash
mkdir -p -m 700 "$HOME/.local/share/openbot/ca-export"
npm run android:certificate -- \
  --dir "$HOME/.local/share/openbot/lan-tls" --host 192.168.1.20 \
  --export-ca "$HOME/.local/share/openbot/ca-export/OpenBot-CA.cer"
npm run android:preview -- --home "$HOME/.local/share/openbot/lan-preview" \
  --hub-source /path/to/hub-worktree \
  --node-port 14729 --hub-port 14829 --hub-host 192.168.1.20 \
  --tls-cert "$HOME/.local/share/openbot/lan-tls/server-chain.pem" \
  --tls-key "$HOME/.local/share/openbot/lan-tls/server-key.pem"
```

目录须为0700，证书和私钥文件0600；工具校验实际证书链、地址、用途、日期和密钥匹配。默认叶证书7天、开发 CA31天。已有有效材料只读复用；地址变化、证书过期、未知或残缺目录明确拒绝，不自动覆盖。开发证书不是生产证书；正式部署可使用受系统信任的证书，当前专用开发加载器只接收自己的两级开发链。

既有 home 的 issuer（协议、IP、端口）绑定不变，切换到另一个 issuer 会拒绝，不自动迁移账号。先用新的开发 home；不要让两个进程同写 App userData。旧 USB 与新 LAN home 是不同的开发账号，即使 Bot ID 相同，也不代表同一运行实体或已有桌面数据已同步。

## 手机证书

Mac可先运行 `npm run android:connect -- --home <专用home> --ca <公开CA.pem或.cer>`，统一查看连接地址、手机文件名、可填写名称和配对步骤。该工具实际检查HTTPS，不读取账号密码、不安装信任，也不把Mac可达写成手机验收通过。

当前开发源码会在这个文字入口显示本地二维码；也可加 `--qr-out /绝对路径/connect.html`，在 Mac 浏览器打开新生成的页面让手机扫码。二维码打开相同地址的手机网页版，原设备配对和证书要求保持。USB 回环不作为同 Wi-Fi 二维码入口，Android APK 自动导入地址仍需后续深链适配。详见[紧凑回复与扫码连接](chat-compact-and-phone-qr.md)。

`--export-ca` 会另外导出系统更容易选择的 DER 文件，并返回 `caInstallFile`。导出目录须已存在且0700，必须与签名材料目录分开；同内容只读复用，未知文件拒绝覆盖。

只传公开 CA，不能传 `ca-key.pem` 或 `server-key.pem`。本轮另提供短名 DER `OpenBot-CA.cer`，与 PEM CA 指纹相同，方便系统文件选择器识别。通过 USB 复制文件只是准备材料，后续 HTTPS 数据通道可以走 WLAN。

荣耀手机请进入：**设置 → 安全 → 更多安全设置 → 加密和凭据 → 从存储设备安装 → CA 证书**，在内部存储的“下载 / Download”中选择本次证书。可在设置中搜索“加密和凭据”或“受信任的凭据”。厂商版本菜单可能不同，以设备界面为准。如果系统要求填写“证书名称”，可填写 `OpenBot CA`；证书详情中的真实主题应为 `OpenBot Preview Local CA`，文件名为 `OpenBot-CA.cer`。

不要把“更多 WLAN 设置 → 安装证书”当作系统 HTTPS 信任的完成依据。[荣耀官方](https://www.honor.com/statements/ca-answer/)将该入口说明为 WLAN 证书安装。安装后可按[荣耀的说明](https://www.honor.com/cn/support/content/zh-cn00698555/)在“受信任的凭据 → 用户”中检查；只查看本次 `OpenBot Preview Local CA`，勿删除其他证书。

这项信任由手机用户本人在系统中确认，App 不自动安装，也不会在 SSL 报错时放行。[Android 官方网络配置文档](https://developer.android.com/privacy-and-security/security-config)说明 debug-overrides 可让调试版使用用户安装的 CA；本预览仅在 debug 中启用该策略，正式版需重新审查。联调结束可删除本次 CA 和下载的公钥文件。

若文件选择器看不到证书：确认位于内部存储 Download，而非“最近”；优先选择短名 `.cer` 导出文件。不要改后缀伪装私钥或导入未知证书。文件存在、用户点击安装、系统真正信任，以及 App 正常完成 TLS 是四件事，验收以最后一项为准。

## 连接与授权

1. 在 OpenBot 预览中填写 Mac 输出的完整 `https://IP:PORT`。不要填 `127.0.0.1`，它在手机上指向手机自身。
2. App 通过正常系统证书校验后，从“高级设置”开始设备配对；由已有授权的 Mac 会话批准。
3. 手机与 Mac 应读回该 Hub 授权下同一个主 Bot。初始模型禁用时应显示未配置，不产生空任务。
4. 若要测试真实模型，在专用 Node 私有配置选择命名 profile，并以 `--with-model` 启动；不要复制整份 App 的节点/账号凭据。
5. 断网或结果不明不重发交办；恢复后读原任务。撤销手机授权后应立即拒绝读取与提交。

可复用验收脚本通过 `--ca` 指定公钥 CA，保留正常主机名与证书链验证：

```bash
node scripts/verify-android-pairing.mjs --serial DEVICE_SERIAL \
  --home "$HOME/.local/share/openbot/lan-preview" --out /private/evidence-pair \
  --ca /private/openbot-tls/ca-cert.pem

# 明确的一次真实模型任务，可能产生费用；已有回执的输出目录拒绝重跑。
node scripts/verify-android-chat.mjs --serial DEVICE_SERIAL \
  --home "$HOME/.local/share/openbot/lan-preview" --out /private/evidence-chat \
  --ca /private/openbot-tls/ca-cert.pem --allow-model
```

USB 可保留用于 ADB 操作和截图，但验收应移除本项目 adb reverse、使用实际 LAN 地址，并记录服务端对端为手机 WLAN IP。这样可证明 HTTPS 走 WLAN；它仍不等于物理拔线、Mac 合盖或长期后台已测试。

## 错误提示

| 提示 | 应对 |
| --- | --- |
| 证书不受信任 | 检查是否在系统 CA 入口安装了该 Mac 的 CA，并冷启动 App 重试 |
| 地址与证书不匹配 | 使用 Mac 输出的完整 HTTPS 地址；安装 CA 不能修复地址不符 |
| 证书日期无效 | 校准手机时间或在 Mac 准备新的有效证书 |
| USB 调试连接失败 | 检查本项目 ADB reverse 与回环 Hub |
| Hub 网络不可达 | 检查同网段、隔离网络、Mac 防火墙与 Hub 进程 |

所有 SSL 错误都取消连接；没有“忽略证书”按钮。当前不包含手机 Computer Use 审批、屏幕观看/接管或 PWA 安装承诺。
