# Tri-Bridge Policy Manager（`tools/policy-ui`）

**极简、零依赖的本地跨项目互联可视化管理工具与原生弹窗审批 CLI，用于安全管理 `tri-agent-bridge` 共用的 `projects.json`（100% 兼容 KeeVeeG 0.4.2 v2 schema）。**

[English](./README.md) | 简体中文

> **安全隔离说明**：本工具是**完全独立的桌面辅助工具**，与 `tri-agent-bridge` 的只读 MCP 桥接（`server/`）物理分离。`scripts/install.mjs` 绝不会将本工具复制进任何 AI 客户端插件目录，主桥 MCP 始终保持 100% 只读 `projects.json`。

---

## 两种极简用法

### 1. 手动管理互通组（双击打开，关窗自动退出）
在 GitHub Releases 下载 `tri-bridge-policy-ui-win64.zip` 解压后双击 **`TriBridgePolicyManager.exe`**（仅 **11.5 KB**，无黑框、无后台托盘常驻），或在源码目录执行 `node bin/start.mjs`：
- 首页直接展示 **互通组 #1、#2…**，点 **「+ 选择文件夹加入」** 调起 Windows 原生目录选择框，自动计算 NTFS 目录身份与 Git 仓库；
- 点右上角 **「设置与备份」** 可放行总工作区目录（实现其下所有子项目默认同项目自动互联）、管理禁止黑名单、查看连通总览及一键回滚历史备份；
- 改完直接点窗口右上角 **×** 关闭，后台 Node 进程自动退出，零残留。

### 2. 让 GPT / Claude / Antigravity 弹窗改组（无需安装额外 MCP）
三家 AI 在您的指挥下只需运行一行命令，屏幕中央立刻弹出原生 Windows 授权确认框（**代码层面不支持 `--yes` / `--force` 跳过**，默认焦点在「拒绝」，必须真人点击 **「允许并生效」** 才备份并写入 `projects.json`）：

```powershell
# 新建互通组
TriBridgePolicyManager.exe group-add "E:\Projects\frontend" "E:\Projects\backend" --from codex --reason "跨仓联调"

# 把新文件夹加入已有互通组 #1
TriBridgePolicyManager.exe group-add "E:\Projects\shared" --group 1 --from claude

# 从互通组 #1 移出文件夹 / 删除组
TriBridgePolicyManager.exe group-remove "E:\Projects\backend" --group 1
TriBridgePolicyManager.exe group-delete --group 1

# 只读查看当前互通组（不弹窗）
TriBridgePolicyManager.exe status
```

*(也可直接运行 `node bin/cli.mjs ...`，行为完全一致。)*

---

## 编译 `.exe` 与运行测试

```powershell
cd tools/policy-ui

# 调用 Windows 内置 csc.exe 一键编译 11.5 KB 启动器
node scripts/build-exe.mjs

# 运行全部单测、安全测试与主桥交叉兼容测试
node --test "tests/*.test.mjs"
```
