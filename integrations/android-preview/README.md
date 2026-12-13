# Bot Studio Android 调试预览

这是实验性的 Android WebView 壳与同源手机页面，需要单独配置 Hub、Android 工具链和设备授权。包名 `com.openbot.preview`、当前版本 `0.9.2-dev.2`，与正式产品分开安装；它不是完整移动端发行版，不附带模型、执行框架或服务器密钥。

## 构建

当前构建已按 macOS arm64 配置。需要 Node.js 22.19+、Python 3、JDK 21、Android SDK Platform 35 与 Build-Tools 35.0.0；不需要 Android Studio、Gradle 或额外移动端框架。

```bash
node integrations/android-preview/build.mjs --out /path/to/private-output
```

输出目录必须只允许本人访问（0700）。默认使用 `~/.local/share/openbot/android-tools/sdk` 与其 `jdk` 子目录，也可显式设置 `ANDROID_SDK_ROOT`、`JAVA_HOME`、`OPENBOT_ANDROID_BUILD_TOOLS`。`OPENBOT_ANDROID_TOOLS` 可改本地工具与签名目录；不会修改全局 PATH 或 Java 安装。

构建先核对配置，再用 `aapt2 → javac → d8 → zipalign → apksigner` 生成 APK，最后验证包名、版本、签名、对齐、实际权限和编译后的网络/备份策略。成功后输出 APK 与脱敏的 `android-build-verification.json`，包含所有 Java/资源文件 SHA-256、APK SHA-256、工具版本和公开的签名证书指纹。失败不发布未验证的 APK。

本地调试签名保存在工具目录的 `signing/`，目录0700，密钥和密码文件0600。口令通过文件提供给 JDK/SDK 工具，不写入命令参数内容、控制台、仓库或 APK。请保留该身份以便覆盖安装，不将它当正式发布签名。

## 安全与连接边界

- 唯一 Android 权限为 `INTERNET`，禁止应用备份；没有相机、存储、辅助功能、设备管理或后台服务权限。
- 默认拒绝明文 HTTP，仅 `127.0.0.1` 与 `localhost` 允许用于 ADB reverse。局域网地址仍需 HTTPS。
- HTTPS 使用正常的证书验证。这份显式 `debuggable` 预览允许用户手动安装并信任调试 CA，不忽略 SSL 错误，也不自动安装 CA；正式发布前必须重新审查并移除调试策略。
- ADB reverse 只证明 USB 联调。撤掉 USB 后通过 LAN 地址完成连接，才能记录为同 Wi-Fi 验收。
- 安装需要用户的 Android 调试授权。先 `adb devices -l`，再显式指定目标与 `--user 0`，不自动操作其他用户或工作资料。

```bash
adb -s DEVICE_SERIAL install --user 0 -r /path/to/openbot-preview-0.9.2-dev.2.apk
```

## 工具来源

SDK 归档依据 [Google SDK 仓库元数据](https://dl.google.com/android/repository/repository2-3.xml)校验，JDK 依据 [Adoptium 官方 API](https://api.adoptium.net/v3/assets/latest/21/hotspot?architecture=aarch64&image_type=jdk&os=mac&vendor=eclipse)的 SHA-256 校验。工具与签名不随仓库或 APK 分发；构建脚本与应用源码沿用项目许可。

## 配套手机页面

`web/` 是本工程独立的手机主 Bot 页面，由 `scripts/android-hub-preview.js` 同源提供。默认显示对话、实际状态与停止；高级入口 `/account` 复用原 Hub 配对/设备管理。`/api/hub/chat/*` 仅凭已有 Hub 设备会话访问，写请求需要 Origin 与 CSRF 校验，不把 Node token 或 API key 交给前端。

默认模型禁用；专用 Mac home 配好0600命名 profile，再显式传 `--with-model`。此预览不自动共享已安装桌面 App 的数据，需显式提供真实 Hub 源码工作树，不能当作独立产品安装器。连接方式和已知限制见[手机连接指南](../../docs/phone-link-status.md)。

## LAN HTTPS

预览壳会区分证书未信任、地址不符、日期无效和连接失败；所有 SSL 错误仍直接取消。开发启动器支持显式 IPv4 和 TLS，证书 CLI 支持单独导出 DER 公钥。LAN 与 USB 的开发 home 独立，不自动迁移账号或同步已安装 App。构建成功、USB 连接或网络可达均不等于真实手机通过同 Wi-Fi 联调。
