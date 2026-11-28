# 性能优化施工单

> 给执行者（AI Agent 或开发者）：严格按下方顺序执行，**只修改每个任务「允许修改的文件」列出的文件**，不要顺手重构无关代码。每完成一项，运行对应的「验收方式」并记录结果。

```yaml
# 机器校验头（执行前请核对，防止基于过期代码施工）
baseline_run_id: run_8f3a2c19e4b741d8a92c11e30f9c7b21
scenario_version: 1e86e6bb3fe49f648f951757635bbd6d182e2c46332a62d657b1c8bad16249bb
diagnostic_completion: investigation-only-complete
target_url: https://shop.example.com/
repository: /path/to/storefront
live_local_parity: mismatch
```

> 诊断状态说明：线上运行版本与本地代码仓库存在差异，已将「线上运维 / 线上发版」任务与「本地代码」任务拆分；请严格按顺序先完成线上核对/运维项，切勿将本地仓库直接覆盖上线。

---

## tsk_ops_cloudflare_and_third_party（线上运维｜P0）：关闭 Cloudflare Rocket Loader、延后首页支付与统计脚本并补充 preconnect

- **解决什么问题**：线上首页存在 Cloudflare Rocket Loader 阻塞、非支付场景提前加载 Stripe v3（301 KiB，113 ms 阻塞）与 GTM（184 KiB，53 ms 阻塞）、缺少关键域名 preconnect 及动态 HTML TTFB 1,005 ms 等平台运维层瓶颈。
- **参考配置（只读参考，勿盲改）**：
  - `/path/to/storefront/index.html`
- **禁止触碰与必须保留**：
  - 不要修改 `/path/to/storefront/storefront.ts`
  - 必须保留：结账与支付流程中 Stripe v3 正常初始化并可完成支付
  - 必须保留：GA4/GTM 页面浏览与转化事件持续正常上报
  - 必须保留：登录态用户的私有 HTML 不被公共缓存误共享
- **具体怎么改**：
  - [ ] **关闭 Rocket Loader**：在 Cloudflare 控制台关闭 `shop.example.com` 的 Rocket Loader，保留 HTTP/2、Brotli 与 Zstd 压缩。
  - [ ] **延后首页支付与统计脚本加载**：移除首页全局同步注入的 `https://js.stripe.com/v3/`（改为用户点击结账或打开支付弹窗时动态加载），并将 GTM（`G-XXXXXXXXXX`）推迟到 `window.onload` 之后异步注入。
  - [ ] **补充关键域 preconnect 与缓存响应头**：在线上 SSR HTML `<head>` 顶部为 `https://api.example.com`、`https://cdn.example.com`、`https://assets.example.com` 添加成对 `preconnect` 与 `dns-prefetch`，为首屏第一张 Hero 图补充 `preload`；在 CDN 侧开启剩余 PNG/JPG 自动 WebP/AVIF 转换，并为 API 预检响应补全 `Access-Control-Max-Age`。
- **验收方式（低成本，不需重跑 Lighthouse）**：
  - [ ] [network] `curl -s https://shop.example.com/` 确认响应 HTML 中不再包含 `rocket-loader.min.js`，且 `<head>` 含有 3 个关键域的 `preconnect`。
  - [ ] [network] 浏览器无痕模式打开首页，未点击结账时不请求 `js.stripe.com/v3/`，统计脚本在 `window.onload` 之后发起；点击结账后 Stripe 正常加载。
- **何时停止**：关闭 Rocket Loader 后若内联脚本执行顺序报错，立即回滚该开关并排查具体脚本；若 Stripe v3 为平台层强制注入且当前无权限修改，记录限制并转入主题与本地任务。
- **回滚方式**：在 Cloudflare 控制台重新开启 Rocket Loader 开关，恢复原有头部脚本与 CDN 规则。

---

## tsk_deploy_align_custom_theme（线上发版｜P0）：对齐线上定制主题仓库，修复大图尺寸、子分类瀑布与 6,015 DOM 后发布

- **解决什么问题**：线上运行定制主题 `custom-marketplace-theme/1.0.3`（含 9.34 MB 未裁剪商品大图、20+ 子分类接口瀑布与 6,015 个 DOM 节点），与本地基础模板仓库存在版本漂移。
- **参考配置（只读参考，勿盲改）**：
  - `/path/to/storefront/manifest.json`
  - `/path/to/storefront/modules/core/server/CDN.ts`
- **禁止触碰与必须保留**：
  - 必须保留：线上首页布局、搜索栏、轮播交互与所有品类商品展示一致
  - 必须保留：旧版本 `1.0.3` 的可切换回滚能力
- **具体怎么改**：
  - [ ] **核对线上主题仓库**：检出 `custom-marketplace-theme 1.0.3` 对应真实源码仓库，严禁将本地基础模板构建产物直接覆盖上线。
  - [ ] **修复线上主题商品大图与轮播懒加载**：在商品卡与轮播组件中为 `getShopImagePath` 传入适配缩略图尺寸（256/512），非首屏图片与轮播非首帧加 `loading="lazy"`，仅为首屏首张 Hero 保留高优先级加载。
  - [ ] **收拢接口瀑布并精简 DOM**：合并重复折扣接口，将 20+ 子分类接口改为悬停按需加载或单接口聚合，星级评分 SVG 改为复用共享 `<defs>` 或纯 CSS 图标，将 DOM 从 6,015 降至 1,500–2,000 以内。
- **验收方式（低成本，不需重跑 Lighthouse）**：
  - [ ] [network] 发版后确认首页商品图片 URL 带缩略图尺寸参数，初始 API 请求明显减少且 `document.querySelectorAll('*').length` 显著下降。
  - [ ] [screenshot] 桌面端与移动端首页首屏无缺图、无样式错位。
- **何时停止**：尚未找到 `custom-marketplace-theme 1.0.3` 真实源码前，禁止发布任何构建产物。
- **回滚方式**：在店铺后台切回 `custom-marketplace-theme/1.0.3` 版本。

---

## tsk_code_local_image_thumbnails（本地代码｜P0）：为商品卡与分类卡图片传入 CDN 缩略图尺寸并补充懒加载

- **解决什么问题**：本地商品卡片与分类卡片调用 `getShopImagePath` 时未传缩略图尺寸参数，分类图缺少 `loading="lazy"` 与 `decoding="async"`。
- **允许修改的文件**：
  - `/path/to/storefront/modules/components/storefront/product/card/SShopProductCard.vue`（第 725–745 行）
  - `/path/to/storefront/modules/components/storefront/category/card/SCategoryCard.vue`（第 25–45 行）
- **禁止触碰与必须保留**：
  - 不要修改 `/path/to/storefront/modules/core/server/CDN.ts`
  - 必须保留：`.svg` 图标保持原路径加载，商品规格切换时图片实时更新
- **具体怎么改**：
  - [ ] **商品卡传入缩略图尺寸**：在 `SShopProductCard.vue` 的 `product_image()` 中为 `getShopImagePath(..., 512)`（小卡片传 `256`）传入缩略图尺寸。
  - [ ] **分类卡补充缩略图与懒加载**：在 `SCategoryCard.vue` 中传入匹配宽度的缩略图尺寸参数，并补充 `loading="lazy"` 与 `decoding="async"`。
- **验收方式（低成本，不需重跑 Lighthouse）**：
  - [ ] [build] 运行 `npm run build-production` 确认编译通过无模板错误。
  - [ ] [network] 本地预览商品与分类列表页，确认图片请求带上尺寸参数且无 404。
- **何时停止**：若目标环境 CDN 未开启缩略图路由导致 404，立即停止并核对 CDN 配置。
- **回滚方式**：`git checkout` 还原 `SShopProductCard.vue` 与 `SCategoryCard.vue`。

---

## tsk_code_local_vuetify_and_chunks（本地代码｜P1）：开启 Vuetify 按需引入并配置 Vite manualChunks

- **解决什么问题**：本地关闭了 `vite-plugin-vuetify` 的按需引入并全量注册所有组件/指令，且未将重型局部依赖拆出公共包。
- **允许修改的文件**：
  - `/path/to/storefront/vite.config.ts`（第 70–150 行）
  - `/path/to/storefront/modules/components/plugins/vuetify/vuetify.ts`（第 17–39 行）
- **禁止触碰与必须保留**：
  - 不要修改 `/path/to/storefront/package.json`
  - 必须保留：常规页面及 PageBuilder 落地页中的所有 Vuetify 组件正常渲染，控制台无组件解析警告
- **具体怎么改**：
  - [ ] **启用按需引入与拆包**：在 `vite.config.ts` 开启 `vuetify({ autoImport: true })` 并通过 `manualChunks` 隔离 `lottie-web`、`swiper`、`mapbox-gl`、`apexcharts`、`d3` 等重依赖；在 `vuetify.ts` 移除全量组件展开，仅保留动态落地页必需的白名单组件。
- **验收方式（低成本，不需重跑 Lighthouse）**：
  - [ ] [build] 运行 `npm run build-production`，确认主产物 `shop.js` 与 `shop.css` 体积明显缩小。
  - [ ] [console] 访问首页、商品页与落地页，确认控制台无 `Failed to resolve component` 警告。
- **何时停止**：若动态落地页组件清单超出可控白名单范围，保留 `manualChunks` 并暂缓移除 `vuetify.ts` 全量注册。
- **回滚方式**：还原 `vite.config.ts` 与 `vuetify.ts`。

---

## tsk_code_local_entry_and_routes（本地代码｜P1）：入口路由与 PageBuilder 懒加载并按语言加载字体

- **解决什么问题**：入口文件无条件导入全量 FontAwesome、波斯语字体与 `SetupPageBuilder`，路由静态导入落地页与登录页。
- **允许修改的文件**：
  - `/path/to/storefront/storefront.ts`（第 18–46 行）
  - `/path/to/storefront/router/StorefrontRouter.ts`（第 26–38 行）
  - `/path/to/storefront/pages/login/StorefrontPageLogin.vue`（第 24–35 行）
- **禁止触碰与必须保留**：
  - 必须保留：波斯语切换时字体正常加载，登录页与自定义落地页跳转正常
- **具体怎么改**：
  - [ ] **路由与落地页懒加载**：将 `StorefrontPageLanding` 与 `StorefrontPageLogin` 改为动态 `import()`，删除登录页未使用的 `LandingRender` 导入；`storefront.ts` 仅在命中自定义落地页时动态导入 `SetupPageBuilder`。
  - [ ] **按需加载语言字体**：将 `lang-fa-iransans.css` 改为仅在当前语言为 `fa` 时动态导入，评估延后加载全量图标字体样式。
- **验收方式（低成本，不需重跑 Lighthouse）**：
  - [ ] [build] 构建成功且首屏不再同步包含 `lottie-web` 与落地页模块。
- **何时停止**：路由切换出现白屏或语言字体缺失时立即停止排查。
- **回滚方式**：还原上述 3 个文件。

---

## tsk_code_local_dedup_shop_info（本地代码｜P1）：消除冷启动重复 `/shops/@.../info` 请求

- **解决什么问题**：冷启动初始化语言时与主生命周期钩子同时触发了 `fetchBasketAndShop()`，导致重复请求及 `<v-app>` 重建。
- **允许修改的文件**：
  - `/path/to/storefront/StorefrontApp.vue`（第 403–526 行）
  - `/path/to/storefront/mixin/StorefrontMixin.ts`（第 130–210 行）
- **禁止触碰与必须保留**：
  - 不要修改 `/path/to/storefront/store/StorefrontStore.ts`
  - 必须保留：用户主动切换语言时正常重拉多语言店铺数据与 RTL/LTR 状态
- **具体怎么改**：
  - [ ] **去重冷启动店铺请求**：在 `setCurrentLanguage` 中记录原有语言头，仅当已有旧语言且与新语言不同时才触发 `fetchBasketAndShop()`；在 `StorefrontApp.vue` 先设置初始化语言头再执行语言初始化。
- **验收方式（低成本，不需重跑 Lighthouse）**：
  - [ ] [network] 冷启动打开首页，确认 `/shops/@.../info` 仅发送 1 次 GET。
  - [ ] [manual] 验证手动切换语言仍正常刷新界面文案。
- **何时停止**：首次加载缺少语言上下文或商品货币显示异常时回滚排查。
- **回滚方式**：还原 `StorefrontApp.vue` 与 `StorefrontMixin.ts`。

---

## tsk_code_local_lazy_dialogs_and_menu（本地代码｜P1）：惰性挂载全局隐藏弹窗并移除顶部菜单 eager

- **解决什么问题**：`StorefrontApp` 按 3 秒定时器一次性挂载 15 个隐藏弹窗与调试器，顶部菜单使用 `eager` 提前渲染全部下拉节点。
- **允许修改的文件**：
  - `/path/to/storefront/StorefrontApp.vue`（第 41–128 行）
  - `/path/to/storefront/layouts/StorefrontLayout.vue`（第 155–190 行）
  - `/path/to/storefront/modules/components/storefront/menu/header/SStorefrontTopMenu.vue`（第 90–115 行）
- **禁止触碰与必须保留**：
  - 必须保留：支付、登录、地图选址、底部页脚和导航菜单首次交互响应完整、不丢首次事件载荷
- **具体怎么改**：
  - [ ] **弹窗改为首次触发挂载**：为全局隐藏弹窗引入首次唤起标志位（`v-if="hasShowed"`），调试器仅在显式开启 debug 模式时挂载。
  - [ ] **页脚混合懒加载与菜单去 eager**：页脚改为 `window.onload` + `IntersectionObserver` 混合触发；移除 `<v-menu>` 的 `eager` 属性。
- **验收方式（低成本，不需重跑 Lighthouse）**：
  - [ ] [network] 首屏与 3 秒后未点击弹窗时不下载支付/调试异步模块，点击后正常弹出。
- **何时停止**：若某 EventBus 弹窗依赖子组件初始化提前监听而丢失首次点击参数，对该单个弹窗保持原挂载方式。
- **回滚方式**：还原上述 3 个文件。

---

## tsk_code_local_html_hints_and_hero_lcp（本地代码｜P2）：补充入口 preconnect、精简字体并跳过落地页首屏隐藏延迟

- **解决什么问题**：入口 HTML 缺少核心跨域 `preconnect` 且同步拉取 12 种 Roboto 字重；`LPageViewer.vue` 将首屏带动画元素强制 `opacity: 0 !important` 并延迟 100ms 渲染。
- **允许修改的文件**：
  - `/path/to/storefront/index.html`（第 25–91 行）
  - `/path/to/storefront/modules/pagebuilder/page/viewer/LPageViewer.vue`（第 220–291 行）
- **禁止触碰与必须保留**：
  - 不要修改 `/path/to/storefront/storefront.ts`
  - 必须保留：首屏以下区块滚动入场动画正常，正文字重无缺失
- **具体怎么改**：
  - [ ] **补充 preconnect 并精简字重**：在 `index.html` 为 `api.example.com`、`cdn.example.com`、`assets.example.com` 添加成对 `preconnect` 与 `dns-prefetch`，并将 Roboto 精简为实际使用的字重。
  - [ ] **跳过首屏元素透明隐藏**：在 `initAnimations()` 中跳过首屏视口内元素的 `opacity: 0` 隐藏与 `100ms` 延迟定时器，仅对首屏外元素保留滚动监听动画。
- **验收方式（低成本，不需重跑 Lighthouse）**：
  - [ ] [screenshot] 加载落地页确认首屏主视觉无先空白再闪现，向下滚动时下方区块动画正常。
- **何时停止**：若首屏组件依赖动画结束回调，则仅移除 `opacity: 0` 与 100ms 延迟，保留动画触发机制。
- **回滚方式**：还原 `index.html` 与 `LPageViewer.vue`。
