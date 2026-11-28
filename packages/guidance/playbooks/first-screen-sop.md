# Perf Engineer 首屏性能深度诊断 SOP（First-Screen Diagnostic Playbook）

> 来源：基于真实业务首屏优化实战经验提炼。作为 `source-analysis` 阶段的必查方法论，与真实浏览器运行时证据及本地只读源码锚点结合使用。所有结论仍须经 Core 证据门禁验证。

## 0. 总纲：先抓体积与耗时大头

- 加载阶段通常占首屏总耗时的 70%–80%，优化性价比最高的方向是**先按资源体积降序处理最大的前几项**。
- 先调用 `perf_get_evidence`（`projectionKind: "top-assets"`）查看首屏按体积排序的 Top 资源及其占比，再顺着大头逐层向下深挖，避免先纠结几 KB 的边角优化。
- 必须先核对**线上产物与本地仓库/dist 的版本一致性（`versionParity`）**；若存在漂移，分别列出“线上已部署问题”与“本地源码当前问题”，不要因版本不一致放弃排查。

---

## 1. Bundle 瘦身与拆包治理

### 1.1 第三方 UI 库、工具库与 Polyfill 的 Tree-Shaking 失效
- **运行时依据**：查看 `perf_get_evidence("script-and-third-party")` 与 Lighthouse `unused-javascript` / `unused-css-rules` / `legacy-javascript` / `duplicated-javascript`，识别体积大且未使用率高的 bundle（如 `chunk-vendors.*`）。
- **源码排查**：检查 `package.json`、入口文件（`main.js`/`main.ts`）、组件导入方式与 Babel/Webpack/Vite 配置：
  - UI 组件库（Vant、Element、Ant Design 等）或内部工具库是否整包 `import`、或因未配置按需插件（如 `babel-plugin-import`、`unplugin-vue-components`）导致 tree-shaking 失效？
  - 是否因 `.browserslistrc` 过于宽泛或全量 `transpileDependencies: true` 导致打入大量 `core-js-pure` 等旧版 polyfill？
  - 是否存在重复功能库（例如同时引入 `normalize.css` + `reset.css`、或两套日期/图标库）？

### 1.2 `vendors` 膨胀、路由级懒加载与 `splitChunks` 精细拆包
- **运行时依据**：对比公共 `vendors` 包大小与首屏实际使用的字节占比。
- **源码排查**：检查路由表与构建配置（`vue.config.js` / `webpack.config.*` / `vite.config.*`）的 `splitChunks` / `manualChunks`：
  - SPA 路由表是否同步静态 `import` 了大量非首屏页面组件？应将非首屏路由改为动态 `() => import(...)` 按需加载。
  - 是否把仅局部页面或非首屏用到的重型依赖（如 `lottie-web`、`swiper`、图表库、富文本、地图、二维码等）塞进了全站共享的 `vendors.js`？
  - 建议将重型局部依赖单独拆包并配合动态 `import()` 按需加载，让每个页面只加载自己真正需要的包。

---

## 2. 网络资源调度（预解析 / 预加载 / 预拉取）

### 2.1 关键 CDN 与跨域接口缺少 `preconnect` / `dns-prefetch`
- **运行时依据**：调用 `perf_get_evidence("network-waterfall")`，找出首屏请求的跨域 CDN、图片域名、字体域名和 API 域名，查看建连与首字节耗时及 `uses-rel-preconnect` 建议。
- **源码排查**：检查入口 HTML 模板 `<head>`：
  - 对首屏强依赖的 1–3 个关键跨域域名，是否同时配置了 `<link rel="preconnect" href="...">` 与 `<link rel="dns-prefetch" href="...">`（兼顾建连提速与旧浏览器优雅回退）？
  - 注意不要对过多无关域名滥加 `preconnect`（反而浪费连接资源）。

### 2.2 `preload` vs `prefetch` 误用与双重下载陷阱
- **运行时依据**：查看 `network-waterfall` 中的重复请求列表、以及首屏期间是否有低优先级 `prefetch` 抢占关键 JS/CSS 带宽。
- **源码排查**：检查入口 HTML 模板、构建插件（如 Vue CLI 默认 `prefetch`）和业务预加载工具：
  - **高危反模式**：严禁对当前首屏马上就要使用的资源使用 `rel="prefetch"`——如果在 `prefetch` 未完成时 `<script>`/`<link>` 又引用了同一资源，浏览器会发起**两次重复请求**；当前页关键资源应使用 `rel="preload"`（并核对 `as` / `type` / `crossorigin` 属性一致，避免字体双拉）。
  - 下一跳高概率页面的资源应使用 `prefetch`，且在 MPA/公共模板场景下不应写死在 `<head>`，而应在 `window.onload` 之后延迟注入（如 `load` 后 `500ms` 动态创建 `<link rel="prefetch">`）。
  - 排查是否错误预加载了超大非必要资源（例如用 `preload` 强拉 185 KB 全量图标字体，而实际只用了几十个图标）。

---

## 3. 图片全链路优化

### 3.1 LCP 主图优先发现、首屏外懒加载与固定宽高防 CLS
- **运行时依据**：调用 `perf_get_evidence("image-audit")` 与 `perf_get_evidence("lcp-breakdown")`，查看 `lcp-discovery-insight`、`offscreen-images`、`unsized-images` 与首屏图片并发请求数量/体积。
- **源码排查**：
  - **LCP 主图反向检查**：严禁给首屏 LCP 主图添加 `loading="lazy"`；优先以原生 `<img>`（而非 JS 注入或 CSS `background-image`）输出并设置 `fetchpriority="high"`，让浏览器预加载扫描器尽早发现。
  - **首屏外懒加载**：检查首屏下方区块的 `<img>`、背景图及轮播非首帧，开启 `loading="lazy"` 或视口懒加载，避免与关键 JS/CSS 抢占并发连接。
  - **固定尺寸防 CLS**：检查首屏及 Banner 图片是否声明了显式 `width`/`height` 或稳定 `aspect-ratio`，避免图片加载前后挤压布局。

### 3.2 CDN 图片未转 WebP 与未按展示尺寸裁剪
- **运行时依据**：在 `image-audit` 中检查 `modern-image-formats`（是否仍是 PNG/JPG 而非 WebP/AVIF）和 `uses-responsive-images`（原图尺寸是否远大于实际渲染宽度）。
- **源码排查**：检查图片 URL 组装工具或图片组件，确认运营/CDN 图片是否统一追加了格式转换（WebP/AVIF）与按容器宽度裁剪的参数，避免下发超大原图。

### 3.3 本地静态图片未压缩
- **运行时依据**：查看 `uses-optimized-images` 及 `top-assets` 中超大本地 PNG/JPG 图片。
- **源码排查**：检查仓库 `src/assets`、`public/` 中引用的大体积本地图片，确认是否缺乏构建期/提交前无损或有损压缩（如 TinyPNG / imagemin / 转 WebP）。

---

## 4. 首屏渲染与代码执行时机治理

### 4.1 默认隐藏的弹窗、抽屉与 Tab 提前挂载
- **运行时依据**：观察首屏网络请求中是否夹杂明显不属于首屏可见区域的接口请求或图片资源。
- **源码排查**：重点检查首屏组件内的弹窗（Modal/Popup）、抽屉（Drawer）、非默认 Tab：
  - 是否只用 `v-show` 或 `:visible="false"` 隐藏而默认就挂载了内部子组件，导致弹窗里的大图或接口在首屏就被触发？
  - **推荐模式**：使用首次打开标志位惰性挂载（如 Vue 中 `v-if="hasShowed"` 配合 `:visible` 控制显隐，React 中首次打开后再渲染子树）。

### 4.2 长页面非首屏组件懒加载（推荐混合触发策略）
- **运行时依据**：查看 `dom-size`、主线程脚本与渲染耗时（`script-and-third-party`、`mainthread-work-breakdown`）。
- **源码排查**：检查长页面首屏下方复杂区块是否全部在首屏同步渲染：
  - 若首屏下方区块较重，推荐采用异步组件 + **混合懒加载策略**：`window.onload` 后延迟加载，同时监听用户滚动/视口位置（`IntersectionObserver`）作为提前触发兜底——既保证首屏带宽与主线程全给首屏，又防止用户快速下滑看到空白。

### 4.3 埋点、性能监控等非业务 SDK 抢占首屏
- **运行时依据**：在 `script-and-third-party` 中检查 `third-party-summary` 与 `bootup-time`，识别统计、埋点、错误监控、APM、客服、广告等非核心业务脚本是否在首屏加载并占用主线程。
- **源码排查**：检查入口 HTML 与 `main.js`/`App`，确认这类非核心 SDK 是否同步引入或首屏立即初始化；建议推迟到 `window.onload`（或 `requestIdleCallback`）之后动态加载与上报。

### 4.4 首屏元素延迟展示、字体阻塞、高开销特效与 SSR 数据膨胀
- **运行时依据**：查看 `lcp-breakdown` 的 `elementRenderDelayMs`、`font-display-insight`、`forced-reflow-insight` 与 `mainthread-work-breakdown` 的 `Style & Layout` / `Rendering` 耗时。
- **源码排查**：
  - 检查首屏主视觉区域（Hero / LCP 元素）是否存在初始 `opacity: 0` + 延迟入场动画拖慢首帧可见性，或存在大面积 `filter: blur(...)` / `backdrop-filter` / 常驻无限粒子动画导致持续重绘。
  - 检查自定义 Web 字体是否配置 `font-display: swap` / `optional`，中文字体是否过大未做子集化或 WOFF2 压缩。
  - 若为 SSR/SSG 项目（Next.js / Nuxt 等），检查注入 HTML 的初始序列化数据（如 `__NEXT_DATA__` / `__INITIAL_STATE__`）是否携带了大量首屏不需要的冗余字段，拖慢 HTML 下载与客户端 Hydration。

### 4.5 纯静态展示页过度框架化（架构级参考建议）
- 若页面属于纯文案/规则说明等几乎无交互的静态页，但首屏却承载了沉重的 SPA 框架运行时，可在报告中作为**架构建议**提出静态 HTML 化或预渲染选项（不强行发高风险重构任务）。

---

## 5. 缓存与传输治理

### 5.1 强缓存与协商缓存分层 + 压缩 + 协议
- **运行时依据**：调用 `perf_get_evidence("resource-headers")`，检查 `Content-Encoding`、`Cache-Control`、`ETag` 及 HTTP 协议版本（`uses-text-compression`、`cache-insight`、`uses-http2`）。
- **源码与配置排查**：检查仓库中的 Nginx / CDN / 网关配置，并与线上实测响应头交叉印证：
  - 带内容哈希的 JS/CSS/字体/图片：必须开启 gzip/brotli 压缩，并配置长期强缓存（如 `Cache-Control: public, max-age=31536000, immutable`）；
  - 入口 HTML（如 `/index.html`）：必须走协商缓存（`Cache-Control: no-cache`），严禁强缓存导致发版不更新；
  - 若仓库已有正确配置但线上未生效，标记为线上运维冲突（`ops-action`），严禁盲改仓库文件冒充修复。

---

## 6. 接口瀑布与主线程长任务延伸排查

- **接口瀑布**：调用 `perf_get_evidence("network-waterfall")`，检查首屏 XHR/Fetch 接口是否存在**串行等待链**、**重复发同一接口**、**非首屏接口提前发**或**超大未压缩 JSON 响应**。
- **主线程长任务**：调用 `perf_get_evidence("script-and-third-party")` 和 `perf_get_evidence("long-tasks")`，将主线程耗时归因到具体脚本文件与本地对应模块。

---

## 排查覆盖要求（提交 `SourceAnalysisResult.sopChecklist`）

完成上述 6 个维度检查后，在 `SourceAnalysisResult.sopChecklist` 中按维度汇报覆盖结果（每条注明 `dimension`、`status`: `finding | healthy | not-applicable | needs-verification`、`summary`、`relatedClaimIds`）：
- **查出问题（`finding`）**：落到对应 `SourceClaim`（区分 `live-runtime` / `local-source`）并生成施工单任务；
- **查过且健康（`healthy`）或当前页面不适用（`not-applicable`）**：简明说明检查了什么、为什么健康/不适用，防止遗漏也避免过度优化。
