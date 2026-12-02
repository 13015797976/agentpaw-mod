# AgentPaw / WorkMeow（个人修改版）

Windows 桌面宠物 + AI 编程助手伴侣：多角色切换、自定义 GIF、任务状态提醒、Codex / Claude Code / TRAE / WorkBuddy / opencode / ZCode / DSH 用量与额度监控。

> 本仓库是 **vista-zhangg/agentpaw（原 WorkMeow）的开源修改版**，基于 MIT 协议。
> 上游：https://github.com/vista-zhangg/agentpaw
> 原版权声明见仓库根目录 `LICENSE`（Copyright (c) 2026 myunwang / vista-zhang），请保留。

## 直接运行（免安装，推荐）

不想折腾环境的话，直接下载运行版：

1. 打开 [Releases](https://github.com/13015797976/agentpaw-mod/releases/latest)
2. 下载 `WorkMeow-1.9.12-win64.zip`（约 158 MB）
3. 解压 → 得到 `WorkMeow` 文件夹 → 双击 `WorkMeow.exe`

不用装 Node / npm，解压即用。

> **为什么仓库里没有 exe**：`WorkMeow.exe` 有 225 MB，加上 dll、`resources.pak` 等整个 Electron 运行时约 370 MB。GitHub 单文件上限 100 MB，放不进 git 仓库，所以按惯例把运行版放在 Releases 附件里。仓库里是源码（343 个文件），适合改代码；只想用就直接下上面的 zip。

## 目录结构

```
main.js            Electron 主进程（窗口、托盘、IPC、计量服务编排）
preload.js         预加载脚本（renderer 与主进程桥）
renderer/          界面（桌宠窗口、面板）
backend/           各功能后端：角色、素材、Codex/Trae/WorkBuddy 计量、签到、hook…
shared/            前后端共用模块
hook/              注入到宿主工具（Codex 等）的 hook
assets/            角色 GIF、图标、音效等静态资源
```

## 环境依赖

- Windows 10/11
- Node.js 22+
- **PowerShell 7（`pwsh`）** —— 必装

### 为什么必须要 PowerShell 7

WorkBuddy 的 hooks 配置是 `"shell": "powershell"`，WorkBuddy 在 Windows 上会调用 **`pwsh`**（PowerShell 7）执行；系统自带的 `powershell.exe`（5.1）不算。没装 `pwsh` 时，WorkBuddy 会报：

```
UserPromptSubmit operation blocked by hook:
[$env:ELECTRON_RUN_AS_NODE='1'; & 'D:\WorkMeow\WorkMeow.exe' '...workbuddy-hook.js' 'UserPromptSubmit']:
Hook execution failed: spawn pwsh ENOENT
```

结果是每条消息都被 hook 拦掉、发不出去。

安装：

```powershell
winget install --id Microsoft.PowerShell -e --source winget
```

或打开 Microsoft Store 搜索 “PowerShell” 安装。

验证：

```powershell
pwsh -v
```

装完重启 WorkBuddy 即可。

## 本地运行

需要 Windows 10/11 + Node.js 22+（以及上面提到的 PowerShell 7）。

```bash
npm install
npm i -D electron@43
npx electron .
```

说明：
- `package.json` 里没有写 `scripts`，直接用 `npx electron .` 启动。
- `node_modules/` 不入库，第一次要 `npm install`（会装 `electron-updater`、`sharp`）。
- 首次运行会在 `%APPDATA%\agentpaw` 生成配置；宠物素材在 `assets/characters/`。
- 打包：本仓库没带 electron-builder 配置，如需 exe 可自行加 `electron-builder`。

## 提交代码

1. Fork 本仓库，切分支开发：
   ```bash
   git clone https://github.com/<你的用户名>/agentpaw-mod.git
   git checkout -b feat/your-change
   ```
2. 提交并推送，然后在 GitHub 上开 Pull Request。
3. 或者找仓库管理员加 Collaborator，直接推 `main`。

## 注意（公司电脑）

公司电脑装了透明加密（敏捷 DGS）时，`git clone` 出来的 `.js` 在磁盘上是加密态（每个文件多约 1024 字节），但 **git 本身读写正常**，提交推送不受影响。如果编辑器里看到乱码，把仓库放到 `D:\` 根目录，或让 IT 把编辑器/该目录加入白名单。