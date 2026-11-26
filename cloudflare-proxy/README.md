# Prism Launcher Metadata 镜像（Cloudflare Worker）

一个部署在 Cloudflare 边缘的 Metadata 反代：给 Prism Launcher 提供国内可用的元数据源，并把里面的下载地址改写成 BMCLAPI。

方法参考：[Prism Launcher 使用 BMCLAPI（sheepyuhang）](https://blog.sheepyuhang.top/post/prism-meta-bmclapi)

```
Prism Launcher
   │  GET /index.json 等
   ▼
Cloudflare Worker  ──反代──▶  meta.prismlauncher.org/v1/（官方源）
   │  改写 JSON：下载域名 → BMCLAPI，删除索引哈希
   ▼
Prism 拿到改写后的元数据 → 资源从 BMCLAPI 下载
```

## 目录

```
cloudflare-proxy/
├─ src/index.js         # Worker 全部逻辑
├─ wrangler.jsonc       # 部署配置
├─ test/local-test.mjs  # 本地逻辑测试（假 fetch / 假 Cache API）
├─ test/live-check.mjs  # 真实上游端到端检查
└─ package.json
```

## 配置项（wrangler.jsonc → vars）

| 变量 | 默认 | 说明 |
|---|---|---|
| `UPSTREAM` | `https://meta.prismlauncher.org/v1` | 官方 meta 源。想换成自己 fork 的副本就填 `https://raw.githubusercontent.com/<你>/meta-launcher/master`（注意 fork 不会自动同步，数据会变旧） |
| `REWRITE` | `1` | 是否把下载域名改写成 BMCLAPI。`0` = 纯反代 |
| `STRIP_HASHES` | `1` | 是否删除索引里的 `sha256`/`sha1`。**关掉会让 Prism 校验失败** |
| `ASSET_FALLBACK` | `1` | 资源索引是否回流本 Worker（见下文「与原文的差异」）。`0` = 完全照搬原文 |
| `CACHE_TTL` | `3600` | 边缘缓存秒数，`0` 关闭 |

## 部署

### 方式 A：连 GitHub 自动部署（推荐）

1. 把整个 `cloudflare-proxy/` 目录提交到你的仓库
2. <https://dash.cloudflare.com> → **Compute (Workers)** → **Workers & Pages**
3. **Create application** → **Workers** 标签 → **Connect to Git**
4. 首次会跳 GitHub 授权；授权后选中仓库
5. 构建配置：
   - **Project name**：如 `prism-meta-proxy`
   - **Root directory**：`cloudflare-proxy`（本项目在仓库根目录下就留空）
   - **Build command**：`npm install`
   - **Deploy command**：`npx wrangler deploy`
6. **Deploy**，完成后得到 `https://prism-meta-proxy.<你的子域>.workers.dev`

之后 push 到生产分支即自动重新部署。

### 方式 B：面板直接粘贴（文章里的方式 2，最快）

1. Workers & Pages → **Create** → **Hello World** → 随便填名字 → 部署
2. 进后台点 **Edit code**
3. 把 `src/index.js` 的**全部内容**粘进去覆盖，点 **Deploy**

方式 B 不需要仓库，但以后改代码得手动再粘一次。

## Prism Launcher 侧设置

- **Metadata 源**：填 Worker 地址，**结尾要带斜杠**，例如
  `https://prism-meta-proxy.xxx.workers.dev/`
- **Assets 源**（Prism 10.0.0+）：`https://bmclapi2.bangbang93.com/assets/`

不同版本菜单位置略有差异，通常在「设置 / Settings → APIs」里；找不到就在设置里搜 `Metadata`。

改完**删掉 Prism 数据目录下的 `meta` 文件夹**，否则会用旧缓存。

## 与原文的差异（重要）

原文的替换表里有 `piston-meta.mojang.com → bmclapi2.bangbang93.com`。实测这条会把**资源索引（assetIndex）**改坏：

```
元数据声明： assetIndex.url = https://piston-meta.mojang.com/v1/packages/819525fa…/19.json
                   sha1     = 819525fa…
原文替换后： https://bmclapi2.bangbang93.com/v1/packages/819525fa…/19.json  → 404
BMCLAPI 实际只按自己的重序列化哈希存： …/v1/packages/111a77e8…/19.json（内容不同，sha1 也不一样）
```

资源索引拿不到，进游戏就没有声音、语言文件等资源。

本项目的做法：这类地址改写成 `https://<worker 域名>/__mojang/v1/packages/…`，由 Worker 经 Cloudflare 边缘回源 `piston-meta.mojang.com`。文件**逐字节一致**，Prism 的 sha1 校验依然通过，下载速度仍然走 CF。

想完全按原文（已知会 404）就设 `ASSET_FALLBACK=0`。

## 部署后自检

```bash
# 1) 健康检查
curl https://<worker>/__health

# 2) 元数据能取到、哈希已清空
curl -s https://<worker>/index.json | head -c 300

# 3) 版本详情里下载地址已是 BMCLAPI
curl -s https://<worker>/net.minecraft/1.21.4.json | grep -o 'bmclapi2[^"]*' | head -5

# 4) 资源索引回流可用
curl -s -o /dev/null -w '%{http_code}\n' https://<worker>/__mojang/v1/packages/819525fa2445f041d8c865e8ea3d215b362f106e/19.json
```

## 本地测试

```bash
npm test        # 49 项逻辑断言，假 fetch，不联网
npm run test:live   # 真实上游端到端，会实际请求官方源与 BMCLAPI
```

## 已知边界

- **Java 运行时不改写**：`com.azul.java` 等包的下载地址指向 `cdn.azul.com`，BMCLAPI 的 `/java` 路径实测稳定 403，硬改会把 Java 下载改坏，故保持原样。
- **只处理 GET/HEAD**：其他方法返回 405。元数据是只读的，够用。
- **只改写 JSON/文本**：二进制原样流式透传。
- **免费额度**：每天 10 万次请求；Worker 单次请求体上限 100MB。元数据都很小，正常用远够。
- **公网暴露风险**：Worker 域名等于一个匿名元数据镜像，建议：
  - 不要公开传播；
  - 在 Cloudflare 加 **WAF 速率限制**（如每 IP 每分钟 120 次）；
  - 额度紧张时把 `CACHE_TTL` 调大（3600 或 86400）。
- **`/__mojang/` 是只读通道**：仅转发 `piston-meta.mojang.com`，不能用来访问任意站点。

## 排错

| 现象 | 原因 / 处理 |
|---|---|
| Prism 报下载失败、没有声音 | 检查 `STRIP_HASHES` 是否被关掉；确认走的是 Worker 地址 |
| 拿到 404 的 JSON | 上游路径不存在，先用自检第 3 步确认 |
| 改了配置没生效 | 确认生产分支 push 了；或删 Prism 的 `meta` 缓存目录 |
| 想验证改写是否生效 | 看响应头 `x-proxy-cache`（HIT/MISS/BYPASS） |
