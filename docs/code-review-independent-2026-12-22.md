# Claude Code Studio 前后端独立代码审查报告

- 审查日期：2026-12-22
- 项目版本：Claude Code Studio v1.0.0
- 代码基线：`388e9909b70e5ca2663787d7e53d7bc0b761fdd4`（`main`）
- 审查方式：第一方源码通读、跨模块调用链复核、静态构建与测试、五项最小动态复现
- 本报告性质：从当前源码独立得出的审查结果；未读取、引用或沿用本机已有审查报告
- 源码改动：无。本次只新增本报告，没有修改受审业务代码

## 1. 执行摘要

当前实现已经具备完整的桌面应用骨架：Rust/Tao/Wry 原生宿主、WebView2 单页前端、Claude CLI 长驻流式协议、ConPTY 终端、JSON 会话存储、原生 JSONL 导入和全局搜索均有清晰模块边界。Markdown 净化、CSP、IPC 文档来源校验、Git 参数传递、导出防覆盖、图片 magic 校验、原子替换和存储文件锁等安全设计值得保留。

但现有测试全绿并不能证明关键路径已经可靠。审查确认了以下优先风险：

1. **权限决策错误**：焦点位于“拒绝”按钮时按 Enter，全局快捷键会阻止按钮默认行为并发送 `allow`。已动态复现。
2. **静默数据丢失或覆盖**：关闭时流式增量可被误判为已保存；CLAUDE.md 保存期间的新输入会被误标为已保存；多实例同 ID 会话保存缺少版本冲突检测；启动迁移和非 UTF-8 配置恢复也存在覆盖风险。
3. **进程与任务控制可能失效**：一个 Claude stdin 阻塞写会卡住所有 Claude 会话的控制命令；ConPTY 写入、Git 子进程和输出转发缺少完整的有界资源模型。
4. **异步操作归属不完整**：旧 Claude 进程事件、Git 响应、模态框响应、附件保存和搜索定位可落入较新的界面状态。
5. **Windows 生命周期仍有协议缺口**：注销 checkpoint 没有完成回执；裸 PID `taskkill` 存在 PID 复用竞态；页面失效后缺少可控的原生关闭降级路径。
6. **发布脚本未完全绑定本次构建产物**：可受 Cargo 目标目录/目标三元组影响，却固定复制 `target/release` 下文件，并在元数据校验前覆盖正式 dist EXE。

综合判断：**不建议在修复高优先级问题并补充对应回归测试之前，把当前版本作为具备可靠关闭保存、并发编辑和进程控制保证的正式版本发布。** 一般渲染、构建和单元测试基础较好，但高风险主要集中在测试较少覆盖的跨模块时序与失败路径。

### 1.1 问题统计

| 优先级 | 数量 | 含义 |
|---|---:|---|
| 高 | 11 | 权限错误、静默数据丢失/覆盖、重复执行或严重资源/进程失控风险 |
| 中 | 22 | 明确功能错误、状态污染、一致性问题、可访问性障碍或显著可靠性缺陷 |
| 低 | 12 | 局部正确性、诊断、边界一致性、供应链元数据和发布流程改进项 |
| 合计 | 45 | 已按根因合并重复候选，不等同于原始候选数量 |

“高”不表示每一项都已在真实 WebView2/Claude CLI 环境中触发。文中分别标注为 **已复现**、**静态确认** 或 **条件性风险**。

## 2. 范围、方法与限制

### 2.1 已通读范围

- Rust 后端：`src/main.rs`、`web.rs`、`state.rs`、`win.rs`、`claude.rs`、`store.rs`、`fsapi.rs`、`native.rs`、`search.rs`、`terminal.rs`。
- 第一方前端：`ui/index.html`、`ui/style.css` 及 `ui/js/` 全部第一方 JavaScript。
- 测试与发布：`tests/`、`scripts/check.ps1`、`scripts/build.ps1`、`Cargo.toml`、`Cargo.lock`、`build.rs`、`assets/claude-code-studio.rc`、`.gitignore`。
- 本地第三方资源：`ui/vendor/marked.js`、`purify.js`、`highlight.js`、`xterm.js`、`addon-fit.js` 及相关 CSS，检查了加载顺序、版本头、公开接口和应用调用边界。

13 个区域通读任务均完成并保存结果。原始结果包含 101 条候选；本报告经过主线程代码复核、语义去重和严重程度校准后保留 45 项。首次跨模块复审、完整性检查和独立对抗核验因服务端 HTTP 429/用量限制未全部完成；续跑也未产生新的完成项，已停止该续跑，未将未完成核验描述为通过。

### 2.2 明确排除的材料

未读取或使用：

- `docs/code-review-report.md`
- `docs/code-review-full-2026-12-22.md`
- `.review_diff_tmp.txt`
- `.probe/` 下的实验、备份和探测脚本
- `target/`、`dist/` 中既有产物作为代码证据
- WebView2 用户数据、真实用户会话及本机历史审查资料

`target/release` 仅用于本次 release 构建产物检查，不作为源码审查依据。

### 2.3 验证边界

已实际执行构建、静态检查、单元测试和隔离的最小 JavaScript 动态复现；**未执行**真实 Claude CLI 端到端会话、真实 WebView2 UI 自动化、真实 ConPTY 压力测试、真实多进程文件写入竞争、Windows 注销实验或第三方压缩库完整安全审计。因此：

- “已复现”表示在隔离 VM/DOM/IPC 模拟环境中按真实函数逻辑复现，不等于完成真实桌面端到端验证。
- “静态确认”表示控制流和数据流可从源码直接确定，但触发频率未测量。
- “条件性风险”依赖特定系统时序、PID 复用、进程挂起或外部修改，不能表述为每次必然发生。
- 未对压缩第三方库逐指令证明正确性，也未声称发现其内部漏洞。

## 3. 架构与数据流概览

### 3.1 原生宿主与 IPC

页面以 `window.ipc.postMessage` 发送 `{cmd, reqId, ...}`。Rust 路由线程按 Detection、Claude、Terminal、Storage、Sessions、Search、Git、Files 八类 worker 分发。小响应通过 `evaluate_script` 调用 `window.__ccsDispatch`；大于 512 KiB 的响应存入一次性 `PayloadMap`，页面再从 `ccs://` 协议拉取。

所有 `claude_*` 共用一个 FIFO worker，所有 `term_*` 共用另一个 FIFO worker；worker 同步执行命令。这一设计简化了同资源操作顺序，但也使“一个阻塞操作卡住全部控制命令”成为核心结构性风险。

### 3.2 Claude 与终端

- Claude CLI 使用长驻 `stream-json` 双向进程，分别读取 stdout/stderr，并处理 assistant、stream_event、result、control_request、权限、子代理、usage、成本和进程退出。
- 终端通过 portable-pty/ConPTY 启动 PowerShell；读线程把输出以 base64 事件发给前端 xterm.js，另一线程等待子进程退出。
- 进程替换已使用 `Arc::ptr_eq` 防止旧退出清理新运行时，这是良好基础；但普通事件仍缺少端到端 generation 标识，关闭确认和写阻塞处理尚不完整。

### 3.3 存储、搜索与文件系统

- `store.json` 保存设置、项目、索引、归档和提示词；每个 Studio 会话另存 `sessions/<id>.json`。
- `store.lock` 串行化跨进程 read-modify-write；同目录临时文件和 `MoveFileExW` 原子替换降低半文件风险。
- 文件锁保证互斥，**不等于**同会话正文的乐观并发版本控制，也不使“正文 + 索引”成为单一事务。
- 原生 JSONL 选择性解析、子代理用量去重和文档缓存降低加载成本；搜索有独立 worker，但缓存与内容范围仍缺少统一字节预算。

### 3.4 前端状态与 UI

前端为无框架原生 JavaScript，共享全局 `state`，各标签保存消息、流式状态、附件、草稿、权限、用量和异步 Promise。大量异步回调需要同时校验“请求代次 + 标签 ID + 模态框实例 + 运行时 generation”；当前只在部分路径实现了这些校验。

## 4. 架构优点与应保留的安全边界

1. **Markdown 安全链路较完整**：Marked 解析后使用 DOMPurify 白名单，再清理属性并限制链接协议；Highlight.js 输入来自 `textContent`，异常时回退为转义文本。
2. **CSP 与资源边界严格**：`ui/index.html:5` 默认拒绝资源，脚本仅允许 self，禁止 frame/object/form/base，图片不允许远程 HTTP；第三方库编译期内嵌，避免运行时 CDN 篡改和可用性风险。
3. **原生页面信任检查明确**：`src/web.rs` 校验精确文档来源，限制导航、新窗口、下载和 IPC 来源，并有大 payload 一次性读取测试。
4. **进程替换清理有对象身份判断**：`src/claude.rs:761-775`、`src/terminal.rs:144-151` 使用 `Arc::ptr_eq`，避免旧退出事件误删替代运行时。
5. **存储写入不是直接截断**：常规写入使用唯一临时文件和原子替换；跨进程锁内 reload 合并不相关字段，已有设置/项目合并测试。
6. **路径与参数安全有良好基础**：会话 ID 白名单；Git 使用参数数组和 `--`，状态使用 NUL 分隔；导出安全文件名配合 `create_new` 防覆盖。
7. **图片不仅依赖扩展名**：粘贴、预览和发送均校验格式签名，且多处有内容大小限制。
8. **只读诊断保护正文**：诊断快照不包含会话正文、提示词、凭据或工作区文件内容。
9. **长会话已有性能意识**：选择性 JSON 解析、LRU、时间线窗口、`content-visibility`、流式批量 DOM 更新均有针对性实现。
10. **通用模态框基础优于多数手写 UI**：有 `inert`、焦点迁移、Tab 圈和焦点恢复；问题集中在权限弹窗和连续替换等特定路径。

---

## 5. 高优先级问题（11 项）

### H-01 权限弹窗中聚焦“拒绝”后按 Enter 会发送允许

- 位置：`ui/js/app.js:132-140`；权限按钮位于 `ui/js/overlays.js:355-365`。
- 状态：**已动态复现**。
- 证据：全局 `keydown` 把 INPUT/TEXTAREA/SELECT/contentEditable 视为 typing，却不包括 BUTTON。存在权限请求且没有通用 modal 时，任何非 typing 目标的 Enter 都被 `preventDefault()` 并调用 `resolvePermission(..., 'allow')`，因此按钮自身的拒绝 click 不会按默认方式发生。
- 失败场景：用户 Tab 到“拒绝”按钮并按 Enter，实际发送允许。复现输出为 `permission_enter_prevented=true`、`permission_decision={"id":"req-1","value":"allow"}`。
- 修复：权限 Enter 快捷键只在非交互元素上生效；至少排除 `button, a[href], [role=button], [contenteditable]` 及所有表单控件。若焦点已在拒绝/允许/始终允许按钮，应让原生 click 决定行为，不再拦截。优先把权限弹窗纳入统一 focus trap，并默认聚焦安全操作。
- 回归：分别聚焦拒绝、仅本次允许、始终允许和输入框，验证 Enter 的最终决策；另测 IME、Esc 和多权限队列。

### H-02 关闭期间追加的流式增量可被误判为已保存

- 位置：`ui/js/state.js:178-217`，尤其 `:191-196`；关闭入口 `ui/js/app.js:43-60`。
- 状态：**已动态复现**。
- 证据：保存成功后仅以 `tab.saveTimer !== null` 判断是否出现更新。流式 delta 可直接修改 items，不必然创建 saveTimer，因此快照生成后的新内容没有参与 dirty 判定。
- 失败场景：关闭 flush 保存了 `partial`，等待响应期间收到 `late-delta`，旧保存返回成功后将 `dirtySave=false`，随后发送原生 close。复现输出为 `stream_save_requests=1`、`stream_persisted_text=partial`、`stream_memory_text=partial + late-delta`、`stream_dirty_after_close=false`、`stream_native_close_sent=true`。
- 修复：为每个 tab 引入单调 `mutationRevision`。快照捕获 revision，成功响应只确认该 revision；若当前 revision 更大，必须再保存一个快照，关闭只能在最新 revision 落盘后结束。不要用 timer 是否存在代替数据版本。
- 回归：在保存 pending 时分别追加 stream delta、工具结果、标题修改和子代理事件；连续新增内容要有总关闭预算和失败可见性。

### H-03 CLAUDE.md 保存期间的新输入被误标为已提交

- 位置：`ui/js/safety.js:91-106`。
- 状态：**已动态复现**。
- 证据：请求参数引用可变的 `mem.content`；等待期间 input 继续更新它。响应返回后执行 `mem.original = mem.content; mem.draft = mem.content; mem.dirty=false`，把响应时尚未提交的较新文本当成 original。
- 失败场景：提交内容 A，等待时输入 AB，后端只保存 A，响应却把 original 标为 AB 并清除 dirty。复现输出为 `memory_submitted_content=A`、`memory_original_after_response=AB`、`memory_dirty_after_response=false`。
- 修复：保存前捕获不可变 `submittedContent` 和 revision；只允许该精确快照更新 original。响应时若 textarea 已变化，保留 dirty 和新草稿。保存期间可禁止关闭/作用域切换，但不能靠禁用编辑掩盖版本问题。
- 回归：覆盖 pending 时继续输入、模板插入、作用域切换、关闭和失败重试；断言磁盘内容、original、draft、dirty 四者一致。

### H-04 多实例保存同一 Session ID 时旧快照可覆盖新正文

- 位置：`src/store.rs:739-765`；调用方 `ui/js/state.js:191-192`。
- 状态：**静态确认**。
- 证据：锁内只 `reload_from_disk(store.json)`，没有读取当前 `sessions/<id>.json` 的 revision/hash，随后直接以调用方完整 items 替换正文。`StoreLock` 只能保证先后写，不知道哪个快照更新。
- 失败场景：窗口 A、B 打开同一 ID；A 保存新消息成功，B 随后用旧 items 自动保存，A 的新正文被覆盖，双方都收到成功。普通会话覆盖前没有 previous 正文副本。
- 修复：打开时返回持久 revision，保存携带 `expectedRevision`；在 StoreLock 内比较磁盘当前版本，不匹配则返回冲突。可配合同 ID 单写者租约、显式合并/覆盖界面和上一版正文备份。
- 回归：两个独立 Store/进程交错保存同 ID，验证旧 revision 必须失败且新正文保持；同时覆盖索引和归档状态。

### H-05 启动迁移和索引重建在锁外构造状态，锁内写回时不重读

- 位置：`src/store.rs:517-547`。
- 状态：**静态确认，依赖跨实例时序**。
- 证据：读取、损坏隔离 rename、扫描 sessions 都在 StoreLock 外；需要迁移/重建时，`:542-545` 才取锁并直接 persist 启动时的 data，没有 `reload_from_disk`。
- 失败场景：A 读到旧 hidden 配置后暂停，B 保存新提示词；A 随后取得锁并写回不含新提示词的旧状态。类似地，锁外 quarantine 可能移走另一实例刚修复的有效文件。
- 修复：读取、隔离、迁移和写回纳入同一锁临界区；取得锁后重新读取最新文件，再应用纯迁移和缺失索引项。quarantine 前验证磁盘内容仍等于此前判损内容。
- 回归：用线程屏障控制 `load_in` 与 `save_prompt/save_settings/archive` 交错，验证所有新字段保留。

### H-06 非 UTF-8 store.json 不进入损坏隔离，可能持续阻塞写入或覆盖原件

- 位置：`src/store.rs:523-546`；后续重读位于 `src/store.rs:576-580`。
- 状态：**静态确认**。
- 证据：只有 `read_to_string` 成功后的 JSON 解析错误才调用 quarantine；`InvalidData` 仅记录 recovery。若无可重建 sessions，之后每次 reload 仍失败；若有可重建 sessions，启动可直接 persist 默认/重建数据而未保留原文件副本。
- 失败场景：文件含 `0xFF`。无 sessions 时设置和会话保存持续失败；有 sessions 时原设置、项目、提示词和归档元数据可能被覆盖且没有 `store.json.corrupt-*`。
- 修复：统一使用 `fs::read` + `serde_json::from_slice`，将 UTF-8 和 JSON 语法损坏都纳入隔离；隔离失败时禁止覆盖原路径。
- 回归：无效 UTF-8 × 有/无 sessions × 隔离成功/失败，检查原件保留、恢复提示和后续可写性。

### H-07 单个 Claude stdin 阻塞写会卡住所有 Claude 会话的控制操作

- 位置：`src/claude.rs:253-272`；`src/state.rs:123-155,227-239`。
- 状态：**静态确认，依赖子进程不再读取 stdin**。
- 证据：`writeln!/flush` 无超时并持有 stdin 锁，注释已承认可无限阻塞。所有 `claude_*` 在一个 FIFO worker 中同步执行，后续 interrupt、权限响应、send、close 都排队；正常停机会 join worker。`terminate` 使用 `try_lock`，拿不到锁时无法通过 take/drop stdin 唤醒该写操作。
- 失败场景：一个 CLI 挂起且管道写满，其他会话也无法停止、授权或关闭；前端 60 秒超时不会取消 Rust 写操作。
- 修复：每运行时独立有界写入队列和写线程；控制面可并发执行关闭。保留可关闭的管道所有权/句柄以唤醒写线程，设置背压、deadline 和明确的进程死亡状态，避免无限 join。
- 回归：用不读 stdin 的辅助进程填满管道，验证其他会话 interrupt/权限/close 和全局退出仍有界完成。

### H-08 Windows 注销只发送异步 checkpoint，没有完成回执

- 位置：`src/win.rs:53-70`、`src/main.rs:207-213`、`ui/js/state.js:85`。
- 状态：**条件性系统风险**。
- 证据：`WM_QUERYENDSESSION` 发送 `Dispatch(checkpoint)` 后立即 `DefSubclassProc`；前端 flush 没有 native ack。`WM_ENDSESSION` 可绕过 CloseRequested，`LoopDestroyed` 仅给已提交存储最多 2 秒，不能保证 WebView 新快照已经提交。
- 失败场景：注销发生在流式生成或慢盘保存期间，Windows 在快照完成前结束进程；已存在于页面的新消息未落盘。
- 修复：实现 checkpoint 请求 ID、flush 完成/失败回执和明确系统时间预算；在允许范围内延迟响应查询，并确保原生层能推进已确认保存。无法完成时要记录可恢复状态，而不是静默成功。
- 回归：Windows 注销集成测试覆盖慢保存、持续流、保存失败和注销被取消；不能只测前端 flush 函数。

### H-09 按裸 PID 强制终止进程树存在 PID 复用风险

- 位置：`src/win.rs:121-148`；Claude 替换 `src/claude.rs:339-347,922-928`；终端 `src/terminal.rs:36-45`。
- 状态：**条件性系统风险**。
- 证据：`terminate_tree` 仅执行 `taskkill /PID <pid> /T /F`，不保留/验证原进程句柄身份，也不检查 taskkill 退出状态。Claude 替换最多等旧进程 2 秒，超时仍启动同会话新进程；close 不等待退出确认。
- 失败场景：旧进程退出后 PID 在终止调用前被系统复用，命令可能作用于非预期进程；或者终止失败但界面已报告关闭成功并丢失可重试引用。真实发生率取决于 Windows 调度和权限。
- 修复：优先使用 Job Object 管理进程树及 `KILL_ON_JOB_CLOSE`；保留原进程句柄并验证身份/退出。让终止返回 Result，替换前必须确认旧运行时退出或进入明确不可恢复错误，不要无提示并行写同一原生会话。
- 回归：注入 taskkill 失败、超时、旧进程快速退出和新进程替换；不能通过真实随机 PID 复用做破坏性测试，应抽象终止接口做故障注入。

### H-10 Git 子进程无超时、无读取阶段输出上限

- 位置：`src/fsapi.rs:653-669,795-835,857-879`。
- 状态：**静态确认**。
- 证据：`Command::output()` 等待退出并完整收集 stdout/stderr。500 条状态限制在完整读入后才生效；120,000 字符 diff 截断也在完整 Vec/String 分配后执行。
- 失败场景：大型生成文件或大量未跟踪文件使 Git 输出数百 MB，造成内存峰值；Git/配置处理程序不退出时，唯一 Git worker 永久阻塞。
- 修复：改为 spawn + 有界流式读取 stdout/stderr + deadline；超限/超时终止并回收子进程，返回结构化 `truncated/timeout/error`。状态与 diff 都在读取阶段设上限。
- 回归：构造大 status/diff、长时间不退出和 stderr 洪峰，断言内存、延迟、子进程回收和错误传播。

### H-11 普通 Claude 事件缺少运行时 generation，旧进程事件可污染替代进程

- 位置：`src/claude.rs:439-462`；`ui/js/claude.js:126-140,462-493`。
- 状态：**静态确认，依赖进程替换与事件排队时序**。
- 证据：普通事件只携带 `sessionId`，没有 pid/generation；前端仅对 `__process_exit` 比较 pid。后端 closed 检查与 `send_event` 之间也存在竞态，已排队事件无法在替换后失效。
- 失败场景：同 session 重启后，旧进程的 result/stream/permission/control_response 晚到，被应用到新 runtime，可提前结束新 turn、追加旧文本、显示旧权限或消费同名 control 状态。
- 修复：启动时生成单调 generation，所有 stdout/stderr/exit 事件都携带 `{sessionId,generation,pid}`；前端绑定当前 runtime generation 并统一拒绝旧事件，不能只在 exit 特判。
- 回归：替换前后注入旧 result、stream、权限、stderr 和 exit，验证新运行时状态完全不受影响。

---

## 6. 中优先级问题（22 项）

### M-01 IPC 超时后自动重发可能重复提交提示词和工具执行

- 位置：`ui/js/state.js:60-70`、`ui/js/claude.js:640-660`。
- 证据与场景：60 秒超时只删除前端 pending，不取消后端操作；`ensureRuntimeAndSend` 对所有 send 错误自动重启并重发。若第一次已写入但响应丢失，重发会重复用户提示，甚至重复有副作用的工具调用。
- 修复：区分“确定未写入”和“结果未知”，后者不得自动重放；为用户提示和写操作引入幂等 request ID，并提供人工重试。测试延迟成功响应超过 60 秒的场景。

### M-02 页面失效时原生关闭没有降级出口，CLAUDE.md 草稿也未纳入关闭保护

- 位置：`src/main.rs:217-228`、`ui/js/app.js:43-60`、`ui/js/safety.js:60-79`。
- 证据与场景：IPC 一旦 connected，CloseRequested 只发给页面；页面异常、JS 卡死或保存 Promise 永不完成时，没有确认超时和二次强制关闭界面。`closeWindowSafely` 只 flush 会话/设置，不调用 memory editor 的 `beforeClose`，未保存 CLAUDE.md 草稿可直接丢失。
- 修复：统一所有编辑器草稿的 close guard；原生层增加“等待保存—明确提示—用户主动强制关闭”的有界协议。测试内存草稿、无响应页面和保存失败。

### M-03 合法 JSON 的字段类型错误会被转换为空数组并随后持久化

- 位置：`src/store.rs:391-433`。
- 证据与场景：`projects/index/archived/prompts` 类型错误使用 `unwrap_or_default()`。例如 prompts 意外成为对象后，用户只改一个设置，也会把 `prompts: []` 写回，原可修复数据被静默抹除。
- 修复：字段存在但类型错误应拒绝写入并保留原件，或走明确版本迁移；参数化测试所有已知字段类型错误。

### M-04 会话正文与全局索引分两步提交，失败/崩溃后互相矛盾

- 位置：`src/store.rs:748-765`。
- 证据与场景：正文先原子替换，再 persist store.json；后者失败只回滚内存 index，不回滚正文。界面可提示“未保存”，但磁盘正文已变、侧栏仍是旧标题/时间，归档状态也可能不一致。
- 修复：定义提交点并实现可恢复事务/journal，或保留旧正文并可靠回滚；启动时校正已有 ID 的索引元数据。增加 persist 故障和两步间崩溃测试。

### M-05 损坏归档恢复被吞错，回滚移动失败也被忽略

- 位置：`src/store.rs:986-1054`，相关归档回滚 `:941-949`。
- 证据与场景：移动归档后用 `.ok()` 吞掉读取/解析错误，继续移除回收站条目并返回成功；打开时才报损坏。persist 失败后的反向移动若也失败，实际文件位置与元数据不一致，且没有组合错误。
- 修复：移动前验证归档结构；判损则原位保留并返回错误。回滚结果必须上报并写入 recovery，启动时修复位置不一致。

### M-06 只读存储接口长期返回进程内缓存

- 位置：`src/store.rs:566-569` 及 `projects/list_index/list_archived/prompts`；`ui/js/actions.js:214-220`。
- 证据与场景：其他实例写入后，当前实例重新 bootstrap、列表、搜索仍可能看到启动时数据，直到本实例发生写入或重启。
- 修复：按 store 文件 generation 刷新，或提供统一 `refresh_from_disk` 并在用户触发读取前调用；测试两个 Store 的读己之写与刷新可见性。

### M-07 Git 失败被呈现为“干净/无差异”，旧响应还可污染新工作区

- 位置：`src/fsapi.rs:795-835,857-879`、`ui/js/inspector.js:99-119`。
- 证据与场景：show-toplevel、branch、status 的 ok/stderr 被忽略；diff 全部失败仍返回空字符串。前端对空 files 显示“工作区很干净”，请求也未绑定发起时 cwd，旧仓库响应可写入已切换的 tab；请求失败时保留旧快照但清除 dirty。
- 修复：后端传播每个关键命令错误；前端引入 git request token + cwd + workspace generation，失败时保留明确 error/stale 状态，不显示干净。测试损坏 index、权限错误和 A/B 工作区慢响应交错。

### M-08 仓库/工作区词法路径检查不能阻止符号链接越界读取

- 位置：`src/fsapi.rs:675-701,839-855`，文件树预览也跟随链接。
- 证据与场景：`repo_relative_path` 只拒绝绝对路径和 `..`，untracked 分支随后 `root.join(rel)` 并 `File::open`。仓库内符号链接指向外部文本时，点击未跟踪文件会读取目标正文，越过注释声明的仓库边界。
- 修复：canonicalize 根和目标，明确处理符号链接、junction、重解析点并验证包含关系；需要抗本地 TOCTOU 时基于打开句柄校验最终路径。增加 Windows 链接测试。

### M-09 CLAUDE.md 缺少外部版本冲突检查，截断读取也未阻止覆盖

- 位置：`src/fsapi.rs:910-976`、`ui/js/safety.js:39-47,91-104`。
- 证据与场景：read 返回 `modified` 和 `truncated`，save 不携带 expectedModified；外部编辑器写入 V2 后，旧缓冲区可直接覆盖。前端忽略 truncated，可能把 600,000 字节前缀当成完整文件保存，形成静默截断。
- 修复：保存时校验 expectedModified/hash；truncated 文件禁止直接覆盖，提供完整读取或显式导出后编辑。冲突时提供重载、比较和显式覆盖。

### M-10 大 IPC payload 拉取失败后原请求悬挂到 60 秒

- 位置：`src/state.rs:70-81`、`ui/js/state.js:93-99`。
- 状态：**已动态复现**。
- 证据与场景：大响应脚本只传 payload id，不传原 reqId；fetch/404/JSON 失败后 catch 只 dbg。复现输出为 `large_payload_pending_after_failure=1`、`large_payload_settled_after_failure=false`。
- 修复：把原 reqId 一并传给 `__ccsFetchPayload`，失败时精确 reject 原 Promise，并支持有限重试/明确恢复；补 404、网络失败、坏 JSON 和一次性过期测试。

### M-11 终端早退后，晚到启动响应会把 running 重新设为 true

- 位置：`ui/js/terminal.js:60-79,101-105`。
- 状态：**已动态复现**。
- 证据与场景：成功 continuation 只检查 sessionId，不检查是否已收到 exit。先 exit 后 resolve start 的复现输出为 `terminal_running_after_early_exit=true`、`terminal_starting_after_early_exit=false`。
- 修复：为每次启动设置 generation 和 exited 状态；响应必须同时匹配 sid/generation 且未退出，否则清理并不再激活。测试快速退出、重启和旧响应交错。

### M-12 终端/Claude 终止失败仍报告成功，运行时被提前删除

- 位置：`src/terminal.rs:36-45,220-225`、`src/claude.rs:922-928`、`ui/js/terminal.js:81-88`。
- 证据与场景：kill 错误被丢弃，close 无条件 ok；前端 restart 即使新启动抛错也继续 toast“终端已重启”。可能残留进程且无法通过原会话重试。
- 修复：后端确认退出后才成功，失败保留可重试状态；前端仅在 start 成功后提示重启成功。覆盖 close/start 两类失败。

### M-13 ConPTY 阻塞写会卡住终端 close/restart/resize

- 位置：`src/terminal.rs:177-190`、`src/state.rs:123-155`。
- 证据与场景：唯一 Terminal worker 上 `write_all/flush` 无超时；子程序不读 stdin 且管道写满时，控制命令排队，前端超时不能取消后端。
- 修复：专用写线程 + 有界输入队列，控制命令可并发终止并唤醒写线程；设置单次与待写字节上限和背压。

### M-14 PTY 输出无聚合、背压或可见丢弃策略

- 位置：`src/terminal.rs:121-134`、`ui/js/terminal.js:97-100`。
- 证据与场景：每次 read 都立即 base64/JSON/send_event，主线程逐事件 evaluate_script，前端同步 atob/xterm.write；持续输出可造成事件和解析队列积压，send_event 失败被静默忽略。
- 修复：按时间/字节聚合，有界待发队列和高水位暂停读取；若允许丢弃必须报告字节数。增加吞吐、内存和 UI 延迟压力测试。

### M-15 原生文档与搜索缓存的名义容量不能形成实际内存上限

- 位置：`src/native.rs:1269-1271,1407-1468`、`src/search.rs:370-388,390-404`。
- 证据与场景：文档估算漏掉大型 tool input；单文档超过 64 MiB 时清空其他缓存后仍插入。搜索缓存只限 256 条，Studio 文本没有同等段长限制，命中/写入还深拷贝完整 Segment。
- 修复：按保留对象全部字符串与容器开销计字节，超预算单文档不缓存；使用 Arc/借用避免深拷贝，按总字节淘汰。测试大 input、单条超限和命中峰值。

### M-16 单个非 UTF-8 JSONL 行会静默截断后续会话、用量和搜索

- 位置：`src/native.rs:1052-1060`、usage 扫描 `:1338-1342`、`src/search.rs:146-149`。
- 证据与场景：read_line/lines 遇 Err 直接 break/map_while 结束，却仍返回部分成功。坏行之后的有效消息、usage 和搜索内容全部缺失，列表与详情范围也可能不同。
- 修复：按 `read_until(b'\n')` 分行，单行 UTF-8/JSON 错误局部跳过并报告 partial；真正 I/O 错误向上传播。测试坏行前后均有有效记录。

### M-17 搜索、文件选择和 @ 补全存在旧结果归属竞态

- 位置：`ui/js/search.js:32-60,90-107`、`ui/js/previews.js:49-73`、`ui/js/chrome.js:287-305`。
- 证据与场景：输入变化不会立即使旧 items 失效，Enter 可打开上一次查询结果；@ seq 在关闭后重新从 1 开始，旧 Promise 可在重开后覆盖新查询；搜索定位依赖固定 sleep 和完成时 activeTab，可能滚动错误会话。
- 修复：使用全局单调 request token，输入时立即清空/失效旧结果；捕获目标 tab 并在定位前重新确认。测试 debounce 内 Enter、关闭重开和 A/B 会话慢响应。

### M-18 粘贴图片异步保存后可能附到另一个会话

- 位置：`ui/js/chrome.js:379-399`。
- 证据与场景：FileReader 和 `save_pasted_image` await 之后才调用 `activeTab()`，用户期间切换标签会把附件加入新标签，而后台提示仍称添加成功。
- 修复：开始粘贴时捕获 tab ID/附件草稿 generation，完成后写回原 tab；若 tab 已关闭则提示并清理无引用临时图片。测试慢保存期间切换和关闭。

### M-19 权限弹窗缺少焦点圈、背景隔离和可访问名称

- 位置：`ui/js/overlays.js:347-365`。
- 证据与场景：有 `role=alertdialog` 和 `aria-modal`，但没有 `aria-labelledby/aria-label`、主动 focus、Tab 圈或 app inert；背景仍可被键盘访问。该缺陷与 H-01 叠加会扩大误批准风险。
- 修复：复用通用 modal 的可访问性机制，默认聚焦拒绝/安全按钮，限制背景指针和键盘事件，补齐名称、描述和焦点恢复。用真实 WebView2 键盘测试。

### M-20 折叠面板、仅 hover 操作和可点击 div 阻碍键盘使用

- 位置：`ui/js/actions.js:10-15`、`ui/style.css:92-94,115-116,160-162,327-328,462-463`、`ui/js/chrome.js:82-96`、`ui/js/inspector.js:73-82,119`。
- 证据与场景：折叠只把宽度设 0，子控件仍可 Tab；会话操作仅 hover display；消息操作和 inactive 标签关闭按钮聚焦时仍透明；会话项、文件树和 Git 行是只有点击语义的 div。
- 修复：同步 inert/aria-hidden 和焦点迁移；提供可见“更多操作”按钮与 `:focus-within`；交互行改 button 或补齐 role/tabindex/Enter/Space。覆盖纯键盘完整流程。

### M-21 构建脚本可能复制陈旧 EXE，并在验证前破坏正式 dist 产物

- 位置：`scripts/build.ps1:27-43`。
- 证据与场景：Cargo 可尊重 `CARGO_TARGET_DIR/CARGO_BUILD_TARGET`，脚本却固定读取 `target/release/...exe`；该文件可能是旧构建。随后先覆盖 dist，再检查版本/ProductName，校验失败会留下坏发布物。Cargo 命令也未使用 `--locked`。
- 修复：显式统一 target dir/target，或从 `cargo metadata`/一致构建输出定位；使用 `--locked`，先构建和验证唯一临时文件，全部通过后再原子替换 dist；版本做精确四段匹配。

### M-22 三套主题的信息文字和代码注释对比度不足

- 位置：`ui/style.css:24-32,264,362,566` 等。
- 证据与场景：按当前颜色计算，暖纸 `--text-3 #928678` 在 `#fcf9f4` 上约 3.387:1，黑曜石 `--text-3 #82796d` 在 `#201d19` 上约 3.920:1；暖纸/黑曜石/深海代码注释分别约 2.781:1、3.300:1、4.189:1，低于普通文字 4.5:1。
- 修复：拆分装饰弱文字与承载信息的辅助文字 token，后者在实际背景上至少 4.5:1；三主题自动测试 placeholder、说明、状态与代码注释。

---

## 7. 低优先级问题（12 项）

### L-01 导出失败可能留下零字节或残缺最终文件
`src/fsapi.rs:425-447` 直接以最终名称 `create_new`，write/flush/sync 失败后不清理本次新文件。建议同目录临时文件完整写入并 sync 后提交，或失败时只清理由本次创建的文件；注入各 I/O 阶段故障。

### L-02 图片 5 MB 上限存在 metadata/read TOCTOU
`src/claude.rs:552-575`、`src/fsapi.rs:1311-1324` 先按路径查 metadata，再重新打开并无硬 take 地读取，文件替换/增长可绕过已检查大小。只打开一次句柄，读取 `limit+1` 字节实施硬上限，再验证 magic。

### L-03 目录条数限制在完整枚举和排序之后执行
`src/fsapi.rs:100-118,138-187,243-247` 先 collect/sort 再 truncate，超大单层目录仍产生高 CPU/内存峰值。应在读取阶段设置每层上限、总 deadline 和 truncated 标志。

### L-04 原生文本块去重只取前 60 字符
`src/native.rs:1221-1250` 将同 message.id、同类型、同前 60 字符但后缀不同的合法 text/thinking 块误判重复。使用完整内容 hash、块 ID 或块索引；增加同前缀不同后缀测试。

### L-05 原生搜索重复 assistant 记录且完整解析无关大记录
`src/search.rs:147-149,197-217` 未按 message.id 去重，重复片段会虚高评分并提前耗尽 600 段额度；每行先构建完整 Value 也浪费大记录分配。与完整加载器共享选择性解析和块去重逻辑。

### L-06 时间线展开到 `_renderFrom=0` 后会永久渲染全部历史
`ui/js/timeline.js:55-60,106-123` 在窗口曾为 0 后，新会话自然增长到 140 条以上仍返回 0，长会话逐渐重新构建全量 DOM。区分“用户临时全部展开”和“允许自动窗口化”，新消息增长后恢复尾部窗口，并做长会话性能测试。

### L-07 延迟滚动与通知“查看”没有固定目标标签
`ui/js/timeline.js:137-142,178-184`、`ui/js/subagents.js:255-267` 的 rAF/timeout 或 toast 回调执行时只操作当前 activeTab。切换标签后可能滚动错误会话，或从当前会话找不到来源子代理。捕获 tab ID 并在回调中校验；通知应激活来源 tab 后查看。

### L-08 进程退出和权限结束未统一收敛工具卡状态
`ui/js/claude.js:462-510` 的 `onProcessExit` 只明确收敛子代理，主工具 running/waiting 可能残留；`finishPermission` 未统一重绘工具卡，取消状态可能仍像 running。建立单一 turn finalizer，使所有工具、权限、流和队列一次性进入终态。

### L-09 累计用量与轮次成本的展示口径不完整
`ui/js/palette.js:2-30` 只遍历当前已加载的 400 条分页列表，未加载旧会话不计入“累计”；`ui/js/claude.js:39-55` 对 output_tokens 取历史最大值且新 prompt 不重置 live，可能高估上下文；`:397` 轮次摘要使用进程累计 `total_cost_usd`，与 tab 的 baseline 口径不同。统计应从后端完整索引聚合；live 按请求 ID 重置；成本明确“本轮/进程累计/会话累计”。

### L-10 终端尺寸和退出码边界不一致
`src/terminal.rs:60-69,193-207` 启动限制 30..300/6..120，resize 却是 20..400/4..200；`:157-160` 把高于 i32::MAX 的 Windows 退出码统一显示为 -1。共用 normalize 函数并返回实际尺寸；退出码用 u32/u64，wait 错误单独表示。

### L-11 若干 UI 细节造成错误内容或草稿丢失

- `ui/js/chrome.js:258,343`：slash 状态创建为 `{active,items}`，键盘分支却检查 `slash.open`，导致斜杠弹层键盘选择不可达。
- `ui/js/previews.js:22-31`：所有 `+++`/`---` 开头行都视为 diff 元数据，真实 `++value`/`--value` 源码行可能误分类；应按 hunk 状态解析。
- `ui/js/previews.js:5-45`、`ui/js/vault.js:140-151`：预览响应没有 modal 实例 token，可能覆盖新模态框；提示词保存 pending 时仍可编辑，晚到成功会打开库并丢新草稿。
- `ui/js/overlays.js:235-275,295-310`：连续替换 modal 时 prevFocus 可能已删除；输入弹窗 Enter 未处理 IME composition。
- `ui/index.html` 的透明“回到最新消息”按钮与 `ui/style.css:1047` 等输入焦点规则还需检查 Tab 顺序和可见焦点。

建议统一 UI operation token、modal ownership、草稿 revision 和 composition 处理，并补键盘/IME 回归。

### L-12 xterm/FitAddon 缺少可追踪版本和完整性元数据
`ui/vendor/xterm.js:1`、`ui/vendor/addon-fit.js:1` 没有明确版本/上游提交/许可证头；FitAddon 使用 `_terminal._core` 私有接口，现有 `scripts/check.ps1:22-28` 又只检查 `ui/js`，不包含 vendor 语法。建立可机读 vendor 清单（版本、URL/commit、SHA-256、许可证），构建时校验并增加同源兼容性测试。本次已额外运行 vendor 语法检查且通过，因此这是流程缺口，不是当前语法错误。

---

## 8. 公开产品边界与实现缺陷的区分

以下内容不应仅因“有限制”就计为漏洞，但需要在 UI/文档中保持可见：

1. **原生搜索范围**：`src/search.rs:188-215` 每会话只索引前 600 段、每段前 12,000 字符，README 已公开描述。本报告不把它列为高优先级隐藏漏洞。不过重复 assistant 会无谓消耗额度，且单会话 partial 状态仍可进一步在结果页说明，见 L-05。
2. **终端权限模型**：`ui/js/terminal.js:1-2` 和页面常驻提示明确说明终端命令不经过 Claude 权限弹窗。这是产品设计边界，不是权限绕过；但用户必须能清楚区分 Claude 审批与直接 shell。
3. **存储快照截断**：`ui/js/state.js:138-156` 将 text 限为 200,000、result 限为 300,000 字符。若这是明确的单会话资源策略，应增加 `truncated/originalLength` 元数据，避免把截断副本误认为无损备份。
4. **JSON 导出复用存储截断函数**：`ui/js/actions.js:246-268` 同样会删节长字段，而命令面板称“完整会话快照”。建议导出原始值并单独设置导出上限，或明确标注“应用存储格式/有截断”。
5. **IPC 60 秒超时**：前端 timeout 是 UI 等待上限，不是后端取消；任何自动恢复逻辑都必须把它视为“结果未知”，见 M-01。
6. **原生记录只读**：归档 native 会话只改变可见性，不修改 `~/.claude/projects` 原始记录，这是应保留的明确边界。

## 9. 测试与发布验证结果

### 9.1 已执行且通过

| 检查 | 结果 |
|---|---|
| `scripts/check.ps1` | 退出码 0，输出 `All release checks passed.` |
| `cargo fmt --all -- --check` | 通过 |
| `cargo test --all-targets` | 46/46 通过 |
| `cargo clippy --all-targets --all-features -- -D warnings` | 通过 |
| 第一方 `ui/js/*.js` 的 `node --check` | 通过 |
| Node 回归测试 | 22/22 通过 |
| `cargo build --release --locked` | 成功 |
| `cargo test --release --locked --all-targets` | 46/46 通过 |
| 所有 `ui/vendor/*.js` 的 `node --check` | 通过 |
| Node 前端回归额外连续 3 轮 | 3/3 全部通过 |
| `git diff --check -- src ui tests scripts build.rs Cargo.toml assets/claude-code-studio.rc` | 无输出，通过 |
| release EXE 元数据 | `VersionMatches=True`、`ProductNameMatches=True`，大小 2,971,648 字节 |
| 验证后受审源码 `git diff --stat` / scoped `git status --short` | 无输出，未修改受审源码 |

测试环境：Windows 10、Rust/Cargo 1.100.1、Node.js v26.14.0。锁文件中的直接依赖版本包括 base64 0.23.1、portable-pty 0.9.0、serde 1.0.230、serde_json 1.0.157、tao 0.34.8、wry 0.53.5。

### 9.2 五项最小动态复现汇总

| 编号 | 复现结果 |
|---|---|
| H-01 | `permission_enter_prevented=true`；最终 decision 为 `allow` |
| H-02 | 持久化仅 `partial`，内存为 `partial + late-delta`，但仍 native close |
| H-03 | 提交 A，响应后 original 为 AB，dirty 为 false |
| M-10 | fetch 失败后 pending 仍为 1，未 settle |
| M-11 | 早退后晚到 start 成功使 `running=true` |

这些复现证明对应状态机错误可发生；没有把它们扩大描述为真实 CLI 工具已执行、真实文件已丢失或真实 WebView 已完成端到端测试。

### 9.3 关键测试缺口

1. 关闭测试没有覆盖“保存 pending 时直接追加 stream delta”这一 exact interleaving。
2. 大 payload 测试只有成功路径且替换真实 dispatcher，没有 fetch 失败/过期/坏 JSON。
3. Markdown 测试多数用 DOMPurify stub，未在真实 CSP/WebView2 中验证完整 vendor 链路。
4. 缺少真实 ConPTY 写阻塞、输出洪峰、尾部 EOF 和终止故障注入。
5. 缺少真实 Claude 进程替换、旧事件、stdin 阻塞、结果未知重放和权限键盘端到端测试。
6. 多实例测试主要是同进程顺序调用，未覆盖真实锁竞争、同 ID revision 和启动迁移交错。
7. 缺少非 UTF-8 store、字段类型错误、正文/index 两阶段故障和损坏归档恢复测试。
8. 缺少真实 Git 大输出、超时、非零退出、符号链接/junction 和 A/B 工作区慢响应测试。
9. 缺少三主题对比度、纯键盘、IME、焦点顺序和屏幕阅读器检查。
10. 缺少发布脚本对 `CARGO_TARGET_DIR/CARGO_BUILD_TARGET`、陈旧 EXE、校验失败回滚和锁定依赖的测试。

## 10. 分阶段修复建议

### P0：发布阻断项

1. 修复 H-01 权限键盘决策，先加真实键盘回归。
2. 引入会话和 CLAUDE.md 的 mutation revision，修复 H-02/H-03；关闭协议覆盖所有草稿。
3. 为同 ID 会话保存引入 expectedRevision，修复启动迁移锁外写回和非 UTF-8 恢复。
4. 解耦 Claude/Terminal 写线程与控制面，给 Git 加 deadline 和流式字节上限。
5. 为所有 Claude 事件加入 generation；禁止结果未知时自动重放提示词。
6. 将 Windows 进程树管理改为可确认身份和退出的机制，并补 checkpoint 回执。
7. 修复发布脚本产物定位、临时校验和原子提交，所有 Cargo 发布命令使用 `--locked`。

### P1：状态一致性与资源边界

1. 为 store 正文/index/归档实现可恢复事务协议，严格 schema 校验并改善跨实例读取刷新。
2. 统一 IPC、Git、搜索、文件预览、模态框和附件的 request token 与目标归属。
3. 修复 native/search 缓存字节预算、损坏行处理和重复块逻辑。
4. 为 ConPTY 输出增加聚合、背压和 EOF 协调，准确传播终止结果。
5. 将外部 CLAUDE.md 修改、truncated 文件和符号链接路径纳入明确冲突/边界策略。

### P2：体验、可维护性与供应链

1. 完成权限弹窗、折叠面板、键盘操作、焦点可见性和三主题对比度整改。
2. 统一轮次成本、live context 和全量用量统计口径。
3. 修复时间线窗口、diff 解析、slash 键盘、终端尺寸和退出码等局部问题。
4. 建立 vendor 清单、哈希/许可证校验和真实 WebView2 冒烟测试。
5. 将本报告中的时序用例转化为确定性的故障注入测试，而不是依赖固定 sleep。

## 11. 最终结论

项目不是没有安全设计；相反，CSP、净化、路径参数、原子替换、进程对象身份和测试基础都体现出明确的安全意识。当前主要问题是这些局部保证尚未组合成端到端不变量：

- 权限弹窗的局部按钮正确，不代表全局键盘路由不会反转决策；
- 文件锁和原子替换正确，不代表旧快照不会覆盖新正文；
- 前端 timeout 正确触发，不代表后端任务已取消；
- 旧 exit 不删除新 runtime，不代表旧普通事件不会污染新 runtime；
- 构建和 68 个现有测试通过，不代表关闭、注销、进程挂起和多实例竞争已验证。

建议以“**权限不被快捷键反转、所有 mutation 都有版本、所有异步结果都有归属、所有外部进程与 I/O 都有界、所有关闭都有完成协议**”作为下一轮整改的五条验收主线。完成 P0 后，再进行真实 WebView2 + Claude CLI + ConPTY + 多实例 + Windows 生命周期的联合验证，才适合重新评估正式发布。

---

报告结束。本文只针对上述代码基线；后续修复应重新运行相同检查并新增对应回归测试。
