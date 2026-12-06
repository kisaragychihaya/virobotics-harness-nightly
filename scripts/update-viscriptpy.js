'use strict';

/**
 * 打包前把内置 vis-env（runtime/vis-env/）里的 viscriptpy 升级到商城最新 wheel。
 *
 * 背景：nightly 的内置 vis-env 来自本仓库加密归档（vis-env-<arch>.7z），是制作时的快照，
 * 商城发布新版 viscriptpy 后归档内版本即落后，此前只能重打归档。本脚本在 nightly.yml
 * 「Extract bundled vis-env」之后运行，现场升级刚解压的环境。
 *
 * 放在本仓库（而非源码仓）的原因：对任意源码 ref（分支 / 历史 tag）都可用，
 * 不依赖被签出的源码版本里有没有这个脚本。
 *
 * 版本发现（商城没有「最新 wheel 版本」查询接口，商店详情 version 与 wheel 版本是两套编号）：
 *   1. progetskills 拉全量技能清单，progetskillsinfo 批量详情（失败回退逐条 progetskillinfo，
 *      带 nameMismatch 校验，口径同源码仓 cache.js）；
 *   2. 取底层包为 viscriptpy 的技能的 version 作候选——package 字段缺省按 viscriptpy 计
 *      （源码仓 install.js 的默认包名口径），只收点分数字版本；
 *   3. 候选按版本倒序逐个 HEAD 探测 whl 直链（Root CA Pinning），第一个 200 的即为目标——
 *      技能版本号（1.x）混进来会因 URL 404 被自然跳过；
 *   4. --version 显式指定时跳过发现，直接探测该版本。
 *
 * 安装复用源码仓 src/nonfree/skillstore.js 的 downloadAndInstallWhl（CDN 改写、
 * pip --cert Root CA Pinning 与运行时 skill_store_install 同链路），装完用
 * importlib.metadata 读回真实版本做校验（pip stdout 判定在「已是最新」场景会误报失败），
 * 并改写 runtime/vis-env/VERSION 标记（格式与源码仓 fetch-visenv.js 一致）。
 *
 * 本脚本依赖源码仓模块，必须在源码仓根目录（nightly.yml 的工作区根）下运行：
 *   node packaging/scripts/update-viscriptpy.js --bit <32|64> --python <python.exe 路径>
 *     [--version <wheel 版本>] [--dry-run]
 * --dry-run 只发现 + 探测不安装（本地验证用）。全部通过退出码 0，任一失败退出码 1。
 */

const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DEFAULT_PACKAGE = 'viscriptpy';

function parseArgs(argv) {
  const opts = { bit: '', python: '', version: '', dryRun: false };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--bit') opts.bit = String(argv[++i] || '');
    else if (a === '--python') opts.python = String(argv[++i] || '');
    else if (a === '--version') opts.version = String(argv[++i] || '');
    else if (a === '--dry-run') opts.dryRun = true;
    else throw new Error(`未知参数：${a}`);
  }
  if (opts.bit !== '32' && opts.bit !== '64') throw new Error('--bit 只接受 32 / 64');
  if (!opts.dryRun && !opts.python) throw new Error('缺少 --python <python.exe 路径>');
  return opts;
}

/** 版本号比较（与源码仓 install.js versionAtLeast 同口径）：按 . / - 分段逐段比数字 */
function versionCompare(a, b) {
  const pa = String(a).split(/[.-]/).map((s) => parseInt(s, 10) || 0);
  const pb = String(b).split(/[.-]/).map((s) => parseInt(s, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** 带 Root CA Pinning 的 HEAD 探测：200 = 文件存在；其余状态码 = 不存在；网络错误上抛 */
function headOk(url, rootCa) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'HEAD', ca: rootCa, timeout: 10000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => req.destroy(new Error('探测超时（10000ms）')));
    req.on('error', reject);
    req.end();
  });
}

/** 批量详情：progetskillsinfo 优先，整批失败（单个坏 info.json 会拖垮整批）回退逐条 */
async function listDetails(store, names, bit) {
  try {
    return await store.getSkillsInfo(names, bit);
  } catch (err) {
    console.log(`批量详情失败（${err.message}），回退逐条 progetskillinfo`);
  }
  const details = [];
  for (const name of names) {
    try {
      const text = await store.getSkillInfo(name, bit);
      if (!text) continue; // 空 body = 无此技能
      const d = JSON.parse(text);
      // nameMismatch 校验：服务端异常时对任何 product 返回同一详情，拒用
      if (d && typeof d.name === 'string' && d.name.toLowerCase() === String(name).toLowerCase()) details.push(d);
    } catch {
      // 单个技能详情失败不阻断（清单里混有详情 404 的名字，见 docs/skillstore-api.md）
    }
  }
  return details;
}

/** 从技能详情收集 viscriptpy 候选 wheel 版本（package 缺省按 viscriptpy 计），去重倒序 */
function collectCandidates(details) {
  const set = new Set();
  for (const d of details) {
    const pkg = String(d.package || DEFAULT_PACKAGE).toLowerCase().replace(/[-_.]+/g, '-');
    const version = String(d.version || '');
    if (pkg === DEFAULT_PACKAGE && /^\d+(\.\d+)+$/.test(version)) set.add(version);
  }
  return [...set].sort((a, b) => versionCompare(b, a));
}

/** 安装后读回真实版本（ground truth，不信 pip stdout） */
function installedVersion(pythonExe) {
  const out = execFileSync(pythonExe, [
    '-c', 'import sys, importlib.metadata as m\nv = ""\ntry: v = m.version("viscriptpy")\nexcept Exception: pass\nprint(sys.version.split()[0])\nprint(v)',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000 });
  const [pyVer, visVer] = out.trim().split('\n');
  return { pyVer: (pyVer || '').trim(), visVer: (visVer || '').trim() };
}

async function main() {
  const opts = parseArgs(process.argv);
  const cwd = process.cwd();
  const storePath = path.join(cwd, 'src', 'nonfree', 'skillstore.js');
  if (!fs.existsSync(storePath)) {
    throw new Error(`未找到 ${storePath}——本脚本须在源码仓（llm-chat）根目录下运行`);
  }
  const store = require(storePath);
  const rootCa = fs.readFileSync(path.join(cwd, 'assets', 'z03-root-ca.pem'), 'utf8');
  const pythonExe = opts.python ? path.resolve(cwd, opts.python) : '';
  if (!opts.dryRun && !fs.existsSync(pythonExe)) {
    throw new Error(`python 不存在：${pythonExe}（vis-env 解压步未完成？）`);
  }

  // 1. 候选版本
  let candidates;
  if (opts.version) {
    candidates = [opts.version];
    console.log(`使用显式指定版本：${opts.version}`);
  } else {
    const names = await store.getAllSkills(0, 500, opts.bit);
    if (names.length === 0) throw new Error(`商城技能清单为空（bit=${opts.bit}）——按服务端异常处理，不静默跳过`);
    const details = await listDetails(store, names, opts.bit);
    candidates = collectCandidates(details);
    if (candidates.length === 0) throw new Error('技能详情里没有可用的 viscriptpy wheel 版本候选');
    console.log(`候选版本（倒序）：${candidates.join(' / ')}`);
  }

  // 2. 探测 whl 直链，取第一个真实存在的
  const baseLink = store.normalizeWhlBase(store.toCdnUrl(await store.getDownloadLink()));
  const whlBase = baseLink.endsWith('/') ? baseLink : `${baseLink}/`;
  const platformTag = opts.bit === '32' ? 'win32' : 'win_amd64';
  let chosen = '';
  let chosenUrl = '';
  for (const v of candidates) {
    const url = `${whlBase}${opts.bit}/viscriptpy-${v}-cp312-cp312-${platformTag}.whl`;
    if (await headOk(url, rootCa)) {
      chosen = v;
      chosenUrl = url;
      break;
    }
    console.log(`  ${v}：whl 不存在（非 200），跳过`);
  }
  if (!chosen) throw new Error(`所有候选版本的 whl 均不存在：${candidates.join(' / ')}`);
  console.log(`目标版本：${chosen}\n  ${chosenUrl}`);

  if (opts.dryRun) {
    console.log('dry-run：不执行安装');
    return;
  }

  // 3. 安装（与运行时 skill_store_install 同链路），随后以 importlib.metadata 为准校验
  const before = installedVersion(pythonExe);
  console.log(`安装前：python ${before.pyVer} / viscriptpy ${before.visVer || '(未装)'}`);
  if (before.visVer === chosen) {
    console.log('已是最新，跳过 pip 安装');
  } else {
    const result = await store.downloadAndInstallWhl(DEFAULT_PACKAGE, chosen, opts.bit, pythonExe);
    const after = installedVersion(pythonExe);
    if (after.visVer !== chosen) {
      throw new Error(`pip 安装后版本校验失败：期望 ${chosen}，实际 ${after.visVer || '(未装)'}\n${result.stderr || result.stdout || ''}`);
    }
    if (!result.success) console.log(`pip stdout 未含成功字样但版本已到位（${after.visVer}），按成功处理`);
    console.log(`安装后：viscriptpy ${after.visVer}`);

    // 4. 改写 VERSION 标记（格式与源码仓 fetch-visenv.js 一致）
    const versionFile = path.join(path.dirname(pythonExe), 'VERSION');
    fs.writeFileSync(versionFile, `python ${after.pyVer} / viscriptpy ${after.visVer}\n`);
    console.log(`VERSION 已更新：python ${after.pyVer} / viscriptpy ${after.visVer}`);
  }
}

main().catch((err) => {
  console.error(`update-viscriptpy 失败：${err.message}`);
  process.exit(1);
});
