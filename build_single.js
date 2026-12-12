#!/usr/bin/env node
/**
 * 办公文件工具箱 — 唯一构建器（Node 原生模块，零 npm 依赖）
 *
 *   node build_single.js            生成全部产物；内容不变时不会写盘（幂等）
 *   node build_single.js --check    只校验产物与源码是否一致，供 CI / verify.js 使用
 *
 * 唯一真相源：index.html、style.css、src/manifest.json + src/**、lib/*.min.js
 * 生成产物：  app.js、selftest.html、office-toolbox-offline.html
 *
 * 设计约束：离线单文件版必须能在 file:// 下双击运行，因此源码分区以
 * classic script 片段存放，构建期按 manifest 拼进同一个 IIFE。这样既让
 * 源码可拆分维护，又不引入打包器 / ESM 的 CORS 限制。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'src');
// Windows 上 git core.autocrlf=true 会把源码检出为 CRLF；统一成 LF 后再比对锚点，
// 产物字节才与仓库中提交的版本一致，构建 / --check 也不会因换行符而误报。
const read = p => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const assert = (ok, msg) => { if (!ok) throw new Error('构建失败: ' + msg); };

const CSS_TAG = '<link rel="stylesheet" href="./style.css">';
const VENDOR_TAG = [
  '  <!-- Local Vendor Scripts -->',
  '  <script src="./lib/pdf.min.js"></script>',
  '  <script src="./lib/pdf-lib.min.js"></script>',
  '  <script src="./lib/jszip.min.js"></script>',
  '  <script src="./lib/jsqr.js"></script>',
  '  <script src="./lib/xlsx.full.min.js"></script>',
].join('\n');
const APP_TAG = '  <script src="./app.js"></script>';

const OUTPUTS = ['app.js', 'selftest.html', 'office-toolbox-offline.html'];

function compute() {
  const manifestFiles = JSON.parse(read(path.join(SRC, 'manifest.json')));
  assert(Array.isArray(manifestFiles) && manifestFiles.length > 0, 'src/manifest.json 为空');
  const seen = new Set();
  const app = manifestFiles.map(rel => {
    assert(!path.isAbsolute(rel) && !rel.includes('..'), '非法的分区路径: ' + rel);
    assert(!seen.has(rel), 'manifest.json 中分区重复: ' + rel);
    seen.add(rel);
    const file = path.join(SRC, rel);
    assert(fs.existsSync(file), '缺少源码分区: src/' + rel);
    return read(file);
  }).join('');

  // 生成前先做语法编译，避免把坏代码写进产物。
  new vm.Script(app, { filename: 'app.js' });

  const indexHtml = read(path.join(ROOT, 'index.html'));
  const css = read(path.join(ROOT, 'style.css'));
  const lib = name => read(path.join(ROOT, 'lib', name));

  // 锚点必须全部命中；旧构建器会静默降级成半成品，这里改为硬失败。
  assert(indexHtml.includes(CSS_TAG), 'index.html 缺少 style.css 引用锚点');
  assert(indexHtml.includes(VENDOR_TAG), 'index.html 缺少 Local Vendor Scripts 锚点');
  assert((indexHtml.match(new RegExp(escapeRegExp(APP_TAG), 'g')) || []).length === 1,
    'index.html 中 app.js 引用锚点必须恰好出现一次');

  const inlineCss = `<style>\n${css}\n  </style>`;
  // 内联顺序与源码版 index.html 保持一致，避免两份产物的依赖加载顺序漂移。
  const inlineVendor = [
    '  <!-- 100% 离线自包含第三方库 -->',
    '  <script id="pdfWorkerCode" type="text/plain">',
    lib('pdf.worker.min.js'),
    '  </script>',
    '  <script>', lib('pdf.min.js'), '  </script>',
    '  <script>', lib('pdf-lib.min.js'), '  </script>',
    '  <script>', lib('jszip.min.js'), '  </script>',
    '  <script>', lib('jsqr.js'), '  </script>',
    '  <script>', lib('xlsx.full.min.js'), '  </script>',
  ].join('\n');
  const inlineApp = ['  <!-- 核心业务交互逻辑 -->', '  <script>', app, '  </script>'].join('\n');

  const single = indexHtml
    .replace(CSS_TAG, () => inlineCss)
    .replace(VENDOR_TAG, () => inlineVendor)
    .replace(APP_TAG, () => inlineApp);

  // 输出校验：不允许残留任何相对外链，确保真正 100% 自包含。
  assert(!/<script[^>]+src="\.\//.test(single), '单文件版残留 <script src="./..."> 外链');
  assert(!/<link[^>]+href="\.\//.test(single), '单文件版残留 <link href="./..."> 外链');
  assert(single.includes('id="pdfWorkerCode"'), '单文件版缺少内嵌 Worker');
  assert(single.includes(inlineApp), '单文件版未内联 app.js');
  assert(/<\/body>/.test(single), '单文件版结构不完整');

  // 自检页完全由 index.html 生成，DOM/CSS 与生产页同源，只多三行脚本。
  const testHtml = indexHtml.replace(APP_TAG, () => [
    '  <!-- 自检页由 build_single.js 生成；被测代码就是生产 app.js -->',
    '  <script>window.__ENABLE_TEST_HOOKS__ = true;</script>',
    APP_TAG,
    '  <script src="./selftest.js"></script>',
  ].join('\n'));

  return {
    outputs: {
      'app.js': app,
      'selftest.html': testHtml,
      'office-toolbox-offline.html': single,
    },
  };
}

function escapeRegExp(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function writeIfChanged(rel, content) {
  const file = path.join(ROOT, rel);
  // 逐字节比较：CRLF 检出的旧产物会被重写成 LF，保证与仓库中的内容一致。
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (current === content) return false;
  fs.writeFileSync(file, content, 'utf8');
  return true;
}

function main() {
  const check = process.argv.includes('--check');
  const { outputs } = compute();
  let drift = 0;
  for (const name of OUTPUTS) {
    const file = path.join(ROOT, name);
    const same = fs.existsSync(file) && read(file) === outputs[name];
    if (!same) drift++;
    if (check) {
      console.log(`${same ? 'OK     ' : 'DRIFT  '} ${name}`);
    } else {
      const written = writeIfChanged(name, outputs[name]);
      console.log(`${written ? 'WRITE  ' : 'SAME   '} ${name}`);
    }
  }
  if (check) {
    if (drift) {
      console.error(`\n产物与源码不一致（${drift} 个），请运行: node build_single.js`);
      process.exit(1);
    }
    console.log('\n一致性校验通过');
  } else {
    console.log('\n构建完成');
  }
}

module.exports = { compute, OUTPUTS, ROOT };
if (require.main === module) {
  try { main(); } catch (e) { console.error(e.message); process.exit(1); }
}
