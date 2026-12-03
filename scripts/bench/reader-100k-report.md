# WatchRSS 手表十万字阅读报告

上一轮 Bun 常规基准的四组样本均达到 p99 ≤2 ms、最大值 ≤3 ms。本轮继续验证逐页对照、检查点续排和源锚点回归。真机性能、PSS 和解码器并发未验证。

## 已修

- **第一档 4，备忘录摘要。** SQL 只返回有界 UTF-8 字节片段的十六进制。JS 沿用基线语义，逐行去首尾空白、移除重复标题、保留行内空白，再截到 120 个 UTF-16 单元。回归覆盖 `A&#0;B 结尾`、长空白、表情及跨字节分片的字符。
- **第一档 5，原生批量测宽。** QuickJS 读取普通 JS `length` 值，验证整数范围为 0–8 后才访问元素。长度为 9、2³¹ 和 2³²−1 的稀疏数组均抛 `RangeError`。回归也覆盖 4096 个 UTF-16 单元的原生断行上限。
- **第二档 1，连续滚动。** 开启开关后，滚动和翻页都走精确写入。滚动移动保存新偏移和源锚点，重新读档仍有原坐标。产品渲染回归使用真实 SQLite 验证。
- **第二档 2，SQL 冲突。** 条件写入发生冲突时保留待提交的本机移动。重开以明确的本机移动为准，不用远端寄存器时钟判断本机移动的新旧。已持久化的本机样本用同一设备的采样时间比较。重试提交时递增 SQL 寄存器时钟。测试覆盖远端时钟 200 和 400、本机采样时间 300，以及更晚的本机持久进度。锚点补录仍遵守读档版本。
- **第二档 3，索引损坏。** 用 CRC 校验磁盘中完整的页序列，从正文实际首页核对首锚点。按需回放从目标前一个检查点开始，核对经过的相邻锚点。实际迭代到章节末尾后才确认总页数。回放结束仍缺页时废弃索引，从章首重排。回归覆盖删除并重编号前四页、中间页数据被改写，以及末页后增加两页。
- **A，关闭态兼容。** 保留 `origin/master` 的进度存储、采样和保存路径。旧路径先等待存储读档，再读取快照。测试在等待期间写入一份无 `mode` 的快照。同一组输入的操作顺序均为读档、写入快照、读取快照、保存进度、核对快照、删除快照。两条路径均恢复到字符 256，并保存一次。
- **B4，Sync v3 快照。** 关闭开关后，旧路径在原读取点识别渐进路径留下的快照。Sync v3 用快照的阅读比例写入本地同步队列，本次打开仍使用快照的源锚点。队列确认前保留快照。存储拒绝写入时也保留快照。SQL 锚点按版本校验，新同步版本可以使旧锚点失效。
- **B5，SQL 翻页确认。** 渐进路径以条件更新的影响行数确认保存。无行数接口的适配器核对事务后实际保留的快照。影响零行时保留翻页标记，供后续保存或重开重试。回归覆盖字符 304 的快照，重开后恢复并保存该位置。
- **C3，截断索引。** 盘上的 `finished` 不能直接决定总页数或末页。分页从最近检查点核对缓存锚点，并验证游标走到正文及页尾控件的末尾。如果实际页数或锚点不同，从章首重建。1024 字探针仅保留真实首页锚点和对应检查点，同时伪造 `finished:true`。重开仍恢复到 80% 对应的字符 816，完整页数为 21，当前位置未到末页。
- 预算回归仍覆盖 100,000 个空文本块、页内控件和候选测宽。页索引在支持 KV 批处理的宿主上一并写入目录、索引和淘汰项。目录按最近写入排序，淘汰只在页索引命名空间内执行。导入文本只在当前阅读器内保留检查点。

## 默认开启前阻塞项

- **C2，超长组合字素的排版一致性。** 渐进路径保留完整字素和源锚点。候选测宽仍限制为 512 个 UTF-16 单元，超长字素的前缀测宽可能改变行宽。复审探针中，一个汉字加 600 个组合重音符使首行纵坐标从 28 变为 22。重复样本的总页数从 4 变为 10。默认开启前必须验证整字素和包含它的候选行测宽与旧路径一致，并测量该路径的前台耗时。
- 真机首屏、翻页、前台片段、跳章、重开、PSS 和解码器并发必须按下文验收。本轮只运行相关单测、类型检查和原生测宽测试。下方耗时为历史基准，未用本轮代码重测。索引新增的校验耗时也未重测。

## 完成状态

| 项目 | 状态 | 结果 |
| --- | --- | --- |
| 1. 渐进分页 | 部分完成 | 分片保留当前行、页和跨文本块行距。断行单元只保留数值端点。拼接候选和原生测宽最多读取 512 个 UTF-16 单元。扫描和宽度搜索在一次迭代器调用内部检查 0.75 ms 软预算。应用缓存当前页及最多两页几何。每四页保存一个续排检查点。超长组合字素的排版一致性仍需修复。 |
| 2. 模式互斥 | 已完成 | 离开旧模式时取消排版任务。新模式按源锚点恢复。内存压力停止预排。按需翻页保留当前页直至目标页就绪。 |
| 3. 精确保存 | 已完成 | 开关关闭时沿用原 SQL 阈值和分页快照。启用后，本地锚点补录携带读档版本。SQL 在事务内核对进度、时间、字节位置与正文指纹。版本变化时丢弃旧锚点，下次按最新同步进度定位。 |
| 4. 云端冷开 | 部分完成 | 旧包按输入块扫描换行，一行只拼接一次。Sync v3 仍读取完整章节 JSONL。目录只有整行的字节范围，无法由当前目录直接定位正文恢复块。旧包仍会在完整校验后建索引。 |
| 5. 备忘录 | 部分完成 | 列表只读取标题、ID、置顶状态和有界正文片段。摘要保留旧路径的行内空白、NUL 和 120 个 UTF-16 单元的截断规则。正文按每次至多 1028 字节读取，生成摘要后停止。备忘录启用 1 MiB 撤销与重做共享预算。最近一步可以超出预算。Android 输入过桥仍发送整值，JS 仍检查前后缀。 |
| 6. 样本和基准 | 已完成 | 同一份 100,000 字符的中文正文，拆成 20 章、自然分段单章、无换行单章。另取 20,000 字符作为备忘录。 |

复审探针的 192 × 192 圆屏样本恢复为 21 页。对应页锚点为 459、510、561。四组逐页对照测试覆盖圆屏、方屏、多个文本块、页眉、页脚、图片、CRLF 和未加载块。测试逐页比较完整几何及锚点。长英文词切分保留字符游标。

待执行请求绑定页锚点和排版实例。显式暂停同时取消手动请求和自动请求。排版失败时保留最后有效锚点，并显示「排版失败，点此重试」。

检查点键含原始正文 SHA-256、完整分页参数、字体资产版本、框架及应用版本和算法版本。检查点包含原文与规范化坐标、断行单元末端和上一行的单元数。冷重开和反向翻页从最近检查点续排。KV 最多保留四份索引。每份最多 4,096 个页锚点和 512 Ki 个 JSON 字符。导入块包含未加载占位时，只使用当前阅读器内的检查点。

缺失检查点时，渐进路径从章首重建精确页。支持定位的正文在等待期间先显示源文本预览。精确页就绪后才允许翻页和保存。分页直接扫描原始 CRLF。规范化总进度长度仍同步计算。KV 序列化、首次原生字形加载、单次原生调用和绘制尚未测量真机前台耗时。

## 第三轮前台片段

单章样本各 100,000 个正文 UTF-16 单元，换行符另计。混排包含一个 4,160 单元的连续 ASCII 词。每组预热一轮，再测 20 轮。分章样本每轮访问全部 20 章。每轮覆盖冷读、建立检查点、重开及反向按需翻页。表内为 Bun 1.4.5 的墙钟时间，单位为 ms。排版片段包括合成测宽和发布回调。索引的同步读写另行计时。

| 样本 | 片段数 | p50 | p95 | p99 | 最大值 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 20 章 × 5,000 字 | 567 | 0.197 | 0.752 | 0.760 | 0.948 |
| 单章，自然分段 | 1371 | 0.752 | 0.802 | 1.107 | 1.775 |
| 单章，无换行 | 1803 | 0.753 | 0.798 | 1.252 | 1.659 |
| 单章，中英混排 | 1882 | 0.753 | 0.801 | 1.181 | 1.732 |

### 长尾归因

- 原 4.881 ms 样本没有分段记录。增加计时后，相同自然分段样本复现 7.567 ms 长尾。迭代器耗时 7.511 ms，最长一次调用为 7.147 ms。测宽为 0 ms，发布为 0.041 ms。前台线程只消耗 0.614 ms CPU。索引读取、安装和写入分别最多 0.063、0.136、0.173 ms。该次长尾位于排版迭代器内部。
- 开启 JSC GC 日志后，另一轮的 124.978 ms 片段紧跟 124.875 ms 的 GC 暂停记录。该片段内没有测宽、发布或索引写入，前台线程只消耗 0.376 ms CPU。日志诊断会扰动时间，因此该轮只用于定位。
- 修正后，自然分段的普通运行 p99 / 最大值为 1.107 / 1.775 ms。`--smol` 的 12 轮为 1.330 / 1.659 ms。每轮开始前执行 `Bun.gc(true)` 的 12 轮为 1.190 / 1.435 ms。显式 GC 本身的 p95 为 4.662 ms，单独计时。这些对照支持 GC 是可复现的长尾来源。原 4.881 ms 样本的原因未确认。
- 修正后，自然分段的独立索引读、安装、写入最大值为 0.068、0.066、0.178 ms。各样本的这三项最大值均小于 0.6 ms。索引测试使用内存 KV，包含序列化，真机存储延迟未验证。

### 减少前台工作

- 断行流水线用数值端点代替每个单元的范围对象。候选从源文本截取有界片段。宽度搜索只扫描当前探针需要的单元。
- 测宽缓存命中时跳过临时批量数组。SHA-256 在每个实例内重用 64 个字的缓冲区。排版只有页结果发生变化时才发布。
- 流式断行在扫描中检查预算。填充候选、移动圆屏行位和搜索宽度也检查预算。预算耗尽时保留迭代状态，并在调用下一次测宽前让出。
- 单次原生测宽仍是不可抢占步骤。单个候选上限为 512 个 UTF-16 单元。批量探针最多两个候选。按 5–10 倍折算，本轮最长单步 1.543 ms 对应约 7.7–15.5 ms，作为热路径单步估算上限。首次加载字体或系统回退字形时缺少可信上限，必须用真机计时。最长整片 1.775 ms 按 10 倍折算仍可到约 17.8 ms，真机 16 ms 门槛未验证。

复跑前台分布：

```sh
bun scripts/bench/reader-slices.ts
READER_SAMPLE=paragraphs READER_RUNS=12 bun --smol scripts/bench/reader-slices.ts
READER_SAMPLE=paragraphs READER_RUNS=12 READER_GC=between bun scripts/bench/reader-slices.ts
READER_SAMPLE=paragraphs READER_SCHED=1 BUN_JSC_logGC=1 bun scripts/bench/reader-slices.ts
```

## 第二轮端到端 Bun 基准

Bun 1.4.5。每种正文 20 次计入统计，另有一次预热。数据单位为 ms。除最长计算片段外，其余时间为 p95。重开计到精确页几何可用。等宽模拟包含调度等待。计算片段不含最终发布、KV 读写、字形加载或渲染。

| 样本及指标 | 原整章同步分页 | 上轮渐进 | 本轮渐进 |
| --- | ---: | ---: | ---: |
| 20 × 5,000 · 首屏几何 | 3.451 | 1.598 | 1.490 |
| 20 × 5,000 · 85% 重开，无检查点 | 2.639 | 8.272 | 12.767 |
| 20 × 5,000 · 85% 重开，有检查点 | — | — | 5.314 |
| 20 × 5,000 · 跳末章 | 2.713 | 1.551 | 1.462 |
| 20 × 5,000 · 正向冷翻页 | — | 1.504 | 1.492 |
| 20 × 5,000 · 反向冷翻页 | — | — | 1.463 |
| 20 × 5,000 · 最长计算片段 | 3.487 | 1.983 | 2.610 |
| 单章自然分段 · 首屏几何 | 71.968 | 1.967 | 1.690 |
| 单章自然分段 · 85% 重开，无检查点 | 64.371 | 186.258 | 207.490 |
| 单章自然分段 · 85% 重开，有检查点 | — | — | 19.689 |
| 单章自然分段 · 正向冷翻页 | — | 1.819 | 2.412 |
| 单章自然分段 · 反向冷翻页 | — | — | 3.191 |
| 单章自然分段 · 最长计算片段 | 81.776 | 8.009 | 4.881 |
| 单章无换行 · 首屏几何 | 86.302 | 2.136 | 3.050 |
| 单章无换行 · 85% 重开，无检查点 | 92.518 | 203.308 | 267.938 |
| 单章无换行 · 85% 重开，有检查点 | — | — | 19.339 |
| 单章无换行 · 正向冷翻页 | — | 1.884 | 1.725 |
| 单章无换行 · 反向冷翻页 | — | — | 3.587 |
| 单章无换行 · 最长计算片段 | 95.715 | 14.911 | 2.372 |

- 有检查点重开最大 p95 为 19.689 ms，目标 ≤50 ms。反向冷翻页最大 p95 为 3.587 ms，目标 ≤20 ms。
- 第二轮无换行单章最长片段为 2.372 ms，自然分段单章为 4.881 ms。第三轮分布见上表。软预算在每步返回后检查。复审长词样本的任一测宽候选至多 512 个 UTF-16 单元。
- 热翻页查找不超过 0.001 ms。原路径把冷页几何计算计入首开。上轮渐进的反向冷翻页独立探针约 170 ms，单次重放数据未加入 p95 表。
- 阅读进度保存 p95 为 0.014 → 0.063 ms。原路径最后恢复到字符 100，本轮恢复到字符 199。
- 备忘录编辑记录 p95 为 2.276 → 1.187 ms。保存 p95 为 14.384 → 13.604 ms。样本可撤销 200 → 26 步。

从应用 worktree 复跑基准：

```sh
git show f95cb8d3:src/reader/pagination.ts > src/reader/.reader-100k-pagination-before.ts
git show f95cb8d3:src/reader/sql-progress.ts > src/reader/.reader-100k-sql-before.ts
git -C ../../PodJS/podjs-watch show b0610029:packages/framework/src/text-history.ts > scripts/bench/.reader-100k-history-before.ts
READER_BENCH_BASELINE_PAGINATION="$PWD/src/reader/.reader-100k-pagination-before.ts" \
READER_BENCH_BASELINE_SQL="$PWD/src/reader/.reader-100k-sql-before.ts" \
READER_BENCH_BASELINE_HISTORY="$PWD/scripts/bench/.reader-100k-history-before.ts" \
bun scripts/bench/reader-100k.ts before
bun scripts/bench/reader-100k.ts after
rm src/reader/.reader-100k-pagination-before.ts src/reader/.reader-100k-sql-before.ts scripts/bench/.reader-100k-history-before.ts
```

## 验证

- 本轮应用 `bun run typecheck` 通过。
- 本轮应用定向测试 66 项通过，0 项失败。
- 上一轮应用阅读器定向测试 36 项通过，Sync v3 队列测试 1 项通过。更早一轮应用定向测试 67 项通过。
- 之前的框架 `bun test packages/framework/tests/json-text-segments.test.ts` 通过 8 项，覆盖分块 SHA-256 和哈希快照恢复。
- 本轮框架 `capmem 6G cargo test --offline -p podjs-runtime --lib text_wrap::tests` 通过 3 项。QuickJS 测宽结果仍为 7、14、0。测试覆盖无效字号槽、超限批次、稀疏数组和原生断行边界。
- 框架 `bun run typecheck` 失败。首项为 `packages/framework/tests/prewarm.test.ts(527,21): error TS2322`。同配置基线比较有相同的 14 条诊断。
- 两个 worktree 的 `git diff --check` 通过。
- 真机与模拟器跳过。PSS 和解码器并发未验证。

本轮定向测试命令：

```sh
bun test tests/notes.test.ts tests/reader/progressive-book.test.ts \
  tests/reader/pagination.test.ts tests/reader/sql-progress-batch.test.ts \
  tests/lifecycle-reader.test.ts tests/reader-image-integration.test.ts \
  tests/books/package.test.ts tests/note-raw-text-history.test.ts
```

上一轮应用定向测试命令：

```sh
bun test tests/reader/progressive-book.test.ts tests/reader/pagination.test.ts \
  tests/reader/sql-progress-batch.test.ts tests/books/package.test.ts \
  tests/notes.test.ts tests/note-raw-text-history.test.ts \
  tests/imported-document.test.ts tests/reader-image-integration.test.ts
```

新 worktree 的主机检查准备包括三个目录各执行 `bun install --frozen-lockfile`，框架执行 `bun scripts/link-pocket.ts`。PocketJS 生成仅供主机检查用的空 `styles.generated.ts`。渲染夹具自行设置样式解析器。

## 开关与框架锁

- 本地 KV 开关为 `watchrss.reader.progressive-pagination.enabled`。当前默认关闭。设置为 `true` 后，重新打开图书或导入文本阅读器。
- 解决超长组合字素分页差异并通过真机验收后，再默认开启。设置为 `false` 可以回退到旧分页和模式切换路径。
- 应用 worktree HEAD 为 `f95cb8d3`。比卡片中的 `dec9f11a` 多两个提交。两处基线的阅读器源码相同。
- 框架 HEAD 为 `b0610029`。PocketJS 为 `75d79c5b`。
- 工作区的 `framework.lock.json` 使用 `requiresLocalChanges: true`。协调者必须先提交下方八个框架文件，再将应用的 `revision` 更新到该 SHA，并恢复 `requiresLocalChanges: false`。框架的 `package.json` 导出 `@podjs/framework/progressive-pages`。应用已在本地解析该导出。原框架 SHA 的干净检出缺少该导出。PocketJS 版本无需更新。

## 真机验收

1. 启用开关。使用本地副本测三种图书样本。
2. 对每种样本冷开 20 次。记录首屏正文绘制时间，p95 必须 ≤500 ms。
3. 测当前窗口内热翻页。p95 必须 ≤50 ms。
4. 测窗口边界的冷翻页。每次必须 ≤150 ms。
5. 记录索引、排版和渲染回调。前台单次执行必须 ≤16 ms。
6. 跳末章并重开 85% 书签。跳章和重开各必须 ≤500 ms。
7. 在同一段切换翻页和滚动。核对恢复位置及下一页正文。
8. 连续阅读、切章并打开 20,000 字备忘录。记录峰值 PSS，必须 ≤256 MB。
9. 记录同时存在的解码器数量。峰值必须 ≤3。
10. 关闭开关并重开同一书签。核对回退路径的文字和进度。

## 最终提交清单

应用：

- `framework.lock.json`
- `src/reader/progressive-book.ts`
- `src/reader/book-page-index.ts`
- `src/reader/progress.ts`
- `src/reader/types.ts`
- `src/reader/pagination.ts`
- `src/reader/sql-progress.ts`
- `src/reader/precise-lifecycle-progress.ts`
- `src/ui/ReaderBody.tsx`
- `src/ui/ReaderScreen.tsx`
- `src/ui/service.ts`
- `src/services.ts`
- `src/sync-v3/book-reader.ts`
- `src/books/package.ts`
- `src/notes/repository.ts`
- `src/notes/raw-text-history.ts`
- `src/ui/NotesScreen.tsx`
- `tests/reader/progressive-book.test.ts`
- `tests/reader/sql-progress-batch.test.ts`
- `tests/reader-image-integration.test.ts`
- `tests/lifecycle-reader.test.ts`
- `tests/sync-v3/flows.test.ts`
- `tests/fixtures/reader-image-runner.ts`
- `tests/books/package.test.ts`
- `tests/notes.test.ts`
- `tests/note-raw-text-history.test.ts`
- `scripts/bench/reader-100k-fixture.ts`
- `scripts/bench/reader-100k.ts`
- `scripts/bench/reader-slices.ts`
- `scripts/bench/reader-100k-report.md`

框架：

- `packages/framework/package.json`
- `packages/framework/src/progressive-pages.ts`
- `packages/framework/src/line-break.ts`
- `packages/framework/src/text-lines.ts`
- `packages/framework/src/text-history.ts`
- `packages/framework/src/content-sha256.ts`
- `packages/framework/tests/json-text-segments.test.ts`
- `crates/podjs-runtime/src/text_wrap.rs`
