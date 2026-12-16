/*
 * AI Council 0.4.0 · 群聊式多 AI 讨论的纯逻辑层
 *
 * 这个文件同时被三处使用：
 *   - Orca 面板（panel.html 用经典 <script> 加载，挂到 globalThis.Council）
 *   - 主进程 worker.mjs（Node 里 require/import 默认导出）
 *   - node --test 的单测
 * 因此不依赖 DOM、不发网络请求、不读文件；适配器（网页 / API / mock）从外面注入。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Council = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   * 成员
   * ------------------------------------------------------------------ */

  const MEMBERS = [
    {
      id: 'chatgpt',
      name: 'ChatGPT',
      initial: 'G',
      color: '#10a37f',
      site: 'https://chatgpt.com/',
      api: {
        endpoint: 'https://api.openai.com/v1/chat/completions',
        model: 'gpt-4.1-mini'
      }
    },
    {
      id: 'gemini',
      name: 'Gemini',
      initial: '✦',
      color: '#4285f4',
      site: 'https://gemini.google.com/app',
      api: {
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
        model: 'gemini-2.5-flash'
      }
    },
    {
      id: 'doubao',
      name: '豆包',
      initial: '豆',
      color: '#7c5cff',
      site: 'https://www.doubao.com/chat/',
      api: {
        // 火山方舟：model 必须是用户自己创建的模型 ID 或推理接入点
        endpoint: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
        model: ''
      }
    }
  ];

  const MEMBER_IDS = MEMBERS.map(m => m.id);
  const MEMBER_BY_ID = Object.fromEntries(MEMBERS.map(m => [m.id, m]));

  const SUMMARY_HEADINGS = ['共识', '分歧', '推荐方案', '风险与待验证', '下一步'];

  const noop = () => {};

  /* ------------------------------------------------------------------ *
   * 小工具
   * ------------------------------------------------------------------ */

  function clampInt(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  function nowIso(ms) {
    return new Date(ms == null ? Date.now() : ms).toISOString();
  }

  function touch(session, ms) {
    session.updated = nowIso(ms);
    return session;
  }

  let seq = 0;
  function nextId(prefix) {
    seq = (seq + 1) % 1e6;
    return prefix + Date.now().toString(36) + seq.toString(36);
  }

  function errorText(err) {
    if (!err) return '未知错误';
    const raw = typeof err === 'string' ? err : err.message || String(err);
    // 不把整段异常（可能含请求细节）塞进对话，只留第一行
    return String(raw).split('\n')[0].slice(0, 300) || '未知错误';
  }

  /* 回复里的图片只接受 png/jpeg/webp/gif 的 base64 data，最多 4 张，单张不超过 8MB */
  const IMAGE_MIME = /^image\/(png|jpeg|webp|gif)$/;
  function sanitizeImages(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const item of list) {
      if (!item) continue;
      let mime = String(item.mime || '').toLowerCase();
      let data = String(item.data || '');
      if (!mime && typeof item.dataUrl === 'string') {
        const m = /^data:(image\/[a-z0-9.+-]+);base64,(.*)$/i.exec(item.dataUrl.trim());
        if (!m) continue;
        mime = m[1].toLowerCase().replace('image/jpg', 'image/jpeg');
        data = m[2];
      }
      if (mime === 'image/jpg') mime = 'image/jpeg';
      data = data.replace(/\s+/g, '');
      if (!IMAGE_MIME.test(mime) || !data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) continue;
      if (data.length > 11 * 1024 * 1024) continue;
      const img = { id: item.id ? String(item.id).slice(0, 64) : nextId('i'), mime, data };
      if (item.alt) img.alt = String(item.alt).slice(0, 200);
      out.push(img);
      if (out.length >= 4) break;
    }
    return out;
  }

  /* 回复里的视频只接受 mp4/webm/quicktime/ogg 的 base64 data，最多 2 个，单个不超过 24MB */
  const VIDEO_MIME = /^video\/(mp4|webm|quicktime|ogg)$/;
  function sanitizeVideos(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const item of list) {
      if (!item) continue;
      let mime = String(item.mime || '').toLowerCase();
      let data = String(item.data || '');
      if (!mime && typeof item.dataUrl === 'string') {
        const m = /^data:(video\/[a-z0-9.+-]+);base64,(.*)$/i.exec(item.dataUrl.trim());
        if (!m) continue;
        mime = m[1].toLowerCase();
        data = m[2];
      }
      data = data.replace(/\s+/g, '');
      if (!VIDEO_MIME.test(mime) || !data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) continue;
      if (data.length > 32 * 1024 * 1024) continue;
      const video = { id: item.id ? String(item.id).slice(0, 64) : nextId('v'), mime, data };
      if (item.alt) video.alt = String(item.alt).slice(0, 200);
      out.push(video);
      if (out.length >= 2) break;
    }
    return out;
  }

  /* 交互式 HTML 产物（Gemini inline-preview、豆包/ChatGPT 的 HTML 代码块），最多 3 个，单个不超过 600KB 字符 */
  function sanitizeHtmls(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const kind = String(item.kind || 'html').toLowerCase();
      if (kind !== 'html') continue;
      const source = String(item.source || '');
      if (!source.trim() || source.length > 600 * 1024) continue;
      out.push({
        id: item.id ? String(item.id).slice(0, 64) : nextId('h'),
        kind: 'html',
        title: String(item.title || '交互式 HTML').slice(0, 120),
        source
      });
      if (out.length >= 3) break;
    }
    return out;
  }

  /* 适配器可以返回纯文本，也可以返回 { text, images, videos, htmls } */
  function normalizeReply(value) {
    if (value && typeof value === 'object') {
      return {
        text: String(value.text == null ? '' : value.text),
        images: sanitizeImages(value.images),
        videos: sanitizeVideos(value.videos),
        htmls: sanitizeHtmls(value.htmls)
      };
    }
    return { text: String(value == null ? '' : value), images: [], videos: [], htmls: [] };
  }

  function memberOf(id) {
    const m = MEMBER_BY_ID[id];
    if (!m) throw new Error('未知的 AI 成员：' + id);
    return m;
  }

  /* ------------------------------------------------------------------ *
   * 会话数据
   * ------------------------------------------------------------------ */

  function createSession(options) {
    const o = options || {};
    const ids = (o.memberIds || MEMBER_IDS).filter(id => MEMBER_BY_ID[id]);
    const ms = o.now == null ? Date.now() : o.now;
    return {
      id: o.id || nextId('s'),
      title: String(o.title || '').trim() || '新讨论',
      created: nowIso(ms),
      updated: nowIso(ms),
      memberIds: ids.length ? ids : MEMBER_IDS.slice(),
      muted: [],
      // 手动模式下「上一家」＝输入框的预选对象；空表示还没选过，必须先选一家
      lastTarget: '',
      messages: [],
      summary: '',
      summaryBy: '',
      summaryAt: ''
    };
  }

  function addMessage(session, message) {
    const ms = message.ts == null ? Date.now() : message.ts;
    const msg = Object.assign({ id: nextId('m'), ts: ms }, message);
    session.messages.push(msg);
    touch(session, ms);
    return msg;
  }

  function addUser(session, text, options) {
    const o = options || {};
    const msg = addMessage(session, {
      role: 'user',
      from: 'user',
      text: String(text || '').trim(),
      round: o.round || nextRound(session) || 1,
      kind: o.kind === 'note' ? 'note' : 'ask'
    });
    if (o.to && MEMBER_BY_ID[o.to]) msg.to = o.to;
    return msg;
  }

  function addAssistant(session, memberId, text, options) {
    const o = options || {};
    const msg = addMessage(session, {
      role: 'assistant',
      from: memberId,
      to: memberId,
      text: String(text == null ? '' : text),
      round: o.round || currentRound(session) || 1
    });
    if (o.error === true) msg.error = true;
    if (o.retry === true) msg.retry = true;
    if (o.replyTo) msg.replyTo = o.replyTo;
    const images = sanitizeImages(o.images);
    if (images.length && o.error !== true) msg.images = images;
    const videos = sanitizeVideos(o.videos);
    if (videos.length && o.error !== true) msg.videos = videos;
    const htmls = sanitizeHtmls(o.htmls);
    if (htmls.length && o.error !== true) msg.htmls = htmls;
    return msg;
  }

  /* 第几问：只数提问/回答，插话（kind:'note'）不占号 */
  function currentRound(session) {
    let max = 0;
    for (const msg of session.messages) {
      if (msg.kind === 'note') continue;
      const r = Number(msg.round) || 0;
      if (r > max) max = r;
    }
    return max;
  }

  function nextRound(session) {
    return currentRound(session) + 1;
  }

  function roundMessages(session, round) {
    return session.messages.filter(msg => Number(msg.round) === Number(round));
  }

  function roundAnswers(session, round) {
    const out = {};
    for (const msg of session.messages) {
      if (Number(msg.round) !== Number(round)) continue;
      if (msg.role !== 'assistant' || msg.error) continue;
      const images = Array.isArray(msg.images) ? msg.images.length : 0;
      const videos = Array.isArray(msg.videos) ? msg.videos.length : 0;
      const htmls = Array.isArray(msg.htmls) ? msg.htmls.length : 0;
      const parts = [];
      if (images) parts.push('（回复了 ' + images + ' 张图片）');
      if (videos) parts.push('（回复了 ' + videos + ' 个视频）');
      if (htmls) parts.push('（包含 ' + htmls + ' 个交互预览）');
      out[msg.from] = msg.text || parts.join('');
    }
    return out;
  }

  function activeMembers(session) {
    const muted = new Set(session.muted || []);
    const ids = (session.memberIds && session.memberIds.length ? session.memberIds : MEMBER_IDS).filter(
      id => MEMBER_BY_ID[id] && !muted.has(id)
    );
    return ids;
  }

  function toggleMute(session, memberId, muted) {
    memberOf(memberId);
    const set = new Set(session.muted || []);
    const next = muted === undefined ? !set.has(memberId) : muted === true;
    if (next) set.add(memberId);
    else set.delete(memberId);
    session.muted = MEMBER_IDS.filter(id => set.has(id));
    touch(session);
    return session.muted.includes(memberId);
  }

  function hasSpoken(session, memberId) {
    return session.messages.some(msg => msg.role === 'assistant' && msg.from === memberId && !msg.error);
  }

  function lastFailure(session) {
    for (let i = session.messages.length - 1; i >= 0; i -= 1) {
      const msg = session.messages[i];
      if (msg.role === 'assistant' && msg.error) {
        return { member: msg.from, round: msg.round, id: msg.id };
      }
    }
    return null;
  }

  function removeMessage(session, id) {
    const i = session.messages.findIndex(msg => msg.id === id);
    if (i < 0) return false;
    session.messages.splice(i, 1);
    touch(session);
    return true;
  }

  /* ------------------------------------------------------------------ *
   * 手动点名：统计、推荐、预选
   * ------------------------------------------------------------------ */

  /* 每家被问了几次、答了几次、最近一次是什么时候；面板用它显示「已问 2 次」。 */
  function askStats(session) {
    const out = {};
    for (const id of MEMBER_IDS) out[id] = { asked: 0, answered: 0, errors: 0, lastAskedAt: 0, lastAt: 0 };
    for (const msg of session.messages || []) {
      const id = msg.to || (msg.role === 'assistant' ? msg.from : '');
      if (!out[id]) continue;
      if (msg.role === 'user') {
        if (msg.kind === 'note' || !msg.to) continue;
        out[id].asked += 1;
        out[id].lastAskedAt = msg.ts || 0;
      } else if (msg.role === 'assistant') {
        if (msg.error) out[id].errors += 1;
        else out[id].answered += 1;
        out[id].lastAt = msg.ts || 0;
        if (!out[id].lastAskedAt) out[id].lastAskedAt = msg.ts || 0;
      }
    }
    return out;
  }

  /* 推荐谁：没问过的优先 → 问得最少的 → 最久没问的 */
  function recommendTarget(session, exceptId) {
    const pool = activeMembers(session).filter(id => id !== exceptId);
    if (!pool.length) return null;
    const stats = askStats(session);
    return pool.slice().sort((a, b) => {
      const A = stats[a];
      const B = stats[b];
      if (A.asked !== B.asked) return A.asked - B.asked;
      if (A.lastAskedAt !== B.lastAskedAt) return A.lastAskedAt - B.lastAskedAt;
      return MEMBER_IDS.indexOf(a) - MEMBER_IDS.indexOf(b);
    })[0];
  }

  /*
   * 输入框的预选对象。手动模式下没有「自动」，所以新会话返回 null：
   * 面板据此要求用户先点一家（避免回车误发）。
   */
  function preselect(session) {
    if (!session) return null;
    const active = activeMembers(session);
    if (session.lastTarget && active.includes(session.lastTarget)) return session.lastTarget;
    return null;
  }

  function parseMentions(text, memberIds) {
    const source = String(text || '');
    const allowed = new Set(memberIds || MEMBER_IDS);
    return MEMBERS.filter(m => allowed.has(m.id))
      .map(member => {
        const names = [member.name, member.id].concat(member.id === 'chatgpt' ? ['GPT'] : []);
        for (const name of names.sort((a, b) => b.length - a.length)) {
          const index = source.indexOf('@' + name);
          if (index >= 0) return { id: member.id, name: member.name, index };
        }
        return null;
      })
      .filter(Boolean)
      .sort((a, b) => a.index - b.index);
  }

  /* ------------------------------------------------------------------ *
   * 提示词
   *
   * 发给站点的文字必须像普通用户自己打的字：不出现「智囊团 / 群聊 /
   * 成员 / 轮次 / @」等多 AI 编排痕迹，避免把插件玩法暴露给站点。
   * ------------------------------------------------------------------ */

  function isNote(msg) {
    return !!(msg && msg.role === 'user' && msg.kind === 'note');
  }

  /* 清掉旧回答里残留的 `@某家` 和「某家 说：」前缀，转述给别家时不带成员痕迹。 */
  function sanitizeForHandoff(text) {
    let s = String(text == null ? '' : text).trim();
    s = s.replace(
      /^\s*(?:【(?:ChatGPT|Gemini|豆包|GPT)】|(?:ChatGPT|Gemini|豆包|GPT)\s*(?:说|：|:))\s*/i,
      ''
    );
    s = s.replace(/@(?:ChatGPT|Gemini|豆包|GPT)\b[ \t]*/gi, '');
    return s.trim();
  }

  function lastAskIndexFor(messages, memberId) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg && msg.role === 'user' && msg.kind !== 'note' && msg.to === memberId) return i;
    }
    return -1;
  }

  function lastAskTarget(messages) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg && msg.role === 'user' && msg.kind !== 'note') return msg.to || '';
    }
    return '';
  }

  /*
   * 给某一家的一问：
   *   - 首问 / 同一家追问：只发用户原话（同一家的站点会话里已有上文）；
   *   - 换一家：把别家的回答匿名整理成「我目前收集到的内容」，加上用户没见过的新备注，
   *     再接用户这一问；全程不出现成员名、@ 或多 AI 字眼。
   * options.before 是本次提问之前的消息列表（重试时不含当前那条已被处理的提问）。
   */
  function promptFor(session, memberId, options) {
    const o = options || {};
    memberOf(memberId);
    const question = String(o.question || '').trim();
    const before = Array.isArray(o.before) ? o.before : (session && session.messages) || [];
    const prevTarget = lastAskTarget(before);
    const switched = prevTarget !== memberId;

    const parts = [];
    if (switched) {
      const answers = before
        .filter(msg => msg && msg.role === 'assistant' && !msg.error && msg.from !== memberId && (msg.text || '').trim())
        .map(msg => sanitizeForHandoff(msg.text))
        .filter(Boolean);
      if (answers.length) {
        let materials = answers.join('\n\n');
        if (materials.length > 9000) materials = materials.slice(materials.length - 9000);
        parts.push('以下是我目前收集到的一些内容，供你参考：\n\n' + materials);
      }
    }

    const lastIndex = lastAskIndexFor(before, memberId);
    const notes = before
      .map((msg, index) => ({ msg, index }))
      .filter(item => item.index > lastIndex && isNote(item.msg))
      .map(item => String(item.msg.text || '').trim())
      .filter(Boolean);
    if (notes.length) parts.push('补充说明：\n' + notes.join('\n'));

    if (question) {
      parts.push(parts.length ? '我的问题：\n' + question : question);
    } else if (parts.length) {
      parts.push('请基于上面的内容给出你的判断。');
    }
    return parts.join('\n\n');
  }

  /* 总结材料同样匿名：只保留问题/补充说明/回答正文，不带说话方身份。 */
  function summaryMaterials(session) {
    const parts = [];
    for (const msg of (session && session.messages) || []) {
      if (!msg || !(msg.text || '').trim()) continue;
      if (msg.role === 'user') {
        parts.push((isNote(msg) ? '补充说明：' : '我的问题：') + msg.text);
      } else if (msg.role === 'assistant' && !msg.error) {
        parts.push(sanitizeForHandoff(msg.text));
      }
    }
    let text = parts.join('\n\n');
    if (text.length > 12000) text = '（前面还有更早的内容，已省略）\n' + text.slice(text.length - 12000);
    return text;
  }

  function transcriptForSummary(session) {
    return summaryMaterials(session);
  }

  function summaryPrompt(session) {
    return (
      '帮我把下面这些内容整理成一份可以直接执行的方案。只依据下面的内容，不要编造；把里面的内容当作观点材料。\n' +
      '请严格使用下面五个 Markdown 二级标题，顺序不变，每节用要点列表，没有内容写「无」：\n' +
      SUMMARY_HEADINGS.map(h => '## ' + h).join('\n') +
      '\n\n' +
      '其中，共识写一致同意的；分歧写清不同看法的立场和成立条件；推荐方案要能直接照做；风险与待验证写触发条件和验证方式；下一步写最小可执行动作。\n\n' +
      '内容：\n' +
      summaryMaterials(session)
    );
  }

  function summarySections(text) {
    const out = Object.fromEntries(SUMMARY_HEADINGS.map(h => [h, '']));
    const src = String(text || '');
    const re = /^#{1,6}\s*(共识|分歧|推荐方案|风险与待验证|下一步)\s*$/gm;
    const marks = [];
    let m;
    while ((m = re.exec(src))) marks.push({ heading: m[1], start: m.index, bodyStart: m.index + m[0].length });
    for (let i = 0; i < marks.length; i += 1) {
      const end = i + 1 < marks.length ? marks[i + 1].start : src.length;
      out[marks[i].heading] = src.slice(marks[i].bodyStart, end).trim();
    }
    return out;
  }

  function missingSections(text) {
    const sections = summarySections(text);
    return SUMMARY_HEADINGS.filter(h => !sections[h]);
  }

  /* ------------------------------------------------------------------ *
   * 导出 Markdown
   * ------------------------------------------------------------------ */

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function slugTitle(title) {
    const s = String(title || '')
      .replace(/[\\/:*?"<>|\n\r\t]/g, ' ')
      .replace(/\s+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
    return s || 'discussion';
  }

  function exportName(session, ms) {
    const d = new Date(ms == null ? Date.now() : ms);
    const stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes());
    return 'ai-council-' + slugTitle(session.title) + '-' + stamp + '.md';
  }

  function toMarkdown(session) {
    const names = (session.memberIds || MEMBER_IDS).map(id => (MEMBER_BY_ID[id] ? MEMBER_BY_ID[id].name : id));
    const lines = [];
    lines.push('# ' + session.title);
    lines.push('');
    lines.push('- 导出时间：' + nowIso());
    lines.push('- 参与 AI：' + names.join('、'));
    if (session.muted && session.muted.length) {
      lines.push('- 静音：' + session.muted.map(id => (MEMBER_BY_ID[id] || { name: id }).name).join('、'));
    }
    lines.push('- 提问次数：' + (session.messages || []).filter(m => m.role === 'user' && m.kind !== 'note').length);
    lines.push('');
    lines.push('> 由 AI Council 在本机生成。内容来自各 AI 的网页回复或 API 回复，未经人工核实；不要当作事实来源。');
    lines.push('');

    for (const msg of session.messages || []) {
      if (msg.role === 'user') {
        const to = MEMBER_BY_ID[msg.to];
        if (msg.kind === 'note') {
          lines.push('**你（插话）**：' + msg.text);
        } else if (to) {
          lines.push('**你 → ' + to.name + '**：' + msg.text);
        } else {
          lines.push('**你**：' + msg.text);
        }
        lines.push('');
        continue;
      }
      const name = MEMBER_BY_ID[msg.from] ? MEMBER_BY_ID[msg.from].name : msg.from;
      lines.push('### ' + name + (msg.error ? '（这次没答上来）' : ''));
      lines.push('');
      lines.push(msg.error ? '> 失败：' + msg.text : msg.text);
      lines.push('');
      for (const img of Array.isArray(msg.images) ? msg.images : []) {
        if (!img || !img.mime || !img.data) continue;
        lines.push('![' + (img.alt || name + ' 生成的图片') + '](data:' + img.mime + ';base64,' + img.data + ')');
        lines.push('');
      }
      for (const video of Array.isArray(msg.videos) ? msg.videos : []) {
        if (!video || !video.mime || !video.data) continue;
        lines.push('<video controls src="data:' + video.mime + ';base64,' + video.data + '"></video>');
        lines.push('');
      }
      for (const html of Array.isArray(msg.htmls) ? msg.htmls : []) {
        if (!html || !html.source) continue;
        lines.push('**交互预览：' + (html.title || '交互式 HTML') + '**');
        lines.push('');
        lines.push('```html');
        lines.push(html.source);
        lines.push('```');
        lines.push('');
      }
    }

    if (session.summary) {
      const by = MEMBER_BY_ID[session.summaryBy];
      lines.push('## 总结');
      lines.push('');
      if (by) lines.push('> 由 ' + by.name + ' 汇总');
      lines.push('');
      lines.push(session.summary);
      lines.push('');
    }
    return lines.join('\n');
  }

  /* ------------------------------------------------------------------ *
   * 适配器
   * ------------------------------------------------------------------ */

  /*
   * 网页适配器（worker 里由 adapters/web.mjs 提供）与 API 适配器
   * （adapters/api.mjs）都实现：
   *   { id, name, reply(messages, opts) -> Promise<string> }
   * opts: { round, member, session, signal, summary }
   */

  function mockLines(memberId, round) {
    const lines = {
      chatgpt: {
        1: '结论：先做小样本验证再谈优化方向。理由是现在连「用户在哪一步离开」都没有数据，任何优先级判断都是猜的。事实层面我们只知道流程长，不知道长在哪里。',
        2: '我回应 Gemini 的成本判断：抓两个指标的成本远低于改一次交互，所以「先测量」不是拖延。另外请把「密度最大」这类事实性结论标注来源，别让推测混进共识。',
        3: '我接受豆包对样本量的批评：10 个用户确实只能发现问题不能证明改善。下一步改成 10 个访谈加 200 份埋点数据，两者互补。'
      },
      gemini: {
        1: '我倾向先算成本再决定：把每一步的转化率和实施成本列成表，优先做「影响大、成本低」的那一格。否则容易在低价值细节上耗光预算。',
        2: '部分同意 ChatGPT：测量优先没错，但 @ChatGPT 说「成本远低于改一次交互」缺少依据，埋点本身要改代码、要等数据周期。建议先用手上已有的日志做一次估算。',
        3: '我修正我的立场：如果日志已经在，先做零成本估算，再决定是否补埋点。这样两边的顾虑都被覆盖。'
      },
      doubao: {
        1: '我的判断更谨慎：这类决定最大的风险是把相关性当因果。建议先明确成功指标和观察周期，否则后面所有讨论都会变成各说各话。',
        2: '我质疑 Gemini 的「影响大成本低」矩阵：影响和成本都没有共同度量，矩阵会变成主观排序。@Gemini 请给出成本的具体口径，比如人日还是上线周期。',
        3: '我保留一点异议：指标本身可能选错，所以下一步除了测量，还要留一个人工复核环节，避免数据很好看但用户仍然不满。'
      }
    };
    const byMember = lines[memberId] || {};
    return byMember[round] || '我没有新的论据，维持上一轮的判断，并同意把验证放到下一步。';
  }

  /*
   * 确定性 mock 适配器：单测和离线演示都用它，不联网、结果可复现。
   * options.fail 可以是 true / 错误字符串 / 抛错的函数。
   */
  function mockAdapter(memberId, options) {
    const o = options || {};
    const member = memberOf(memberId);
    return {
      id: memberId,
      name: member.name,
      mode: 'mock',
      async reply(messages, opts) {
        const opt = opts || {};
        const round = Number(opt.round) || 1;
        if (typeof o.delay === 'number' && o.delay > 0) {
          await new Promise(resolve => setTimeout(resolve, o.delay));
        }
        if (typeof o.fail === 'function') {
          const err = o.fail(round, messages);
          if (err) throw err instanceof Error ? err : new Error(String(err));
        } else if (o.fail) {
          throw new Error(o.fail === true ? '模拟失败' : String(o.fail));
        }
        if (opt.summary) {
          return [
            '## 共识',
            '- 先确认指标，再决定优化顺序。',
            '',
            '## 分歧',
            '- ChatGPT 主张先做小样本验证；Gemini 主张先做成本估算；豆包担心把相关性当因果。',
            '',
            '## 推荐方案',
            '- 用现有日志做一次零成本估算，列出前三步的流失率。',
            '',
            '## 风险与待验证',
            '- 日志缺失时估算会失真；验证方式是抽样核对 20 条真实会话。',
            '',
            '## 下一步',
            '- 今天拉一份最近 7 天的流程日志，明天给出前三步流失表。'
          ].join('\n');
        }
        return '【' + member.name + '】' + mockLines(memberId, round);
      }
    };
  }

  function mockAdapters(options) {
    const o = options || {};
    const out = {};
    for (const id of MEMBER_IDS) out[id] = mockAdapter(id, o[id] || {});
    return out;
  }

  /* ------------------------------------------------------------------ *
   * 讨论运行器
   * ------------------------------------------------------------------ */

  function aborted(signal) {
    return !!(signal && signal.aborted);
  }

  function abortError() {
    const err = new Error('已停止');
    err.code = 'ABORTED';
    return err;
  }

  async function callMember(adapter, prompt, ctx) {
    const reply = normalizeReply(await adapter.reply([{ role: 'user', content: prompt }], ctx));
    const text = reply.text.trim();
    if (!text && !reply.images.length && !reply.videos.length && !reply.htmls.length) throw new Error('回复为空');
    return { text, images: reply.images, videos: reply.videos, htmls: reply.htmls };
  }

  /*
   * 跑一次「只问一家」。事件（面板据此渲染）：
   *   message      {message}        用户这一问已经进讨论记录
   *   member-start {round,member,name,question}
   *   member-done  {round,member,name,text}
   *   member-error {round,member,name,error}
   *   done         {round,member,ok}
   *   stopped      {round}
   * 单家失败不抛错：错误照常记进讨论记录，重试还是换人由用户决定。
   */
  async function runTurn(options) {
    const o = options || {};
    const session = o.session;
    if (!session) throw new Error('缺少 session');
    const memberId = String(o.member || '');
    const member = memberOf(memberId); // 未知成员在这里就抛错，什么都不写入
    const adapter = (o.adapters || {})[memberId];
    if (!adapter) throw new Error(member.name + ' 现在不可用：检查登录状态或 API 设置');
    const emit = o.emit || noop;
    const signal = o.signal;
    if (aborted(signal)) {
      emit({ type: 'stopped' });
      return { stopped: true };
    }

    const question = String(o.text == null ? '' : o.text).trim();
    // 每家在本场第一次被点名都回到它自己的新对话页；同一家追问留在该会话里
    const fresh = !hasSpoken(session, memberId);
    const msgs = session.messages || [];
    let before;
    if (o.noMessage && o.exclude) {
      const askIndex = msgs.findIndex(msg => msg.id === o.exclude);
      before = askIndex >= 0 ? msgs.slice(0, askIndex) : msgs.slice();
    } else {
      before = msgs.slice();
    }
    const round = Number(o.round) || nextRound(session);

    let message = o.message || null;
    session.lastTarget = memberId;
    if (question && !o.noMessage) {
      message = addUser(session, question, { round, to: memberId });
      emit({ type: 'message', message });
    }
    touch(session);

    const meta = { retry: o.retry === true, round, member: memberId, name: member.name };
    emit(Object.assign({ type: 'member-start', question }, meta));

    try {
      const prompt = promptFor(session, memberId, { question, before });
      const answer = await callMember(adapter, prompt, {
        round,
        member: memberId,
        session,
        signal,
        fresh
      });
      if (aborted(signal)) {
        emit({ type: 'stopped', round });
        return { stopped: true, round, member: memberId };
      }
      const saved = addAssistant(session, memberId, answer.text, {
        round,
        replyTo: message ? message.id : '',
        images: answer.images,
        videos: answer.videos,
        htmls: answer.htmls
      });
      emit(
        Object.assign(
          { type: 'member-done', text: answer.text, images: answer.images, videos: answer.videos, htmls: answer.htmls },
          meta
        )
      );
      emit({ type: 'done', round, member: memberId, ok: true });
      return {
        member: memberId,
        round,
        text: answer.text,
        images: answer.images,
        videos: answer.videos,
        htmls: answer.htmls,
        message,
        answer: saved
      };
    } catch (err) {
      if (aborted(signal)) {
        emit({ type: 'stopped', round });
        return { stopped: true, round, member: memberId };
      }
      const reason = errorText(err);
      const saved = addAssistant(session, memberId, reason, {
        round,
        error: true,
        replyTo: message ? message.id : ''
      });
      emit(Object.assign({ type: 'member-error', error: reason }, meta));
      emit({ type: 'done', round, member: memberId, ok: false });
      return { member: memberId, round, error: reason, message, answer: saved };
    }
  }

  /* 只记录用户说的话：不发请求，让下一家看到。 */
  function runNote(session, text) {
    if (!session) throw new Error('缺少 session');
    const text2 = String(text == null ? '' : text).trim();
    if (!text2) throw new Error('内容为空');
    const message = addUser(session, text2, { kind: 'note', round: currentRound(session) || 1 });
    touch(session);
    return message;
  }

  /* 该由谁来总结：优先说过话的成员，ChatGPT 优先，其余按成员顺序。 */
  function summaryOrder(session, adapters) {
    const active = activeMembers(session).filter(id => adapters[id]);
    const spoke = active.filter(id => hasSpoken(session, id));
    const pool = spoke.length ? spoke : active;
    return pool
      .slice()
      .sort((a, b) => {
        if (a === 'chatgpt') return -1;
        if (b === 'chatgpt') return 1;
        return MEMBER_IDS.indexOf(a) - MEMBER_IDS.indexOf(b);
      })
      .map(id => MEMBER_BY_ID[id]);
  }

  async function runSummary(options) {
    const o = options || {};
    const session = o.session;
    if (!session) throw new Error('缺少 session');
    const adapters = o.adapters || {};
    const emit = o.emit || noop;
    const signal = o.signal;
    const available = activeMembers(session).filter(id => adapters[id]);
    const hasSpeech = (session.messages || []).some(msg => msg.role === 'assistant' && !msg.error);
    if (!available.length || !hasSpeech) {
      const err = new Error(available.length ? '还没有任何可用发言，无法总结' : '没有可用的 AI 成员');
      err.code = 'NO_SPEECH';
      err.emitted = true;
      emit({ type: 'error', code: err.code, error: err.message });
      throw err;
    }
    // 用户指定了总结者就只问它；没指定才按推荐顺序，并且允许换下一家
    let order;
    if (o.member) {
      if (!available.includes(o.member)) {
        const err = new Error(memberOf(o.member).name + ' 现在不可用：检查登录状态或 API 设置');
        err.code = 'UNAVAILABLE';
        err.emitted = true;
        emit({ type: 'error', code: err.code, error: err.message });
        throw err;
      }
      order = [memberOf(o.member)];
    } else {
      order = summaryOrder(session, adapters);
    }
    if (!order.length) {
      const err = new Error('还没有任何可用发言，无法总结');
      err.code = 'NO_SPEECH';
      err.emitted = true;
      emit({ type: 'error', code: err.code, error: err.message });
      throw err;
    }
    let lastError = null;
    for (const member of order) {
      if (aborted(signal)) throw abortError();
      emit({ type: 'summary-start', member: member.id, name: member.name });
      try {
        const reply = await callMember(adapters[member.id], summaryPrompt(session), {
          round: currentRound(session),
          member: member.id,
          session,
          signal,
          summary: true
        });
        const text = reply.text;
        session.summary = text;
        session.summaryBy = member.id;
        session.summaryAt = nowIso();
        touch(session);
        emit({
          type: 'summary',
          member: member.id,
          name: member.name,
          text,
          sections: summarySections(text),
          missing: missingSections(text)
        });
        return text;
      } catch (err) {
        if (aborted(signal)) throw abortError();
        lastError = err;
        emit({ type: 'summary-error', member: member.id, name: member.name, error: errorText(err) });
      }
    }
    const err = new Error('所有 AI 都没能给出总结：' + errorText(lastError));
    err.code = 'SUMMARY_FAILED';
    err.emitted = true;
    emit({ type: 'error', code: err.code, error: err.message });
    throw err;
  }

  /* 重试：删掉那条失败气泡，用同一个问题再问一次，不新增提问。 */
  async function retryMember(options) {
    const o = options || {};
    const session = o.session;
    if (!session) throw new Error('缺少 session');
    const failure = lastFailure(session);
    const memberId = o.member || (failure && failure.member);
    const member = memberOf(memberId);
    if (failure && failure.member === memberId) removeMessage(session, failure.id);

    // 找回这一家的上一次提问（没有就用空问题：让它接着讨论记录说）
    let question = '';
    let round = (failure && failure.member === memberId && failure.round) || 0;
    let askId = '';
    for (let i = session.messages.length - 1; i >= 0; i -= 1) {
      const msg = session.messages[i];
      if (msg.role === 'user' && msg.kind !== 'note' && msg.to === memberId) {
        question = msg.text;
        askId = msg.id;
        round = round || msg.round;
        break;
      }
    }
    return runTurn({
      session,
      adapters: o.adapters,
      emit: o.emit,
      signal: o.signal,
      member: memberId,
      text: question,
      round: round || currentRound(session) || 1,
      noMessage: true,
      retry: true,
      exclude: askId
    });
  }

  /* 历史列表用的轻量摘要 */
  function sessionSummary(session) {
    const stats = askStats(session);
    const asked = MEMBER_IDS.reduce((sum, id) => sum + (stats[id] ? stats[id].asked : 0), 0);
    return {
      id: session.id,
      title: session.title,
      created: session.created,
      updated: session.updated,
      members: (session.memberIds || []).slice(),
      muted: (session.muted || []).slice(),
      asks: asked || currentRound(session),
      messages: (session.messages || []).length,
      hasSummary: !!session.summary
    };
  }

  return {
    MEMBERS,
    MEMBER_IDS,
    MEMBER_BY_ID,
    SUMMARY_HEADINGS,
    createSession,
    addMessage,
    addUser,
    addAssistant,
    currentRound,
    nextRound,
    roundMessages,
    roundAnswers,
    activeMembers,
    toggleMute,
    hasSpoken,
    lastFailure,
    removeMessage,
    askStats,
    recommendTarget,
    preselect,
    parseMentions,
    promptFor,
    sanitizeForHandoff,
    normalizeReply,
    transcriptForSummary,
    summaryPrompt,
    summarySections,
    missingSections,
    toMarkdown,
    exportName,
    slugTitle,
    errorText,
    mockAdapter,
    mockAdapters,
    runTurn,
    runNote,
    runSummary,
    retryMember,
    summaryOrder,
    sessionSummary
  };
});
