<div align="center">

<img src="src-tauri/icons/128x128.png" width="92" alt="MiaoMemo 图标"/>

# MiaoMemo · 喵喵便签

**极简风格的 Windows 桌面悬浮亚克力便签**

*轻、快、安静 —— 写完即走，无需保存。*

<img src="docs/assets/banner.svg" width="840" alt="MiaoMemo 横幅"/>

[![Version](https://img.shields.io/badge/version-1.0.1-8B5CF6?labelColor=2E1065)](https://github.com/zklmiao/MiaoMemo/releases/latest) [![Tauri 2](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=black&labelColor=1C1917)](https://v2.tauri.app/) [![Rust](https://img.shields.io/badge/Rust-stable-DEA584?logo=rust&logoColor=black&labelColor=1C1917)](src-tauri/) [![Windows 10+](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?logo=windows&logoColor=white&labelColor=1C1917)](https://www.microsoft.com/windows) [![License](https://img.shields.io/badge/license-MIT-10B981?labelColor=064E3B)](LICENSE)

</div>

---

## ✨ 特性

| | |
|---|---|
| 🪟 **桌面实体索引卡 + 3 档不透明度** | 半透明磨砂外框 + 高可读实体卡纸（彻底防深色 IDE 透字）；支持 **实纸 · 轻透 · 磨砂** 3 档透明度，以及 **双击顶栏卷起为 36px 标题条** |
| 📐 **屏幕边缘磁吸抽屉** | 拖至屏幕左/右边缘（或点击顶栏贴边钮）自动吸附，鼠标离开后缩入屏幕外仅留 `26px` 垂直书签耳，鼠标移入即刻滑出 |
| ☑️ **Markdown 清单与行内智能微组件** | `- [ ] ` 任务复选框 + 进度徽章 + 一键清理已完成；`` `代码` `` **单击即复制胶囊**；长 URL 自动折叠为 `↗ domain › path` **智能短链胶囊**；`@15m` / `@14:30` **行内倒计时与到点提醒** |
| 📋 **剪贴板连环收集模式** | 点击顶栏收集漏斗开启 `[● 收集中 N]`，在浏览器/IDE 中每次 `Ctrl+C` 自动追加到当前页底部并高亮（内置防自激回环） |
| 🗂️ **多页活页本 + 拖拽排序 + 拆页** | 单窗多页，页面目录支持**拖拽与 `Alt+↑/↓` 排序**、**将当前页拆分为独立便签**，删页提供 **5 秒可撤销 Toast** |
| 🔍 **Note Hub 便签总览与全局快捷键** | `Ctrl+K` / `Ctrl+Alt+K` 或**左键单击托盘**唤出总览搜索面板：跨页全文检索、按颜色过滤、找回已隐藏便签；`Ctrl+Alt+N` 随时新建，`Ctrl+Alt+M` 一键呼出/隐藏全部便签 |
| 🎨 **七套主题（含墨夜深色）** | 经典白 · 暖阳黄 · 蜜桃粉 · 晴空蓝 · 薄荷绿 · 薰衣紫 · **墨夜深色**，顶栏左上色点或右键菜单一键切换 |
| 💾 **写完即存 + 网盘串行同步** | 每次输入实时提交 Rust 后端，250ms 防抖 + 原子写入 + 损坏备份；支持**开机自启动**与**自定义数据目录**（指向 OneDrive/坚果云等网盘时，需单设备串行使用：关闭设备 A 并待同步完成后再打开设备 B，不支持多端同时并发编辑） |

<div align="center">

## 📸 一览

<img src="docs/assets/hero.png" width="760" alt="MiaoMemo 便签截图"/>

<img src="docs/assets/themes.png" width="760" alt="六套主题"/>

*以上均为应用真实渲染截图。*

</div>

## 🚀 安装

1. 前往 [**Releases**](https://github.com/zklmiao/MiaoMemo/releases/latest) 下载 `MiaoMemo_x.x.x_x64-setup.exe`。
2. 双击安装（当前用户级，无需管理员）。Windows 10/11 一般已内置 WebView2；如缺失，安装器会自动联网安装运行时。
3. 启动后桌面出现欢迎便签，右下角托盘图标可随时新建。

> 📴 **无网络环境？** 使用离线安装包（内嵌完整 WebView2 运行时，约 200 MB）：
> `npm run build:offline` 自行构建，或查看 Release 附件中的 `offline` 变体。

## 🛠️ 从源码构建

| 环境 | 要求 |
|---|---|
| 操作系统 | Windows 10 / 11 |
| Node.js | 20+（含 npm） |
| Rust | stable，MSVC toolchain |
| 构建工具 | Visual Studio Build Tools（“使用 C++ 的桌面开发”工作负载） |

```bash
git clone https://github.com/zklmiao/MiaoMemo.git
cd MiaoMemo
npm install

npm run dev        # 开发模式
npm test           # JS 5 组 + Rust 38 项单元测试
npm run build      # 打包 NSIS 安装包（自动校验三清单版本一致）
```

安装包产出：`src-tauri/target/release/bundle/nsis/MiaoMemo_x.x.x_x64-setup.exe`

## ⌨️ 操作速查

**全局与窗口**

| 操作 | 效果 |
|---|---|
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>N</kbd> | **全局新建便签**（在任意应用中立即弹出新便签并聚焦） |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>M</kbd> | **全局呼出 / 隐藏所有便签** |
| <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>K</kbd> / 便签内 <kbd>Ctrl</kbd>+<kbd>K</kbd> | 打开 **Note Hub 便签总览与搜索面板** |
| 按住顶栏空白处拖拽 | 移动便签；拖至屏幕左/右边缘 `≤ 8px` 自动进入**贴边抽屉模式** |
| **双击顶栏** / <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> | 切换 **36px 卷起（Shade）模式** / 展开 |
| 顶栏左上 **色点** | 一键弹出 7 色主题调色条 |
| 顶栏 **剪贴板漏斗** | 开启/停止**剪贴板连环收集**（外部 `Ctrl+C` 自动追加到本页） |
| 顶栏 **贴边 / 图钉 / 新建 / ×** | 切换贴边抽屉 / 始终置顶（<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>）/ 新建便签（<kbd>Ctrl</kbd>+<kbd>N</kbd>）/ 隐藏窗口（空白自动清理） |
| 托盘图标 | **左键单击** = 便签总览；**左键双击** = 新建；**右键** = 总览 / 新建 / 显示全部 / 开机自启动 / 数据目录管理 / 退出 |

**编辑器与预览交互**

| 操作 | 行为 |
|---|---|
| 点击预览中的 **代码胶囊** `` `code` `` | **一键复制**代码文本并高亮 `✓`，不误入编辑态 |
| 点击预览中的 **短链胶囊** `↗ domain › path` | **左键**系统浏览器打开；**右键**直接复制完整 URL |
| 点击预览中的 **计时胶囊** `@15m` / `@14:30` | **单击**暂停/继续（到点后单击确认重置）；**双击**重置初始时长 |
| <kbd>Ctrl</kbd>+<kbd>T</kbd> / <kbd>Ctrl</kbd>+<kbd>[</kbd> / <kbd>Ctrl</kbd>+<kbd>]</kbd> | 新建下一页 / 上一页 / 下一页 |
| 删除当前页后 <kbd>Ctrl</kbd>+<kbd>Z</kbd>（或点 Toast） | **5 秒内撤销删页**，原位恢复页面 |
| 页面目录内拖拽 / <kbd>Alt</kbd>+<kbd>↑</kbd>/<kbd>↓</kbd> | 调整页面顺序 |
| <kbd>Ctrl</kbd>+<kbd>B</kbd> / <kbd>Ctrl</kbd>+<kbd>I</kbd> / <kbd>Ctrl</kbd>+<kbd>L</kbd> / <kbd>Esc</kbd> | 粗体 / 斜体 / 切换当前行为 `- [ ] ` 待办 / 退出编辑回到预览 |
| <kbd>Enter</kbd> / <kbd>Shift</kbd>+<kbd>Enter</kbd> / <kbd>Tab</kbd> | 清单续行（空项退出）/ 项内换行 / 列表缩进（最多三层） |
| 右键 / <kbd>Menu</kbd> / <kbd>Shift</kbd>+<kbd>F10</kbd> | 便签菜单：新建、复制本页、清理已完成、拆分当前页、7 套主题、3 档不透明度、删除、退出 |

## 💾 数据与隐私

便签只保存在**你自己的电脑上**，没有任何网络上传：

```text
%APPDATA%\com.miaomemo.desktop\notes.json
```

<details>
<summary><b>备份、迁移与数据格式（点开查看）</b></summary>

- **损坏恢复**：JSON 解析失败时，原文件先备份为 `notes.json.corrupt-<时间戳>.bak`（最多保留 10 份，仅清理应用自己创建的备份），再以空库恢复启动。
- **旧版迁移**：首次启动会自动尝试导入 Electron 旧版数据（`%APPDATA%\MiaoMemo\notes.json` / `%APPDATA%\miao-memo\notes.json`）。
- **重复 id 修复**：加载时发现重复便签 id 会自动去重（首条保留、其余重新生成），修复前先备份。
- **版本管理**：文件顶层携带 `schemaVersion`（当前为 `1`）；旧文件自动升级，**更高版本的数据文件不会被降级覆盖**，应用将以只读模式提示。
- **测试隔离**：`MIAOMEMO_DATA_DIR` 环境变量或 `--user-data-dir=` 参数可重定向数据目录。

当前格式示例：

```json
{
  "schemaVersion": 1,
  "notes": [
    {
      "id": "note-new",
      "pages": [{ "title": "标题", "content": "- [ ] 任务" }],
      "currentPageIndex": 0,
      "color": "yellow",
      "x": 120.0, "y": 90.0,
      "width": 300.0, "height": 350.0,
      "isPinned": false
    }
  ]
}
```

> 该示例被 Rust 单元测试钉住——文档与实际加载行为不一致时 `npm test` 会失败。

</details>

<details>
<summary><b>发布与签名说明（点开查看）</b></summary>

- **WebView2 运行时**：默认安装包使用 `embedBootstrapper` 模式；目标机器缺失运行时且无网络时，引导器会**弹窗中止安装**（不会静默装出不可用的应用）。离线安装请用 `npm run build:offline`（`offlineInstaller` 变体）。
- **安装器语言**：简体中文 + English，带语言选择页。
- **版本一致性**：`package.json` / `tauri.conf.json` / `Cargo.toml` 三处版本由 `scripts/check-versions.mjs` 在构建前强制校验。
- **签名与更新**：当前产物**未做代码签名**，SmartScreen 可能提示“未知发布者”，选择“仍要运行”即可；应用**没有内置自动更新器**。未来若引入更新通道，更新元数据与载荷必须先验证签名。

</details>

## 🗺️ 路线图

规划以 [OpenSpec](openspec/) 变更票据管理（spec → design → tasks → 验证）：

- ✅ **P0 数据安全** · ✅ **P1 稳定性与交互** · ✅ **P2 编辑器与边界**（已交付）
- 🔜 优化 backlog：保存协议瘦身、窗口管理重构、便签管理面板、深色模式、CI 质量门禁 —— 见 [`backlog-optimizations`](openspec/changes/backlog-optimizations/)

## 🤝 贡献

欢迎 Issue 与 PR！请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)；提交前请确保 `npm test` 通过，手工 GUI 改动请在隔离数据目录按 [`tests/MANUAL.md`](tests/MANUAL.md) 回归并核对磁盘 `notes.json`。

## 📄 License

[MIT](LICENSE) © MiaoMemo contributors

---

<div align="center">

**MiaoMemo** · 为专注而生的桌面便签 🐾

<sub>若对你有帮助，欢迎点一个 ⭐</sub>

</div>
