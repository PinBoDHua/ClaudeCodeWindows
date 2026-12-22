# Claude Code Studio 前后端代码审查报告

- **审查日期**：2026-12-22
- **审查对象**：`D:\ClaudeCodeWindows`（Claude Code Studio v1.0.0，HEAD `388e990`）
- **审查范围**：后端 `src/` 全部 10 个 Rust 源文件、`Cargo.toml`、`build.rs`、`assets/`、`scripts/`；前端 `ui/index.html`、`ui/style.css`、`ui/js/` 全部 16 个脚本、`ui/vendor/`（第三方库，仅核对打包与使用方式）；`tests/` 全部 4 个测试文件。
- **审查方式**：逐文件人工通读 + 交叉核对前后端协议字段/命令名/键名/参数 + 针对疑似缺陷做定点 grep 验证 + 运行现有测试建立基线。
- **声明**：按任务要求，本次审查**未读取**本机已有的任何审查报告或审查相关文件（`docs/code-review-report.md`、根目录 `.review_diff_tmp.txt` 等均被排除，仅确认其存在并避免覆盖）。
- **基线测试结果（本次实跑）**：
  - `cargo test --all-targets`：**46 passed / 0 failed**（0.30s）
  - `node --test tests/*.test.js`：**22 passed / 0 failed**（22 项）
  - 说明：现有测试全绿，但下文列出的若干缺陷（尤其是 H-01）不在现有测试覆盖范围内。

---

## 1. 代码规模与模块清单

### 后端（Rust，约 6,935 行）

| 文件 | 行数 | 职责 | 总体评价 |
| --- | ---: | --- | --- |
| `src/main.rs` | 261 | tao 事件循环、窗口创建、程序化图标、WebView 初始化、拖拽、关闭/注销编排 | 良好 |
| `src/web.rs` | 202 | 内嵌资源协议 `ccs://`、导航/IPC 来源白名单、一次性大负载通道 | 良好 |
| `src/state.rs` | 590 | `AppState`、IPC 路由、8 条工作线程队列、命令分发、会话列表、诊断 | 良好 |
| `src/claude.rs` | 952 | CLI 探测、stream-json 进程生命周期、控制请求、权限回填、图片块 | 良好，少数健壮性缺口 |
| `src/terminal.rs` | 233 | ConPTY 内置 PowerShell 终端 | 良好，缺测试、存在输出/退出顺序竞态 |
| `src/native.rs` | 1,470 | `~/.claude/projects` 原生转录扫描、选择性解析、用量与子代理聚合、文档缓存 | 良好，性能上有可优化点 |
| `src/store.rs` | 1,173 | 原子持久化、跨进程锁、会话索引、归档/恢复、提示词库、损坏恢复 | 很好 |
| `src/fsapi.rs` | 1,329 | 目录浏览、文件搜索/预览、Git、导出、CLAUDE.md、图片、调试日志 | 良好，模块偏大、Git 子进程无超时 |
| `src/search.rs` | 576 | 只读全局会话搜索、多关键词评分、片段生成、解析缓存 | 良好，存在缓存克隆开销 |
| `src/win.rs` | 149 | 窗口操作、Win32 子类化监听注销、进程树终止 | 良好 |

其它：`Cargo.toml`（wry 0.53 / tao 0.34 / serde / serde_json / portable-pty 0.9 / base64 0.23；release 开启 `lto="thin"`、`strip=true`、`panic="abort"`）、`build.rs`（仅 Windows 嵌入 `rc.exe` 资源）、`assets/claude-code-studio.{ico,rc}`、`scripts/{build,check}.ps1`。

### 前端（原生 JS，约 6,106 行，不含 vendor）

| 文件 | 行数 | 职责 | 总体评价 |
| --- | ---: | --- | --- |
| `ui/index.html` | 82 | 应用外壳 + CSP | 良好 |
| `ui/style.css` | 1,160 | 设计系统、三套主题、响应式、reduced-motion | 良好 |
| `ui/js/util.js` | 267 | 工具函数、图标、Markdown 渲染（marked + DOMPurify + highlight.js）、Toast | 很好（XSS 防护到位） |
| `ui/js/state.js` | 282 | 全局状态、IPC Promise 封装、大负载拉取、标签模型、保存/设置合并与 flush | 很好 |
| `ui/js/app.js` | 184 | 启动、关闭流程、全局事件与快捷键、链接拦截 | 良好 |
| `ui/js/claude.js` | 778 | stream-json 协议状态机、用量/成本、权限、停止/强制停止、排队 | 良好，状态边界有瑕疵 |
| `ui/js/subagents.js` | 447 | 子代理活动索引、事件归并、列表/独立视图 | 良好 |
| `ui/js/timeline.js` | 530 | 时间线渲染、流式增量更新、窗口化加载、思考/工具卡片 | 良好，重复定义与重复计算 |
| `ui/js/chrome.js` | 400 | 标签栏、侧栏、会话头、输入框、斜杠/@ 弹窗、粘贴图片 | **存在功能缺陷（H-01）** |
| `ui/js/inspector.js` | 120 | 右侧面板：概览、文件树、Git 变更 | 良好 |
| `ui/js/overlays.js` | 526 | Popover、自定义 Select、Modal 框架、权限弹窗、目录选择器、设置、快捷键 | 良好 |
| `ui/js/previews.js` | 106 | 文件预览、Git diff 预览、文件选择器、Markdown 导出 | 良好 |
| `ui/js/safety.js` | 129 | 回收站、CLAUDE.md 编辑器 | 良好 |
| `ui/js/search.js` | 213 | 全局内容搜索、会话内查找条 | 良好 |
| `ui/js/vault.js` | 158 | 提示词库与编辑器 | 良好 |
| `ui/js/terminal.js` | 106 | xterm.js 集成终端前端 | 良好 |
| `ui/js/palette.js` | 136 | 本地用量统计、Ctrl+K 命令面板 | 良好 |
| `ui/js/actions.js` | 482 | 标签/会话/工作区/主题/布局、全局 `data-action` 分发、分叉、拖拽 | 良好 |
| `tests/*.test.js` | 551 | Node `node:test` + `vm` 加载真实前端脚本的回归测试 | 针对性强，覆盖面有限 |

---

## 2. 总体评价

### 2.1 优点（值得保持）

1. **安全边界设计清晰且执行严格**：CSP 为 `default-src 'none'; script-src 'self'; ...`（`ui/index.html:5`）；`web.rs` 只允许精确文档 URL 导航与 IPC（`web.rs:107-132`，并有单测覆盖 12 种伪造 URL）；资源只服务固定 4 个 GET 资源 + 一次性 payload；IPC 在来源不匹配时直接丢弃。
2. **零删除 + 原子写入 + 跨进程锁**：`store.rs` 所有写入均为“同目录临时文件 → `MoveFileExW(REPLACE_EXISTING|WRITE_THROUGH)`”，每次写前在 `store.lock` 文件锁内 `reload_from_disk` 再合并，避免多实例互相覆盖；损坏的 `store.json` 会另存为 `store.json.corrupt-*` 并从 `sessions/*.json` 重建索引（`store.rs:517-549, 574-608`）。这一点明显优于常见桌面应用。
3. **权限模型正确**：`can_use_tool` 的原始 `input` 保存在各进程的 `pending_permissions` 中（不信任前端回传的 `updatedInput`），批准时回填原始参数，拒绝/失效安全（`claude.rs:861-920`）；请求取消与 `result` 清理都有处理；前端提交为单飞、失败可重试、可拒绝（`claude.js:496-530`）。
4. **命令注入防护到位**：`.cmd/.bat` 兼容模式对路径与所有参数做字符白名单拒绝（`claude.rs:138-173`），模型名做白名单校验（`claude.rs:126-136`），导出文件名清洗并防 Windows 保留设备名（`fsapi.rs:374-412`），Git 相对路径拒绝绝对路径/`..`/前缀（`fsapi.rs:672-702`），图片校验扩展名 + 魔数 + 5MB 上限（`claude.rs:538-581`、`fsapi.rs:1271-1329`）。
5. **前端 XSS 防护纪律好**：所有动态模板基本都经 `esc()`；Markdown 经 `DOMPurify` 且关闭 `ALLOW_DATA_ATTR/ALLOW_ARIA_ATTR`、只保留白名单标签/属性、链接仅保留 `http(s)` 并加 `md-link`，`<pre>` 复制按钮在净化之后由代码创建（`util.js:163-205`）；全局捕获拦截所有 `<a href>` 点击/中键/右键（`app.js:63-76`，有测试）。
6. **大负载 IPC 设计**：>512KB 响应走一次性 `/__payload/<id>`（120s 过期、最多 32 条），避免把整段会话塞进 `evaluate_script`（`state.rs:23-103`，`web.rs:50-90`）。
7. **关窗/注销保存流程严谨**：原生关闭与标题栏关闭共用 `flushPendingSaves`，失败可确认放弃或返回重试；`WM_QUERYENDSESSION` 触发 checkpoint 但不阻止注销（`app.js:42-61`、`win.rs:43-71`）；设置按“改动键”合并落盘，旧窗口不会覆盖新值（`state.js:219-261`，有测试）。
8. **测试与工程化**：Rust 46 个单测 + JS 22 个基于真实源码的回归测试；`scripts/check.ps1` 串起 fmt/test/clippy/`node --check`/`node --test`；`scripts/build.ps1` 校验产物版本元数据。

### 2.2 评分（10 分制，单项独立）

| 维度 | 分数 | 说明 |
| --- | ---: | --- |
| 架构与模块划分 | 8.0 | 后端队列分工清晰；前端全局函数式模块在规模变大后开始拥挤 |
| 安全性 | 8.5 | 边界与注入防护扎实；扣分项：WebView 失陷即等价本地 FS 权限（桌面应用常见）、推送事件无上限、空路径回落进程 cwd |
| 正确性 | 7.5 | 主流程健壮；存在 1 个明确前端功能 bug（H-01）与若干状态机边界问题 |
| 并发与持久化 | 8.0 | store 层优秀；CLI 会话缺少跨进程互斥；个别失败回滚不完整 |
| 健壮性/异常处理 | 7.5 | 大部分错误有中文提示；无界输出/无超时子进程/推送无上限拉低分数 |
| 性能（长会话） | 7.5 | 窗口化渲染、解析缓存、按需解析都很好；搜索缓存整对象克隆、时间线重建重复高亮/diff 是主要短板 |
| 可维护性 | 7.5 | 注释质量高、命名清晰；存在重复函数定义、重复工具函数、死代码、超长模板字符串 |
| 测试覆盖 | 7.0 | 现有测试质量高但集中在少数路径；`terminal.rs`、`win.rs`、IPC 集成、归档/恢复成功路径、提示词、多个前端模块无测试 |
| 无障碍/键盘 | 7.5 | 焦点陷阱、`inert`、`aria-*`、reduced-motion、`focus-visible` 都有；权限快捷键与弹窗焦点有改进空间 |
| 文档一致性 | 8.5 | README 架构/边界描述与代码高度一致（本次逐条核对基本吻合） |

---

## 3. 问题清单（按严重度）

> 严重度定义：**高** = 明显功能失效或可能造成卡死/数据风险，建议下个版本前修复；**中** = 真实缺陷或明确的健壮性/性能隐患，应尽快排期；**低** = 边界瑕疵、可维护性或体验问题；**建议** = 非缺陷的改进项。

### 3.1 高

#### H-01 斜杠命令弹窗的键盘交互完全失效（箭头/Enter/Tab/Esc 均不生效）
- **位置**：`ui/js/chrome.js:258`（创建 `state.slash`）、`ui/js/chrome.js:343`（判断 `slash && slash.open`）、`ui/js/chrome.js:328-358`（`onComposerKeyDown`）
- **证据**：`updateSlashPopup()` 中写的是 `if (!state.slash) state.slash = { active: 0, items };`，**从未设置 `open: true`**；而 `onComposerKeyDown()` 的处理分支条件是 `if (slash && slash.open)`。`@` 提及弹窗在 `ui/js/chrome.js:296` 正确设置了 `open: true`，所以它工作正常，只有斜杠弹窗整段分支永远不会进入。全仓库 grep `slash.open` 仅此一处；`state.slash` 其它出现位置均无 `open` 字段。
- **影响**：
  - 输入 `/rev` 后按 **Enter** 不会选中 `/review`，而是落入第 350 行的发送逻辑，把字面量 `/rev` 作为消息发给 Claude（甚至可能被当作未知斜杠命令消耗一次请求）；输入 `/clear` 则会走 `sendCurrentMessage` 的 `/clear` 快捷分支直接新建会话（该行为恰好与提示"立即执行"一致，但并非弹窗选择的结果）。
  - **Tab** 不填入建议，而是把焦点移出输入框（随后 blur 关闭弹窗）。
  - **↑/↓** 无法切换高亮项（`renderSlashPopup` 生成的 `.active` 永远停在第 0 项）。
  - **Esc** 由全局处理器（`app.js:152`）关闭，但这只是巧合可用。
- **建议修复**：
  ```js
  // chrome.js updateSlashPopup()
  if (!state.slash) state.slash = { open: true, active: 0, items };
  else state.slash.open = true;
  ```
  并补齐回归测试（在 `tests/streaming.test.js` 或新文件里用 vm 加载 `chrome.js`，模拟 `updateSlashPopup()` 后按 Enter/Tab/ArrowDown 断言 `input.value` 与 `state.slash.active`）。

#### H-02 推送型事件（Claude stdout、终端输出等）没有任何大小上限，且整行读入后整体内联进 `evaluate_script`
- **位置**：`src/claude.rs:442-465`（`BufReader::lines()` 整行读取后 `send_event(Dispatch(json!({... "event": ev})))`）、`src/main.rs:201,248`（`dispatch` → `evaluate_script`）、`src/state.rs:105-107`（`dispatch_script`）；对照 `src/state.rs:62-82`（`respond` 才有 `INLINE_IPC_LIMIT = 512KB` 分流）
- **证据**：只有 IPC **请求响应**超过 512KB 才走 `stash_payload` + 一次性 fetch；所有 `UserEvent::Dispatch`（`kind: "claude"`、`"term"`、`"drop"` 等）都无条件拼成 `window.__ccsDispatch({json});` 交给 `webview.evaluate_script`，忽略返回值（`let _ = ...`）。
- **影响**：
  1. Claude Code 的 `user`/`tool_result` 或 `assistant` 事件可能包含很大的工具输出（例如 Read 大文件、Bash 输出、子代理汇总），单行 JSON 可达数 MB 甚至数十 MB。Rust 侧 `lines()` 会先完整分配整行字符串，再序列化进 JS 字符串，WebView2 `ExecuteScript` 再拷贝一份并被 V8 解析——短时内存可达原体积的 3~5 倍，造成明显卡顿。
  2. WebView2/CDP 的 `ExecuteScript` 对超大脚本存在实际限制；一旦执行失败，代码 `let _ =` 静默吞掉错误，该事件永久丢失（`result` 事件较小仍会到达，但工具结果/回复正文丢失，用户只看到空响应）。
  3. 终端事件每块 8KB（base64 约 11KB）是安全的，但同样走无上限通道，未来若调大块大小会触发同一问题。
- **建议**：
  - 在 `claude.rs` 的 stdout 读取处对单行设置上限（如 2MB），超限时把事件截断或改为“存入 payload 表，前端拉取”；`UserEvent::Dispatch` 对超过阈值（如 256KB）的 payload 复用 `stash_payload`，改为向前端发送 `{kind:"__fetchPayload", id}` 或让前端通过 `__ccsFetchPayload` 拉取后 dispatch。
  - `evaluate_script` 失败时记录日志/计数（例如 `debug_log`），并考虑向前端发送告警。
  - 为大事件补一个 Rust 单测（构造 >512KB 的 `event`，断言走 payload 分流）。

### 3.2 中

#### M-01 空路径经 `normalize_path("")` 回落为进程当前目录，多个后端命令对空 `cwd`/`path` 缺少显式拒绝
- **位置**：`src/store.rs:115-133`（相对路径直接 `cwd.join(p)`，空串是相对路径）、`src/claude.rs:284-287`、`src/terminal.rs:56-59`、`src/fsapi.rs:196-198`（search_files）、`467/479`（export_markdown/export_json）、`582-586`（open_path）、`1312-1314`（image_preview）
- **证据**：`PathBuf::from("").is_relative() == true`，`normalize_path("")` 返回应用进程的当前工作目录（取决于启动方式，可能是安装目录、`System32` 或任意目录）。`claude_start`/`term_start` 只判断 `is_dir()`；`export_json`/`export_markdown` 只判断 `cwd.is_dir()`，因此空 `cwd` 会把导出文件写进进程 cwd；`search_files` 空 `cwd` 会在进程 cwd 做 BFS 遍历；`open_path` 空路径会打开资源管理器到进程 cwd。前端在所有入口都做了 `tab.cwd`/非空校验，但后端校验被绕过时行为不可预期（例如 `memory_target` 对 project scope 显式拒绝空串，说明作者知道该风险，其它命令不一致）。
- **影响**：防御纵深不足；任何前端逻辑漏洞/未来新调用点都可能把文件写到错误位置或暴露错误目录。
- **建议**：在 `normalize_path` 之外增加 `require_abs_dir`/`require_nonempty_path` 辅助函数，或在每个命令入口对 `raw.trim().is_empty()` 直接返回明确错误（与 `memory_target` 对齐）；`search_files`/`export_*`/`open_path`/`claude_start`/`term_start` 至少加空串检查。

#### M-02 全局搜索在每个查询上深拷贝所有缓存项，且 Studio 片段不做任何条数/长度上限
- **位置**：`src/search.rs:460-469`、`src/search.rs:527-542`（`Some(c.clone())` 克隆整份 `CacheEntry`/segments）、`src/search.rs:390-415`（`studio_segments` 无 600 条/12000 字符截断；对比原生 `parse_native:188-215` 有 600/12000 上限）
- **证据**：`search_sessions` 对每个命中的 Studio 会话和每个被选中的原生文件，在缓存命中时都 `c.clone()`（`Segment` 含 `role/text/item_id/ts`，`text` 为 `String`），随后对每条 segment 的 `text` 再做 `lower_chars()`（`Vec<char>`，4 字节/字符）。默认一次搜索最多 120 个原生文件；深度搜索 2000 个。Studio 侧不限制条数和单条长度，50MB 的 Studio 会话可产生约 200MB 的 `lower_chars` 临时分配，且每次输入（200ms 防抖）都重算。
- **影响**：搜索响应变慢、峰值内存高、GC/分配抖动；对“每个 12k 字符 × 600 段”的原生缓存，仅克隆就可能产生数十 MB/次的短时分配。虽然功能正确，但与项目其他地方的精细内存控制（64MB 文档缓存、500 文件 Git 上限）风格不一致。
- **建议**：
  - 在锁内仅借用 `&CacheEntry` 完成匹配（缓存条目的 `segments` 为不可变，搜索只需读），或把 `segments` 用 `Arc<[Segment]>` 共享，克隆 `Arc` 而非内容。
  - 为 `studio_segments` 加上与原生相同的 600 段 / 12,000 字符截断（README 已说明原生有该上限，Studio 侧也应一致）。
  - `cache_put`/`trim_native_cache` 目前按 `mtime` 淘汰最旧文件而非 LRU（`search.rs:374-388`、`native.rs:580-591`），建议记录 `used_at` 做 LRU。

#### M-03 原生会话文档缓存命中时整棵 `Value` 深拷贝
- **位置**：`src/native.rs:1424-1470`（`return Ok(hit.doc.clone())`）
- **证据**：`DocCacheEntry` 存 `doc: Value`，命中后 clone 整个 JSON（含所有 `items[].text/result`，单条上限 200k/300k 字符），之后 `state::respond` 还要再 `serde_json::to_string` 一遍；大转录（几十万行、多 MB 文本）每次重新打开都会复制一次。
- **影响**：重新打开长终端会话时的内存峰值与延迟明显（缓存本来就是为了避免重新解析，却转化为克隆成本）。
- **建议**：缓存改为存储序列化后的 `String`/`Arc<str>`（命中直接 `stash_payload` 或返回），或返回 `Arc<Value>` 并让 `respond` 接受 `Arc` 序列化；至少避免“解析缓存 + 深拷贝 + 再序列化”的三份开销。

#### M-04 Git 子进程无超时、无输出上限；`--untracked-files=all` 先全量读入内存再截断 500
- **位置**：`src/fsapi.rs:653-670`（`git_raw` 直接 `cmd.output()`）、`src/fsapi.rs:807-816`（`status --porcelain=v1 -z -b --untracked-files=all`）、`fsapi.rs:832/739`（`GIT_STATUS_FILE_LIMIT` 只在解析阶段截断）
- **证据**：`cmd.output()` 会等待并缓存全部 stdout/stderr；没有 `timeout`（`wait_timeout` 之类），也没有对 stdout 大小设限。若仓库没有 `.gitignore` 且含 `node_modules`/构建产物，`--untracked-files=all` 可能输出数十万条记录（几十 MB），`parse_git_status_files` 再怎么截断 500 也已付出全部 I/O 与内存代价。若 `git` 卡住（网络盘、损坏仓库、等待锁文件 `.git/index.lock`、credential helper 等），单线程 `Worker::Git` 的后续所有 `git_status`/`git_diff` 请求会一直排队，前端 `hostCall` 60s 后报超时。
- **建议**：
  - 用 `std::process::Command` + 独立读取线程 + `try_wait` 循环实现超时（如 10~15s），超时 `kill`；或接入 `wait-timeout` 小依赖。
  - 对 `git status` 先不加 `--untracked-files=all`（默认 `normal`，目录折叠为一条），或限制 stdout 读取长度（读到若干 MB 即停止并标记 `truncated`）。
  - 在 `git_diff` 上同样加超时；`git_status` 的 `rev-parse`/`branch` 调用可合并为一次 `status -b -z` 解析（当前 3 次进程启动）。

#### M-05 时间线每次重建都为窗口内所有工具卡片重算 highlight.js 高亮与行 diff
- **位置**：`ui/js/timeline.js:470-507`（`renderToolCard` → `toolBodyHtml` 无条件生成完整 body，包括折叠状态的卡片）、`timeline.js:417-427`（Write：`clamp(content, 24000)` + `highlightCode`）、`timeline.js:406-411`（Edit/MultiEdit：`diffBlockHtml` 对每处 edit 做 `lineDiffRows`）、`timeline.js:293-306`（只有 assistant HTML 有 `WeakMap` 缓存）
- **证据**：流式期间每次 `content_block_start`、`onAssistantComplete`、每个 `tool_result`、`addItem` 都会触发 `renderTimeline()` 全量重建窗口（默认尾部 60 条，`TL_TAIL_ITEMS`）；`toolBodyHtml` 在拼 `innerHTML` 时同步执行高亮与 diff 计算，即使卡片是折叠的（`.tool-body` 由 CSS 隐藏）也要算。一个含多次 Edit/Write 的长会话，在流式回复期间会反复对相同内容跑 `hljs.highlight`。
- **影响**：流式/工具活跃时 CPU 占用与主线程卡顿；Write 卡片最高 24k 字符的高亮 × 多个卡片 × 每次重建，成本可观。
- **建议**：为每个 item 缓存渲染结果（类似 `assistantHtmlCache` 的 `WeakMap<item, {sig, html}>`，以 `name/input/result/status/subagent` 版本号或简单引用相等 + 关键字段为键）；对折叠卡片延迟生成 body（展开时再计算）；`describeTool` 的 diff 结果也可缓存在 item 上。

#### M-06 多实例（多窗口）下没有“同一会话 CLI 进程”的跨进程互斥
- **位置**：`src/state.rs:33`（`runtimes: HashMap<String, Arc<Runtime>>` 仅在进程内）、`src/claude.rs:339-347`（只检查本进程 `state.runtimes` 中的旧进程）、`src/store.rs:162-188`（跨进程 `StoreLock` 只保护 `store.json`）
- **证据**：项目明确支持多实例（`store.rs` 注释与实现都在处理“另一个 Studio 窗口并发写入”）。但两个 Studio 实例（或 Studio + 终端里的 `claude --resume <id>`）可以同时对同一个 `sessionId` 启动 CLI：各自 `state.runtimes` 为空，都会执行 `--resume <id>`，两个 CLI 进程写同一份 `~/.claude/projects/.../<id>.jsonl`。前端只在单窗口内通过 `state.tabs` 防止重复打开。
- **影响**：并发写同一原生转录可能造成 JSONL 交错、会话损坏、用量/成本重复统计。
- **建议**：在 `claude_start` 前对 session id 获取系统级命名互斥（如 `CreateMutexW("Local\\ccs-session-<id>")` 或 `app_dir/session-locks/<id>.lock` 文件锁，进程退出自动释放）；若已被占用，返回“该会话正在另一个窗口/进程中运行”的错误并在前端提示。或者启动时检测已有 Studio 实例并做单实例转发。

#### M-07 全局搜索请求没有取消/合并机制，叠加前端 60s 超时
- **位置**：`src/state.rs:165-242`（8 条 worker 均为 FIFO 单线程）、`ui/js/search.js:32,50-63`（200ms 防抖但每次输入仍会入队 `search_sessions`）、`ui/js/state.js:62-72`（统一 60s 超时）
- **证据**：输入过程中每次防抖后都会把一条 `search_sessions` 发送到 Search worker；后端按 FIFO 逐条执行，无法取消前一条；深度搜索（2000 个原生文件）可能需要数秒到数十秒。若用户连续输入，队列会堆积多条过期查询，前端的 `gs.seq` 只丢弃结果，不减少后端工作量。极端情况下深度搜索或 50MB `save_session` 超过 60s，会被前端判为超时（之后后端仍会完成，但前端已按失败处理，可能触发重复保存/提示确认）。
- **建议**：后端为 `search_sessions` 增加“最新查询覆盖旧查询”语义（例如带 `queryId`，Search worker 在处理前跳过已被更新查询取代的请求）；或在 `state.rs` 为 Search worker 使用 `sync_channel(1)` + 只保留最新一条。前端对 `search_sessions`/`save_session` 的长任务适当放宽或按命令配置超时。

#### M-08 权限弹窗的全局 Enter/Esc 捷径存在“误批准”风险，且权限层不参与焦点陷阱
- **位置**：`ui/js/app.js:137-140`（`!state.modalOpen && tab.permissions.length` 时，任何非输入聚焦状态下 Enter = 允许）、`ui/js/chrome.js:331-334`（输入框内 Enter = 允许）、`ui/js/overlays.js:347-375`（`#permission-host` 渲染在 `#app` 之外，`openModal` 只对 `#app` 设 `inert`）
- **证据**：`typing` 只判断 `INPUT/TEXTAREA/SELECT/contentEditable`。若焦点落在任意按钮/链接/标签页（非输入控件）上，按 Enter 激活该控件前会先被捕获为“允许权限”。权限弹窗显示时 `#app` 并未 inert，焦点可能在背景控件上；高频输入场景（在 composer 里打字后 Claude 恰好请求权限，下一次 Enter 被 `onComposerKeyDown` 当作“允许”提交而非发送）。
- **影响**：用户可能在意图执行别的操作时无意批准敏感工具调用（命令执行/文件写入）。虽然有 `perm-modal` 遮罩且占位符提示"请先在弹窗中处理权限请求"，但快捷键仍缺少范围约束。
- **建议**：仅在权限弹窗自身拥有焦点（或 `document.activeElement` 位于 `#permission-host`/`body`）时才启用 Enter=允许；打开权限弹窗时把背景设 `inert` 并把焦点移入弹窗（与 Modal 一致），关闭后恢复；把提示文案与真实行为对齐。

#### M-09 未识别的 `control_request` 子类型被静默忽略，没有回 `control_response` 错误
- **位置**：`ui/js/claude.js:410-428`（非 `can_use_tool` 仅 `dbg(...)`）、`src/claude.rs:861-878`（只在后端跟踪 `can_use_tool`）
- **证据**：Claude Code stream-json 控制协议中除 `can_use_tool` 外还有 `hook_callback`、`mcp_message` 等控制请求（取决于 CLI 配置/版本）。当前前端收到未知子类型时既不显示、也不回包，CLI 可能一直等待该 `request_id` 的响应。
- **影响**：用户配置了 hooks 或 MCP 相关交互时，会话可能表现为“卡住”。目前默认配置下不触发，故定为中低。
- **建议**：对未知 `control_request` 统一回 `control_response`（`subtype: "error"` 或明确的拒绝），并记录日志；必要时在 UI 中提示“不支持的 Claude 控制请求：<subtype>”。

#### M-10 `.cmd` 模式下思考强度覆盖依赖 `%APPDATA%` 路径，含特殊字符即失败；覆盖文件在 `runtime/` 永久累积
- **位置**：`src/claude.rs:389-407`（`app_dir()/runtime/<id>.settings.json`，经 `spawn_command` → `cmd_quote`）、`src/claude.rs:140-149`（拒绝 `" & | < > ^ ( ) % !` 和控制字符）
- **证据**：Windows 用户名允许 `& ( ) % ! ^` 等字符（如 `C:\Users\A&B\AppData\Roaming`）。此时 `cmd_quote` 会明确报错，用户只能换用原生 `claude.exe`（README 已说明此边界，但未说明“选思考强度会触发”）。此外每个带 effort 的会话都会在 `runtime/` 留下一个 `<id>.settings.json`，从不清理；长期使用会累积小文件（按项目“零删除”政策可接受，但可改为写入临时目录或复用单个文件）。
- **建议**：在设置页/启动前对 `cmd_mode` 做一次路径预检并给出明确指引；`runtime/` 文件可改为固定文件名或每次覆盖，或文档说明其位置。

#### M-11 `save_session` 在 `persist` 失败时只回滚内存索引，不回滚已原子替换的会话文件；失败会留下 `.tmp-*`
- **位置**：`src/store.rs:739-766`（先 `atomic_replace(tmp, path)`，再改 `d.index` → `persist`，失败只恢复 `d.index/d.archived`）
- **证据**：对比 `archive_session`/`restore_session` 在 `persist` 失败时会把文件移回（`store.rs:941-949, 1045-1052`），`save_session_limited` 没有。会话正文文件已经是新内容，但 `store.json` 里索引/归档标志回滚为旧值；若该 id 之前是归档状态，重启后列表仍显示为已归档，但 `archive/<id>.json` 是旧副本，`sessions/<id>.json` 是新副本——出现两份不一致的数据。下一次成功保存会重新入索引。
- **影响**：低概率（磁盘满/占位文件）下出现索引与正文短暂不一致；`.tmp-*` 临时文件残留（`fs::write` 失败或 `atomic_replace` 失败）。
- **建议**：失败时把已写好的 `sessions/<id>.json` 视为“新事实”，把索引变更保留（或改为先记 pending 标记）；至少在错误信息中提示。对于 tmp 残留，可按项目“零删除”原则在文档中说明，或复用固定 `.tmp` 名下次覆盖。

#### M-12 终端输出事件与退出事件来自两个独立线程，`term_exit` 可能先于尾部输出到达
- **位置**：`src/terminal.rs:121-164`（reader 线程读取输出；wait 线程 `child.wait()` 后 `sleep(60ms)` 再发 `term_exit`）、`ui/js/terminal.js:97-106`
- **证据**：子进程退出后，reader 线程可能仍有已读出/内核缓冲的输出尚未推送；60ms 是经验值而非同步点（`closed` 标志只用于阻止旧会话退出提示，不保证顺序）。若输出量大或事件循环繁忙，`term_exit` 先到，前端写入灰色"[终端进程已退出…]"后，剩余的 `term` 数据又追加在其后，视觉顺序错乱；另外在 60ms 内的重启（`term_close` → 新 id）不会误显示（id 不同）。
- **建议**：用一个共享完成标志/通道让 wait 线程等 reader 线程 EOF（或 `done` 信号）后再发 `term_exit`；或在 `term_exit` 中携带 reader 是否已结束的信息，由前端延迟一小段时间再显示退出提示（直到收到 `term_eof`）。

#### M-13 启动失败/发送失败路径的运行时状态清理不完整
- **位置**：`ui/js/claude.js:682-691`（`submitPrompt` catch：`runtimeAlive=false` 但不清 `runtimePid`）、`ui/js/claude.js:462-494`（`onProcessExit` 会把 `tab.status` 重置为 idle/empty）
- **证据**：若旧 CLI 进程退出事件晚到（`tab.runtimePid` 仍是旧 pid 且 `runtimeAlive` 已被置 false），`onProcessExit` 会通过 pid 校验并把 `tab.status` 从 `error` 改成 `idle`（有 user 消息时），抹掉刚显示的错误状态；`pendingStart`、`needsRestart` 也未在失败路径统一清空。
- **建议**：失败路径统一走一个 `resetRuntimeState(tab, {status})`；`runtimePid=null`；`onProcessExit` 仅在 `runtimeAlive===false && tab.status==='error'` 等明确条件下才改状态，或比对 `ev.pid` 与当前 `runtimePid` 为空时直接忽略陈旧退出。

#### M-14 工作区选择器在路径读取失败后，“选择此文件夹”仍可点击且指向旧目录
- **位置**：`ui/js/overlays.js:388-404`（`go()` catch 只设置 `error`，不清 `listing`/`cur`；`render()` 中 `chooseBtn.disabled = !listing`）
- **证据**：初始 `go(init)` 成功后 `listing` 非空；用户输入一个不存在的路径点“前往” → `error` 显示错误；但 `listing` 仍是旧目录，`chooseBtn.disabled=false`，点击后 `closeModal` + `onSelect(cur)` 选中的是上一次成功列出的目录，而不是路径框里的内容，容易误操作。
- **建议**：`go()` 开始时清空 `listing`（或失败时将 `chooseBtn.disabled = true` 直到成功），错误信息下方保留“选择上一个有效目录”的明确提示更佳。

#### M-15 工作区路径去重大小写敏感，与前端 `samePath`（大小写不敏感）不一致
- **位置**：`src/store.rs:643-669`（`add_project`/`remove_project` 用 `==` 精确比较 `normalized`）、`ui/js/overlays.js:378` / `ui/js/util.js:21`（前端 `samePath`/`pathKey` 转小写）
- **证据**：Windows 路径大小写不敏感；通过目录选择器/手输（`d:\repo` vs `D:\Repo`）添加同一目录会得到两条项目记录；`remove_project` 只删除完全一致的那条，另一条残留。
- **建议**：后端比较时统一 `to_lowercase()`（或 `std::path::Path` 的规范化 + 小写键）；`add_project` 命中已存在项时保留原 `path` 大小写并更新 `lastOpened`。

### 3.3 低

| 编号 | 位置 | 问题 | 建议 |
| --- | --- | --- | --- |
| L-01 | `ui/js/claude.js:496-510` | `finishPermission` 未触发 `renderTimeline`，工具卡片上的“等待批准”chip 会停留到下一次结构事件 | 完成后对活动标签 `renderTimeline(tab, state.activeId===tab.id)` 或局部更新该卡片状态 |
| L-02 | `ui/js/search.js:90-95` | `openSearchHit` 用固定 `sleep(760)` 等待渲染；长会话/慢机器上可能定位失败 | 在 `openSession` 完成并 `renderTimeline` 后 `requestAnimationFrame` 再定位；失败时重试几次 |
| L-03 | `ui/js/search.js:2-9` | `markSearchTerms` 用 `toLowerCase()` 后按 UTF-16 下标切原文，个别字符（如 `İ`）小写后长度变化会导致高亮错位；`searchTerms` 仅按空格切分，与后端 `split_whitespace` 不一致 | 用逐字符映射（同后端 `lower_chars` 思路）或改用后端返回的 `needle` 定位；前端改用 `split(/\s+/)` 对齐 |
| L-04 | `ui/js/actions.js:133-134` | `closeTab` 在 `saveSession` 之前调用 `cancelRuntimeStart`；若保存失败用户选择不关闭，已启动的回合被取消且 `claude_close` 已发出 | 先保存再取消启动，或在保存失败时恢复状态 |
| L-05 | `ui/js/overlays.js:233-276` | `openModal` 总是 `closeModal(true)` 强制关闭下层 Modal（且 force 跳过 `beforeClose`）；`confirmDialog`/`promptDialog` 因此会替换记忆/提示词编辑器而非叠加。`_memSwitching`/`_promptEditorGuard` 恰好绕开了问题，但机制脆弱 | 支持 Modal 栈（或确认框使用独立容器层），或在 `openModal` 保留 `onClose` 语义并统一处理守卫 |
| L-06 | `ui/js/overlays.js:277-279` | `modalHeadHtml(title, sub, …)` 的 `sub` 未 `esc`，作为隐式“可信 HTML”参数；目前 11 处调用均为静态文案，但属于 XSS 隐患的 API 设计 | 对 `sub` 做 `esc`，需要富文本的调用方显式传 `subHtml` |
| L-07 | `src/store.rs:919-935, 970-987` | 归档条目 `scope` 由“sessions 文件是否存在”推断：Studio 索引存在但正文文件丢失的会话会被标为 `native`，恢复时只移出归档列表；反过来 `restore_session` 只要 `archive/<id>.json` 存在就会移回（不校验 scope） | 以 `origin`/index 来源判断 scope；`restore_session` 仅在 `scope=="studio"` 时移动文件 |
| L-08 | `src/fsapi.rs:931-933, 972` | `read_memory` 去掉 BOM 展示，`save_memory` 写回时不再有 BOM，保存一次即永久改变文件编码细节 | 记录原 BOM 并在保存时写回，或在 UI 说明 |
| L-09 | `src/fsapi.rs:441-446` | `write_export_new` 在 `write_all/flush/sync_all` 失败时留下一个空/半截的 `create_new` 文件（不覆盖已有文件，符合政策，但用户看到残留） | 失败时给用户提示残留文件路径；或文档说明（不引入删除调用） |
| L-10 | `src/fsapi.rs:373-412` | 导出文件名清洗把 `/`、`:` 等替换为 `-`，扩展名大小写判断用 `to_ascii_lowercase().ends_with(extension)`，若扩展名含非 ASCII 会切片 panic（当前只传 `.md`/`.json`，安全） | 对 `extension` 做 ASCII 断言或改用 `strip_suffix` |
| L-11 | `src/native.rs:25-57` | `iso_to_ms` 忽略时区后缀（`+08:00` 会被当 UTC），依赖 Claude 始终写 `Z` | 解析并应用偏移量或显式只接受 `Z` |
| L-12 | `src/native.rs:1221-1227, 1245-1251` | thinking/text 去重键用 `text.chars().take(60)`，同一消息内前 60 字符相同的两个不同块会被误去重 | 改用块完整哈希或 `(msg_id, kind, index)` |
| L-13 | `src/native.rs:598-644` | `scan_native_sessions` 在持有 `native_cache` 互斥锁期间做目录 I/O 与文件解析（`parse_native_meta` 最多 260 行），期间阻塞同缓存的其它访问（`diagnostics` / `list_sessions`） | 锁外解析，锁内仅读取/写回缓存 |
| L-14 | `src/native.rs:425-487` 等 | `iso_to_ms`、`parse_native_meta` 等只读首 260 行取元数据；若对话标题出现在更后面或 model 字段缺失，会回退"未命名" | 已知取舍，可接受 |
| L-15 | `ui/js/chrome.js:343` 附近 / `ui/js/claude.js:164-187` | `onControlRequest` 处理 `can_use_tool` 时设置 `statusBeforePermission`，若在等待期间又收到新的权限请求不覆盖；`onResult` 直接清空 `permissions` 但未为每个 pending 项恢复对应 tool 状态（工具卡片由 `tool_result` 更新，通常没问题） | 保持现状即可，或统一收口权限状态机 |
| L-16 | `ui/js/claude.js:261-273` | 子代理 `parent.subLog` 在重复 assistant 事件时可能重复追加（上限 80 条截断） | 以 `msgId` 去重 |
| L-17 | `src/main.rs:236-246, 254-259` | "close" 动作使 `shutting_down=true` 后，紧随其后的 `state.respond(...)` 发出的 `Response` 事件在事件循环中会被 `_ if shutting_down => return` 丢弃，前端的 `hostCall('window',{action:'close'})` 只能等 60s 超时（通常应用已退出，无感）；若前端已连接但 JS 卡死，关窗请求无法自愈 | 对 `window close` 不依赖响应，或在前端 `closeWindowSafely` 中不 await 该调用；可增加“关闭确认超时后强制退出”的保护 |
| L-18 | `src/main.rs:207-215` | `LoopDestroyed`（OS 注销路径）只等 `storage_done` 最多 2s；若 Storage 队列里有 50MB 会话正在写，2s 后进程退出可能丢失最后一次保存（README 已声明系统强制结束不保证） | 可提高预算或在 `WM_QUERYENDSESSION` 时提前 flush；文档已覆盖，保持现状也可接受 |
| L-19 | `src/fsapi.rs:591-604` | `open_external` 仅检查 `http://`/`https://` 前缀后交给 `rundll32 url.dll,FileProtocolHandler`；未拒绝控制字符/空白/超长 URL | 用 `url` crate 解析并校验 host，或至少拒绝控制字符与空白 |
| L-20 | `src/claude.rs:523-581` 与 `src/fsapi.rs:981-1006` | 图片 MIME/魔数校验逻辑重复两份（函数名不同），后续改格式需改两处 | 抽取到共享模块（如 `image.rs`） |
| L-21 | `ui/js/timeline.js:253-261` 与 `:524-530` | `buildTimelineHtml` 被定义两次（后者覆盖前者，前者死代码）；`renderTimeline(tab, _unused)` 第二参数未使用（调用方仍传布尔值） | 删除前一个定义，清理未用参数 |
| L-22 | `ui/js/palette.js:101-105` | `state.palette` 被赋值/清空但从未被读取（死状态） | 删除 |
| L-23 | `src/state.rs:502-506` 与 `src/store.rs:662-675` | 后端提供 `remove_project` 但前端无任何入口调用（死命令，且不在 README 功能中） | 要么在项目菜单加“移除工作区”，要么删除命令与 storage 分支 |
| L-24 | `src/terminal.rs` 全文 | 模块没有任何单元测试（ID 校验、行列 clamp、退出清理仅靠人工验证） | 补 `valid_term_id`/`close_all`/重复 id 替换等可单测部分（PTY 启动可跳过） |
| L-25 | `tests/` 覆盖 | 前端 `chrome.js`（斜杠/@/粘贴/发送键）、`vault.js`、`safety.js`（记忆编辑器）、`search.js`、`inspector.js`、`subagents.js`、`terminal.js`、`overlays.js`（工作区选择器/设置）、`previews.js` 均无回归测试；Rust `archive_session`/`restore_session`/`save_prompt`/`set_prompt_hidden` 成功路径、`handle_command` 完整分发、`list_sessions` 合并分页、`git_status`/`git_diff` 端到端、`terminal.rs` 无测试 | 优先补 H-01 与工作区选择器，其次 M-02/M-04 相关逻辑单测 |
| L-26 | `ui/js/util.js:6`、`ui/js/*` | 大量超长单行模板字符串（单行 300~700 字符）与全局可变状态 + 同名函数重定义，阅读/合并冲突成本高 | 拆分为更小函数（如 `renderChatHead`、`inspectorOverviewHtml`、`toolBodyHtml` 的每个分支），后续可引入 ES Module |
| L-27 | `ui/vendor/*` | 第三方库（marked/DOMPurify/highlight.js/xterm）未附带版本号与许可证说明文件（只有文件本身）；`Cargo.toml` 依赖使用宽松语义版本，未做 `cargo audit` | 增加 `ui/vendor/README.md` 记录版本与许可证；CI 增加 `cargo audit` 与依赖许可检查 |
| L-28 | `ui/js/search.js:18-49` / `ui/js/chrome.js:181-185` | 搜索/查找等输入框均无 `<label>`，依赖 placeholder（对屏幕阅读器不友好）；全局快捷键 `Ctrl+K` 等无输入法组合处理 `e.isComposing`（仅 composer/palette/search 弹窗处理了） | 为关键输入添加 `aria-label`；全局 keydown 处也跳过 `e.isComposing` |
| L-29 | `src/fsapi.rs:333-372` | `read_file` 对文本按字节截断 `limit` 后 `from_utf8_lossy`，可能切断多字节字符并在末尾产生替换符 `` | 截断到 UTF-8 边界再解码 |
| L-30 | `src/fsapi.rs:610-639` | `debug_log` 日志轮转按目录 mtime 选择最新 `debug-*.log` 并持续追加，文件数随日志量增长、无上限（README 已说明）；多实例并发追加可能交错 | 可接受；如需改进可加 `FILE_APPEND_DATA` + 单行 ≤4KB（已有） |

### 3.4 建议 / 信息类

1. **`ui/js/chrome.js:16` 等**：`contextPercent` 在无 `live` 数据时回退到累计 tokens 并 clamp 到窗口大小；新会话在收到首个 `message_start` 前显示 0%，符合预期。
2. **`src/state.rs:123-136`**：`worker_for` 把所有未知命令都路由到 `Worker::Files`，实际由 `handle_command` 返回“未知命令”。若未来新增耗时命令忘记归类，会阻塞文件类操作队列；建议显式 `match` 并在 `worker_for` 用 `Option` 处理未知命令，或至少加测试断言命令清单全覆盖。
3. **`src/state.rs:190-201`**：`Sessions/Search/Git` 三条只读 worker 不进入 `joins`，退出时直接随进程结束；它们只读（或写内存缓存），无数据安全影响，但若正在读取大文件会被硬中断，属合理取舍；可注释说明。
4. **`ui/js/state.js:65`**：`hostCall` 的 60s 超时对 `save_session`（50MB）与深度 `search_sessions` 偏紧，建议按命令设置超时（参见 M-07）。
5. **`src/web.rs:10-13, 107-109`**：Windows 下页面 URL 为 `https://ccs.localhost/`，而资源处理器与单测按 `ccs://localhost/...` 匹配（注释说明 wry 会把原始 URI 交给资源处理器）。这是正确的架构依赖，但建议增加一条仅在 Windows 上运行的集成冒烟测试（实际请求 `/style.css` 与 `/__payload/<id>`），防止未来升级 wry 时静默破坏大负载通道与静态资源。
6. **`src/claude.rs:349-407`**：`--autocompact`、`--effort`、`--settings <inline json>` 为较新的 Claude Code CLI 参数；若用户安装的是旧版 CLI，`start_session` 会直接 spawn 失败并在前端显示 stderr 尾巴，但错误信息未必直观。建议在 `detect_install` 的版本探测后做一次最低版本提示（目前 version 仅展示）。
7. **`src/native.rs:1043-1294`**：`load_native_doc` 单次 `get_session` 是同步 O(文件行数) 解析，发生在 `Worker::Sessions` 单线程上；`get_session` 与 `list_sessions`/`bootstrap` 共用队列，打开超大原生会话时会拖慢同时到达的 bootstrap/list_sessions。可接受（同类操作少），若后续出现卡顿可拆分缓存命中与解析到独立队列。
8. **`ui/js/overlays.js:372-375`**：`renderPermissionHost` 每次重建整个权限 DOM（`innerHTML`），若权限弹窗正在显示且用户点击按钮瞬间有其它 `chromeSoon` 触发 `renderPermissionHost`，会销毁并重建按钮（点击已发出则无碍，但焦点/悬停态丢失）。可只在权限队列变化时重建。
9. **`ui/js/app.js:116`**：`pagehide` 里 `flushPendingSaves()` 是尽力而为（异步，页面关闭时可能来不及）；主要关闭路径由原生关闭确认保证，可接受。
10. **`scripts/check.ps1`**：已覆盖 fmt/test/clippy/JS 语法/JS 测试，未包含 `cargo audit`、`cargo deny` 或 vendor 文件校验和；可补。

---

## 4. 后端逐模块审查要点

### 4.1 `main.rs`
- 事件循环结构清晰：`shutting_down` 门控 + `ShutdownComplete` 退出；`LoopDestroyed` 兜底处理 `WM_ENDSESSION` 绕过 `CloseRequested` 的情况（`main.rs:207-215`）。
- `evaluate` 每次执行脚本前校验 `webview.url()` 为可信文档（`main.rs:196-200`），这是良好的纵深防御。
- `make_icon` 程序化生成 64×64 RGBA 图标，带 3×3 超采样与 SDF 抗锯齿，正确反预乘（`main.rs:27-121`），无外部依赖。
- 拖拽回调对每次 drop 起线程并在 UI 线程 `Dispatch`（`main.rs:173-190`），只接受 `is_file`，路径 `to_string_lossy`，行为合理。
- 关注点：L-17/L-18 中关闭流程的响应丢弃与 2s 预算；`connected` 之后若渲染进程异常则无法通过正常关闭按钮退出（只能任务管理器）——属于“保存优先于可关”的设计取舍，建议配合 L-17 改进。

### 4.2 `web.rs`
- `payload_id` 只接受 `[A-Za-z0-9_-]+`，一次性 `remove`，120s/32 条上限，路径遍历用例有测试（`web.rs:50-61, 184-201`）。
- 资源匹配严格按方法 + 完整 URI；`X-Content-Type-Options: nosniff`、`Cache-Control: no-store` 均设置。
- `bundle!` 在文件间插入 `\n;\n` 防止 ASI 问题，细节到位。
- 关注点：架构依赖 wry 的 URI 映射行为（建议 5）；`trusted_document` 精确匹配导致未来若增加 hash 路由需同步调整（当前无路由，OK）。

### 4.3 `state.rs`
- 8 类 worker 划分与“慢只读不阻塞交互/存储”的注释一致（`state.rs:121-136`），并有测试锁定分类（`state.rs:551-588`）。
- `run_worker` 对 Storage/Files 在 stopping 时继续排空保证保存不丢（`state.rs:138-156`）；路由线程退出时 `thread::scope` 并行执行 CLI/终端清理（`state.rs:227-239`）。
- `stash_payload` 过期清理与容量上限正确；`respond` 仅对 >512KB 的响应分流。
- `list_sessions` 合并 Studio 索引与原生扫描结果，`resumable` 标记合理；分页字段完整。
- `read_model_picker` 读取 `~/.claude/settings.json` 的 `modelPicker.options` 并去重、截断 40，回退内置 3 个模型；对畸形 JSON 安全跳过。
- `diagnostics` 不含会话正文/凭据，符合隐私说明。
- 关注点：M-07、建议 2/3、L-23。

### 4.4 `claude.rs`
- 探测候选路径顺序合理（`CLAUDE_CODE_BINARY` → npm 全局 → LOCALAPPDATA → 用户目录 → PATH），并把相对 PATH 条目转绝对路径，避免 cwd 变化后执行到项目内的同名恶意 shim（`claude.rs:176-227`），这是很好的安全细节。
- `.cmd` 模式用 `raw_arg("/d /v:off /s /c \"...\"")` 并拒绝一切 cmd 元字符，单测覆盖空格与特殊字符（`claude.rs:138-173, 615-663`）。
- 进程生命周期：stdout/stderr/wait 三线程；`done_rx.recv_timeout(2s)` 尽量在发 `__process_exit` 前排空 stdout；`cleanup_runtime_after_exit` 用 `Arc::ptr_eq` 防止旧进程退出误删新运行时（`claude.rs:492-508, 761-776`，有测试）。
- 权限跟踪与 `permission_response` 校验（`updatedInput` 必须是对象；非 allow 一律 deny）严谨（`claude.rs:861-920`，有测试）。
- 启动参数：`--permission-mode` 白名单、`--model` 校验、`--autocompact` 下限 100k 上限 10M、`--effort` 白名单、fork 组合参数正确；`--include-partial-messages`、`--forward-subagent-text`、`--permission-prompt-tool stdio` 与前端解析匹配。
- 图片块读取：扩展名 → 魔数 → 5MB → base64，最多 10 张（`claude.rs:538-581, 794-802`），错误信息具体。
- 关注点：H-02、M-01、M-06、M-10、L-20、建议 6；`start_session` 在 `child.kill()` 后未 `wait()`（`claude.rs:418-429` 三处），短生命周期子进程可能留下句柄直到进程退出，建议补 `let _ = child.wait();`。

### 4.5 `terminal.rs`
- `valid_term_id`、cwd 校验、行列 clamp、重复 id 先终止旧运行时、进程树终止（`taskkill /PID /T /F` 带 1s 等待与兜底 kill）都正确。
- `exited`/`closed` 两个原子标志区分“进程自然退出”与“用户主动关闭”，退出线程用 `Arc::ptr_eq` 防止误删替代运行时（`terminal.rs:140-164`），与 `claude.rs` 风格一致。
- `close_all` 在关闭时 drain 全部并终止。
- 关注点：M-12、L-24；`start()` 中 `child.kill()` 后同样缺 `wait()`（`terminal.rs:96-107`）。

### 4.6 `native.rs`
- `top_level_type` 快速扫描顶层 `"type"` 以跳过 bookkeeping 大记录，避免把整份 transcript 解析成 `Value`，这是长会话性能的关键优化（`native.rs:683-800`，有测试覆盖转义/嵌套/非法输入）。
- `RawLine` 只反序列化必要字段，`serde` 默认忽略未知字段，避免 `toolUseResult` 双份内存。
- 用量统计正确处理：`message.id` 去重（含子代理共享去重集）、sidechain 只计 token 不计上下文、`live` 取最近主线程请求、compaction 覆盖上下文直到下一次请求、`cost-state` 之后又有新请求则标记 stale、`turnPosition` 计数回退、`durationMs` 取 `turn_duration`（有 4 个单测）。
- 文档缓存按 `mtime + len + 子代理文件指纹` 失效，64MB 估算字节预算 LRU（`native.rs:1376-1470`）。
- 文本清洗 `clean_user_text`/`is_noise_user_text` 处理 system-reminder、本地命令包装、常见噪声前缀。
- 关注点：M-03、L-11、L-12、L-13；`parse_native_meta` 在 `title/cwd/model` 均找到时提前 break，对很长的纯 assistant 开头 transcripts 读取量与 260 行上限可控。

### 4.7 `store.rs`
- 设计（零删除、原子替换、跨进程锁、写前 reload、损坏隔离、索引重建、归档/恢复不覆盖）在代码中逐条落地，注释与实现一致。
- `StoreLock` 用 `File::lock()` RAII 释放；`atomic_replace` 使用 `MoveFileExW(REPLACE_EXISTING | WRITE_THROUGH)`。
- `archive_session`：旧归档先移入 `archive/previous/`（`next_free_path` 生成唯一名），失败回滚；`restore_session`：目标已存在则拒绝、成功后再持久化、失败回滚文件与内存。
- `save_prompt`/`set_prompt_hidden`：ID/标题/内容/分类长度校验、启用上限 200、保留 `createdAt/hidden`、无删除。
- `parse_store_data` 迁移 v0.1/v0.2 `hidden` 为可恢复归档条目。
- 关注点：M-11、M-15、L-07；`load_in` 中 `rebuild_index_from_sessions` 读每个会话文件全文仅取 meta（大文件会多读一遍），可在损坏恢复分支接受（低频）。

### 4.8 `fsapi.rs`
- 目录浏览跳过重目录/符号链接、上限 400/500，排序稳定；`search_files` BFS 访问预算 12,000、深度 7，模糊匹配有单测（`fsapi.rs:1207-1240`）。
- 导出：`safe_export_name` 覆盖保留设备名与遍历；`write_export_new` 用 `create_new` 原子防覆盖并顺延后缀，有重试/不覆盖测试；20MB 上限。
- `reveal_in_explorer` 用 Shell API（`ILCreateFromPathW` + `SHOpenFolderAndSelectItems`）避免 `explorer.exe /select` 的逗号/空格解析问题。
- Git：`-c core.quotepath=false -c core.fsmonitor=false`、`--no-ext-diff --no-color`、`--` 分隔路径、`repo_relative_path` 拒绝遍历、NUL 解析含 rename/copy 的 `origPath` 与 truncated 标志，测试覆盖（`fsapi.rs:1052-1072, 1159-1174`）。
- 记忆编辑器：白名单两处目标、空/超长拒绝、保存前强制备份到 `backups/memory/`、同目录临时文件 + 原子替换，测试辅助函数与多处错误信息具体。
- 图片：`save_pasted_image` 与 `image_preview` 都做 MIME/扩展名 + 魔数 + 5MB 校验。
- 调试日志轮转按“复用最新未满文件”的设计减少文件数，有测试（`fsapi.rs:1242-1266`）。
- 关注点：M-01、M-04、L-08、L-09、L-29、L-19；模块 1,329 行混合 7 类职责，建议后续拆分为 `dirs.rs` / `git.rs` / `export.rs` / `memory.rs` / `image.rs`。

### 4.9 `search.rs`
- 大小写不敏感按字符映射保持下标对齐（`lower_chars`），多关键词去重且最多 6 个，评分 `seg_hits.min(8)` + 标题命中 +20，排序按分数再按时间，`limit` clamp 1..60、`max_native` clamp 1..2000；只读、支持归档过滤、缓存按 mtime+size；有 4 个单测（`search.rs:294-368`）。
- 片段/针（snippet/needle）窗口设计合理，`itemId` 用于 Studio 精确定位、`needle` 用于原生回退定位（前端 `focusSearchHitInActiveTab` 已消费）。
- 关注点：M-02、L-10（缓存淘汰策略）。

### 4.10 `win.rs` / `build.rs`
- 子类化回调内存所有权清晰（`SetWindowSubclass` 失败即释放 Box，`WM_NCDESTROY` 时移除并释放）；`WM_QUERYENDSESSION` 仅发出保存信号并透传 `DefSubclassProc`，不阻止注销。
- 窗口操作覆盖 minimize/maximize/drag/focus；非 Windows 平台有桩实现保证可编译。
- `build.rs` 仅 Windows 使用 `rc.exe`，支持 `RC` 环境变量与 SDK 版本目录回退，找不到时报错明确。

---

## 5. 前端逐模块审查要点

### 5.1 `index.html` / CSP
- CSP 严格（`default-src 'none'`，仅 `script-src 'self'`，`style-src 'self' 'unsafe-inline'` 为 JS 设置内联 style 所需，`img-src data: blob:` 为图片预览，`connect-src 'self'` 为 payload fetch）；无内联 `onclick`，全部走 `data-action` 委托。
- 静态结构语义化较好：`header/main/aside/section`、`aria-label`、按钮 `title`；所有内容区由 JS 渲染。
- 无 `<meta name="color-scheme">` 之类小项可忽略。

### 5.2 `util.js`
- `esc` 覆盖 5 个 HTML 特殊字符；`renderMarkdown` 的净化白名单与后处理（剥离 class、禁用 checkbox、重写链接、包裹代码块）严谨，净化失败回退为转义纯文本（有测试）。
- `lineDiffRows` 采用公共前后缀裁剪的 O(n) 近似 diff（不做中间 LCS），对 Edit 预览足够且性能好；`diffRowsHtml` 超过 160 行折叠。
- `toast` 最多 4 条、带 action 回调；`fuzzyScore` 简单线性。
- `ICON_PATHS` 集中管理，`sparkLogo` 的渐变 id 含尺寸以防重复 id（好细节）。
- 关注点：L-26（`langFromExt` 等超长单行可读性）。

### 5.3 `state.js`
- `hostCall` 超时清理、`__ccsDispatch` 多路分发、`__ccsFetchPayload` 拉取大负载逻辑清晰（有测试）。
- 保存串行化：`saveSession` 在存在 `savePromise` 时等待并重取快照（`state.js:166-177`），`writeSessionSnapshot` 用 `saveTimer !== null` 判断“写入期间是否又有新编辑”以决定 `dirtySave`，`flushPendingSaves` 最多 3 轮并每轮重扫所有 tab（`state.js:263-282`），与 `tests/close.test.js` 9 个场景一一对应，设计非常扎实。
- 设置按 patch 合并（`saveSettingsSoon`/`saveSettingsNow`/`sendSettingsSave`），失败保留 patch 重试（有测试）。
- `clampSettings` 对枚举/数组/zoom 做边界校验。
- 关注点：建议 4（60s 超时）；`clampSettings` 未校验布尔/字符串类型（低风险）。

### 5.4 `app.js`
- 启动顺序：`applyTheme` → 后台 CLI 探测（不阻塞）→ `bootstrap` → 恢复工作区/布局 → 创建 pristine 标签 → 聚焦输入框；boot 失败给出明确错误页与重新加载。
- `interceptLink` 捕获阶段拦截全部 `a[href]`，仅 `a.md-link` 的合法 http(s) 点击才 `openExternal`（有 `tests/links.test.js`）。
- 快捷键表与 README 对照一致；输入法 `isComposing` 在 composer/palette/global-search 弹窗里有处理，但全局 keydown 未处理（L-28）。
- 关注点：M-08、L-17。

### 5.5 `claude.js`
- 协议状态机覆盖完整事件类型：`system(init/status/thinking_tokens/compact_boundary/task_*)`、`stream_event(message_start/content_block_*/message_delta/message_stop)`、`assistant`（含父代理分支）、`user(tool_result)`、`result`、`control_request/cancel/response`、`__process_exit`、`__raw`。
- 用量统计：`applyPromptUsage`/`applyDeltaUsage` 区分“当前上下文占用（最近一次请求）”与“会话累计”（`onResult` 累加 `ev.usage`），`costBase` 处理 `--resume` 重启后的进程内累计成本，`modelUsage` 更新 `contextWindow/modelResolved`；与 README 描述一致。
- 停止流程：interrupt → 10s 升级强制关闭 → 再次 Esc 立即强制；`cancelRuntimeStart` 处理探测期取消（有测试 `stopping during CLI discovery cannot send the delayed prompt`）。
- 排队：busy 时 Enter/Ctrl+Enter/“排队”按钮入队，附件随队，`/clear` 禁止入队，最多 20 条，`result` 后自动 flush、出错暂停、可恢复/清空/移除（有测试覆盖核心）。
- 子代理快捷失败回退：旧版 CLI 无 `task_started` 时回退 `subLog` 展示。
- 关注点：H-01（相邻 `chrome.js`）、M-08、M-13、L-01、L-15、L-16；`attrSel` 的 CSS 选择器转义只处理 `\` 与 `"`，item id 来源受控（uid/tool id），可接受。

### 5.6 `subagents.js`
- 数据模型集中在父 Task/Agent 工具项的 `subagent` 字段（含递归 `events`），`collectSubagents` 深度优先遍历支持嵌套子代理；`normalizeSubagentLoaded` 把持久化后的 `running` 归为 `stopped`，避免重开后永远转圈。
- `task_started/progress/updated/notification` 状态归一化（completed/failed/stopped/running），usage 取最大值防回退，`task_notification` 结束后同步父工具状态并 toast 后台子代理结果。
- 独立子代理视图支持返回上级（`stack`）、实时重渲染节流 55ms、顶部滚动跟随；每秒 ticker 更新已用时长。
- 关注点：M-05 的渲染路径包含子代理卡片；`applySubagentAssistant` 依赖 `parent_tool_use_id` 能找到已登记的 subagent，找不到时返回 false 但 `onAssistantComplete` 已写 `subLog` 兜底；`seen` 标记在持久化时被 `itemForStorage` 移除（`state.js:142-150`），加载后重建。整体健壮。

### 5.7 `timeline.js`
- 长会话窗口化：`TL_TAIL_ITEMS=60`、`TL_CHUNK_ITEMS=80`、`TL_FULL_LIMIT=140`，用 IntersectionObserver（rootMargin 600px）在滚到顶部时按批前插并同步 `scrollTop` 保持视口；`expandTimelineAll` 用于查找/定位；`content-visibility:auto` 配合 `repinTimelineBottom` 多帧重新贴底，注释解释了每次取舍的原因，质量很高。
- 流式：文本/思考增量只 `appendData` 到单个文本节点（查找可跨批次命中），50ms 批处理 + 重建前 flush，`finishStream` 在 result/interrupt/exit 三路径统一收尾（有测试覆盖流式批处理、思考跟随、三种结束路径、appendData 不触发 innerHTML）。
- 工具卡片 `describeTool` 覆盖 Bash/Read/Write/Edit/MultiEdit/NotebookEdit/Glob/Grep/WebFetch/WebSearch/Task/Agent/Skill/ToolSearch/TodoWrite/MCP 等，渲染细节（diff 统计、终端风格、todo 列表）到位。
- 关注点：M-05、L-21；`renderThinkingHtml` 在 `showThinking===false` 时返回空字符串（隐藏但不删数据，符合设置语义）。

### 5.8 `chrome.js`
- 标签栏/侧栏/会话头/输入框渲染完整；`contextWindowForTab` 优先用户预设窗口 → CLI 汇报窗口 → 模型后缀 `[1m]/[200k]` 推断 → 200k 默认，逻辑清晰。
- 侧栏分组（置顶/今天/昨天/近 7 天/更早）、项目筛选、标题过滤、加载更早、全局搜索入口、底部用量与 CLI 状态、回收站/设置按钮齐全。
- Composer：Enter/Ctrl+Enter 发送模式、Shift+Enter 换行、`@` 提及（`open:true` 正常工作）、斜杠弹窗渲染（交互失效见 H-01）、粘贴图片（类型/大小校验、保存到 `pasted-images/`、缩略图）、占位符与排队按钮联动。
- 关注点：H-01、M-08（composer 权限快捷键）、L-01。

### 5.9 `inspector.js` / `previews.js`
- 概览：上下文占用环、token 构成条（按最近一次请求的 live 数据，累计另列）、会话信息、CLAUDE.md 入口、子代理活动、工具/技能/代理/MCP chips；`inspectorFilesHtml` 惰性加载目录并缓存失败信息；Git 变更页含分支/ahead/behind/按状态计数/500 截断提示。
- 预览：文本高亮 + 行号 gutter、2600 行上限提示；Git diff/未跟踪文件预览 3000 行折叠；文件选择器带 150ms 防抖与 seq 防竞态、Enter 选第一项。
- Markdown 导出覆盖用户/Claude/思考（截 3000 字）/工具调用（Bash/Edit diff/结果截 4000 字且转义三反引号）/轮次/系统消息，内容完整。
- 关注点：M-05 的浏览器端还有 `openFilePreview` 对最多 1.5MB 文本做 hljs 高亮（一次性的，可接受）；`openGitPreview` 3000 行 DOM 可接受。

### 5.10 `overlays.js`
- Modal 框架：`inert` + `aria-hidden` + Tab 焦点陷阱 + 焦点恢复 + `beforeClose` 守卫 + `onClose`（有测试）；`placePopover` 处理上下翻转、左右夹取、maxHeight、transformOrigin，细节完善。
- 自定义 Select 注册表支持 triggerLabel/desc/icon/onSelect，`syncSelectValue` 同步隐藏 input 与所有同 id 触发器。
- 权限弹窗按工具类型定制预览（Bash 命令、Edit diff、Write 内容、Read 参数、WebFetch/WebSearch/Task 摘要），展示 “始终允许”的规则说明与 blockedPath。
- 设置页三标签（外观/对话/关于与快捷键）覆盖全部设置项，快捷键说明与 README 一致；工作区选择器支持快速位置/磁盘/上一级/路径输入/字面路径回车。
- 关注点：M-08、M-14、L-05、L-06、建议 8；`SELECT_REGISTRY` 只增不删（每次打开设置覆盖同 id，内存影响可忽略）。

### 5.11 `safety.js` / `vault.js` / `search.js` / `terminal.js` / `palette.js` / `actions.js`
- **safety.js**：回收站展示 scope 徽标/归档时间，无“永久删除”；CLAUDE.md 编辑器双作用域切换、未保存确认、空内容拒绝（前后端双重）、Ctrl+S、保存后展示备份路径、模板只在空白时插入避免覆盖草稿。细节到位。
- **vault.js**：11 条内置模板 + 用户提示词；分类过滤/搜索/隐藏显示/复制为新提示词/编辑；未保存修改确认与草稿保留（`reopenWithDraft`）；标题/内容长度前端校验与后端一致。
- **search.js**：全局搜索 200ms 防抖 + `seq` 防竞态、结果按会话分组、关键词 `<mark>` 高亮转义安全、命中后打开会话定位并闪烁；查找条用 TreeWalker + CSS Highlight API（400 处上限），隐藏的折叠卡片不计入可见文本，窗口化会话自动展开（注释解释了为何不用 `offsetParent` 以避免强制布局），重复匹配 170ms 重算。
- **terminal.js**：xterm.js 懒初始化、FitAddon 自适应（打开/展开/窗口 resize 多次 fit）、主题随三套主题切换、base64 → Uint8Array 写入、退出提示与重启恢复、隐藏保留进程。符合 README 的“全局单终端”边界。
- **palette.js**：命令面板分组（操作/提示词/权限/模型/思考强度/上下文/斜杠/会话）、模糊评分与键盘导航；本地用量统计按 14 天柱状图、项目分布、成本/tokens/轮次聚合（仅 Studio 已加载会话，README 已说明）。
- **actions.js**：`data-action` 分发器覆盖全部按钮动作；主题循环 `THEME_META` 与三套主题标签一致（`palette.js:62` 的 `themeMeta` 写法不同但映射结果经核对是正确的，无 bug）；`setWorkspace` 对 pristine 标签直接切换 cwd 并刷新文件/Git，对已有会话仅提示新会话生效；归档/恢复/分叉/拖拽/CLI 重检实现完整。
- **关注点**：M-14（overlays）、L-02/L-03（search）、L-04（closeTab）、L-23（死命令）。

### 5.12 `style.css`
- 三套主题通过 CSS 变量切换，`[data-theme]` 作用于 html/body；`prefers-reduced-motion` 全量降级动画；`focus-visible` 规则 5 处；响应式断点 1240/1100/1080/900 与 `applyLayout` 的 1180/960 阈值基本协调。
- 长会话性能：`.item { content-visibility:auto; contain-intrinsic-size: auto 72px; }`、流式 `.assistant-main.streaming .md-body { white-space: pre-wrap }` 与光标动画。
- 未发现远程 `url()`/`@import`/`expression` 等风险；`!important` 使用克制（6 处）。
- 小项：`style-src` 需要 `unsafe-inline` 是因为 JS 会写 `style` 属性（宽度/高度/位置），符合设计；未来若想移除可改用 CSSOM 属性赋值（实际上 DOM `el.style.x = ...` 不需要 `unsafe-inline`，但模板中的 `style="..."` 属性需要——当前多处模板内联 style，可接受）。

---

## 6. 安全专章

### 6.1 威胁模型
- 应用的信任边界是**内置 WebView 文档**。一旦渲染进程被 XSS 攻陷，攻击者可通过 `window.ipc.postMessage` 调用所有命令，等价于本地用户权限（可读任意文件、写工作区导出/CLAUDE.md、启动 PowerShell 终端、启动 Claude 进程）。因此 CSP 与 Markdown 净化是核心防线。
- 后端不设 per-command 认证是正确的（同源单页应用），但意味着“WebView 内容不可被第三方内容注入”必须始终成立。

### 6.2 做得好的方面（逐条核对）
| 项目 | 证据 |
| --- | --- |
| 严格 CSP | `index.html:5`；`web.rs` 单测断言 CSP 字符串包含 `default-src 'none'; script-src 'self';` 与 `frame-src 'none'` |
| 导航/新窗口/下载禁止 | `web.rs:125-127`；`trusted_document` 精确匹配，单测覆盖 12 种伪造 URL |
| IPC 来源校验 | `web.rs:128-131` 校验 `req.uri()` |
| 静态资源白名单 | `web.rs:92-98` 只服务 4 个精确 URI + GET |
| 一次性大负载 | `state.rs:86-103` + `web.rs:50-90`（一次性移除、120s 过期、上限 32、ID 白名单） |
| 无远程内容 | 所有脚本/样式/字体均内嵌；`connect-src 'self'` 限制 fetch 仅同源 |
| XSS 净化 | `DOMPurify.sanitize` 白名单标签/属性、禁 data/aria 属性、链接仅 http(s)、剥离 `class`/`id`、禁用 input、`hljs` 转义、净化异常回退转义文本（有测试） |
| 链接隔离 | 全局捕获拦截所有 `<a href>` 点击/中键/右键；仅 `md-link` + http(s) 走 `open_external`（有测试）；后端再次校验前缀 |
| 命令注入 | `.cmd` 参数/路径拒绝 `" & | < > ^ ( ) % !` 与控制字符；模型名白名单；参数以 `Command::arg` 传递不使用 shell |
| 路径遍历 | `valid_id`（会话/提示词/终端）、`repo_relative_path`（Git）、`safe_export_name`（导出）、`payload_id`、`find_native_path` ID 校验、`save_pasted_image` 扩展名固定 |
| 图片校验 | 扩展名 + 魔数 + 5MB 上限 + 空文件检查（`claude.rs:538-581`、`fsapi.rs:996-1006, 1271-1329`） |
| 权限回填 | 后端保存原始 `input`，`updatedInput` 必须为对象；非允许即拒绝；失效/缺失拒绝批准（`claude.rs:861-920`，单测） |
| 零删除 | `src/` 与 `ui/js/` 无删除文件调用（仅 `#[cfg(test)]` 清理临时目录）；归档为移动；备份只增不减 |
| 原子写与并发 | `atomic_replace` + `StoreLock` + 写前 reload + 损坏隔离；会话/设置/归档/记忆/提示词全覆盖 |
| 诊断脱敏 | `diagnostics` 只含路径、计数、版本，无正文/凭据 |
| DevTools | 仅 `debug_assertions` 开启（`web.rs:124`） |

### 6.3 注意点（非漏洞但应知晓）
1. **H-02** 推送事件无上限：超大工具输出可使渲染进程内存飙升或事件丢失（可用性/健壮性，不是绕过）。
2. **M-01** 空路径回落进程 cwd：后端校验缺口。
3. **M-08** 权限弹窗快捷键范围过宽：社交工程/误操作风险。
4. **`open_external`**（L-19）只做前缀判断。
5. **`read_file`/`read_memory`/`image_preview`/`git_diff`** 接受 WebView 传来的任意绝对路径——这是“预览/记忆编辑器”功能的必要能力，符合桌面应用信任模型；建议在文档中明确“IPC 无细粒度授权，安全依赖 WebView 内容完整性”。
6. **`save_memory`** 写入工作区 `CLAUDE.md` 会被 Claude 自动读取，属于有意功能；备份与空内容保护已有。
7. **`window` 关闭流程**对前端存活的依赖（L-17）：不是安全漏洞，但影响可用性。
8. **依赖安全**：未做 `cargo audit`；`wry`/`tao`/`portable-pty` 等为较新 crates；`Cargo.lock` 已提交固定版本（好）。Vendor 前端库无版本说明（L-27）。
9. **`cmd_mode` 的回退错误信息**（M-10）不会静默失败，是显式报错，安全性没问题。

---

## 7. 并发与持久化专章

### 7.1 线程/队列模型
- UI 线程（tao）：窗口操作、`evaluate_script`、拖拽回调、关闭编排。
- 路由线程：解析 IPC JSON，`window`/`set_zoom` 走 UI 线程，其余按 `worker_for` 投递到 8 条 FIFO 队列。
- 各队列职责：Detection（仅 `claude_refresh`）、Claude（所有 `claude_*` 写操作，保证单会话 FIFO 与“终止旧进程→启动新进程”有序）、Terminal、Storage（保存/设置/项目/归档/提示词）、Sessions（bootstrap/get_session/list_sessions/diagnostics）、Search、Git、Files（目录/文件/导出/记忆/图片/open/debug_log 等）。
- 进程后台线程：每个 CLI 3 个（stdout/stderr/wait），每个终端 2 个（reader/wait），`probe_version` 2 个读管道线程，拖拽 drop 线程。
- 关闭：路由退出 → `stopping=true` → 关闭所有 worker 通道 → 并行 `claude::shutdown_all` / `terminal::close_all` → join 被跟踪 worker → `ShutdownComplete` → UI 线程退出。Storage 在 stopping 后仍排空，`LoopDestroyed` 兜底等待 `storage_done` 2s。

### 7.2 持久化正确性评估
| 场景 | 行为 | 评价 |
| --- | --- | --- |
| 设置并发修改（多窗口） | `save_settings` 在 `StoreLock` 内 reload + 顶层键合并 + 原子写 | 优（有测试） |
| 会话保存 | `StoreLock` 内 reload → 写 `sessions/<id>.json` 临时文件 → 原子替换 → 更新索引 → `persist` | 良；M-11 提到 persist 失败时索引回滚与文件不一致 |
| 归档/恢复 | 文件移动 + 索引更新 + persist，失败回滚（含文件移回） | 优（仅 L-07 的 scope 边界） |
| 损坏恢复 | `store.json` 隔离另存 + 从 `sessions/*.json` 重建索引 | 优（有测试） |
| 超大会话 | 50MB 上限，写入前拒绝（有测试） | 优 |
| 原子替换 | `MoveFileExW(REPLACE_EXISTING|WRITE_THROUGH)`；非 Windows 回退 rename | 优 |
| 记忆编辑器 | 先备份旧文件 → 同目录临时文件 → 原子替换；空/超长拒绝 | 优（L-08 BOM） |
| 导出 | `create_new` 不覆盖、冲突顺延 `-2..-999`、`sync_all` | 优（L-09 失败残留） |
| 提示词 | ID/长度校验、200 上限、隐藏不删除、reload 后合并 | 优 |
| CLI 会话并发（跨进程） | ❌ 无跨进程互斥（M-06） | 需改进 |
| 多窗口读取 | 读走内存（settings/projects/prompts/archived 可能滞后于其它窗口，直到本窗口写入 reload） | 可接受，见 M-06 附近说明 |

### 7.3 锁顺序与死锁检查
- `StoreLock`（文件锁）→ `Store.data`（内存 Mutex）→ `persist`；全模块唯一顺序，无反向获取。
- `state.runtimes` / `state.terminals` / `state.native_cache` / `native_sessions` / `search_cache` / `payloads` 各锁之间无嵌套获取（`search_sessions` 在缓存锁内调用 `store.get_session` 只读文件、不取 `Store.data`；`respond` 先释放业务锁再取 `payloads`）。未发现锁顺序反转。
- `claude::answer_permission` 先释放 `pending_permissions` 再 `write_json`（避免持锁写阻塞 stdout 读取），注释明确。
- `Mutex` 中毒统一 `unwrap_or_else(|e| e.into_inner())`，不会因单次 panic 连锁崩溃（release 下 panic=abort，实际不会中毒）。

---

## 8. 性能与长会话专章

### 8.1 已有的优秀设计
- 编译期 `include_str!` 打包全部前端资源，启动零磁盘依赖。
- 原生转录选择性解析（跳过 bookkeeping 行 + `RawLine` 忽略 `toolUseResult`）+ `top_level_type` 快速扫描。
- 解析缓存：元数据 512 条 / 文档 64MB LRU / 搜索 256 条（mtime+size 校验，子代理指纹失效）。
- 时间线窗口化（60/80/140）+ `content-visibility:auto` + 多帧贴底补偿；流式 50ms 批处理 + 单文本节点 `appendData`；assistant 最终 HTML `WeakMap` 缓存；查找不触发强制布局。
- 大 IPC 响应一次拉取，不塞进 `evaluate_script`（但推送方向未做，见 H-02）。
- 搜索 6 关键词上限、每会话 4 条匹配、原生默认 120 条（可扩 2000）、每段 12000 字符/600 段；文件搜索访问预算 12,000、深度 7；目录上限 400/500；Git 文件 500；预览 800KB/1.5MB、2600 行；diff 120k 字符、未跟踪 400KB。
- 终端输出 8KB 分块 base64 推送。

### 8.2 主要热点（按影响排序）
1. **M-02 搜索缓存整对象克隆 + Studio 片段无上限**：每次查询的分配量最大风险点，深度搜索尤甚。
2. **M-05 时间线重建重复高亮/diff**：流式期间 CPU 热点。
3. **M-03 原生文档缓存命中深拷贝**：超大原生会话重新打开时的内存峰值。
4. **H-02 无界推送事件**：大工具输出时内存/延迟峰值与丢事件。
5. **M-04 Git 全量输出无上限/无超时**：大仓库/无 .gitignore 场景。
6. **M-07 搜索请求不合并**：连续输入时后端排队做无用功。
7. **`native.rs` 扫描持锁 I/O（L-13）**、**`load_native_doc` 与 bootstrap 同队列（建议 7）**：中长会话的启动/切换延迟。
8. **`openUsage` 仅统计已加载的 400 条会话**（README 未明确说明该上限，只说明“仅统计 Studio 保存的会话”）：若 Studio 会话超过 400 个，统计会偏低，建议改为后端汇总或当 `sessionsHasMore` 时提示“基于已加载的 N 条”。

---

## 9. 测试覆盖评估

### 9.1 现有测试清单与评价
- **Rust（46）**：`claude.rs` 8（模型白名单、shim 拒绝/空格保留、版本探测超时、权限跟踪/回显/更新校验、旧退出不删新运行时、图片魔数）；`fsapi.rs` 11（MIME/魔数、repo 路径、git 头解析、导出命名/JSON/不覆盖/冲突顺延、git 状态解析截断、文件搜索、debug 日志轮转）；`native.rs` 10（iso 时间、文本清洗、截断、顶层类型、extract、上下文窗口后缀、usage 去重/子代理/压缩/stale、子代理指纹）；`search.rs` 4；`store.rs` 9（ID、路径规范化、设置合并、唯一 token、跨实例合并、损坏隔离重建、归档缺失恢复拒绝、超大会话拒绝）；`web.rs` 3（导航/IPC 白名单、资源白名单与 CSP、payload 一次性）；`state.rs` 1（worker 分类）。
- **JS（22）**：`links.test.js` 1（链接隔离）；`medium.test.js` 4（payload 拉取分发、interrupt 升级强停、加载更多去重、Modal inert/焦点）；`close.test.js` 9（关窗保存、注销 checkpoint、保存中编辑、失败重试、连续立即写串行、失败仍需确认、流式快照、编辑无限不耗尽预算、保存失败阻止关闭/归档）；`streaming.test.js` 8（排队、流式批处理/结束格式化、思考流、三路径收尾、Markdown 链接/净化回退、权限回显、权限单飞/取消、发现期取消）。
- **优点**：JS 测试用 `vm` 加载**真实源文件**而非复制逻辑，断言具体行为与协议形状；Rust 测试覆盖了所有安全关键路径（路径/注入/权限/并发/恢复）。
- **问题**：正是由于没有覆盖 `chrome.js` 的斜杠弹窗，H-01 未被发现。

### 9.2 建议补充的测试（按优先级）
1. `chrome.js` 斜杠弹窗：`updateSlashPopup` 后 Enter/Tab/ArrowDown/Esc 行为（直接防 H-01 回归）。
2. 工作区选择器 `openWorkspacePicker`：失败路径的 choose 按钮状态（M-14）。
3. Rust：`archive_session`→`restore_session` 往返（含 `archive/previous` 冲突、恢复目标已存在拒绝、native 条目不移动文件）；`save_prompt`/`set_prompt_hidden` 校验与上限；`list_sessions` 合并/分页/归档过滤；`handle_command` 集成路由（覆盖每个命令名至少到达正确分支）；`worker_for` 对所有 `handle_command` 命令的完整分类断言（防新增命令落入 Files）。
4. Rust：`terminal.rs` 纯逻辑（`valid_term_id`、clamp、重复 id 终止旧运行时——可用 mock 或放宽结构）。
5. Rust：搜索缓存借用/截断行为，`git_status` 解析大输出截断（已部分覆盖）。
6. JS：`search.js`（`markSearchTerms` 转义/多词/长结果、`runFind` 可见性过滤）、`vault.js`（长度校验/隐藏恢复/未保存确认）、`safety.js`（记忆编辑器空内容/作用域切换）、`inspector.js`（Git 渲染转义）、`previews.js`（diff 分类/导出 Markdown 转义三反引号）、`subagents.js`（task_* 状态映射与父状态同步）。
7. 建议 `check.ps1` 增加 `cargo clippy` 已完成；可加 `cargo audit`、vendor 文件哈希清单。

---

## 10. 可维护性观察

- **后端**：模块头注释解释了安全契约与设计原因；错误信息全部为具体中文；`lock()` 统一中毒处理；测试内联在模块中便于阅读。主要可读性问题是 `fsapi.rs`（1,329 行）与 `native.rs`（1,470 行）偏大，以及 `claude.rs`/`fsapi.rs` 重复的图片 MIME 逻辑。
- **前端**：全局函数 + 全局可变 `state`，无模块边界；同名函数覆盖（`buildTimelineHtml`）和超长模板字符串让静态分析困难；`esc()` 纪律很好但依赖人工遵守（如 `modalHeadHtml` 的 `sub`）。`todo`/`STARTERS`/`SLASH_INFO` 等常量集中在使用处，尚可。
- **注释质量**：多处注释解释了“为什么”而不是“做什么”（例如 `run_worker` 的队列分工理由、`timeline.js` 的窗口化与 `content-visibility` 取舍、`native.rs` 的 `top_level_type` 动机、`claude.rs` 的 cmd.exe `%` 展开风险、`store.rs` 的跨进程合并原因），这是本项目代码最突出的优点之一。
- **文档**：README 的架构/安全承诺/已知边界与代码逐条吻合（本次核对：`--autocompact`、`--effort`、零删除、缓存上限 256、64MB LRU、500 文件、120k diff、400KB 未跟踪、60/80/140 窗口、50MB 会话、400 分页、200 提示词、400 查找命中、`pasted-images` 不清理、全局单终端、10 秒强停等全部对得上）。仅发现 README 第 312 行 `D:ClaudeCodeWindows.test030` 少了反斜杠（`D:\ClaudeCodeWindows\.test030` 在文档别处写法正确），属笔误。

---

## 11. 优先修复路线图

### P0（建议下个版本前）
1. **H-01** 斜杠命令弹窗补 `open: true`（1 行）+ 回归测试。
2. **H-02** 推送事件大小上限：超过阈值走 payload 拉取；大行截断/保护；记录 `evaluate_script` 失败。

### P1（近期）
3. **M-01** 空路径校验（`normalize_path` 或命令入口）。
4. **M-02 / M-03** 搜索缓存借用（或 `Arc` 共享）+ Studio 片段截断；原生文档缓存存 `Arc<Value>`/序列化串。
5. **M-04** Git 子进程超时 + 输出上限（或去掉 `--untracked-files=all`）。
6. **M-08** 权限快捷键范围收紧 + 权限层焦点管理。
7. **M-06** 跨进程会话互斥（命名互斥体或 session lock 文件）。
8. **M-05** 时间线工具卡片渲染缓存/惰性 body。

### P2（随后）
9. M-07 搜索请求合并/取消 + 按命令超时。
10. M-09 未知控制请求回错误响应。
11. M-11/M-12/M-13/M-14/M-15 及各项 L 级清理。
12. 测试补充（9.2）与 `cargo audit`、vendor 许可说明。
13. 可选重构：拆分 `fsapi.rs`/`native.rs`，前端将 `chrome.js`/`claude.js`/`timeline.js`/`overlays.js` 拆小，统一 `esc`/HTML 构建约定。

---

## 12. 附录

### 12.1 本次实际执行的验证命令
```
cargo test --all-targets        # 46 passed; 0 failed
node --test tests/*.test.js     # 22 passed; 0 failed
grep -n "state.slash\|slash.open" ui/js/*.js   # 确认 H-01：slash 对象无 open 字段
```

### 12.2 前后端协议字段核对结果
所有 50+ 个命令的入参/返回字段与前端消费点逐一核对**一致**（bootstrap、list_sessions、get_session、save_session、archive/restore/list_archived、search_sessions、save_prompt/set_prompt_hidden、add/remove_project、claude_start/send/interrupt/control/permission/close/refresh、term_start/write/resize/close、read_memory/save_memory、save_pasted_image/image_preview、list_drives/list_dir_dirs/list_dir_entries/search_files/read_file、export_markdown/export_json、open_path/open_external、debug_log、git_status/git_diff、diagnostics、set_zoom、window 的 minimize/maximize/drag/focus/close/cancelClose）。未发现字段名或语义错配。`remove_project`、`set_max_thinking_tokens` 控制子类型在前端无调用点（前者为死命令 L-23；后者是透传给 CLI 的控制协议白名单，属于预留能力）。

### 12.3 审查覆盖声明
- 已读：`Cargo.toml`、`build.rs`、`src/*.rs`（10/10）、`ui/index.html`、`ui/style.css`（全文扫描 + 关键段落）、`ui/js/*.js`（16/16 全文）、`tests/*.test.js`（4/4）、`scripts/*.ps1`（2/2）、`README.md`（架构/边界/安全章节）、`ui/vendor/*` 的打包方式与体积（未逐行审计第三方库源码）。
- 未读（按要求排除）：`docs/code-review-report.md`、`.review_diff_tmp.txt`、`.probe/` 下任何历史产物、`.playwright-mcp/` 日志。
- 本报告中的所有行号均对应 HEAD `388e990` 时的文件内容。
