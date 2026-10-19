# Android 实验预览

此目录是冻结源版本中的实验外壳及同源页面，需要另行配置的 Hub 工程、Android SDK/JDK 和你自己的设备授权。它不是完整移动版发布，也未合并其他分支之后的 Android/Hub 工作。下面保留可复现构建与连接方法；内部设备验收和私有运行日志不随本公开源码分发。


这是用于用户已授权真机联调的最小 APK：系统 WebView 承载自己的 Hub 页面，不附带模型、执行框架或服务器密钥。包名 `com.openbot.preview`、当前版本 `0.9.2-dev.2`，与正式产品分开安装。它不是商店发布版。配套开发启动器已接通真实主 Bot 文字交办与持久结果；详细证据及尚未接入的屏幕/审批能力见主工程联调日志。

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

## 本次工具来源

SDK 归档按 [Google SDK 仓库元数据](https://dl.google.com/android/repository/repository2-3.xml)中的归档校验值验证；JDK 按 [Adoptium 官方 API](https://api.adoptium.net/v3/assets/latest/21/hotspot?architecture=aarch64&image_type=jdk&os=mac&vendor=eclipse)的 SHA-256 验证。下载归档与元数据保留在工具目录，未随 APK 或仓库分发。

| 工具 | 本次版本 | 归档 SHA-256 |
| --- | --- | --- |
| Android SDK Platform | android-35 revision 2 | `0988cacad01b38a18a47bac14a0695f246bc76c1b06c0eeb8eb0dc825ab0c8e0` |
| Android Build-Tools | 35.0.0 | `530cdbd1ec315e1477624d7ed2f0f2962108d69f36eddba5894cef9ea2cedb48` |
| Eclipse Temurin JDK | 21.0.12.1+1 mac/aarch64 | `3623232f33a9c3baadf304480b2535f9a3cba8a58d42ecbb438ba267315d9998` |

工具安装不更换现有 Platform-Tools；本次使用的 ADB 37.0.1 另有既有来源记录。Android SDK 工具与 Temurin 均保持原始发行内容和许可证，不嵌入产品 APK；构建脚本与应用源码沿用项目许可。

版本、设备验收与未完成事项继续记录在主工程 Android 联调日志（历史开发资料，未随此公开快照分发），不把构建或安装成功等同于聊天、审批、屏幕联动全部通过。

## 本次构建尝试

2026-10-19 首次完整编译已通过；初次签名因同一个口令文件被 `--ks-pass` 与 `--key-pass` 依次消费而遇 EOF，已改为 PKCS12 同口令的默认复用，不重复创建或泄露签名身份。

第一份成功 APK 为21,063字节，SHA-256 `266f42f5de125d8e51ce4ff6ea4351d2edff47b360ddade31e08521428b19c81`，已在仓库外证据目录的 `attempts/01-initial/` 保留 APK 与回执，供首次真机观察。它不代表最终视觉/生命周期版本；最终重编和安装证据以主工程联调日志为准。

Luna 完成兼容与生命周期修正后，07:03:32Z 的 canonical 重编为21,063字节，SHA-256 `014540efab840c022b62cdf771fe490fa71d8f9fa8653eb8236f815006d8061e`；公开签名证书 SHA-256 为 `9339512fd1d3e1d10270f4a6187afced935345e8e8bdc0204e7eaf3c24429d8f`。六项 APK 检查全部通过，根工作线已完成真实安装、设备配对/撤销/恢复、DeepSeek文字结果与Node/Hub重启验收。手机页面从同源Hub加载，后续页面改动不写入或改变这份APK。

## 配套手机页面

`web/` 是本工程独立的手机主 Bot 页面，由 `scripts/android-hub-preview.js` 同源提供。默认显示对话、实际状态与停止；高级入口 `/account` 复用原 Hub 配对/设备管理。`/api/hub/chat/*` 仅凭已有 Hub 设备会话访问，写请求需要 Origin 与 CSRF 校验，不把 Node token 或 API key 交给前端。

默认模型禁用；专用 Mac home 配好0600命名 profile，再显式传 `--with-model`。此预览不自动共享已安装桌面 App 的数据，需显式提供真实 Hub 源码工作树，不能当作独立产品安装器。具体命令、私有证据和边界见 Android 联调日志（历史开发资料，未随此公开快照分发）。

## dev.2：LAN HTTPS 与可执行提示

dev.2/versionCode2 增加证书未信任、地址不符、日期无效和连接失败的对应提示；所有 SSL 错误仍直接取消。2026-10-19 成品为25,159字节，APK SHA-256 `ec7353c4524fe359aa08f56cd14d58e34c4f9b01e6b8c83d3aae8f5577f4e333`，与 dev.1 同一调试签名；六项成品检查通过并已覆盖安装。

开发启动器支持显式IPv4和TLS，新证书CLI支持单独导出短名DER公钥，减少手机文件选择困惑。见 LAN HTTPS 步骤（历史开发资料，未随此公开快照分发）。LAN 与 USB 的开发home独立，不自动迁移账号或同步旧App；实际真机信任结果以开发日志为准，不能由安装成功或 ping 成功推定。
