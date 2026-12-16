/*
 * AI Council 0.5.0 · 主进程（trusted-worker）
 *
 * 职责：
 *   - 给面板提供 council:* RPC
 *   - 把讨论进度用事件流推回面板（round-start / member-start / member-done / member-error …）
 *   - 会话历史存本地 JSON，Markdown 导出到 ~/Downloads
 *   - 网页模式通过 Orca 自带浏览器工作：调用 ORCA CLI 在标签页里填字、回车、读回复
 *
 * 安全边界：
 *   - 不读取、不打印、不落盘任何 Cookie / token；登录态留在 Orca 浏览器自己的分区里。
 *   - API Key 只存 Orca secrets（api-<memberId>），日志里不出现。
 *   - 讨论内容只发给三家站点或用户自己填的 API。
 */
import { mkdir, readFile, writeFile, readdir, unlink, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import C from './council.js';
import { apiAdapter } from './adapters/api.mjs';
import { OrcaBrowser, SITES, PROBE_QUESTION, createCliRunner } from './adapters/browser.mjs';

const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url));
const PANEL_EVENT = 'council:event';
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TEXT = 8000;
// 面板 ↔ 主进程的 plugin.request / 事件单条上限约 1MiB；图片/视频/HTML 都分片传，单块远低于上限
const IMAGE_CHUNK = 320000;
// HTML 源码可能含中文（UTF-8 一字符最多 3 字节），分片再小一点给 JSON 转义留余量
const ASSET_CHUNK = 200000;

export function defaultDirs() {
  const home = homedir();
  const support =
    process.platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'AI-Council')
      : join(home, '.ai-council');
  return {
    support,
    sessions: join(support, 'sessions'),
    config: join(support, 'config.json'),
    downloads: join(home, 'Downloads'),
    shots: join(PLUGIN_ROOT, 'spike', 'out')
  };
}

function defaultConfig() {
  const members = {};
  for (const member of C.MEMBERS) {
    members[member.id] = { mode: 'web', model: member.api.model || '' };
  }
  return { members, probe: {}, updated: new Date().toISOString() };
}

function cleanText(value, max = MAX_TEXT) {
  return String(value == null ? '' : value).slice(0, max);
}

export default async function activate(orca, deps = {}) {
  const dirs = Object.assign(defaultDirs(), deps.dirs || {});
  const log = deps.log || (message => orca.log(String(message)));
  const pluginRoot = deps.pluginRoot || PLUGIN_ROOT;

  await mkdir(dirs.sessions, { recursive: true }).catch(() => {});

  const state = {
    session: null,
    config: defaultConfig(),
    run: null,
    summaryRun: null,
    current: null,
    probing: false,
    probeResults: {},
    stateTimer: null,
    browser: null
  };

  /* ---------------- 文件 ---------------- */

  async function readJson(file, fallback) {
    try {
      return JSON.parse(await readFile(file, 'utf8'));
    } catch {
      return fallback;
    }
  }

  async function writeJsonAtomic(file, value) {
    if (typeof value !== 'string') value = JSON.stringify(value, null, 2);
    const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
    await writeFile(tmp, value, 'utf8');
    await rename(tmp, file);
  }

  // 所有写盘排队执行：讨论过程中 member-done 会频繁触发保存，
  // 并发 rename 可能让旧快照落在新快照之后。
  let saveChain = Promise.resolve();

  async function saveSession(session) {
    if (!session || !SESSION_ID.test(String(session.id))) return;
    const snapshot = JSON.stringify(session, null, 2);
    saveChain = saveChain.then(async () => {
      try {
        await writeJsonAtomic(join(dirs.sessions, session.id + '.json'), snapshot);
      } catch (err) {
        log('保存会话失败：' + C.errorText(err));
      }
    });
    return saveChain;
  }

  async function loadSession(id) {
    if (!SESSION_ID.test(String(id || ''))) return null;
    const session = await readJson(join(dirs.sessions, id + '.json'), null);
    // 早期写入的图片/媒体可能没有 id，补一个稳定的 id，面板才取得到
    if (session && Array.isArray(session.messages)) {
      for (const msg of session.messages) {
        if (!msg) continue;
        const fix = (key, tag) => {
          if (!Array.isArray(msg[key])) return;
          msg[key] = msg[key].map((item, idx) => {
            if (!item || item.id) return item;
            return Object.assign({}, item, { id: (msg.id || 'asset') + '-' + tag + idx });
          });
        };
        fix('images', 'i');
        fix('videos', 'v');
        fix('htmls', 'h');
      }
    }
    return session;
  }

  async function listSessions() {
    let files = [];
    try {
      files = await readdir(dirs.sessions);
    } catch {
      return [];
    }
    const items = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const session = await readJson(join(dirs.sessions, file), null);
      if (!session || !session.id || !Array.isArray(session.messages)) continue;
      items.push(C.sessionSummary(session));
    }
    items.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
    return items.slice(0, 100);
  }

  async function saveConfig() {
    state.config.updated = new Date().toISOString();
    try {
      await writeJsonAtomic(dirs.config, state.config);
    } catch (err) {
      log('保存设置失败：' + C.errorText(err));
    }
  }

  /* ---------------- 事件 ---------------- */

  /*
   * 发给面板前把图片正文（base64）剥掉，只留 { id, mime, alt }：
   * 面板需要看图时再用 council:image 分片取，避免整个会话超过桥的 1MiB 上限。
   * 磁盘上的会话文件仍保留完整 data，导出 Markdown 也不受影响。
   */
  function panelImage(image) {
    if (!image) return null;
    return { id: String(image.id || ''), mime: String(image.mime || 'image/png'), alt: String(image.alt || '') };
  }

  function panelVideo(video) {
    if (!video) return null;
    return { id: String(video.id || ''), mime: String(video.mime || 'video/mp4'), alt: String(video.alt || '') };
  }

  function panelHtml(html) {
    if (!html) return null;
    return {
      id: String(html.id || ''),
      kind: 'html',
      title: String(html.title || '交互式 HTML'),
      size: String(html.source || '').length
    };
  }

  function stripSessionAssets(session) {
    if (!session || !Array.isArray(session.messages)) return session;
    return Object.assign({}, session, {
      messages: session.messages.map(msg => {
        if (!msg) return msg;
        const out = Object.assign({}, msg);
        const hasImages = Array.isArray(msg.images);
        const hasVideos = Array.isArray(msg.videos);
        const hasHtmls = Array.isArray(msg.htmls);
        // 保持空数组形态，避免调用方另外判断字段是否存在
        if (hasImages) out.images = msg.images.map(panelImage).filter(Boolean);
        if (hasVideos) out.videos = msg.videos.map(panelVideo).filter(Boolean);
        if (hasHtmls) out.htmls = msg.htmls.map(panelHtml).filter(Boolean);
        return out;
      })
    });
  }

  function panelSession(session) {
    return stripSessionAssets(session);
  }

  function panelPayload(payload) {
    if (!payload || typeof payload !== 'object') return payload || {};
    const out = Object.assign({}, payload);
    if (out.session) out.session = panelSession(out.session);
    if (Array.isArray(out.images)) out.images = out.images.map(panelImage).filter(Boolean);
    if (Array.isArray(out.videos)) out.videos = out.videos.map(panelVideo).filter(Boolean);
    if (Array.isArray(out.htmls)) out.htmls = out.htmls.map(panelHtml).filter(Boolean);
    return out;
  }

  function post(type, payload) {
    try {
      orca.panels.post(PANEL_EVENT, Object.assign({ type }, panelPayload(payload)));
    } catch (err) {
      log('面板事件发送失败：' + C.errorText(err));
    }
  }

  function emitState() {
    if (state.stateTimer) return;
    state.stateTimer = setTimeout(() => {
      state.stateTimer = null;
      post('state', { session: state.session, status: statusOf() });
    }, 120);
    if (state.stateTimer.unref) state.stateTimer.unref();
  }

  function onEvent(event) {
    if (!event || !event.type) return;
    if (event.type === 'member-start') {
      state.current = {
        member: event.member,
        name: event.name,
        round: event.round,
        retry: event.retry === true
      };
    }
    if (event.type === 'summary-start') {
      state.current = { member: event.member, name: event.name, summary: true };
    }
    if (event.type === 'member-done' || event.type === 'member-error' || event.type === 'summary') {
      state.current = null;
    }
    post(event.type, event);
    if (event.type === 'member-done' || event.type === 'summary') markWebOk(event.member);
    if (event.type === 'member-done' || event.type === 'member-error' || event.type === 'summary') {
      saveSession(state.session);
    }
    emitState();
  }

  /* 网页模式真的拿到回复，就说明这家的登录态是好的；顺手把状态条从「未确认」纠正过来 */
  function markWebOk(id) {
    if (!id || memberConfig(id).mode !== 'web') return;
    const prev = state.probeResults[id];
    if (prev && prev.status === 'logged-in') return;
    state.probeResults[id] = {
      site: id,
      status: 'logged-in',
      reply: '',
      shot: '',
      note: '实际跑通一轮（自动标记）',
      at: new Date().toISOString()
    };
    state.config.probe = Object.assign({}, state.config.probe, { [id]: state.probeResults[id] });
    saveConfig().catch(() => {});
  }

  /* ---------------- 配置 / 密钥 ---------------- */

  function memberConfig(id) {
    const stored = (state.config.members && state.config.members[id]) || {};
    const member = C.MEMBER_BY_ID[id];
    return {
      mode: stored.mode === 'api' ? 'api' : 'web',
      model: stored.model || (member && member.api.model) || ''
    };
  }

  async function hasKey(id) {
    try {
      const secret = await orca.secrets.get('api-' + id);
      return !!(secret && String(secret).trim());
    } catch {
      return false;
    }
  }

  async function getKey(id) {
    try {
      const secret = await orca.secrets.get('api-' + id);
      return secret && String(secret).trim() ? String(secret).trim() : '';
    } catch {
      return '';
    }
  }

  async function connectionOf(id) {
    const cfg = memberConfig(id);
    if (cfg.mode === 'api') return (await hasKey(id)) ? 'api' : 'api-no-key';
    const probe = state.probeResults[id];
    if (!probe) return 'web-unknown';
    if (probe.status === 'logged-in') return 'web-logged-in';
    if (probe.status === 'not-logged-in') return 'web-not-logged-in';
    if (probe.status === 'blocked') return 'web-blocked';
    return 'web-unknown';
  }

  async function memberStatus() {
    const out = [];
    const stats = state.session ? C.askStats(state.session) : null;
    for (const member of C.MEMBERS) {
      const cfg = memberConfig(member.id);
      const s = stats && stats[member.id] ? stats[member.id] : { asked: 0, lastAskedAt: 0 };
      out.push({
        id: member.id,
        name: member.name,
        color: member.color,
        initial: member.initial,
        site: member.site,
        mode: cfg.mode,
        model: cfg.model,
        muted: !!(state.session && (state.session.muted || []).includes(member.id)),
        asked: s.asked,
        lastAskedAt: s.lastAskedAt ? new Date(s.lastAskedAt).toISOString() : '',
        connection: await connectionOf(member.id)
      });
    }
    return out;
  }

  function statusOf() {
    const session = state.session;
    return {
      running: !!state.run || !!state.summaryRun,
      asking: !!state.run,
      summarizing: !!state.summaryRun,
      round: session ? C.currentRound(session) : 0,
      current: state.current,
      preselect: session ? C.preselect(session) : null,
      recommend: session ? C.recommendTarget(session) : C.recommendTarget({ memberIds: C.MEMBER_IDS, messages: [] }),
      browser: { ready: true, kind: 'orca' },
      probing: state.probing,
      probe: state.probeResults
    };
  }

  /* ---------------- 适配器 ---------------- */

  function failingAdapter(id, reason) {
    return {
      id,
      name: (C.MEMBER_BY_ID[id] || { name: id }).name,
      mode: 'unavailable',
      async reply() {
        throw Object.assign(new Error(reason), { code: 'UNAVAILABLE' });
      }
    };
  }

  function browserBridge() {
    if (!state.browser) {
      state.browser = new OrcaBrowser(Object.assign({
        root: pluginRoot,
        log,
        run: deps.cliRun || createCliRunner({ cli: deps.cli })
      }, deps.browserOptions || {}));
    }
    return state.browser;
  }

  async function buildAdapters(session) {
    if (deps.buildAdapters) {
      return deps.buildAdapters(session, { config: state.config, dirs, browser: browserBridge, apiAdapter });
    }
    const out = {};
    for (const id of C.activeMembers(session)) {
      const cfg = memberConfig(id);
      if (cfg.mode === 'api') {
        const key = await getKey(id);
        if (!key) out[id] = failingAdapter(id, 'API 模式未配置密钥：在设置里填 ' + C.MEMBER_BY_ID[id].name + ' 的 Key');
        else if (!cfg.model) out[id] = failingAdapter(id, 'API 模式未填模型 ID');
        else out[id] = apiAdapter(id, { model: cfg.model, apiKey: key });
        continue;
      }
      out[id] = browserBridge().adapter(id);
    }
    return out;
  }

  /* ---------------- 运行管理 ---------------- */

  /*
   * 一次只跑一件：问一家 / 重试 / 总结。
   * handler 立刻返回，进度通过事件流推给面板；同一时间绝不并发驱动两个标签页。
   */
  function startJob(session, task, options = {}) {
    if (state.run || state.summaryRun) return { error: 'BUSY' };
    const controller = new AbortController();
    const kind = options.kind || 'ask';
    const slot = kind === 'summary' ? 'summaryRun' : 'run';
    const promise = (async () => {
      try {
        const adapters = await buildAdapters(session);
        await task({ session, adapters, signal: controller.signal, emit: onEvent });
      } catch (err) {
        if (!(err && (err.code === 'ABORTED' || err.emitted))) {
          post('error', { code: err && err.code, error: C.errorText(err) });
        }
      } finally {
        state.current = null;
        state[slot] = null;
        await saveSession(session);
        post('state', { session, status: statusOf() });
        emitState();
      }
    })();
    state[slot] = { controller, promise, sessionId: session.id, kind };
    post('state', { session, status: statusOf() });
    return { started: true };
  }

  /* ---------------- 导出 ---------------- */

  async function exportMarkdown(session) {
    const name = C.exportName(session);
    await mkdir(dirs.downloads, { recursive: true }).catch(() => {});
    let path = join(dirs.downloads, name);
    let n = 2;
    while (existsSync(path)) {
      path = join(dirs.downloads, name.replace(/\.md$/, '-' + n + '.md'));
      n += 1;
    }
    await writeFile(path, C.toMarkdown(session), 'utf8');
    log('已导出 Markdown：' + path);
    return path;
  }

  /* ---------------- 登录 / 探测 ---------------- */

  /*
   * 打开三家标签页，让用户直接在 Orca 的浏览器里登录。
   * 登录态存在 Orca 浏览器自己的持久分区（persist:orca-browser），登一次一直有效。
   */
  async function runProbe(sites) {
    const targets = (sites && sites.length ? sites : SITES).filter(id => SITES.includes(id));
    const browser = browserBridge();
    const results = {};
    for (const site of targets) {
      post('probe-start', { site });
      try {
        // 检查连接只使用已经打开的标签页：不新建、不切换，避免把用户从面板拽到对话框
        const status = await browser.status(site, { create: false });
        let shot = '';
        let reply = '';
        let note = status.hint || '';
        if (status.status !== 'not-open') {
          await mkdir(dirs.shots, { recursive: true }).catch(() => {});
          shot = await browser.screenshot(site, join(dirs.shots, site + '.png'), { create: false }).catch(() => '');
        }
        if (status.status === 'logged-in') {
          const sent = await browser.send(site, PROBE_QUESTION, { timeoutMs: 180000, create: false }).catch(err => ({
            status: 'error',
            text: '',
            hint: C.errorText(err)
          }));
          if (sent.status === 'ok') reply = sent.text;
          else {
            note = sent.hint || '发送测试问题失败：' + sent.status;
            if (['blocked', 'not-logged-in'].includes(sent.status)) status.status = sent.status;
          }
        }
        results[site] = {
          site,
          status: status.status,
          reply: reply.slice(0, 600),
          shot,
          note,
          at: new Date().toISOString()
        };
      } catch (err) {
        results[site] = {
          site,
          status: 'error',
          reply: '',
          shot: '',
          note: C.errorText(err),
          at: new Date().toISOString()
        };
      }
      state.probeResults[site] = results[site];
      post('probe', { result: results[site] });
    }
    state.config.probe = Object.assign({}, state.config.probe, results);
    await saveConfig();
    post('probe-done', { results });
    return results;
  }

  /* ---------------- 启动 ---------------- */

  state.config = Object.assign(defaultConfig(), await readJson(dirs.config, {}));
  state.config.members = Object.assign(defaultConfig().members, state.config.members || {});
  state.probeResults = state.config.probe || {};

  const history = await listSessions();
  if (history.length) {
    state.session = await loadSession(history[0].id);
    if (state.session && !Array.isArray(state.session.messages)) state.session = null;
  }

  /* ---------------- RPC ---------------- */

  orca.panels.handle('council:status', async () => ({
    session: panelSession(state.session),
    status: statusOf(),
    members: await memberStatus(),
    probe: state.probeResults,
    history: await listSessions(),
    config: {
      members: Object.fromEntries(C.MEMBERS.map(m => [m.id, memberConfig(m.id)])),
      browser: 'orca',
      downloads: dirs.downloads
    }
  }));

  /* 新建一个空讨论：不提问、不驱动任何站点；正在跑的先停掉再换 */
  orca.panels.handle('council:session:new', async input => {
    const raw = input || {};
    const job = state.run || state.summaryRun;
    if (job) {
      job.controller.abort();
      try {
        await job.promise;
      } catch {
        /* 已中止 */
      }
    }
    const session = C.createSession({
      title: cleanText(raw.title, 200),
      memberIds: Array.isArray(raw.memberIds) ? raw.memberIds.filter(id => C.MEMBER_BY_ID[id]) : undefined
    });
    state.session = session;
    await saveSession(session);
    post('session', { session });
    post('state', { session, status: statusOf() });
    return { session: panelSession(session), sessionId: session.id };
  });

  /*
   * 问一家：一次点击只驱动一个站点，不排队、不连发。
   * 没有会话就先建一个（标题取这一问），所以第一次点谁都能直接用。
   */
  orca.panels.handle('council:ask', async input => {
    const raw = input || {};
    const memberId = String(raw.memberId || '');
    if (!C.MEMBER_BY_ID[memberId]) return { error: '未知的 AI 成员：' + (memberId || '（空）'), code: 'BAD_MEMBER' };
    if (state.run || state.summaryRun) return { error: '上一件还没跑完，先等它结束或点停止', code: 'BUSY' };

    let session = state.session;
    if (raw.sessionId) {
      session = session && session.id === raw.sessionId ? session : await loadSession(raw.sessionId);
      if (!session) return { error: '找不到这个会话', code: 'NOT_FOUND' };
    } else if (!session) {
      session = C.createSession({ title: cleanText(raw.title || raw.text, 200) });
      state.session = session;
    }

    const question = cleanText(raw.text, MAX_TEXT).trim();
    if (raw.title !== undefined) session.title = cleanText(raw.title, 200) || session.title;
    else if (!session.messages.length && question && (!session.title || session.title === '新讨论')) {
      // 新建的空讨论：第一句话就是标题（太长截到 90 字加省略号）
      session.title = cleanText(question.length > 90 ? question.slice(0, 90) + '…' : question, 200);
    }
    const round = C.nextRound(session);
    const job = startJob(
      session,
      ({ adapters, signal, emit }) =>
        C.runTurn({ session, adapters, emit, signal, member: memberId, text: question, round }),
      { kind: 'ask' }
    );
    if (job.error) return { error: '上一件还没跑完，先等它结束或点停止', code: 'BUSY' };
    return { started: true, sessionId: session.id, session: panelSession(session), member: memberId, round };
  });

  /* 只记录用户说的话：不发给任何 AI */
  orca.panels.handle('council:note', async input => {
    const text = cleanText((input && input.text) || '', MAX_TEXT).trim();
    if (!text) return { error: '内容为空', code: 'EMPTY' };
    if (state.run || state.summaryRun) return { error: '有一家还在回答，等它说完再插话', code: 'BUSY' };
    let session = state.session;
    if (!session) {
      session = C.createSession({ title: cleanText(text, 80) });
      state.session = session;
    }
    if (!session.messages.length && (!session.title || session.title === '新讨论')) {
      session.title = cleanText(text.length > 80 ? text.slice(0, 80) + '…' : text, 200);
    }
    const message = C.runNote(session, text);
    await saveSession(session);
    post('message', { message });
    emitState();
    return { message, session: panelSession(session), sessionId: session.id };
  });

  /* 重试：只补那一条失败的回答，不新增提问 */
  orca.panels.handle('council:retry', async input => {
    const raw = input || {};
    const session = state.session;
    if (!session) return { error: '还没有讨论', code: 'NO_SESSION' };
    if (state.run || state.summaryRun) return { error: '上一件还没跑完', code: 'BUSY' };
    const failure = C.lastFailure(session);
    const memberId = String(raw.memberId || (failure && failure.member) || '');
    if (!C.MEMBER_BY_ID[memberId]) return { error: '未知的 AI 成员', code: 'BAD_MEMBER' };
    const job = startJob(
      session,
      ({ adapters, signal, emit }) =>
        C.retryMember({ session, adapters, emit, signal, member: memberId }),
      { kind: 'retry' }
    );
    if (job.error) return { error: '上一件还没跑完', code: 'BUSY' };
    return { started: true, member: memberId };
  });

  orca.panels.handle('council:summarize', async input => {
    const raw = input || {};
    const session = state.session;
    if (!session) return { error: '还没有讨论，先问一家', code: 'NO_SESSION' };
    if (state.run || state.summaryRun) return { error: '上一件还没跑完，先等它结束或点停止', code: 'BUSY' };
    const exportFile = raw.export !== false;
    const memberId = raw.memberId && C.MEMBER_BY_ID[raw.memberId] ? String(raw.memberId) : '';
    const job = startJob(
      session,
      async ({ adapters, signal, emit }) => {
        await C.runSummary({ session, adapters, emit, signal, member: memberId });
        post('state', { session, status: statusOf() });
        if (exportFile) {
          const path = await exportMarkdown(session);
          post('export', { path });
        }
      },
      { kind: 'summary' }
    );
    if (job.error) return { error: '上一件还没跑完，先等它结束或点停止', code: 'BUSY' };
    return { started: true, member: memberId };
  });

  orca.panels.handle('council:stop', async () => {
    const job = state.run || state.summaryRun;
    if (!job) return { stopped: false };
    job.controller.abort();
    return { stopped: true };
  });

  orca.panels.handle('council:export', async input => {
    const id = input && input.sessionId;
    const session = id ? (state.session && state.session.id === id ? state.session : await loadSession(id)) : state.session;
    if (!session) return { error: '还没有可导出的讨论', code: 'NO_SESSION' };
    try {
      const path = await exportMarkdown(session);
      return { path, name: C.exportName(session) };
    } catch (err) {
      return { error: C.errorText(err), code: 'EXPORT_FAILED' };
    }
  });

  orca.panels.handle('council:config', async input => {
    const raw = input || {};
    if (raw.memberId && C.MEMBER_BY_ID[raw.memberId]) {
      const id = raw.memberId;
      const cfg = state.config.members[id] || {};
      if (raw.mode === 'api' || raw.mode === 'web') cfg.mode = raw.mode;
      if (raw.model !== undefined) cfg.model = cleanText(raw.model, 120);
      state.config.members[id] = cfg;
      if (raw.apiKey !== undefined) {
        const key = String(raw.apiKey || '').trim();
        try {
          if (key) await orca.secrets.set('api-' + id, key);
          else await orca.secrets.delete('api-' + id);
        } catch (err) {
          return { error: '密钥保存失败：' + C.errorText(err), code: 'SECRET_FAILED' };
        }
      }
      await saveConfig();
    }
    if (raw.muted !== undefined && raw.memberId && state.session) {
      C.toggleMute(state.session, raw.memberId, raw.muted === true);
      await saveSession(state.session);
    }
    if (raw.title !== undefined && state.session) {
      state.session.title = cleanText(raw.title, 200) || state.session.title;
      await saveSession(state.session);
    }
    post('state', { session: state.session, status: statusOf() });
    return { members: await memberStatus(), session: panelSession(state.session), config: { members: state.config.members } };
  });

  orca.panels.handle('council:history:list', async () => ({ items: await listSessions() }));

  orca.panels.handle('council:history:get', async input => {
    const id = input && input.id;
    if (!SESSION_ID.test(String(id || ''))) return { error: '无效的会话 ID', code: 'BAD_ID' };
    const session = state.session && state.session.id === id ? state.session : await loadSession(id);
    if (!session) return { error: '找不到这个会话', code: 'NOT_FOUND' };
    return { session: panelSession(session) };
  });

  /*
   * 分片读取回复里的图片（base64），避开桥的 1MiB 上限。
   * 面板按 offset 连续取，直到 next < 0。
   */
  orca.panels.handle('council:image', async input => {
    const raw = input || {};
    const id = String(raw.id || '');
    const offset = Math.max(0, Number(raw.offset) || 0);
    if (!id) return { error: '缺少图片 ID', code: 'BAD_IMAGE' };
    let session = state.session;
    if (raw.sessionId && (!session || session.id !== raw.sessionId)) session = await loadSession(raw.sessionId);
    let found = null;
    if (session) {
      for (const msg of session.messages || []) {
        for (const img of (msg && msg.images) || []) {
          if (img && img.id === id) {
            found = img;
            break;
          }
        }
        if (found) break;
      }
    }
    if (!found) return { error: '找不到这张图片', code: 'NOT_FOUND' };
    const data = String(found.data || '');
    const chunk = data.slice(offset, offset + IMAGE_CHUNK);
    const next = offset + chunk.length < data.length ? offset + chunk.length : -1;
    return { id, mime: found.mime || 'image/png', alt: found.alt || '', offset, data: chunk, next };
  });

  /*
   * 通用素材分片：面板用同一个入口取回图片、视频、HTML 源码，按 offset 连续取到 next < 0。
   */
  orca.panels.handle('council:asset', async input => {
    const raw = input || {};
    const id = String(raw.id || '');
    const offset = Math.max(0, Number(raw.offset) || 0);
    if (!id) return { error: '缺少素材 ID', code: 'BAD_ASSET' };
    let session = state.session;
    if (raw.sessionId && (!session || session.id !== raw.sessionId)) session = await loadSession(raw.sessionId);
    let found = null;
    let kind = '';
    if (session) {
      outer: for (const msg of session.messages || []) {
        for (const [key, k] of [['images', 'image'], ['videos', 'video'], ['htmls', 'html']]) {
          for (const item of (msg && msg[key]) || []) {
            if (item && item.id === id) {
              found = item;
              kind = k;
              break outer;
            }
          }
        }
      }
    }
    if (!found) return { error: '找不到这个素材', code: 'NOT_FOUND' };
    const data = kind === 'html' ? String(found.source || '') : String(found.data || '');
    const chunk = data.slice(offset, offset + ASSET_CHUNK);
    const next = offset + chunk.length < data.length ? offset + chunk.length : -1;
    if (kind === 'html') {
      return {
        id,
        kind,
        title: String(found.title || '交互式 HTML'),
        offset,
        data: chunk,
        next
      };
    }
    const fallbackMime = kind === 'video' ? 'video/mp4' : 'image/png';
    return {
      id,
      kind,
      mime: found.mime || fallbackMime,
      alt: found.alt || '',
      offset,
      data: chunk,
      next
    };
  });

  orca.panels.handle('council:history:delete', async input => {
    const id = input && input.id;
    if (!SESSION_ID.test(String(id || ''))) return { error: '无效的会话 ID', code: 'BAD_ID' };
    try {
      await unlink(join(dirs.sessions, id + '.json'));
    } catch {
      /* 已经不存在也算删除成功 */
    }
    if (state.session && state.session.id === id) {
      state.session = null;
      post('session', { session: null });
    }
    return { deleted: true, items: await listSessions() };
  });

  /*
   * 打开三家标签页让用户登录。
   * 只开标签页，不读 Cookie、不碰登录数据；登录完全由用户在页面里完成。
   */
  orca.panels.handle('council:login', async input => {
    const raw = input || {};
    const ids = Array.isArray(raw.sites) && raw.sites.length
      ? raw.sites.filter(id => C.MEMBER_BY_ID[id] && C.MEMBER_BY_ID[id].site)
      : C.MEMBER_IDS.slice();
    const browser = browserBridge();
    const opened = [];
    const failed = [];
    log('council:login 打开登录标签页：' + ids.join('、'));
    for (const id of ids) {
      try {
        // 先确保标签页存在，再切到前台：已有标签页也要让用户看见
        const page = await browser.reveal(id);
        const cfg = await browser.configsFor(id);
        opened.push({ site: id, page, url: cfg.url });
      } catch (err) {
        failed.push({ site: id, error: C.errorText(err) });
      }
    }
    if (!opened.length) {
      log('council:login 失败：' + (failed[0] ? failed[0].error : '没有可用标签页'));
      return {
        opened: false,
        error: failed.length ? failed[0].error : '没能打开标签页',
        code: 'LOGIN_FAILED',
        failed
      };
    }
    log('council:login 完成：' + opened.length + ' 个标签页');
    return {
      opened: true,
      tabs: opened,
      failed,
      hint: '已打开三家标签页，在那里登录好即可；登录态会留在 Orca 浏览器里，之后点「检查连接」确认。'
    };
  });

  orca.panels.handle('council:probe', async input => {
    if (state.probing) return { busy: true };
    state.probing = true;
    const sites = input && Array.isArray(input.sites) ? input.sites : SITES;
    log('council:probe 开始检查：' + sites.join('、'));
    runProbe(sites)
      .catch(err => post('error', { code: err && err.code, error: C.errorText(err) }))
      .finally(() => {
        state.probing = false;
        emitState();
      });
    return { started: true, sites };
  });

  log('AI Council 0.5.0 已启动；会话目录 ' + dirs.sessions + '；网页模式走 Orca 内置浏览器');

  return {
    dispose() {
      if (state.stateTimer) clearTimeout(state.stateTimer);
      if (state.run) state.run.controller.abort();
    }
  };
}

export function deactivate() {
  // 单例状态随 worker 进程结束清理；activate 返回的 dispose 由 Orca 调用
}
