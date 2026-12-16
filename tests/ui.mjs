#!/usr/bin/env node
/*
 * 界面冒烟测试：把 panel.html 放进 Orca 自带浏览器里，走一遍手动模式的真实交互并截图。
 * 不进入 node --test（要 Orca 在运行、比较慢），单独运行：
 *
 *   node tests/ui.mjs
 *
 * 产物截图在 tests/ui-out/（已 gitignore）。打开的是离线演示模式，
 * 不联网、不调用任何账号，只验证界面与交互逻辑。
 */
import { mkdir, copyFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCliRunner } from '../adapters/browser.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT = join(ROOT, 'tests', 'ui-out');
const run = createCliRunner();

await mkdir(OUT, { recursive: true });

const failures = [];
// 设置里的登录按钮在离线演示下会显示「离线演示 / 失败」；只要不是空白就算有反馈
const logoutHasFeedback = value => /登录|演示|失败|打开/.test(String(value));
const check = (ok, message) => {
  console.log((ok ? '  ok   ' : '  FAIL ') + message);
  if (!ok) failures.push(message);
};

const created = await run(['tab', 'create', '--url', pathToFileURL(join(ROOT, 'panel.html')).href]);
const page = created.browserPageId;
const wait = ms => new Promise(r => setTimeout(r, ms));

const evalOn = async expression => {
  const out = await run(['eval', '--page', page, '--expression', expression]);
  const raw = out && out.result !== undefined ? out.result : '';
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};
const count = sel => evalOn(`JSON.stringify(document.querySelectorAll(${JSON.stringify(sel)}).length)`);
const text = sel => evalOn(`JSON.stringify((document.querySelector(${JSON.stringify(sel)})||{}).innerText||'')`);
const shot = async name => {
  const result = await run(['screenshot', '--page', page]);
  if (!result || !result.path) return '';
  const dest = join(OUT, name);
  await copyFile(result.path, dest).catch(() => {});
  return dest;
};

try {
  await wait(1200);
  await run(['eval', '--page', page, '--expression', 'localStorage.clear(); "ok"']).catch(() => {});
  await run(['reload', '--page', page]);
  await wait(1600);

  check((await evalOn('JSON.stringify(document.documentElement.dataset.demo||"")')) === '1', '离线演示模式已启用');
  const bridged = await evalOn(`(async () => {
    let got = null;
    const bridge = window.__council.remoteBridge({ request: async (name, input) => { got = { name, input }; return { ok: true }; }, on: () => null });
    await bridge.request('council:ask', { memberId: 'doubao', text: '你好', sessionId: undefined, title: undefined, nested: { keep: 1, drop: undefined }, list: [undefined, 2] });
    return JSON.stringify(got);
  })()`);
  check(
    JSON.stringify(bridged) === JSON.stringify({ name: 'council:ask', input: { memberId: 'doubao', text: '你好', nested: { keep: 1 }, list: [2] } }),
    '发往主进程的输入会去掉 undefined 字段（避免 input: Invalid input）：' + JSON.stringify(bridged)
  );
  const md = await evalOn(`(() => {
    if (!window.__council.renderMarkdown) return JSON.stringify(null);
    const sample = [
      '## 标题',
      '',
      '**加粗** *斜体* ~~删除~~ \`行内代码\` [安全链接](https://example.com/a) [坏链接](javascript:alert(1))',
      '',
      '- 列表一',
      '- [x] 已完成',
      '- [ ] 未完成',
      '',
      '1. 第一',
      '2. 第二',
      '',
      '> 引用一行',
      '',
      '| 列A | 列B |',
      '| --- | ---: |',
      '| 甲 | 乙 |',
      '',
      '\`\`\`js',
      'const a = 1;',
      '\`\`\`',
      '',
      '<img src=x onerror=alert(1)>'
    ].join('\\n');
    const node = window.__council.renderMarkdown(sample);
    const link = node.querySelector('a[href="https://example.com/a"]');
    const badLink = [...node.querySelectorAll('a')].some(a => /^javascript:/i.test(a.getAttribute('href') || ''));
    return JSON.stringify({
      text: node.innerText,
      bold: node.querySelectorAll('strong').length,
      em: node.querySelectorAll('em').length,
      del: node.querySelectorAll('del').length,
      inlineCode: [...node.querySelectorAll('p code')].length,
      li: node.querySelectorAll('li').length,
      checkbox: node.querySelectorAll('input[type="checkbox"]').length,
      checked: node.querySelectorAll('input[type="checkbox"]:checked').length,
      table: node.querySelectorAll('table').length,
      th: node.querySelectorAll('th').length,
      td: node.querySelectorAll('td').length,
      quote: node.querySelectorAll('blockquote').length,
      pre: node.querySelectorAll('pre').length,
      codeCopy: node.querySelectorAll('.code-copy').length,
      heading: node.querySelectorAll('h2, h3').length,
      safeHref: link ? link.getAttribute('href') : '',
      badLink,
      img: node.querySelectorAll('img').length
    });
  })()`);
  check(
    md &&
      md.bold >= 1 && md.em >= 1 && md.del >= 1 && md.inlineCode >= 1 && md.li >= 5 && md.checkbox === 2 && md.checked === 1 &&
      md.table === 1 && md.th === 2 && md.td === 2 && md.quote === 1 && md.pre === 1 && md.codeCopy === 1 && md.heading >= 1 &&
      md.safeHref === 'https://example.com/a' && md.badLink === false && md.img === 0 && !String(md.text).includes('**'),
    'Markdown 支持标题/粗斜体/删除线/代码/链接/任务列表/表格/引用，并过滤危险 HTML 与链接：' + JSON.stringify(md)
  );
  const staleCheck = await evalOn(`JSON.stringify({
    old: window.__council.summaryStale ? window.__council.summaryStale({ summary: '旧总结', summaryAt: '2026-01-01T00:00:00.000Z', messages: [{ ts: Date.parse('2026-01-01T00:00:01.000Z') }] }) : null,
    fresh: window.__council.summaryStale ? window.__council.summaryStale({ summary: '新总结', summaryAt: '2026-01-01T00:00:02.000Z', messages: [{ ts: Date.parse('2026-01-01T00:00:01.000Z') }] }) : null
  })`);
  check(staleCheck && staleCheck.old === true && staleCheck.fresh === false, '新内容会让旧总结标为过期：' + JSON.stringify(staleCheck));
  check((await count('#messages .empty')) === 1, '空状态显示');
  check((await count('.chip')) === 3, '空状态有 3 个示例 chip');
  check((await count('#targets .target')) === 3, '输入区三个 AI 图标按钮');
  const composerShape = await evalOn(`JSON.stringify({
    targets: document.querySelectorAll('#targets .target').length,
    note: !!document.getElementById('btn-note'),
    summary: !!document.getElementById('btn-summary') || !!document.getElementById('btn-summary-pick'),
    icons: [...document.querySelectorAll('#targets .target')].map(b => ({ text: (b.innerText || '').trim(), label: b.getAttribute('aria-label') || '' })),
    above: (() => {
      const t = document.getElementById('targets').getBoundingClientRect();
      const i = document.getElementById('input').getBoundingClientRect();
      return t.bottom <= i.top + 1;
    })()
  })`);
  check(
    composerShape && composerShape.targets === 3 && composerShape.note === false && composerShape.summary === false && composerShape.above === true &&
      composerShape.icons.every(x => x.label.length > 0 && !/ChatGPT|Gemini|豆包/.test(x.text)),
    '输入区只剩三个图标按钮（在输入框上方）+ 输入框，没有只记录/总结：' + JSON.stringify(composerShape)
  );
  const targetStyle = await evalOn(`JSON.stringify((() => {
    const b = document.querySelector('#targets .target');
    const s = getComputedStyle(b);
    return { w: parseFloat(s.width), h: parseFloat(s.height), radius: parseFloat(s.borderRadius) };
  })())`);
  check(
    targetStyle && targetStyle.w <= 32 && targetStyle.h <= 32 && targetStyle.radius >= 6 && targetStyle.radius < targetStyle.w / 2,
    '图标按钮是较小的圆角矩形：' + JSON.stringify(targetStyle)
  );
  await shot('01-empty.png');
  await run(['click', '--page', page, '--selector', '#messages .chip']);
  await wait(150);
  const chipFilled = String(await evalOn('JSON.stringify(document.getElementById("input").value)'));
  check(chipFilled.includes('这版插件'), '示例 chip 按钮可点击填入问题');

  // 新会话没有预选：直接回车不应发送
  await run(['fill', '--page', page, '--selector', '#input', '--value', '这版插件要不要先给团队试用？']);
  await run(['keypress', '--page', page, '--key', 'Enter']);
  await wait(250);
  check((await count('.msg')) === 0, '没有预选时回车不会误发');
  check((await evalOn('JSON.stringify(!document.getElementById("toast").hidden)')) === true, '提示先点一家');
  await shot('02-need-pick.png');

  // 点胶囊＝立刻发给这一家
  await run(['click', '--page', page, '--selector', '#targets .target[data-id="gemini"]']);
  await wait(80);
  check((await count('.typing')) >= 1, '点 Gemini 后出现打字指示器');
  check((await count('.msg.right')) === 1, '提问靠右显示');
  await shot('03-asking.png');
  await wait(1400);
  check((await count('.msg:not(.right) .bubble')) === 1, '只收到一条回答（只驱动被点的一家）');
  const reply = String(await text('.msg:not(.right) .bubble'));
  check(reply.includes('【Gemini】'), '回答来自 Gemini：' + reply.slice(0, 24));
  const userMeta = String(await text('.msg.right .meta .name'));
  check(userMeta.includes('你 → Gemini'), '提问标注发给谁：' + userMeta);
  const geminiLabel = String(await evalOn('JSON.stringify(document.querySelector("#targets .target[data-id=\\"gemini\\"]").getAttribute("aria-label")||"")'));
  check(geminiLabel.includes('Gemini'), '图标按钮仍有可读的 aria-label：' + geminiLabel);
  check(
    (await evalOn('JSON.stringify(document.querySelector("#targets .target[data-id=\\"gemini\\"]").classList.contains("on"))')) === true,
    '发完预选留在 Gemini'
  );
  await run(['click', '--page', page, '--selector', '.msg:not(.right) .meta .copy']);
  let copyToast = '';
  for (let i = 0; i < 12; i += 1) {
    await wait(120);
    copyToast = String(await evalOn('JSON.stringify(document.getElementById("toast").innerText)'));
    if (copyToast.includes('已复制')) break;
  }
  check(copyToast.includes('已复制'), '复制回答按钮可用：' + copyToast);
  await shot('04-first-reply.png');

  // 预选保持：直接打字回车＝继续发给 Gemini
  await run(['fill', '--page', page, '--selector', '#input', '--value', '再补充：预算只有两周']);
  await run(['keypress', '--page', page, '--key', 'Enter']);
  await wait(1400);
  check((await count('.msg.right')) === 2, '回车发给预选的那家');
  check((await count('.msg:not(.right) .bubble')) === 2, '收到第二条回答');
  check((await count('.round-sep')) === 2, '每次提问有分隔线（2 条）');

  // ⌘1 / Ctrl+1 快捷键直接发给第一家
  await run(['fill', '--page', page, '--selector', '#input', '--value', '快捷键问一下']);
  await run([
    'eval',
    '--page',
    page,
    '--expression',
    `document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown',{key:'1',metaKey:true,bubbles:true,cancelable:true})); "ok"`
  ]);
  await wait(1400);
  check((await count('.msg.right')) === 3, '⌘1 把问题发给第一家');
  check((await evalOn('JSON.stringify(document.querySelector("#targets .target[data-id=\\"chatgpt\\"]").classList.contains("on"))')) === true, '⌘1 后预选切到 ChatGPT');
  await shot('05-multi-ask.png');

  // 重新渲染（状态事件、抽屉、轮询等）时保持聊天记录的滚动位置，不上下乱跳
  await run(['viewport', '--page', page, '--width', '900', '--height', '420']);
  await wait(300);
  const scrollKeep = await evalOn(`JSON.stringify((() => {
    const box = document.getElementById('messages');
    box.scrollTop = 120;
    const before = box.scrollTop;
    const style = getComputedStyle(box);
    window.__council.render();
    return { before, after: box.scrollTop, scrollHeight: box.scrollHeight, clientHeight: box.clientHeight, behavior: style.scrollBehavior };
  })())`);
  check(
    scrollKeep && scrollKeep.before > 0 && scrollKeep.after === scrollKeep.before && scrollKeep.behavior === 'auto',
    '重新渲染时保持聊天记录滚动位置：' + JSON.stringify(scrollKeep)
  );
  await run(['viewport', '--page', page, '--width', '1000', '--height', '720']);
  await wait(200);

  // 导出按钮 / Toast 关闭按钮
  await run(['click', '--page', page, '--selector', '#btn-export']);
  await wait(250);
  const exportToast = String(await evalOn('JSON.stringify(document.getElementById("toast").innerText)'));
  check(exportToast.includes('已导出'), '导出按钮可用：' + exportToast.slice(0, 60));
  await run(['click', '--page', page, '--selector', '#toast .toast-close']);
  await wait(120);
  check((await evalOn('JSON.stringify(document.getElementById("toast").hidden)')) === true, 'Toast 关闭按钮可用');

  // 新讨论：回到空状态且没有预选
  await run(['click', '--page', page, '--selector', '#btn-new']);
  await wait(500);
  check((await count('#messages .empty')) === 1, '新讨论回到空状态');
  check((await count('.msg')) === 0, '新讨论没有旧消息');
  check((await evalOn('JSON.stringify(document.querySelectorAll("#targets .target.on").length)')) === 0, '新讨论没有预选');
  await run(['click', '--page', page, '--selector', '#targets .target[data-id="gemini"]']);
  await wait(250);
  check(
    (await evalOn('JSON.stringify(document.querySelector("#targets .target[data-id=\\"gemini\\"]").classList.contains("on"))')) === true,
    '空输入点胶囊会选中并刷新样式'
  );
  check((await count('.msg')) === 0, '空输入点胶囊不会发送');
  await run(['fill', '--page', page, '--selector', '#input', '--value', '拼音半成品']);
  await run([
    'eval',
    '--page',
    page,
    '--expression',
    `document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:229,which:229,bubbles:true,cancelable:true})); "ok"`
  ]);
  await wait(250);
  const imePending = await evalOn('JSON.stringify({ msgs: document.querySelectorAll(".msg.right").length, value: document.getElementById("input").value })');
  check(
    imePending && imePending.msgs === 0 && imePending.value === '拼音半成品',
    '输入法组合中的回车（keyCode 229）不会误发送：' + JSON.stringify(imePending)
  );
  await run(['fill', '--page', page, '--selector', '#input', '--value', '新讨论的第一句问题']);
  await run(['click', '--page', page, '--selector', '#targets .target[data-id="doubao"]']);
  await wait(1400);
  check((await evalOn('JSON.stringify(document.getElementById("title").value)')) === '新讨论的第一句问题', '新讨论的第一问成为标题');

  // 历史与设置
  await run(['click', '--page', page, '--selector', '#btn-history']);
  await wait(500);
  check((await count('.hist-item')) >= 1, '历史抽屉列出会话');
  const histSubs = String(await evalOn('JSON.stringify([...document.querySelectorAll(".hist-item .hist-sub")].map(n=>n.innerText).join(" | "))'));
  check(histSubs.includes('已问 3 次'), '历史摘要显示已问次数：' + histSubs);
  await shot('08-history.png');
  await run(['click', '--page', page, '--selector', '.hist-item .main']);
  await wait(500);
  const histOpened = await evalOn(`JSON.stringify({
    closed: document.getElementById('drawer').hidden,
    msgs: document.querySelectorAll('.msg').length
  })`);
  check(histOpened && histOpened.closed === true && histOpened.msgs >= 1, '点击历史条目可打开会话并关闭抽屉：' + JSON.stringify(histOpened));

  await run(['click', '--page', page, '--selector', '#btn-settings']);
  await wait(450);
  check((await count('.setting')) === 3, '设置按钮可打开设置，三家各一块');
  await run(['click', '--page', page, '--selector', 'details.setting > summary.head']);
  await wait(200);
  const settingOpened = await evalOn(`JSON.stringify({
    open: document.querySelector('details.setting').open,
    fields: document.querySelectorAll('details.setting input, details.setting select').length
  })`);
  check(settingOpened && settingOpened.open === true && settingOpened.fields >= 3, '设置卡片可展开：' + JSON.stringify(settingOpened));
  await shot('09-settings.png');

  // 设置里的登录 / 检查按钮要有即时反馈，不能点完毫无反应
  await run(['click', '--page', page, '--selector', '.settings-actions button.primary']);
  await wait(300);
  const loginNotice = String(await text('.settings-notice'));
  check(loginNotice.length > 0 && logoutHasFeedback(loginNotice), '打开登录页按钮有即时反馈：' + loginNotice);
  await run(['click', '--page', page, '--selector', '.settings-actions button:not(.primary)']);
  await wait(400);
  const probeNotice = String(await text('.settings-notice'));
  check(probeNotice.includes('检查'), '检查连接按钮有即时反馈：' + probeNotice);
  const probeRows = await count('.probe-list .probe-row');
  const probeText = String(await text('.probe-list'));
  check(
    probeRows === 3 && probeText.includes('ChatGPT') && probeText.includes('离线演示'),
    '检查结果直接显示在设置页：' + probeText.replace(/\n/g, ' | ')
  );
  await shot('09b-probe.png');

  await run(['click', '--page', page, '--selector', '#drawer-close']);
  await wait(150);
  check((await evalOn('JSON.stringify(document.getElementById("drawer").hidden)')) === true, '抽屉关闭按钮可用');

  await run(['click', '--page', page, '--selector', '#btn-history']);
  await wait(400);
  await run(['click', '--page', page, '--selector', '#tab-settings']);
  await wait(350);
  check((await count('.setting')) === 3, '设置标签页切换可用');
  await run(['click', '--page', page, '--selector', '#tab-history']);
  await wait(350);
  check((await count('.hist-item')) >= 1, '历史标签页切换可用');
  await run(['eval', '--page', page, '--expression', 'document.getElementById("backdrop").click(); "ok"']);
  await wait(150);
  check((await evalOn('JSON.stringify(document.getElementById("drawer").hidden)')) === true, '点击遮罩关闭抽屉');

  // 320px 侧栏
  await run(['viewport', '--page', page, '--width', '320', '--height', '720']);
  await wait(400);
  const overflow = await evalOn('JSON.stringify(document.documentElement.scrollWidth)');
  check(overflow <= 320, '320px 无横向溢出（scrollWidth=' + overflow + '）');
  await shot('10-narrow.png');

  // 整页宽度
  await run(['viewport', '--page', page, '--width', '1180', '--height', '880']);
  await wait(400);
  await shot('11-wide.png');

  // 停止按钮：提问保留，回答不落盘
  await run(['click', '--page', page, '--selector', '#btn-new']);
  await wait(450);
  await run(['fill', '--page', page, '--selector', '#input', '--value', '停止测试的问题']);
  await run(['click', '--page', page, '--selector', '#targets .target[data-id="gemini"]']);
  await run(['click', '--page', page, '--selector', '#btn-stop']);
  await wait(350);
  const stopped = await evalOn(`JSON.stringify({
    right: document.querySelectorAll('.msg.right').length,
    answers: document.querySelectorAll('.msg:not(.right) .bubble').length,
    stopHidden: document.getElementById('btn-stop').hidden
  })`);
  check(stopped && stopped.right === 1 && stopped.answers === 0 && stopped.stopHidden === true, '停止按钮可用：提问保留、回答不落盘：' + JSON.stringify(stopped));

  // 历史删除按钮
  await run(['click', '--page', page, '--selector', '#btn-history']);
  await wait(450);
  const histBefore = await count('.hist-item');
  await run(['eval', '--page', page, '--expression', 'window.confirm = () => true; "ok"']);
  await run(['click', '--page', page, '--selector', '.hist-item .del']);
  await wait(450);
  const histAfter = await count('.hist-item');
  check(histAfter === histBefore - 1, '历史删除按钮可用：' + histBefore + ' → ' + histAfter);
  await run(['eval', '--page', page, '--expression', 'document.getElementById("backdrop").click(); "ok"']);

  // 图片回复：面板渲染 data URL 图片，可点击放大/关闭
  await run(['click', '--page', page, '--selector', '#btn-new']);
  await wait(350);
  const imageRender = await evalOn(`(async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const session = window.Council.createSession({ title: '图片测试' });
    session.messages.push({
      id: 'm-img-1', ts: Date.now(), role: 'assistant', from: 'gemini', to: 'gemini', text: '', round: 1,
      images: [{ mime: 'image/png', data: png, alt: '已生成图像 1' }]
    });
    window.__council.applyEvent({ type: 'state', session, status: {} });
    await new Promise(r => setTimeout(r, 250));
    let img = document.querySelector('.msg-images img.msg-img');
    for (let i = 0; i < 20 && img && !(img.complete && img.naturalWidth > 0); i += 1) {
      await new Promise(r => setTimeout(r, 100));
      img = document.querySelector('.msg-images img.msg-img');
    }
    const copy = document.querySelector('.msg:not(.right) .meta .copy');
    return JSON.stringify({
      count: document.querySelectorAll('.msg-images img.msg-img').length,
      ok: img ? !!(img.complete && img.naturalWidth === 1) : false,
      src: img ? img.getAttribute('src').slice(0, 22) : '',
      zoom: img ? getComputedStyle(img).cursor : '',
      copy: !!copy,
      alt: img ? img.alt : ''
    });
  })()`);
  check(
    imageRender && imageRender.count === 1 && imageRender.ok && imageRender.src.startsWith('data:image/png;base64,') &&
      imageRender.zoom === 'zoom-in' && imageRender.copy === false && imageRender.alt === '已生成图像 1',
    '图片回复渲染成可放大的图片，纯图片回复不显示无效的复制按钮：' + JSON.stringify(imageRender)
  );
  await run(['click', '--page', page, '--selector', '.msg-images img.msg-img']);
  await wait(150);
  check((await count('.img-preview img')) === 1, '点击图片打开大图预览');
  await run(['eval', '--page', page, '--expression', 'document.querySelector(".img-preview").click(); "ok"']);
  await wait(100);
  check((await count('.img-preview')) === 0, '点击遮罩关闭大图预览');

  // 视频与交互 HTML 回复：视频可播放控件、HTML 沙箱预览可放大/关闭
  const richRender = await evalOn(`(async () => {
    const session = window.Council.createSession({ title: '富媒体测试' });
    const html = '<!DOCTYPE html><html><body><h1 id="t">太阳系预览</h1><script>document.getElementById("t").setAttribute("data-js", "1")</script></body></html>';
    session.messages.push({
      id: 'm-rich-1', ts: Date.now(), role: 'assistant', from: 'doubao', to: 'doubao', text: '', round: 1,
      videos: [{ id: 'v1', mime: 'video/mp4', data: 'AAAA' }],
      htmls: [{ id: 'h1', kind: 'html', title: '3D 太阳系', source: html }]
    });
    window.__council.applyEvent({ type: 'state', session, status: {} });
    await new Promise(r => setTimeout(r, 500));
    const video = document.querySelector('.msg-videos video.msg-video');
    const frame = document.querySelector('.msg-htmls iframe.msg-html-frame');
    return JSON.stringify({
      video: !!video,
      controls: video ? video.controls : false,
      videoSrc: video ? (video.getAttribute('src') || '').slice(0, 22) : '',
      frame: !!frame,
      sandbox: frame ? frame.getAttribute('sandbox') || '' : '',
      srcdoc: frame ? (frame.getAttribute('srcdoc') || '') : '',
      title: (document.querySelector('.msg-html-title') || {}).textContent || '',
      expand: !!document.querySelector('.msg-html-expand'),
      copy: !!document.querySelector('.msg:not(.right) .meta .copy')
    });
  })()`);
  check(
    richRender && richRender.video && richRender.controls && richRender.videoSrc.startsWith('data:video/mp4;base64,') &&
      richRender.frame && /allow-scripts/.test(richRender.sandbox) && !/allow-same-origin/.test(richRender.sandbox) &&
      richRender.srcdoc.includes('太阳系预览') && richRender.title === '3D 太阳系' && richRender.expand && richRender.copy === false,
    '视频与交互 HTML 渲染成可播放/沙箱预览，纯富媒体回复不显示复制按钮：' + JSON.stringify(richRender).slice(0, 300)
  );
  await run(['click', '--page', page, '--selector', '.msg-html-expand']);
  await wait(150);
  check((await count('.html-preview iframe.html-preview-frame')) === 1, '点击放大打开 HTML 全屏预览');
  await run(['eval', '--page', page, '--expression', 'document.querySelector(".html-preview-close").click(); "ok"']);
  await wait(100);
  check((await count('.html-preview')) === 0, '点击关闭退出 HTML 全屏预览');

  // 控制台报错
  const consoleOut = await run(['console', '--page', page, '--limit', '50']).catch(() => ({ messages: [] }));
  const errors = (consoleOut.messages || []).filter(m => m && (m.level === 'error' || String(m.type) === 'error'));
  check(errors.length === 0, '没有页面 console 报错' + (errors.length ? '：' + JSON.stringify(errors.slice(0, 3)) : ''));
} finally {
  await run(['tab', 'close', '--page', page]).catch(() => {});
}

console.log('\n截图：' + OUT);
if (failures.length) {
  console.error(failures.length + ' 项失败');
  process.exit(1);
}
console.log('全部通过');
