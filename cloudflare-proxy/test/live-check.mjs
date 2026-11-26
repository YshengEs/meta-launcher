/**
 * 真实上游端到端检查：不打桩，真的请求 meta.prismlauncher.org / piston-meta.mojang.com，
 * 验证改写产物无明显问题，并抽查改写后的链接是否真的可下载。
 *
 * 运行：node test/live-check.mjs
 */
import worker from '../src/index.js';

const ENV = {
  UPSTREAM: 'https://meta.prismlauncher.org/v1',
  REWRITE: '1',
  STRIP_HASHES: '1',
  ASSET_FALLBACK: '1',
  CACHE_TTL: '0',
};

const SOURCE_DOMAINS = [
  'launchermeta.mojang.com',
  'piston-data.mojang.com',
  'launcher.mojang.com',
  'libraries.minecraft.net',
  'resources.download.minecraft.net',
  'meta.fabricmc.net',
  'maven.fabricmc.net',
  'maven.minecraftforge.net',
  'maven.neoforged.net/releases',
  'maven.quiltmc.org/repository/release',
  'meta.quiltmc.org',
  'dl.liteloader.com',
];

let failures = 0;
let warnings = 0;

const ok = (name, cond, extra = '') => {
  console.log(`  ${cond ? '\u2713' : '\u2717'} ${name}${extra ? '  -> ' + extra : ''}`);
  if (!cond) failures++;
};

const warn = (name, extra = '') => {
  console.log(`  \u26a0 ${name}${extra ? '  -> ' + extra : ''}`);
  warnings++;
};

const get = (path, origin = 'https://proxy.test') =>
  worker.fetch(new Request(origin + path), ENV).then(async (r) => ({
    status: r.status,
    headers: r.headers,
    text: await r.text(),
  }));

/** 外部镜像偶尔抽风，重试两次；仍失败只记警告，不判死 */
const probe = async (url, attempts = 2) => {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    try {
      let r = await fetch(url, { method: 'HEAD' });
      if (r.status === 405 || r.status === 501) {
        r = await fetch(url, { method: 'GET', headers: { range: 'bytes=0-0' } });
      }
      if (r.status === 200 || r.status === 206) return r.status;
      last = `HTTP ${r.status}`;
    } catch (e) {
      last = `ERR(${e.message})`;
    }
  }
  return last;
};

console.log('真实上游端到端检查');

// ---------------------------------------------------------------- index.json
const index = await get('/index.json');
console.log(`\nindex.json：HTTP ${index.status}，${index.text.length} 字节`);
ok('返回 200', index.status === 200);
ok('content-type 是 JSON', /application\/json/.test(index.headers.get('content-type') || ''));

let indexData = null;
try {
  indexData = JSON.parse(index.text);
} catch {
  ok('JSON 可解析', false);
}
if (indexData) {
  ok('JSON 可解析', true);
  ok('packages 非空', Array.isArray(indexData.packages) && indexData.packages.length > 0);
  const leaked = indexData.packages.filter((p) => 'sha256' in p || 'sha1' in p);
  ok('packages 内哈希已清空', leaked.length === 0, `${leaked.length} 个残留`);
}

// ---------------------------------------------------------------- 版本包
const pkgPath = '/net.minecraft/1.21.4.json';
const pkg = await get(pkgPath);
console.log(`\n${pkgPath}：HTTP ${pkg.status}，${pkg.text.length} 字节`);
ok('返回 200', pkg.status === 200);

let pkgData = null;
try {
  pkgData = JSON.parse(pkg.text);
} catch {
  ok('JSON 可解析', false);
}
if (pkgData) {
  ok('JSON 可解析', true);
  const bad = (pkgData.versions || []).filter((v) => 'sha256' in v || 'sha1' in v);
  ok('versions 内哈希已清空', bad.length === 0, `${bad.length} 个残留`);

  // 这个格式里哈希挂在 assetIndex 与 libraries[].downloads.artifact 上，必须保留
  ok('assetIndex.sha1 保留', !!pkgData.assetIndex?.sha1, pkgData.assetIndex?.sha1 || '(缺失)');
  const libs = pkgData.libraries || [];
  const withSha1 = libs.filter((l) => l?.downloads?.artifact?.sha1).length;
  ok('libraries 的 artifact sha1 全部保留', withSha1 === libs.length, `${withSha1}/${libs.length}`);
  ok('uid 未被破坏', pkgData.uid === 'net.minecraft');
}

// ---------------------------------------------------------------- 域名残留
console.log('\n原始域名残留扫描（两份正文合计）');
const combined = index.text + '\n' + pkg.text;
for (const domain of SOURCE_DOMAINS) {
  const hit = combined.includes(domain);
  console.log(`  ${hit ? '\u2717 仍存在' : '\u2713 已清除'}：${domain}`);
  if (hit) failures++;
}

// ---------------------------------------------------------------- 资源索引回流
console.log('\n资源索引回流（/__mojang 路由，哈希必须与原文一致）');
const assetMatch = pkg.text.match(/https:\/\/proxy\.test\/__mojang(\/v1\/packages\/[^"]+?\.json)/);
if (!assetMatch) {
  ok('找到 assetIndex 回流地址', false);
} else {
  const routed = await get('/__mojang' + assetMatch[1]);
  ok('资源索引可经 Worker 取到', routed.status === 200, `HTTP ${routed.status}`);
  ok('内容是资源索引', /"objects"/.test(routed.text), routed.text.slice(0, 60));

  // 若这里比对 sha1，就能确证「回流」比「直换 BMCLAPI」正确
  const crypto = await import('node:crypto');
  const sha1 = crypto.createHash('sha1').update(routed.text).digest('hex');
  ok('回源内容 sha1 与元数据声明一致', sha1 === pkgData?.assetIndex?.sha1, `${sha1}`);
}

// ---------------------------------------------------------------- 抽查下载链接
const urls = [...combined.matchAll(/https:\/\/bmclapi2\.bangbang93\.com[^"\\\s]+/g)]
  .map((m) => m[0])
  .filter((u, i, a) => a.indexOf(u) === i);

console.log(`\n改写后共发现 ${urls.length} 个不同 BMCLAPI 链接，抽查前 6 个`);
for (const url of urls.slice(0, 6)) {
  const status = await probe(url);
  if (status === 200 || status === 206) {
    ok('可下载', true, `${status} | ${url}`);
  } else if (String(status).startsWith('ERR')) {
    warn('外部镜像网络抖动，跳过', `${status} | ${url}`);
  } else {
    ok('可下载', false, `${status} | ${url}`);
  }
}

console.log(
  `\n结果：${failures === 0 ? '全部通过' : failures + ' 项失败'}` +
    (warnings ? `（${warnings} 项外部网络警告）` : ''),
);
process.exit(failures === 0 ? 0 : 1);
