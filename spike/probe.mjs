#!/usr/bin/env node
/*
 * 可行性探测：在 Orca 自带的浏览器标签页里，用已登录的会话给三家发同一句问题，
 * 打印真实回复并截图。
 *
 *   node spike/probe.mjs           # 三家都测
 *   node spike/probe.mjs gemini    # 只测一家
 *
 * 输出（报告直接用）：
 *   SITE=chatgpt STATUS=logged-in REPLY=...
 *
 * 规则：
 *   - 每站只发一次；未登录或被人机验证拦住就如实记录，不重试、不绕过。
 *   - 截图存 spike/out/<site>.png。
 *   - 全程不读取 Cookie，登录态留在 Orca 浏览器的持久分区里。
 */
import { mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OrcaBrowser, SITES, PROBE_QUESTION, createCliRunner } from '../adapters/browser.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT = join(ROOT, 'spike', 'out');

const arg = process.argv[2];
const sites = arg ? [arg] : SITES.slice();
for (const site of sites) {
  if (!SITES.includes(site)) {
    console.error('未知站点：' + site + '（可选：' + SITES.join(' / ') + '）');
    process.exit(2);
  }
}

await mkdir(OUT, { recursive: true });

const browser = new OrcaBrowser({ root: ROOT, run: createCliRunner() });

let failed = 0;
const rows = [];

for (const site of sites) {
  let status = 'error';
  let reply = '';
  let note = '';
  let shot = '';
  let url = '';
  try {
    const st = await browser.status(site);
    status = st.status;
    url = st.url || '';
    note = st.hint || '';
    if (status === 'logged-in') {
      const sent = await browser.send(site, PROBE_QUESTION, { timeoutMs: 180000 });
      if (sent.status === 'ok') reply = sent.text;
      else {
        status = sent.status;
        note = sent.hint || '';
      }
    }
    // 截图放在发完之后：这样图片里能直接看到回复，而不是提问前的空页面
    shot = await browser.screenshot(site, join(OUT, site + '.png')).catch(() => '');
  } catch (err) {
    status = 'error';
    note = String((err && err.message) || err).split('\n')[0].slice(0, 200);
    if (err && err.code === 'NO_CLI') note = '找不到 Orca CLI（' + note + '）';
  }

  const flat = String(reply || note || '').replace(/\s+/g, ' ').trim();
  console.log('SITE=' + site + ' STATUS=' + status + ' REPLY=' + flat.slice(0, 120));
  console.log('  URL=' + url + (shot ? ' SHOT=' + shot : ''));
  rows.push({ site, status, reply: flat.slice(0, 300), shot });
  if (status !== 'logged-in' || !reply) failed += 1;
}

console.log('\n完成：' + sites.length + ' 站，' + failed + ' 站没有验证成功。');
if (failed) {
  console.log('提示：未登录就在 Orca 的对应标签页里登录一次，再重跑；被验证拦住请手动完成，不要反复试。');
}
process.exit(failed ? 1 : 0);
