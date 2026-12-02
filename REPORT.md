# 十万字长稿按需分页改造 · 实现与实测报告

日期：2026-12-02　对应代码：`app/static/js/core.js`、`app/static/js/reader.js`、
`app/static/css/reader.css`、`app/templates/index.html`、`app/server.py`、`tests/`。

## 一、结论

原实现打开稿件时会把**全文**渲染进隐藏测量层（每个字一个 `<span class="ch">`），
同步测完所有行之后才显示首屏。本次改造把测量改为**逐段按需、测完即释放**，并建立
"懒加载屏幕账本"：

- 打开十万字稿首屏只测量 **4 段 / 640 字**（偏移 0–640），测量层字符节点峰值
  **215**，浏览器内测量耗时 **18.1ms**；首屏立即显示。
- 远跳纸书第 66 页（偏移 90,604，约全文 90.4%）只测量 **4 段 / 535 字**，
  测量范围严格落在 **[90,604, 91,139]**，峰值 **243** 节点、**9.5ms**；
  新屏严格从该纸书页首字（「阅」）开始。
- 测量层任一时刻字符节点峰值：十万字稿全程 **362**（= 最长段落 362 字），
  **0 次**超过 4,000 上限；对抗性单段 11,707 字输入经分块路径峰值 **1,500**。
- 从头走到 EOF 共 **225 屏**，拼接文本 **100,227 / 100,227** 完全相等，
  区间无重无漏，每屏纵/横向溢出均为 **0px**。
- 折返（含强制清空测量层后）精确回到原屏；32→44px 改字号、1280×900→900×700
  改窗口后旧屏首字均留在新屏内、新屏从行首开始、溢出 0、折返仍精确。
- 测试：`node tests/core.test.js` **15/15**；`tests/e2e.test.js` **31/31**；
  `tests/bench-lazy.test.js` **44/44**；`bash tests/run.sh` 退出码 0。

## 二、改动清单

| 文件 | 改动 |
| --- | --- |
| `app/static/js/core.js` | 新增纯逻辑 `findParaAtOffset`（偏移→正文段）、`paginateBackward`（反向贪心切屏）；原有解析/正向分页/定位 API 不变。单测 11→15 项。 |
| `app/static/js/reader.js` | 测量与分页引擎重写：逐段测量 + 立即清空 ribbon；行盒几何（computed line-height）；前向/反向屏幕构建；懒账本 `pages`（页自带行描述符快照）；跳页重置账本并严格从标记首字起屏；失败页号不触碰状态；重排锚定与布局签名失效；位置条"总屏数未知"文案；测量统计 `window.__reader.stats` 与页脚状态行；`/api/long-sample` 按钮接线。 |
| `app/static/css/reader.css` | 新增 `.para-cont`（段中续行取消首行缩进）、`.measure-tail`（测量哨兵）、`.measure-stats` 样式与窄屏隐藏。 |
| `app/templates/index.html` | 页脚新增 `#measureStats` 测量状态行；输入面板新增「载入十万字长稿（按需分页）」按钮。 |
| `app/server.py` | 新增 `GET /api/long-sample`，返回 `app/long-sample.txt`。 |
| `app/long-sample.txt` | 新增：固定种子生成的十万字混排测试稿（168,009 字节，100,227 可见字，645 正文段，最长段 362 字，72 个纸书页标记，8 种标记写法）。 |
| `tests/make-long-text.js` | 新增：可重复生成测试稿（`node tests/make-long-text.js [out] [chars]`）。 |
| `tests/fixtures/long100k.txt` | 生成的测试稿（bench 默认读取）。 |
| `tests/bench-lazy.test.js` | 新增：44 项浏览器核对，输出 `tests/bench-results.json` 与截图。 |
| `tests/e2e.test.js` | 按懒加载 API 重写为 31 项 UI/流程核对（原脚本假设 `state.pages` 是全文页数组并可任意下标跳转，已不成立）。 |
| `tests/core.test.js` | 新增 4 个懒加载辅助单测。 |
| `tests/run.sh` | 依次跑 core → 生成/同步长稿 → e2e → bench。 |
| `README.md` | 重写实现要点、演示步骤、测试与目录说明。 |
| `tests/bench-results.json`、`tests/bench-far-jump.png`、`tests/bench-long-paragraph.png` | 最近一次全绿运行的机器可读结果与截图证据。 |

`Dockerfile`、`docker-compose.yml`、`requirements.txt`、`.dockerignore` **未改动**；
镜像仍 `COPY app /srv/app`（自然包含新增的 `long-sample.txt`），启动命令仍是
`python -m flask --app app.server run --host 0.0.0.0 --port 8000`。

## 三、实现内容（对照需求）

1. **打开长稿不再等全文**。`loadText` → `relayout({target:0})` →
   `buildForwardScreen({pi: 首个正文段, li:0})`：只渲染首屏贪心切到边界所需的
   邻近段落；每段一个 ribbon 构建，测完 `ribbon.innerHTML=''`。实测首屏动作
   18.1ms（不含 Playwright 往返的 27.8ms），且首屏与"独立一次性 ribbon +
   线盒分页"的边界完全一致（都是偏移 425）。

2. **按纸书页号跳转只测目标附近段落，且从该页首字读起**。标记偏移在解析期已绑定
   到紧随标记行的第一个正文字符（= 某段段首行）。`jumpToPrintedPage` 用
   `findMarkerOffset` 取偏移 → `buildScreenAtOffset` 定位所在段/行 →
   `buildForwardScreen` 从该行起屏，并把账本重置为 `[该屏]`、`anchor=screen.start`。
   实测 p66（偏移 90,604）新屏 `[90604,91030)`，渲染文本首字为 `full[90604]='阅'`，
   `.pbreak[data-num="66"]` 标记存在且高亮。页号不存在（如 99/99999）或输入为空/
   非法时：toast「找不到纸书第 N 页，留在原处」/「请输入有效的纸书页号，留在原处」，
   账本签名逐字节不变，且**不产生测量事件**。

3. **测量层 ≤ 4,000 字符节点**。计数口径为 `#ribbon .ch`（每字符一个节点）：
   - 目标稿每段 ≤ 500 字，单段整体测量，并发峰值 = 最长段 362（全程累计峰值）；
     打开动作峰值 215、远跳动作峰值 243、改字号重排峰值 144/91。
   - 代码内置 `NODE_CAP=4000` 与 `stats.capViolations` 守卫；单段超过 4,000 字时
     走 `measureLongParagraph` 分块续测（每块 ≤ 1,500 `.ch`；每块丢弃块末未定型行、
     从该行行首在下一块重测，合并后的字符偏移连续不重不漏）。11,707 字单段实测
     8 次构建、动作峰值 1,500、违规 0。
   - 每次测量后立即清空 ribbon，静止时 `ribbonCharNodes()===0`（bench 多次断言）。

4. **按阅读区实际宽高连续分屏，可跨纸书页，标记照常**。断行由与阅读区同宽、同样式
   的 ribbon 实测（`offsetTop` 分组）；切屏高度取 `#page.clientHeight`（即裁剪盒
   实际内容高，1280×900 下为 724；900×700 下为 524）。贪心规则与原 `paginate`
   一致（行不可拆、首行再高也独占一屏），区间首尾相接。标记节点**也放进测量
   ribbon**（与渲染同一套 `.pbreak/.pbreak-tag` 结构与类名），因此标记标签占用的
   宽度参与断行，测量与可见渲染同构。一屏含多个标记时顶部 `本屏含纸书页：…` 照显。

5. **前后翻屏不重不漏**。账本页为 `{start,end,lines:[{para,line,blank,start,end}]}`；
   前进到账本末尾时用 `cursorAfterPage` 从末行的下一行游标构建下一屏并 append；
   在账本头部按 `buildPreviousPage` 反向贪心补屏并 unshift。225 屏全量核对：
   每屏克隆 DOM 去掉标记后 `textContent` 恰等于 `codePoints(full).slice(start,end)`；
   拼接等于全文；`pages[i].start === pages[i-1].end` 全成立。

6. **版式不变、节点释放后折返仍回原屏**。翻页只是在已提交的 `pages` 账本上移动
   下标并 `render()`（渲染数据来自解析文本 + 页快照，不依赖 ribbon，也不依赖
   `paraStore`）。bench 在远跳屏连按 3 次 Next 再 3 次 Prev，签名
   `{index,page}` 与文本完全一致；随后**主动把 `#ribbon.innerHTML=''`** 再
   `go(1);go(-1)`，文本仍不变。重排（字号/窗口）才会清空 `paraStore` 并重建账本。

7. **改字号/窗口按需重排且锚定原屏首字**。`setSize` 与 `ResizeObserver` 经
   rAF 合并触发 `relayout`；布局签名 `字号×圆整宽×圆整高` 未变时跳过重建。
   变化后清空段几何缓存，以 `state.anchor`（当前屏首字偏移）为目标：测量其所在段、
   找到包含该偏移的实测行，从**该行行首**建屏并把 anchor 校正为新屏 start。
   实测 32→44px（锚点 49,677，新屏 `[49677,49843)`，起点仍为 49,677）与
   1280×900→900×700（盒高 724→524，新屏 `[49677,49742)`）均满足
   `pageStart ≤ oldFirst < pageEnd`、`pageStart === 首行 start`、
   `anchor === pageStart`、溢出 0；重排后 Next/Prev 往返签名一致。

8. **总屏数未算出时显示当前位置**。账本链未同时覆盖 0 与 EOF 时，位置条显示
   `当前屏 N｜字 start–end｜百分比%`（`title` 附全文长度与已载屏数）；只有当
   `pages[0].start===0 && pages[last].end===length`（即已走到全文末尾）才显示
   `屏幕页 x / N`。翻页按钮仅在真正文首（`index===0 && pages[0].start===0`）/
   文末（末页且 `end===length`）禁用；中部跳页后两个方向都可按需扩展。

9. **Docker Compose 沿用**。`docker compose up --build` 的配置与 Dockerfile 未改；
   本沙箱无 docker CLI/daemon，改用容器内同一条 Flask 启动命令在本机 venv
   （Flask 3.0.3，与 requirements 一致）上验证全部路由与浏览器测试。阅读页新增的
   「载入十万字长稿（按需分页）」按钮已用真实点击流程验证（拉取 `/api/long-sample`
   → 载入 → 面板关闭 → 首屏 `[0,459)` @1440 宽、峰值 215、无页面错误）。

## 四、实测环境与方法

- 沙箱：Debian 12（bookworm），uid 1001，**无 docker、无 root、系统无 Flask/pip、
  无浏览器**。为完成实测，在 `/tmp` 下自建：Python venv + Flask 3.0.3（get-pip
  引导）；`/tmp/pw` 安装 Playwright 1.49.1，Chromium 1148 下载到
  `/tmp/pw-browsers`；用 `apt-get download` + `dpkg-deb -x` 把 Chromium 依赖
  （nss/nspr/atk/gbm/… 共 51 个 deb）解到 `/tmp/chromelibs` 并以
  `LD_LIBRARY_PATH` 运行；字体方面 GitHub 不可达，改从 Debian 包
  `fonts-wqy-zenhei` 提取文泉驿正黑注册到 `HOME=/tmp/nphome`。
- 服务：`/tmp/venv/bin/python -m flask --app app.server run --host 127.0.0.1
  --port 8000`（与 Dockerfile CMD 等价）。
- 被测稿：`tests/fixtures/long100k.txt`（固定种子 20261202），100,227 可见字、
  767 个折叠后段（645 正文段）、最长正文段 362 字、72 个顺序页号标记；远跳目标
  取最接近 90% 的标记 p66 @90,604；重排锚点取最接近 50% 的 p? @49,677。
- 自动化：`node tests/core.test.js`；`node tests/e2e.test.js`（31 项，真实
  工具栏点击/键盘无关的按钮与 viewport 变化）；`node tests/bench-lazy.test.js`
  （44 项，含测量事件区间/峰值断言、225 屏全量文本与溢出核对、折返、重排、
  超长段对抗）；`bash tests/run.sh` 全链路退出 0。
- 浏览器侧计数来自页面内 `window.__reader.stats`（每次 ribbon 构建后同步统计
  `.ch` 数量并更新峰值；构建→计数→清空在同一同步块内，不存在漏计的并发窗口）。

### 关键实测数据（最近一次 `run.sh` 全绿运行，`tests/bench-results.json`）

| 场景 | 测量范围（全局字符偏移） | 构建段数 | 累计字符 | 节点峰值 | 耗时 | 屏界/结果 |
| --- | --- | --- | --- | --- | --- | --- |
| 打开长稿（1280×900, 32px） | 0–640 | 4 | 640 | 215 | 18.1ms | 首屏 `[0,425)`，11 行，溢出 0；与一次性线盒分页一致 |
| 远跳 p66（@90,604，90.4%） | 90,604–91,139 | 4 | 535 | 243 | 9.5ms | 新屏 `[90604,91030)`，首字「阅」，标记高亮，溢出 0 |
| 缺页 99999 | — | 0 | 0 | — | — | 签名不变、toast 含「找不到」、无测量事件 |
| 远跳后 3  Next + 3 Prev | — | 按需扩展 | — | — | — | 签名/文本完全一致；清空 ribbon 后往返仍一致 |
| 反向补屏（p66 屏前） | — | 相邻段 | — | — | — | 新屏 `[90186,90604)` 与跳屏 `[90604,…)` 首尾相接 |
| 全文逐屏 walk | 全书（每段一次） | 792（含其它阶段累计） | — | 362（walk 后累计） | 25.3s（含 225 次克隆/取文本的测试开销） | 225 屏，拼接 100,227/100,227，溢出 0/0，区间全相接 |
| 字号 32→44（锚 49,677） | 49,677–49,943 | 4 | 266 | 144 | 4.2ms | 新屏 `[49677,49843)`，旧首字=新屏首字，溢出 0 |
| 窗口 1280×900→900×700（字号 44） | 49,677–49,799 | 3 | 122 | 91 | 2.7ms | 盒高 724→524；新屏 `[49677,49742)`，锚定成立，溢出 0 |
| 对抗单段 11,707 字 | 分 8 块 | 8 | 11,859* | 1,500 | — | 上限违规 0；42 屏拼接相等、溢出 0 |

\* 分块续测会把块末丢弃行在下一块重测，故构建字符数含少量重叠（152）；
合并后的行偏移与最终拼接仍精确（见 `longParagraphWalk.concatEqual=true`）。

测试套件计数：core **15 passed**；e2e **31 passed, 0 failed**；bench
**44 passed, 0 failed**；`run.sh` 末行 `ALL TEST SUITES PASSED`、退出码 0；
浏览器 `pageerror`/console error 为 0（`bench-results.json.pageErrors=[]`）。

### 过程中实测发现并修复的真实缺陷

首版按需引擎沿用了旧测量的行底公式 `line.bottom = span.offsetTop + span.offsetHeight`。
实测十万字首屏 `scrollHeight - clientHeight = 20px`：字符内联 span 的
`offsetHeight` 是字形内容盒（WQY 下约 38–41px），而 `line-height:1.8` 的完整行盒
为 57.6px；该公式把每屏末行少算约半个行距（≈17–20px），填满的屏底部会被
`overflow:hidden` 裁掉。几何探针显示首屏 12 行真实流高恰为
`12×57.6 + 3×17.6 = 744px > 724px`。修复为按 computed line-height 生成完整行盒
坐标（断行仍用实测 offsetTop 分组），修复后首屏边界由 457 收敛到 425、
`overflow=0`，随后 225 屏全量溢出最大值为 0。旧实现的 e2e 从未做几何溢出核对，
该裁剪问题在旧全文测量版本上同样存在。

## 五、未完成项与限制（如实说明）

1. **未在本机实际执行 `docker compose up --build`**：沙箱没有 docker CLI 与
   daemon，也无 `/var/run/docker.sock`。已做的等价验证：`docker-compose.yml`
   YAML 解析通过、健康检查/端口/构建段完好；`Dockerfile` 关键步骤
   （装 `fonts-noto-cjk`、`pip install -r requirements.txt`、`COPY app /srv/app`、
   Flask CMD）核对无误；用容器同款 Flask 命令 + Flask 3.0.3 在本机跑通并完成全部
   浏览器测试。**建议在有 Docker 的环境按 README 第一节再跑一次
   `docker compose up --build` 做最终确认**（构建需访问 Debian/pip 源并安装
   Noto CJK，本沙箱无法演练该层）。
2. **浏览器字体与容器不同**：本机 Chromium 使用手动解包的依赖库与文泉驿正黑
   （GitHub 上的 Noto 字体下载超时，改用 Debian 源的 WQY）；Docker 镜像内是
   `fonts-noto-cjk`（CSS 首选 Noto Serif CJK SC）。中文字宽/断行与每屏行数会有
   小幅差异（例如 1280 宽下本机首屏 11 行/边界 425），但**节点峰值、测量范围、
   不重不漏、折返、锚定、上限这些结构性结论与字体无关**，且所有屏都做了
   `scrollHeight≤clientHeight+2` 的溢出核对。
3. **超长段兜底路径的测量粒度**：契约稿每段 ≤500 字，主路径逐段整体测量，
   峰值最小。对"单段 >4,000 字"的任意粘贴，分块路径目前会在构建首屏时把该长段
   的所有分块都测完（节点并发仍 ≤1,500、上限保证成立），即测量字数不严格限定为
   一屏；其纵向坐标按统一行高重排（断行偏移精确，常规 `line-height` 下几何准确）。
   若未来要支持超大段落的极致懒测，可把分块测量与贪心切屏交错进行。
4. **总屏数按设计不预计算**：位置条在链到 EOF 前只给当前字位与百分比，没有
   "第 x / N 屏"；也没有"输入屏幕页号跳转"的 UI（产品需求是纸书页号跳转）。
   `End` 键/文末跳转会同步把剩余段落逐段测完（节点有界，但超长书稿的该次动作
   耗时随剩余字数增长；十万字全 walk 的自动化循环约 25s，其中大部分是 225 次
   DOM 克隆/文本提取的测试开销，单次翻屏测量为个位数毫秒）。
5. **测试环境依赖**：`e2e.test.js`/`bench-lazy.test.js` 优先 `require('/tmp/pw/
   node_modules/playwright')`（沿用仓库原有约定），找不到时回退 ambient
   `playwright`；全新机器需 `npm i playwright`、`npx playwright install chromium`
   并具备 Chromium 系统库（或 `npx playwright install-deps`，需 root）。
   `tests/bench-results.json` 与两张 PNG 是本次实测产物，可删除后由
   `run.sh` 重新生成。
6. 未做 git 提交（用户未要求）；工作区改动保留在 `/workspace`。

## 六、复现命令

```bash
# 纯逻辑
node tests/core.test.js

# 服务（容器外等价于 Docker CMD）
/tmp/venv/bin/python -m flask --app app.server run --host 127.0.0.1 --port 8000
# 或系统已装 flask 时：python -m flask --app app.server run --host 127.0.0.1 --port 8000

# 浏览器套件（本机沙箱需带浏览器库/字体环境变量；常规环境直接运行即可）
BASE_URL=http://127.0.0.1:8000 node tests/e2e.test.js
BASE_URL=http://127.0.0.1:8000 node tests/bench-lazy.test.js
bash tests/run.sh

# Docker（目标环境）
docker compose up --build
# 打开 http://localhost:8000/ → 粘贴/更换文本 → 载入十万字长稿（按需分页）
```
