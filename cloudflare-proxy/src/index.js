/**
 * Prism Launcher Metadata 镜像 Worker
 *
 * 方法来自：https://blog.sheepyuhang.top/post/prism-meta-bmclapi
 *   1. 反代官方 meta 源 https://meta.prismlauncher.org/v1/
 *   2. 把下载域名替换成 BMCLAPI（Mojang / Fabric / Forge / NeoForge / Quilt / LiteLoader）
 *   3. 删掉索引里的 sha256 / sha1（内容被改过，原哈希必然对不上）
 *
 * 对原文方法的一处修正：
 *   piston-meta.mojang.com（资源索引 assetIndex、映射文件）在 BMCLAPI 上并不存在
 *   官方哈希路径（实测 404，BMCLAPI 用自己的重序列化哈希）。若照搬替换规则，
 *   Prism 会拿不到资源索引 → 进游戏没有声音/语言文件。
 *   因此默认把这类地址指回本 Worker 的 /__mojang/ 路由，由边缘节点回源 Mojang，
 *   内容逐字节一致，sha1 校验依旧成立，速度仍然走 Cloudflare。
 *   想完全照搬原文（会 404）可以设置 ASSET_FALLBACK=0。
 */

const UPSTREAM_DEFAULT = 'https://meta.prismlauncher.org/v1';
const PISTON_META = 'https://piston-meta.mojang.com';

/** /__mojang/ 路由前缀：把 piston-meta 的原始文件经边缘转发出去 */
const MOJANG_ROUTE = '/__mojang';

/** 缓存里保存的「自身域名」占位符，出缓存时再替换成实际访问域名 */
const SELF_TOKEN = '\u0000__self_origin__\u0000';

// ---------------------------------------------------------------- 替换规则

/** 除 piston-meta 外，与文章/参考实现一致的规则（顺序有意义，先长后短） */
const RULES_COMMON = [
  // === Mojang ===
  ['launchermeta\\.mojang\\.com', 'bmclapi2.bangbang93.com'],
  ['piston-data\\.mojang\\.com', 'bmclapi2.bangbang93.com'],
  ['launcher\\.mojang\\.com', 'bmclapi2.bangbang93.com'],
  ['resources\\.download\\.minecraft\\.net', 'bmclapi2.bangbang93.com/assets'],
  ['libraries\\.minecraft\\.net', 'bmclapi2.bangbang93.com/maven'],

  // === Fabric ===
  ['meta\\.fabricmc\\.net', 'bmclapi2.bangbang93.com/fabric-meta'],
  ['maven\\.fabricmc\\.net', 'bmclapi2.bangbang93.com/maven'],

  // === Forge ===
  ['maven\\.minecraftforge\\.net', 'bmclapi2.bangbang93.com/maven'],
  ['files\\.minecraftforge\\.net/maven', 'bmclapi2.bangbang93.com/maven'],

  // === LiteLoader ===
  [
    'dl\\.liteloader\\.com/versions/versions\\.json',
    'bmclapi2.bangbang93.com/maven/com/mumfrey/liteloader/versions.json',
  ],
  ['dl\\.liteloader\\.com/versions', 'bmclapi2.bangbang93.com/maven'],

  // === NeoForge ===
  ['maven\\.neoforged\\.net/releases', 'bmclapi2.bangbang93.com/maven'],

  // === Quilt ===
  ['maven\\.quiltmc\\.org/repository/release', 'bmclapi2.bangbang93.com/maven'],
  ['meta\\.quiltmc\\.org', 'bmclapi2.bangbang93.com/quilt-meta'],
];

const PISTON_META_DIRECT = ['piston-meta\\.mojang\\.com', 'bmclapi2.bangbang93.com'];
const PISTON_META_FALLBACK = ['piston-meta\\.mojang\\.com', `${SELF_TOKEN}${MOJANG_ROUTE}`];

function compileRules(pistonMetaRule) {
  return [pistonMetaRule, ...RULES_COMMON].map(([pattern, to]) => [new RegExp(pattern, 'g'), to]);
}

const REWRITES_FALLBACK = compileRules(PISTON_META_FALLBACK);
const REWRITES_DIRECT = compileRules(PISTON_META_DIRECT);

const CACHE_STAMP = 'x-proxy-cached-at';
const HASH_FIELDS = ['sha256', 'sha1', 'sha512'];

// ---------------------------------------------------------------- 小工具

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/** 环境变量布尔：缺省用 fallback，显式写 0/false/no/off 才关 */
function flag(value, fallback) {
  const s = String(value ?? '').trim().toLowerCase();
  if (!s) return fallback;
  return !['0', 'false', 'no', 'off'].includes(s);
}

function ttlOf(env) {
  const raw = String(env.CACHE_TTL ?? '').trim();
  const n = raw ? Number(raw) : 3600;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function upstreamOf(env) {
  const raw = String(env.UPSTREAM ?? '').trim();
  if (!raw) return { base: UPSTREAM_DEFAULT, error: null };
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      return { base: null, error: 'UPSTREAM_INVALID_PROTOCOL' };
    }
    return { base: (u.origin + u.pathname).replace(/\/+$/, ''), error: null };
  } catch {
    return { base: null, error: 'UPSTREAM_INVALID' };
  }
}

/** 只有文本/JSON 才值得改写，二进制原样放行 */
function isTextual(contentType, pathname) {
  const ct = String(contentType || '').toLowerCase();
  return ct.includes('json') || ct.includes('text/') || pathname.endsWith('.json');
}

function applyRewrites(text, rules) {
  let out = text;
  for (const [re, to] of rules) out = out.replace(re, to);
  return out;
}

/**
 * 删除顶层 packages[] / versions[] 里的哈希字段。
 * 返回改写后的字符串；无变化或非法 JSON 时返回 null（调用方退化为纯文本替换）。
 */
function stripTopLevelHashes(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;

  let changed = false;
  for (const key of ['packages', 'versions']) {
    const list = data[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      for (const field of HASH_FIELDS) {
        if (field in item) {
          delete item[field];
          changed = true;
        }
      }
    }
  }
  return changed ? JSON.stringify(data) : null;
}

export default {
  async fetch(request, env = {}) {
    const reqUrl = new URL(request.url);
    const rewriteOn = flag(env.REWRITE, true);
    const stripHashesOn = flag(env.STRIP_HASHES, true);
    const assetFallback = flag(env.ASSET_FALLBACK, true);
    const ttl = ttlOf(env);

    // 健康检查：部署后先看这个
    if (reqUrl.pathname === '/__health' || reqUrl.pathname === '/__ping') {
      return json({
        ok: true,
        upstream: upstreamOf(env).base,
        rewrite: rewriteOn,
        stripHashes: stripHashesOn,
        assetFallback,
        cacheTtl: ttl,
        routes: { meta: '/<path>', mojangPassthrough: `${MOJANG_ROUTE}/<path>` },
        ts: new Date().toISOString(),
      });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    }

    // ---- 决定目标与是否改写 ----
    const isMojangRoute = reqUrl.pathname.startsWith(MOJANG_ROUTE + '/');
    let target;
    let doRewrite = false;

    if (isMojangRoute) {
      // 资源索引 / 映射文件：回源 piston-meta，不改写（保证哈希一致）
      target = PISTON_META + reqUrl.pathname.slice(MOJANG_ROUTE.length) + reqUrl.search;
    } else {
      const { base, error } = upstreamOf(env);
      if (error) return json({ error }, 500);
      target = base + reqUrl.pathname + reqUrl.search;
      doRewrite = rewriteOn;
    }

    // ---- 缓存 ----
    const variant = isMojangRoute
      ? 'mojang'
      : `${rewriteOn ? 'rw' : 'raw'}-${stripHashesOn ? 'hs' : 'nh'}-${assetFallback ? 'fb' : 'nf'}`;
    const cacheable =
      ttl > 0 && request.method === 'GET' && typeof caches !== 'undefined' && caches.default;
    const cache = cacheable ? caches.default : null;
    const cacheKey = cache
      ? new Request(target + (target.includes('?') ? '&' : '?') + `__v=${variant}`)
      : null;

    if (cache) {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const stamped = Number(hit.headers.get(CACHE_STAMP) || 0);
        if (Date.now() - stamped < ttl * 1000) {
          const headers = new Headers(hit.headers);
          headers.delete(CACHE_STAMP);
          headers.set('x-proxy-cache', 'HIT');
          const body = doRewrite ? (await hit.text()).split(SELF_TOKEN).join(reqUrl.origin) : hit.body;
          return new Response(body, { status: hit.status, headers });
        }
      }
    }

    // ---- 拉取上游 ----
    let res;
    try {
      res = await fetch(target, { redirect: 'follow' });
    } catch (err) {
      return json(
        { error: 'UPSTREAM_FETCH_FAILED', target, detail: String((err && err.message) || err) },
        502,
      );
    }

    // ---- 二进制 / 非文本 / 上游异常：流式放行 ----
    if (!doRewrite || !res.ok || !isTextual(res.headers.get('content-type'), reqUrl.pathname)) {
      const headers = new Headers(res.headers);
      headers.delete('content-encoding'); // 上游已解压，这个头会误导客户端
      headers.delete('content-length');
      headers.set('x-proxy-cache', cacheable ? 'MISS' : 'BYPASS');
      if (cacheable) headers.set(CACHE_STAMP, String(Date.now()));

      const streamed = new Response(res.body, {
        status: res.status,
        statusText: res.statusText || '',
        headers,
      });
      if (cache) {
        try {
          await cache.put(cacheKey, streamed.clone());
        } catch {
          /* 缓存失败不影响本次请求 */
        }
      }
      return streamed;
    }

    // ---- 改写 JSON ----
    let body = await res.text();
    if (stripHashesOn) {
      const stripped = stripTopLevelHashes(body);
      if (stripped !== null) body = stripped;
    }
    body = applyRewrites(body, assetFallback ? REWRITES_FALLBACK : REWRITES_DIRECT);

    const headers = new Headers(res.headers);
    // 正文已解码重组，这些头都会失真
    headers.delete('content-encoding');
    headers.delete('content-length');
    headers.delete('etag');
    headers.delete('last-modified');
    headers.set('content-type', 'application/json; charset=utf-8');
    headers.set('access-control-allow-origin', '*');
    headers.set('cache-control', 'public, max-age=60');
    headers.set('x-proxy-cache', cacheable ? 'MISS' : 'BYPASS');
    if (cacheable) headers.set(CACHE_STAMP, String(Date.now()));

    const served = new Response(body.split(SELF_TOKEN).join(reqUrl.origin), {
      status: res.status,
      statusText: res.statusText || '',
      headers,
    });

    // 缓存里存的是带占位符的版本，换域名访问也能复用
    if (cache) {
      try {
        await cache.put(
          cacheKey,
          new Response(body, {
            status: res.status,
            statusText: res.statusText || '',
            headers: new Headers(headers),
          }),
        );
      } catch {
        /* 忽略 */
      }
    }

    return served;
  },
};
