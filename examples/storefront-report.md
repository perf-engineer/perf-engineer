# 性能诊断报告

- **测试地址**：`https://shop.example.com/`
- **对应代码仓库**：`/path/to/storefront`
- **测试条件**：桌面端模拟 simulated-4g 网络，实测 3 次取中位数（2026-11-28）
- **版本提醒**：⚠️ **线上运行版本与本地代码仓库不一致**（线上实际运行定制主题 `custom-marketplace-theme 1.0.3`，而本地仓库是基础商店模板 `base-storefront-template 0.0.22` 且未构建 `dist/`；两者共享底层架构，因此报告分别给出“线上运维/发版动作”与“本地基础代码修复任务”，严禁将本地基础模板直接覆盖发布到线上）。

## 一、一句话结论

线上商城首页打开非常慢（最大内容呈现 LCP 12.24 秒、视觉完成 Speed Index 9.79 秒、主线程阻塞 TBT 429 毫秒），全页总传输高达 11.89 MB、319 个请求。

核心原因：
1. 首页一口气下载了 128 张未按展示尺寸裁剪的商品原图（共 9.34 MB，占全页 78.6% 流量），还把 4 张首屏轮播大图全部提前拉了下来。
2. 入口脚本 `shop.js`（765 KiB，约六成未用到）和样式 `shop.css`（262 KiB，98% 未用到）过于臃肿，加上 Cloudflare Rocket Loader 阻塞解析、服务端 HTML 返回耗时 1 秒，导致首屏主图直到 12.24 秒才完全呈现。
3. 用户只是打开首页、根本没点结账，页面却提前加载了 301 KiB 的 Stripe 支付脚本和 184 KiB 的 GTM 统计脚本，直接造成 166 毫秒主线程阻塞，把 TBT 推高到 429 毫秒。
4. 首页向接口域名发起了 67 次请求——其中店铺信息接口重复查了 2 次、折扣商品重复查了 2 次，还扇出拉了 20 多个二级分类接口且每次都带跨域预检，页面 DOM 膨胀到 6,015 个节点。

### 当前实测速度（3 次中位数）

| 用户体验指标 | 现在耗时/得分 | 合格线 | 结论 |
| --- | ---: | ---: | --- |
| 综合性能分 | 42 分 | ≥ 85 分 | ❌ 偏低 |
| 看到第一点内容（FCP） | 1.5 秒 | ≤ 1.8 秒 | ✅ 正常 |
| 主内容显示出来（LCP） | 12.2 秒 | ≤ 2.5 秒 | ❌ 太慢 |
| 页面视觉完整呈现（Speed Index） | 9.8 秒 | ≤ 3.4 秒 | ❌ 严重卡顿 |
| 页面点击卡顿（TBT） | 429 毫秒 | ≤ 200 毫秒 | ⚠️ 偏高 |
| 画面乱跳（CLS） | 0.01 | ≤ 0.10 | ✅ 正常 |

## 二、线上分析（当前已部署版本的问题）

> 以下问题来自对 `https://shop.example.com/` 的真实浏览器测速。

### 【线上-1】线上首页一次性加载 134 张未裁剪/未全转 WebP 大图（占全页流量 78.6%）（P0）
- **现象**：线上首页向 `cdn.example.com` 发起 128 次图片请求共 9.34 MB（占全页 78.6%），响应式裁剪可节省 9,081 KiB，现代图片格式可节省 937 KiB，且首屏 Hero 轮播 4 张大图全部提前下载。
- **预计收益**：商品图按展示宽度下发缩略图并统一转 WebP、轮播非首屏图开启懒加载后，预计首屏可减少约 9.0–9.3 MB 传输体积并缩短图片加载耗时约 450 ms 以上。
- **原因**：`modules/core/server/CDN.ts` 证实图片 CDN 已内置 `size` 缩略图拼接机制，线上商品卡未传尺寸导致 9.34 MB 流量浪费。
- **解法**：在线上主题和本地商品卡中为图片地址拼接展示尺寸参数（如 256/512），非首屏图片及轮播非首帧增加 `loading="lazy"`，并在 CDN 侧统一对 PNG/JPG 开启 WebP/AVIF 自动转换（见施工单第 2、3 项）。

### 【线上-2】线上 Rocket Loader 阻塞 + 入口 JS/CSS 严重膨胀拖慢 LCP 至 12.24 秒（P0）
- **现象**：线上 LCP 高达 12,243 ms，其中 HTML 响应 1,005 ms，Cloudflare Rocket Loader 阻塞脚本解析，入口 `shop.js`（765 KiB，59.4% 未使用）和 `shop.css`（262 KiB，98.1% 未使用）下载耗时超 1.1 秒后才由 Vue 挂载 Hero Banner。
- **预计收益**：关闭 Rocket Loader、精简未使用 JS/CSS（758 KiB JS + 250 KiB CSS）并为 Hero 首图做 HTML 级 `preload`，预计可大幅压低 LCP。
- **原因**：`manifest.json` 证实本地仓库与线上 `custom-marketplace-theme/1.0.3` 产物存在版本差异，需拆分平台运维与主题发版动作。
- **解法**：在 Cloudflare 关闭 Rocket Loader 并评估匿名首页 HTML 边缘缓存；在主题构建中开启 UI 库按需引入与拆包，并在服务端 HTML 模板中对首帧 Hero 图加 `preload` + `preconnect`（见施工单第 1、2 项）。

### 【线上-3】非支付场景提前加载 Stripe 支付 SDK 与 GTM（阻塞主线程 166 ms）（P0）
- **现象**：首页首屏提前下载并执行 Stripe v3（301 KiB，222 KiB 未使用，主线程阻塞 113 ms，缓存仅 120s）与 GTM（184 KiB，主线程阻塞 53 ms），直接抬高 TBT 至 429 ms。
- **预计收益**：Stripe 改为进入结账或打开支付弹窗时按需加载、GTM 推迟到 `window.onload` 后初始化，预计首屏可减少约 507 KiB 传输并消除约 166 ms 主线程阻塞。
- **原因**：`StorefrontApp.vue` 在所有页面 3 秒后全局挂载支付弹窗组件，与首页提前拉取支付资源直接对应。
- **解法**：移除首页全局 Stripe v3 同步脚本，改为支付弹窗打开时动态注入；将 GTM 推迟到 `window.onload` 之后异步加载（见施工单第 1 项）。

### 【线上-4】67 次跨域 API 瀑布与 6,015 个 DOM 节点（P0）
- **现象**：首页触发 67 次 `api.example.com` 请求（每个唯一 URL 均伴随 CORS `OPTIONS` 预检，`/info` 重复 GET 2 次、折扣接口重复 GET 2 次、子分类扇出 20 次），且 DOM 高达 6,015 个节点。
- **预计收益**：消除重复请求、将 20+ 子分类拉取改为悬停按需或单接口聚合、并复用星级 SVG `<defs>`，可砍掉 45+ 次跨域请求并明显降低 Style & Layout 耗时。
- **解法**：修复语言初始化重复请求；在线上主题中收拢子分类与折扣请求、精简星级图标 DOM，并为 API 响应头补全 `Access-Control-Max-Age`（见施工单第 2、6 项）。

> **首屏最大内容（LCP）拆解**：页面最大元素为 `div.hero-track > a > div.banner > img`；阶段耗时：服务端响应 1005ms / 资源发现延迟 1910ms / 资源下载 125ms / 元素渲染延迟 85ms。

#### 线上浏览器实测瓶颈明细

| 瓶颈项 | 现状与阻塞原因 | 预计可省 / 实测规模 | 涉及主要资源 |
| --- | --- | --- | --- |
| 阻塞首屏渲染的资源 | 首屏渲染前同步加载 1 个资源（总体积 4 KB），浏览器必须等它们下载执行完才开始绘制 | 解析阻塞（未单独量化耗时） | rocket-loader.min.js |
| 首屏存在未使用的 JavaScript | 首屏加载的 4 个 JS 脚本中包含大量非当前页面代码（总计 1250 KB），下载和解析白白拖慢首屏 | 可省体积 758 KB / 可省耗时 3.62 秒 | shop.js、v3、js |
| 首屏存在未使用的 CSS | 首屏阻塞样式表中包含大量未命中当前页面的规则（总计 255 KB），阻塞首次绘制 | 可省体积 250 KB / 可省耗时 1.13 秒 | shop.css |
| 静态资源缺少浏览器缓存策略 | 4 个静态资源未设长缓存（TTL=0），用户每次回访都要重新向服务器拉取 | 可省体积 311 KB | v3、out-4.5.45.js |
| 图片未使用 WebP/AVIF 现代格式 | 12 张图片仍用传统 PNG/JPG 格式，体积比 WebP/AVIF 明显偏大 | 可省体积 937 KB | banner-01.png、promo-01.jpg |
| 图片原图尺寸远大于实际展示宽度 | 12 张图片原图分辨率远高于页面实际展示宽度，白白多传像素 | 可省体积 9081 KB / 可省耗时 450 毫秒 | product-01.png、product-02.png、product-03.png |
| 脚本解析与执行耗时过高 | 脚本解析、编译与执行耗时偏高（累计 1.60 秒），直接推迟页面可交互与首屏渲染 | 脚本执行耗时 1.60 秒 | shop.example.com、shop.js |
| 第三方/非核心脚本占用首屏主线程与带宽 | 第三方服务脚本占用主线程约 1.80 秒（阻塞 440 毫秒），与核心业务代码争夺带宽和 CPU | 主线程阻塞 440 毫秒 | Stripe、Google Tag Manager |
| 主线程执行耗时过高 | 首屏主线程累计忙碌约 4.30 秒，主要消耗在脚本执行与样式布局计算 | 主线程总耗时 4.30 秒 | Other、Script Evaluation、Style & Layout |
| 首屏 DOM 节点规模偏大 | 当前页面共 6,015 个 DOM 节点，会放大样式匹配与重排耗时 | 6,015 个节点 | Total DOM Elements、svg.-star > defs |
| 关键跨域域名缺少 preconnect 提前建连 | 3 个关键跨域域名未在 `<head>` 提前建连，首屏请求需额外等待 DNS/TCP/TLS 握手 | 可省耗时 300 毫秒 | api.example.com、js.stripe.com、www.googletagmanager.com |
| 向现代浏览器下发了旧版 JS polyfill | 向现代浏览器下发了旧版语法兼容 polyfill，额外增加 JS 下载与执行开销 | 可省体积 11 KB | beacon.min.js、v3 |

## 三、代码分析（本地仓库当前源码的问题）

> 以下问题来自直接检查 `/path/to/storefront` 当前代码。即使立刻发版，这些问题依然存在。

### 【本地-1】本地商品卡与分类卡拉取原图未传缩略图 size 且缺少懒加载（P0）
- **位置**：`/path/to/storefront/modules/components/storefront/product/card/SShopProductCard.vue:725-745`、`/path/to/storefront/modules/components/storefront/category/card/SCategoryCard.vue:25-45`
- **问题**：本地商品卡片与分类卡片直接请求无尺寸限制的原图，分类卡片图片缺少 `loading="lazy"` 与 `decoding="async"`。
- **预计收益**：传入匹配容器宽度的缩略图尺寸（256/512）并开启懒加载，列表页图片体积可降低 70%–90%。
- **解法**：在 `getShopImagePath` 中传入缩略图尺寸参数，并为非首屏图片增加 `loading="lazy"` 与 `decoding="async"`（见施工单第 3 项）。

### 【本地-2】本地关闭 Vuetify Tree-Shaking 且缺少 manualChunks 拆包配置（P1）
- **位置**：`/path/to/storefront/vite.config.ts:70-150`、`/path/to/storefront/modules/components/plugins/vuetify/vuetify.ts:17-39`
- **问题**：本地构建关闭了 `vite-plugin-vuetify` 的 `autoImport` 并在 `vuetify.ts` 中全量注册所有组件与指令，同时未配置 `manualChunks` 隔离重型局部依赖。
- **解法**：启用按需引入并通过 `manualChunks` 拆分 `lottie-web`、`swiper`、`mapbox-gl` 等重型依赖（见施工单第 4 项）。

### 【本地-3】本地入口静态拉入全量字体/PageBuilder 与登录页路由（P1）
- **位置**：`/path/to/storefront/storefront.ts:18-46`、`/path/to/storefront/router/StorefrontRouter.ts:26-38`
- **问题**：入口无条件同步导入全量 FontAwesome、波斯语字体与 `SetupPageBuilder`，路由静态导入落地页与登录页（连带 `lottie-web`）。
- **解法**：落地页与登录页改为路由懒加载，波斯语字体按语言动态导入（见施工单第 5 项）。

### 【本地-4】本地冷启动重复触发两次 `/shops/@.../info` 接口请求（P1）
- **位置**：`/path/to/storefront/StorefrontApp.vue:403-526`、`/path/to/storefront/mixin/StorefrontMixin.ts:130-210`
- **问题**：`created()` 中 `setCurrentLanguage()` 内部回调与第 500 行同时调用了 `fetchBasketAndShop()`，导致重复请求及 `<v-app>` 重建。
- **解法**：仅在已有旧语言且主动切换时重拉店铺信息（见施工单第 6 项）。

### 【本地-5】本地全局隐藏弹窗盲延迟挂载且顶部菜单 eager 提前渲染（P1）
- **位置**：`/path/to/storefront/StorefrontApp.vue:41-128`、`/path/to/storefront/layouts/StorefrontLayout.vue:155-190`、`/path/to/storefront/modules/components/storefront/menu/header/SStorefrontTopMenu.vue:90-115`
- **问题**：3 秒定时器一次性挂载 15 个全局隐藏组件，顶部 `<v-menu>` 带 `eager` 提前渲染全部下拉节点。
- **解法**：弹窗改为首次交互触发惰性挂载，移除 `v-menu` 的 `eager`（见施工单第 7 项）。

### 【本地-6】入口 HTML 缺少 preconnect/精简字体，落地页首屏人为隐藏 100ms（P2）
- **位置**：`/path/to/storefront/index.html:25-91`、`/path/to/storefront/modules/pagebuilder/page/viewer/LPageViewer.vue:220-291`
- **问题**：未配置核心域 `preconnect` 且同步拉取 12 种 Roboto 字重；`LPageViewer.vue` 将首屏带入场动画元素设为 `opacity: 0 !important` 并延迟 100ms 显示。
- **解法**：补充不超过 3 个核心域的 `preconnect`，精简字重，跳过首屏已可见元素的 `opacity: 0` 延迟（见施工单第 8 项）。

## 四、本次不建议动的地方

- **不要修改第一方静态资源 CDN 压缩与 HTTP/2 配置**：实测静态 CDN 已全部走 HTTP/2，HTML 已开 zstd + no-cache，静态 JS/CSS 已开 Brotli 与 1 年强缓存（`max-age=31536000`），传输层本身很健康。
- **不要优先处理 legacy-javascript（11 KiB）或重写前端框架底座**：11 KiB 全部来自第三方脚本，第一方代码已是现代 ES 模块；当前 90% 以上收益在图片裁剪、关闭 Rocket Loader、按需加载 Stripe/GTM 与消除 API 瀑布。
- **不要直接把本地基础模板覆盖发布到线上**：必须先对齐线上定制主题仓库源码后再发布。

### 首屏 SOP 逐项排查覆盖

| 排查维度 | 结论 | 排查现状 | 解决方向 |
| --- | --- | --- | --- |
| 1. Bundle 瘦身与拆包治理 | ⚠️ 发现问题 | 线上 shop.js 765 KiB（59.4% 未使用）、shop.css 262 KiB（98.1% 未使用）；本地禁用 UI 库按需引入且未配 manualChunks。 | 开启 Vuetify 按需引入、配置 manualChunks 隔离重型依赖，路由与落地页改为懒加载，清理冗余全量字体。 |
| 2. 网络资源调度（预解析 / 预加载 / 预拉取） | ⚠️ 发现问题 | 线上缺 api/cdn/assets 关键域 preconnect，Rocket Loader 阻塞拖慢 LCP 资源发现至 1,910 ms（未见 prefetch 双重下载问题）。 | 关闭 Rocket Loader，在线上 SSR 与本地 HTML 为 3 个核心域补齐成对 preconnect + dns-prefetch，并为首帧 Hero 图加 preload。 |
| 3. 图片全链路优化 | ⚠️ 发现问题 | 本页最大体积瓶颈：线上 128 张商品图共 9.34 MB（占全页 78.6%），响应式裁剪可省 9,081 KiB，格式转码可省 937 KiB。 | 商品卡与分类卡统一传入展示尺寸 size（256/512），非首屏图片与轮播非首帧加 `loading="lazy"`，CDN 开启 WebP/AVIF 自动转码。 |
| 4. 首屏渲染与代码执行时机治理 | ⚠️ 发现问题 | 线上首页提前加载 Stripe v3（阻塞 113 ms）与 GTM（阻塞 53 ms），DOM 达 6,015 节点；本地存在 3 秒盲挂载 15 个弹窗与首屏 opacity: 0 延迟。 | 移除首页全局 Stripe，GTM 推迟到 `window.onload` 后；全局弹窗改为首次触发惰性挂载，移除 `v-menu eager` 并取消首屏 opacity: 0 延迟。 |
| 5. 缓存与传输治理 | ⚠️ 发现问题 | 第一方传输配置健康；问题集中于第三方 Stripe v3 短缓存（120s）及动态 HTML TTFB 偏高（1,005 ms）。 | 保持第一方缓存策略；按需加载 Stripe 消除短缓存告警，为 API 响应头补齐 `Access-Control-Max-Age`，评估匿名首页边缘缓存。 |
| 6. 接口瀑布与主线程长任务延伸排查 | ⚠️ 发现问题 | 首页向 API 发起 67 次请求（`/info` 重复 2 次、折扣接口重复 2 次、子分类扇出 20 个），主线程总耗时 4.30 秒。 | 修复冷启动重复请求，子分类改为交互按需或单接口聚合，复用星级 SVG `<defs>` 压缩 DOM 节点规模。 |

## 五、建议推进顺序与复测目标

1. **【线上运维｜P0】关闭 Cloudflare Rocket Loader、延后首页支付与统计脚本并补充 preconnect 与 CDN 转码**
2. **【线上发版｜P0】对齐线上定制主题仓库，修复大图尺寸、子分类瀑布与 6,015 DOM 后发布**
3. **【本地代码｜P0】本地基础仓：为商品卡与分类卡图片传入 CDN 缩略图尺寸并补充懒加载**
4. **【本地代码｜P1】本地基础仓：开启 Vuetify 按需引入并配置 Vite manualChunks**
5. **【本地代码｜P1】本地基础仓：入口路由与 PageBuilder 懒加载并按语言动态加载字体**
6. **【本地代码｜P1】本地基础仓：消除冷启动重复 `/info` 请求**
7. **【本地代码｜P1】本地基础仓：惰性挂载全局隐藏弹窗并移除顶部菜单 eager**
8. **【本地代码｜P2】本地基础仓：补充入口 preconnect、精简字体并跳过落地页首屏 opacity: 0 延迟**

全部完成后，用 Perf Engineer 对同一页面发起一次同场景复测，验证是否达到：**综合性能分 ≥ 85、FCP ≤ 1.8 秒、LCP ≤ 2.5 秒、Speed Index ≤ 3.4 秒、TBT ≤ 200 毫秒、CLS ≤ 0.10**。

> 注：本次诊断全程只读代码，未做任何源码修改，也不代表性能已经改善。
