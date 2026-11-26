/**
 * 本地逻辑测试：假 fetch + 假 Cache API，跑通 Worker 的真实处理路径。
 * 运行：node test/local-test.mjs
 */
import worker from '../src/index.js';

let pass = 0;
let fail = 0;
const calls = [];
let responder = () => new Response('ok', { status: 200 });

globalThis.fetch = async (input, init) => {
  calls.push({ url: String(input), init: init || {} });
  return responder(input, init);
};

function fakeCaches() {
  const store = new Map();
  const keyOf = (r) => (typeof r === 'string' ? r : r.url);
  globalThis.caches = {
    default: {
      async match(req) {
        const hit = store.get(keyOf(req));
        return hit ? hit.clone() : undefined;
      },
      async put(req, res) {
        store.set(
          keyOf(req),
          new Response(await res.text(), { status: res.status, headers: new Headers(res.headers) }),
        );
      },
    },
  };
  return store;
}

function check(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log(`  \u2713 ${name}`);
  } else {
    fail++;
    console.log(`  \u2717 ${name}${extra ? '  -> ' + extra : ''}`);
  }
}

const env = (extra = {}) => ({
  UPSTREAM: 'https://meta.prismlauncher.org/v1',
  REWRITE: '1',
  STRIP_HASHES: '1',
  ASSET_FALLBACK: '1',
  CACHE_TTL: '3600',
  ...extra,
});

const call = (path, e = env(), origin = 'https://proxy.test') =>
  worker.fetch(new Request(origin + path), e);

const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

async function run(title, fn) {
  console.log(`\n${title}`);
  calls.length = 0;
  responder = () => new Response('ok', { status: 200 });
  delete globalThis.caches;
  await fn();
}

// ---------------------------------------------------------------- 健康检查
await run('健康检查', async () => {
  const res = await call('/__health');
  const body = await res.json();
  check('状态 200', res.status === 200);
  check('回显上游', body.upstream === 'https://meta.prismlauncher.org/v1');
  check('回显三个开关', body.rewrite === true && body.stripHashes === true && body.assetFallback === true);
  check('没有触发上游请求', calls.length === 0);
});

// ---------------------------------------------------------------- 方法限制
await run('方法限制', async () => {
  const res = await worker.fetch(new Request('https://proxy.test/x.json', { method: 'POST' }), env());
  check('POST 返回 405', res.status === 405);
});

// ---------------------------------------------------------------- index.json
await run('index.json：去哈希', async () => {
  responder = () =>
    jsonRes({
      formatVersion: 1,
      packages: [
        { uid: 'com.azul.java', name: 'Java Runtimes', sha256: 'b0d4310d406f' },
        { uid: 'net.minecraft', name: 'Minecraft', sha1: 'abc123' },
      ],
    });

  const res = await call('/index.json');
  const text = await res.text();
  const data = JSON.parse(text);

  check('状态 200', res.status === 200);
  check('packages[0].sha256 已删除', !('sha256' in data.packages[0]));
  check('packages[1].sha1 已删除', !('sha1' in data.packages[1]));
  check('uid/name 保留', data.packages[0].uid === 'com.azul.java');
  check('content-type 为 json', /application\/json/.test(res.headers.get('content-type')));
  check('CORS 已注入', res.headers.get('access-control-allow-origin') === '*');
  check('content-length 未透传', !res.headers.has('content-length'));
});

// ---------------------------------------------------------------- 版本包
await run('包文件：下载链接全部改写', async () => {
  responder = () =>
    jsonRes({
      formatVersion: 1,
      uid: 'net.minecraft',
      versions: [{ version: '1.21.4', sha256: 'deadbeef' }],
      assetIndex: { id: '19', url: 'https://piston-meta.mojang.com/v1/packages/8195/19.json' },
      downloads: {
        client: { url: 'https://piston-data.mojang.com/v1/objects/abc/client.jar', sha1: 'keepme' },
        client_mappings: { url: 'https://piston-meta.mojang.com/v1/packages/aaa/client.txt' },
      },
      libraries: [{ path: 'org/lwjgl', url: 'https://libraries.minecraft.net/org/lwjgl.jar' }],
      logging: { client: { file: { url: 'https://resources.download.minecraft.net/xx/abc' } } },
    });

  const text = await (await call('/net.minecraft/1.21.4.json')).text();
  const data = JSON.parse(text);

  check('versions[0].sha256 已删除', !('sha256' in data.versions[0]));
  check('版本号保留', data.versions[0].version === '1.21.4');
  check('piston-data 改写', text.includes('bmclapi2.bangbang93.com/v1/objects/abc/client.jar'));
  check('libraries 改写到 /maven', text.includes('bmclapi2.bangbang93.com/maven/org/lwjgl.jar'));
  check('assets 改写到 /assets', text.includes('bmclapi2.bangbang93.com/assets/xx/abc'));
  check('下载项 sha1 保留（只删索引层）', data.downloads.client.sha1 === 'keepme');
  check(
    'assetIndex 回流到本 Worker 的 /__mojang',
    text.includes('https://proxy.test/__mojang/v1/packages/8195/19.json'),
    text.slice(0, 300),
  );
  check('client_mappings 同样回流', text.includes('https://proxy.test/__mojang/v1/packages/aaa/client.txt'));
});

// ---------------------------------------------------------------- 严格照搬原文
await run('ASSET_FALLBACK=0 时按原文直连 BMCLAPI', async () => {
  responder = () =>
    jsonRes({ assetIndex: { url: 'https://piston-meta.mojang.com/v1/packages/8195/19.json' } });
  const text = await (await call('/net.minecraft/1.21.4.json', env({ ASSET_FALLBACK: '0' }))).text();
  check('assetIndex 指向 bmclapi', text.includes('bmclapi2.bangbang93.com/v1/packages/8195/19.json'), text);
});

// ---------------------------------------------------------------- 资源索引路由
await run('/__mojang 路由：原样回源 piston-meta', async () => {
  responder = () =>
    new Response('{"objects":{}}', { status: 200, headers: { 'content-type': 'application/json' } });

  const res = await call('/__mojang/v1/packages/8195/19.json');
  check('状态 200', res.status === 200);
  check(
    '回源地址是 piston-meta 原地址',
    calls.at(-1).url === 'https://piston-meta.mojang.com/v1/packages/8195/19.json',
    calls.at(-1).url,
  );
  check('正文未被改写', (await res.text()) === '{"objects":{}}');
});

// ---------------------------------------------------------------- 非文本
await run('二进制/非文本原样透传', async () => {
  responder = () =>
    new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  const res = await call('/icon.png');
  const buf = new Uint8Array(await res.arrayBuffer());
  check('状态 200', res.status === 200);
  check('字节未被改写', buf.length === 4 && buf[0] === 0x89);
  check('content-type 保持 png', res.headers.get('content-type') === 'image/png');
});

// ---------------------------------------------------------------- 上游 404
await run('上游 404 原样返回', async () => {
  responder = () => new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  const res = await call('/nope.json');
  check('404 透传', res.status === 404);
  check('正文未被改写', (await res.text()) === 'not found');
});

// ---------------------------------------------------------------- 缓存
await run('缓存：第二次命中不再回源', async () => {
  const store = fakeCaches();
  responder = () =>
    jsonRes({ packages: [{ uid: 'x', sha256: 'h', url: 'https://meta.fabricmc.net/v2/versions' }] });

  const r1 = await call('/index.json');
  check('首次 MISS', r1.headers.get('x-proxy-cache') === 'MISS');
  check('首次已回源', calls.length === 1);
  check('缓存已写入', store.size === 1);

  const t1 = await r1.text();
  const r2 = await call('/index.json');
  const t2 = await r2.text();
  check('第二次 HIT', r2.headers.get('x-proxy-cache') === 'HIT');
  check('未再次回源', calls.length === 1);
  check('命中内容与首次一致', t1 === t2);
  check('命中内容仍是改写后的', t2.includes('bmclapi2.bangbang93.com/fabric-meta'));
  check('命中不带缓存戳头', !r2.headers.has('x-proxy-cached-at'));
});

await run('缓存：换域名访问时自动换成新域名', async () => {
  fakeCaches();
  responder = () =>
    jsonRes({ assetIndex: { url: 'https://piston-meta.mojang.com/v1/packages/8195/19.json' } });

  await call('/net.minecraft/1.21.4.json', env(), 'https://a.test');
  const r2 = await call('/net.minecraft/1.21.4.json', env(), 'https://b.test');
  const text = await r2.text();
  check('第二个域名命中缓存', r2.headers.get('x-proxy-cache') === 'HIT');
  check('正文里的域名换成了 b.test', text.includes('https://b.test/__mojang'), text);
  check('没有残留 a.test', !text.includes('a.test'));
});

await run('缓存：CACHE_TTL=0 时每次回源', async () => {
  fakeCaches();
  responder = () => jsonRes({ a: 1 });
  const r1 = await call('/x.json', env({ CACHE_TTL: '0' }));
  const r2 = await call('/x.json', env({ CACHE_TTL: '0' }));
  check('首次标记 BYPASS', r1.headers.get('x-proxy-cache') === 'BYPASS');
  check('每次都回源', calls.length === 2);
});

// ---------------------------------------------------------------- 开关与容错
await run('REWRITE=0 时不替换域名', async () => {
  responder = () => jsonRes({ url: 'https://launchermeta.mojang.com/x' });
  const text = await (await call('/index.json', env({ REWRITE: '0', CACHE_TTL: '0' }))).text();
  check('域名保持原样', text.includes('launchermeta.mojang.com'));
});

await run('STRIP_HASHES=0 时保留哈希', async () => {
  responder = () => jsonRes({ packages: [{ uid: 'x', sha256: 'h' }] });
  const text = await (await call('/index.json', env({ STRIP_HASHES: '0', CACHE_TTL: '0' }))).text();
  check('sha256 保留', text.includes('"sha256"'));
});

await run('非法 JSON 时退化为纯文本替换', async () => {
  responder = () =>
    new Response('{"url":"https://piston-data.mojang.com/x", broken', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  const text = await (await call('/broken.json', env({ CACHE_TTL: '0' }))).text();
  check('域名仍被替换', text.includes('bmclapi2.bangbang93.com/x'), text);
});

await run('上游地址非法', async () => {
  const res = await call('/x.json', env({ UPSTREAM: 'ftp://bad' }));
  check('返回 500', res.status === 500);
  check('错误码正确', (await res.json()).error === 'UPSTREAM_INVALID_PROTOCOL');
});

await run('上游不可达', async () => {
  responder = () => {
    throw new Error('getaddrinfo ENOTFOUND');
  };
  const res = await call('/x.json', { ...env(), CACHE_TTL: '0' });
  const body = await res.json();
  check('返回 502', res.status === 502);
  check('错误码正确', body.error === 'UPSTREAM_FETCH_FAILED');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
