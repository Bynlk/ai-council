'use strict';
/*
 * AI Council 0.4.0 · 群聊面板（手动点名）
 *
 * 面板只做三件事：渲染、收集输入、跟主进程（worker.mjs）说 council:* RPC。
 * 一次点击只把一句话发给一家 AI，节奏由人决定；总结由人指定。
 * 没有 window.orca.plugin 时（直接双击打开 panel.html）进入离线演示：
 * 用同一份 council.js + mock 适配器在浏览器里跑，方便预览界面。
 */
(function () {
  const C = window.Council;
  const $ = id => document.getElementById(id);

  if (!C) {
    document.body.textContent = 'council.js 没有加载成功，面板无法运行。';
    return;
  }

  const ui = {
    session: null,
    status: {},
    members: [],
    config: {},
    history: [],
    connection: {},
    typing: new Set(),
    current: null,
    target: '',
    summaryPick: false,
    drawer: null,
    drawerTab: 'history',
    draft: false,
    demo: false,
    empty: false,
    toastTimer: null,
    settingsNotice: '',
    loginPending: false,
    probePending: false,
    probe: {},
    probeRunning: false,
    scrollPositions: {},
    renderedSessionId: null,
    restoringScroll: false,
    images: new Map(),
    assets: new Map()
  };

  /* ------------------------------------------------------------------ *
   * 与主进程的桥
   * ------------------------------------------------------------------ */

  const plugin = window.orca && window.orca.plugin;
  const hasPluginBridge = !!(plugin && typeof plugin.request === 'function');
  ui.demo = !hasPluginBridge;
  const bridge = hasPluginBridge ? remoteBridge(plugin) : demoBridge();

  /* Orca 的 plugin.request 只收 JSON 值：undefined 字段会让校验报「input: Invalid input」 */
  function jsonSafe(value) {
    if (value === null) return null;
    if (Array.isArray(value)) {
      return value.map(jsonSafe).filter(item => item !== undefined);
    }
    if (typeof value === 'object') {
      const out = {};
      for (const [key, item] of Object.entries(value)) {
        if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
        out[key] = jsonSafe(item);
      }
      return out;
    }
    if (typeof value === 'number' && !Number.isFinite(value)) return null;
    return value;
  }

  function remoteBridge(api) {
    return {
      demo: false,
      async request(name, input) {
        const payload = input === undefined ? undefined : jsonSafe(input);
        const out = await api.request(name, payload);
        return out === undefined ? {} : out;
      },
      on(event, handler) {
        try {
          return api.on(event, handler);
        } catch (err) {
          console.warn('事件订阅失败', event, err);
          return null;
        }
      }
    };
  }

  function demoBridge() {
    const KEY = 'ai-council-demo-v4';
    const listeners = new Set();
    const emit = payload => {
      for (const fn of listeners) {
        try {
          fn(payload);
        } catch (err) {
          console.error(err);
        }
      }
    };
    let db = { sessions: [], current: null };
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (raw && Array.isArray(raw.sessions)) db = raw;
    } catch {
      /* 忽略损坏的本地数据 */
    }
    let running = false;
    let controller = null;
    const save = () => {
      try {
        localStorage.setItem(KEY, JSON.stringify(db));
      } catch {
        /* 演示模式存不下就算了 */
      }
    };
    const current = () => db.sessions.find(s => s.id === db.current) || null;
    const adapters = () => C.mockAdapters({ chatgpt: { delay: 700 }, gemini: { delay: 700 }, doubao: { delay: 700 } });
    const emptySession = { id: '', memberIds: C.MEMBER_IDS, messages: [] };
    const status = () => {
      const s = current() || emptySession;
      return {
        running,
        round: C.currentRound(s),
        current: running ? ui.current : null,
        preselect: C.preselect(s),
        recommend: C.recommendTarget(s),
        browser: { ready: false, demo: true },
        probe: {}
      };
    };
    const push = () => {
      save();
      emit({ type: 'state', session: current(), status: status() });
    };
    const background = task => {
      if (running) return false;
      running = true;
      controller = new AbortController();
      emit({ type: 'state', session: current(), status: status() });
      (async () => {
        try {
          await task(controller.signal);
        } catch (err) {
          emit({ type: 'error', error: C.errorText(err), code: err && err.code });
        } finally {
          running = false;
          controller = null;
          ui.current = null;
          emit({ type: 'done' });
          push();
        }
      })();
      return true;
    };
    const download = text => {
      try {
        const name = C.exportName(current());
        const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
        return name;
      } catch {
        return C.exportName(current());
      }
    };
    const onEvent = event => {
      if (event.type === 'member-start') ui.current = { member: event.member, name: event.name, round: event.round };
      if (event.type === 'member-done' || event.type === 'member-error') ui.current = null;
      emit(event);
      save();
    };
    const memberList = () => {
      const s = current();
      const stats = s ? C.askStats(s) : {};
      return C.MEMBERS.map(m => ({
        id: m.id,
        name: m.name,
        color: m.color,
        initial: m.initial,
        site: m.site,
        mode: (ui.config.members && ui.config.members[m.id] && ui.config.members[m.id].mode) || 'web',
        model: m.api.model,
        muted: !!(s && (s.muted || []).includes(m.id)),
        asked: stats[m.id] ? stats[m.id].asked : 0,
        lastAskedAt: '',
        connection: 'demo'
      }));
    };

    return {
      demo: true,
      async request(name, input) {
        const raw = input || {};
        const session = current();
        switch (name) {
          case 'council:status':
            return {
              session,
              status: status(),
              members: memberList(),
              history: db.sessions.map(C.sessionSummary).sort((a, b) => String(b.updated).localeCompare(String(a.updated))),
              config: {
                members: Object.fromEntries(
                  C.MEMBERS.map(m => [m.id, (ui.config.members && ui.config.members[m.id]) || { mode: 'web', model: m.api.model }])
                ),
                browser: 'demo'
              }
            };
          case 'council:session:new': {
            const target = C.createSession({ title: raw.title });
            db.sessions.unshift(target);
            db.current = target.id;
            save();
            emit({ type: 'session', session: target });
            return { session: target, sessionId: target.id };
          }
          case 'council:ask': {
            if (!C.MEMBER_BY_ID[raw.memberId]) return { error: '未知的 AI 成员', code: 'BAD_MEMBER' };
            if (running) return { error: '上一件还没跑完', code: 'BUSY' };
            let target = session;
            if (!target) {
              target = C.createSession({ title: String(raw.title || raw.text || '').slice(0, 120) || '新讨论' });
              db.sessions.unshift(target);
              db.current = target.id;
            }
            const question = String(raw.text || '').slice(0, 8000).trim();
            if (raw.title) target.title = String(raw.title).slice(0, 120);
            else if (!target.messages.length && question && (!target.title || target.title === '新讨论')) {
              target.title = question.length > 90 ? question.slice(0, 90) + '…' : question;
            }
            const round = C.nextRound(target);
            const started = background(signal =>
              C.runTurn({
                session: target,
                adapters: adapters(),
                emit: onEvent,
                signal,
                member: raw.memberId,
                text: question,
                round
              })
            );
            if (!started) return { error: '上一件还没跑完', code: 'BUSY' };
            return { started: true, session: target, sessionId: target.id, member: raw.memberId };
          }
          case 'council:note': {
            const text = String(raw.text || '').slice(0, 8000).trim();
            if (!text) return { error: '内容为空', code: 'EMPTY' };
            if (running) return { error: '有一家还在回答', code: 'BUSY' };
            let target = session;
            if (!target) {
              target = C.createSession({ title: text.slice(0, 80) });
              db.sessions.unshift(target);
              db.current = target.id;
            }
            if (!target.messages.length && (!target.title || target.title === '新讨论')) {
              target.title = text.length > 80 ? text.slice(0, 80) + '…' : text;
            }
            const message = C.runNote(target, text);
            save();
            emit({ type: 'message', message });
            return { message, session: target };
          }
          case 'council:retry': {
            if (!session) return { error: '还没有讨论', code: 'NO_SESSION' };
            if (running) return { error: '上一件还没跑完', code: 'BUSY' };
            const failure = C.lastFailure(session);
            const memberId = raw.memberId || (failure && failure.member);
            if (!C.MEMBER_BY_ID[memberId]) return { error: '未知的 AI 成员', code: 'BAD_MEMBER' };
            background(signal =>
              C.retryMember({ session, adapters: adapters(), emit: onEvent, signal, member: memberId })
            );
            return { started: true, member: memberId };
          }
          case 'council:summarize': {
            if (!session) return { error: '还没有讨论', code: 'NO_SESSION' };
            if (running) return { error: '上一件还没跑完', code: 'BUSY' };
            background(async () => {
              await C.runSummary({ session, adapters: adapters(), emit: onEvent, member: raw.memberId || '' });
              const path = download(C.toMarkdown(session));
              emit({ type: 'export', path: path + '（离线演示：由浏览器下载）' });
            });
            return { started: true };
          }
          case 'council:stop':
            if (!running || !controller) return { stopped: false };
            controller.abort();
            return { stopped: true };
          case 'council:export': {
            if (!session) return { error: '还没有可导出的讨论', code: 'NO_SESSION' };
            const path = download(C.toMarkdown(session));
            return { path: path + '（离线演示：由浏览器下载）', name: path };
          }
          case 'council:config': {
            if (raw.memberId && C.MEMBER_BY_ID[raw.memberId]) {
              const cfg = Object.assign({ mode: 'web', model: C.MEMBER_BY_ID[raw.memberId].api.model }, ui.config.members[raw.memberId] || {});
              if (raw.mode === 'web' || raw.mode === 'api') cfg.mode = raw.mode;
              if (raw.model !== undefined) cfg.model = String(raw.model).slice(0, 120);
              ui.config.members[raw.memberId] = cfg;
            }
            if (raw.title !== undefined && session) session.title = String(raw.title).slice(0, 120) || session.title;
            save();
            emit({ type: 'state', session: current(), status: status() });
            return { session: current(), members: memberList(), config: { members: ui.config.members } };
          }
          case 'council:history:list':
            return {
              items: db.sessions
                .map(C.sessionSummary)
                .sort((a, b) => String(b.updated).localeCompare(String(a.updated)))
            };
          case 'council:history:get': {
            const found = db.sessions.find(s => s.id === raw.id);
            db.current = found ? found.id : db.current;
            return found ? { session: found } : { error: '找不到这个会话', code: 'NOT_FOUND' };
          }
          case 'council:history:delete': {
            db.sessions = db.sessions.filter(s => s.id !== raw.id);
            if (db.current === raw.id) db.current = null;
            save();
            emit({ type: 'session', session: current() });
            return { deleted: true, items: db.sessions.map(C.sessionSummary) };
          }
          case 'council:login':
            emit({ type: 'error', error: '离线演示里不能打开登录窗口：请在 Orca 的 AI Council 面板中使用' });
            return { opened: false, error: '离线演示' };
          case 'council:probe': {
            const results = {};
            for (const id of C.MEMBER_IDS) {
              emit({ type: 'probe-start', site: id });
              const result = {
                site: id,
                status: 'demo',
                reply: '',
                note: '离线演示不联网，也不会读取任何登录态',
                at: new Date().toISOString()
              };
              results[id] = result;
              emit({ type: 'probe', result });
            }
            emit({ type: 'probe-done', results });
            return { started: true };
          }
          default:
            return { error: '未知的请求：' + name };
        }
      },
      on(event, handler) {
        listeners.add(handler);
        return { dispose: () => listeners.delete(handler) };
      }
    };
  }

  /* ------------------------------------------------------------------ *
   * 小工具
   * ------------------------------------------------------------------ */

  function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }

  function button(text, className, onClick) {
    const node = el('button', text, className);
    node.type = 'button';
    if (onClick) node.onclick = onClick;
    return node;
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICONS = {
    copy: 'M5.5 5.5V3.8c0-.7.6-1.3 1.3-1.3h5.4c.7 0 1.3.6 1.3 1.3v5.4c0 .7-.6 1.3-1.3 1.3H10.5M2.5 7.8c0-.7.6-1.3 1.3-1.3h5.4c.7 0 1.3.6 1.3 1.3v4.4c0 .7-.6 1.3-1.3 1.3H3.8c-.7 0-1.3-.6-1.3-1.3z',
    retry: 'M13 8a5 5 0 1 1-1.55-3.6M13 2.7v3.6H9.4',
    send: 'M8 12.5V3.8M4.9 6.8L8 3.6l3.1 3.2',
    close: 'M4 4l8 8M12 4l-8 8'
  };

  function icon(name, size) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(size || 14));
    svg.setAttribute('height', String(size || 14));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICONS[name] || '');
    svg.append(path);
    return svg;
  }

  /* 安全的轻量 Markdown 渲染：只用 DOM API 建节点，不拼接 HTML。 */
  function renderMarkdown(text) {
    const root = el('div', undefined, 'md');
    const lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');

    const inline = (target, raw) => {
      const re = /\[([^\]\n]+)\]\(([^)\s]+)\)|`([^`\n]+)`|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*/g;
      let last = 0;
      let match;
      while ((match = re.exec(raw))) {
        if (match.index > last) target.append(document.createTextNode(raw.slice(last, match.index)));
        if (match[1] !== undefined) {
          const href = match[2];
          if (/^(https?:|mailto:)/i.test(href)) {
            const link = el('a', undefined, 'md-link');
            link.setAttribute('href', href);
            link.setAttribute('target', '_blank');
            link.setAttribute('rel', 'noopener noreferrer');
            inline(link, match[1]);
            target.append(link);
          } else {
            // 不安全协议（javascript:/data: 等）只保留文字
            target.append(document.createTextNode(match[1]));
          }
        } else if (match[3] !== undefined) {
          target.append(el('code', match[3]));
        } else if (match[4] !== undefined) {
          const node = el('strong');
          inline(node, match[4]);
          target.append(node);
        } else if (match[5] !== undefined) {
          const node = el('del');
          inline(node, match[5]);
          target.append(node);
        } else if (match[6] !== undefined) {
          const node = el('em');
          inline(node, match[6]);
          target.append(node);
        }
        last = re.lastIndex;
      }
      if (last < raw.length) target.append(document.createTextNode(raw.slice(last)));
    };

    const listLine = line => {
      const m = line.match(/^([ \t]*)([-*+]|\d+[.)])\s+(.*)$/);
      if (!m) return null;
      return {
        indent: m[1].replace(/\t/g, '  ').length,
        ordered: /\d/.test(m[2]),
        text: m[3]
      };
    };

    const renderListItemText = (li, text) => {
      const task = text.match(/^\[([ xX])\]\s+(.*)$/);
      if (task) {
        const label = el('label', undefined, 'task-item');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.disabled = true;
        box.checked = /[xX]/.test(task[1]);
        label.append(box, document.createTextNode(' '));
        inline(label, task[2]);
        li.append(label);
      } else {
        inline(li, text);
      }
    };

    const buildList = (items, start, indent) => {
      const first = items[start];
      const list = el(first.ordered ? 'ol' : 'ul');
      let i = start;
      while (i < items.length && items[i].indent >= indent) {
        if (items[i].indent > indent) {
          if (list.lastChild) {
            const nested = buildList(items, i, items[i].indent);
            list.lastChild.append(nested.node);
            i = nested.next;
          } else {
            i += 1;
          }
          continue;
        }
        if (items[i].ordered !== first.ordered) break;
        const li = el('li');
        renderListItemText(li, items[i].text);
        i += 1;
        while (i < items.length && items[i].indent > indent) {
          const nested = buildList(items, i, items[i].indent);
          li.append(nested.node);
          i = nested.next;
        }
        list.append(li);
      }
      return { node: list, next: i };
    };

    const parseTableRow = line => {
      let s = line.trim();
      if (s.startsWith('|')) s = s.slice(1);
      if (s.endsWith('|')) s = s.slice(0, -1);
      return s.split('|').map(cell => cell.trim());
    };
    const isTableSep = line => {
      if (!line || !line.includes('-')) return false;
      const cells = parseTableRow(line);
      return cells.length > 0 && cells.every(cell => /^:?-{2,}:?$/.test(cell));
    };

    const isSpecialAt = index => {
      const line = lines[index] || '';
      return (
        /^```/.test(line) ||
        /^#{1,6}\s+/.test(line) ||
        Boolean(listLine(line)) ||
        /^>\s?/.test(line) ||
        /^\s*---+\s*$/.test(line) ||
        (line.includes('|') && isTableSep((lines[index + 1] || '').trim()))
      );
    };

    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i += 1;
        continue;
      }
      if (/^```/.test(line)) {
        const lang = line.slice(3).trim().split(/\s+/)[0] || '';
        i += 1;
        const buf = [];
        while (i < lines.length && !/^```/.test(lines[i])) {
          buf.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        const codeText = buf.join('\n');
        const block = el('div', undefined, 'code-block');
        const head = el('div', undefined, 'code-head');
        head.append(el('span', lang || '代码', 'code-lang'));
        const copy = button('复制', 'code-copy', () => copyText(codeText));
        copy.setAttribute('aria-label', '复制代码');
        head.append(copy);
        const pre = el('pre');
        pre.append(el('code', codeText));
        block.append(head, pre);
        root.append(block);
        continue;
      }
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        const level = Math.min(4, Math.max(2, heading[1].length));
        const node = el('h' + level);
        inline(node, heading[2]);
        root.append(node);
        i += 1;
        continue;
      }
      if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1].trim())) {
        const headers = parseTableRow(line);
        const aligns = parseTableRow(lines[i + 1].trim()).map(cell =>
          cell.startsWith(':') && cell.endsWith(':')
            ? 'center'
            : cell.endsWith(':')
              ? 'right'
              : cell.startsWith(':')
                ? 'left'
                : ''
        );
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(parseTableRow(lines[i]));
          i += 1;
        }
        const wrap = el('div', undefined, 'table-wrap');
        const table = el('table');
        const thead = el('thead');
        const headRow = el('tr');
        headers.forEach((cell, index) => {
          const th = el('th');
          if (aligns[index]) th.style.textAlign = aligns[index];
          inline(th, cell);
          headRow.append(th);
        });
        thead.append(headRow);
        table.append(thead);
        if (rows.length) {
          const tbody = el('tbody');
          for (const row of rows) {
            const tr = el('tr');
            headers.forEach((_, index) => {
              const td = el('td');
              if (aligns[index]) td.style.textAlign = aligns[index];
              inline(td, row[index] || '');
              tr.append(td);
            });
            tbody.append(tr);
          }
          table.append(tbody);
        }
        wrap.append(table);
        root.append(wrap);
        continue;
      }
      if (/^\s*---+\s*$/.test(line)) {
        root.append(el('hr'));
        i += 1;
        continue;
      }
      if (listLine(line)) {
        const items = [];
        while (i < lines.length) {
          const item = listLine(lines[i]);
          if (!item) break;
          items.push(item);
          i += 1;
        }
        let cursor = 0;
        const baseIndent = Math.min(...items.map(item => item.indent));
        while (cursor < items.length) {
          const built = buildList(items, cursor, items[cursor].indent === baseIndent ? baseIndent : items[cursor].indent);
          root.append(built.node);
          cursor = built.next;
          if (cursor < items.length && items[cursor].indent > baseIndent) {
            // 孤立的更深缩进按新列表处理
            const rest = buildList(items, cursor, items[cursor].indent);
            root.append(rest.node);
            cursor = rest.next;
          }
        }
        continue;
      }
      if (/^>\s?/.test(line)) {
        const quote = el('blockquote');
        const buf = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          buf.push(lines[i].replace(/^>\s?/, ''));
          i += 1;
        }
        const p = el('p');
        inline(p, buf.join('\n'));
        quote.append(p);
        root.append(quote);
        continue;
      }
      const buf = [line];
      i += 1;
      while (i < lines.length && lines[i].trim() && !isSpecialAt(i)) {
        buf.push(lines[i]);
        i += 1;
      }
      const p = el('p');
      inline(p, buf.join('\n'));
      root.append(p);
    }
    return root;
  }

  async function copyText(text) {
    const value = String(text == null ? '' : text);
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value);
        toast('已复制到剪贴板');
        return;
      }
    } catch {
      /* 换兜底方案 */
    }
    try {
      const area = document.createElement('textarea');
      area.value = value;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
      toast('已复制到剪贴板');
    } catch {
      toast('复制失败，请手动选择文本');
    }
  }

  function memberOf(id) {
    return C.MEMBER_BY_ID[id] || { id, name: id, initial: String(id || '?').slice(0, 1), color: '#888' };
  }

  function clock(ts) {
    try {
      return new Date(ts || Date.now()).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function dayTime(iso) {
    try {
      return new Date(iso).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch {
      return String(iso || '');
    }
  }

  function toast(message) {
    const node = $('toast');
    node.replaceChildren();
    if (!message) {
      node.hidden = true;
      return;
    }
    node.append(el('span', String(message), 'toast-text'));
    const close = button('×', 'toast-close', () => {
      node.hidden = true;
      if (ui.toastTimer) clearTimeout(ui.toastTimer);
    });
    close.setAttribute('aria-label', '关闭提示');
    node.append(close);
    node.hidden = false;
    if (ui.toastTimer) clearTimeout(ui.toastTimer);
    ui.toastTimer = setTimeout(() => (node.hidden = true), 4500);
  }

  function activeIds() {
    if (ui.session) return C.activeMembers(ui.session);
    return C.MEMBER_IDS.slice();
  }

  function memberStatusText(member) {
    if (ui.demo) return '离线演示';
    if (member.mode === 'api') return ui.connection[member.id] === 'api' ? 'API' : 'API 缺密钥';
    const map = {
      'web-logged-in': '网页已登录',
      'web-not-logged-in': '网页未登录',
      'web-blocked': '需人工验证',
      'web-unknown': '网页未确认'
    };
    return map[ui.connection[member.id]] || '网页未确认';
  }

  function connectionDot(member) {
    const c = ui.connection[member.id];
    if (member.mode === 'api') return c === 'api' ? 'api' : 'warn';
    if (c === 'web-logged-in') return 'ok';
    if (c === 'web-not-logged-in' || c === 'web-blocked') return 'bad';
    return 'warn';
  }

  function probeDot(status) {
    if (status === 'logged-in') return 'ok';
    if (status === 'not-logged-in' || status === 'blocked' || status === 'error') return 'bad';
    return 'warn';
  }

  function probeStatusText(result) {
    const status = result && result.status;
    if (status === 'logged-in') return result.reply ? '已登录 · 已拿到回复' : '已登录';
    if (status === 'not-logged-in') return '未登录';
    if (status === 'blocked') return '需人工验证';
    if (status === 'selector-missing') return '页面找不到输入框';
    if (status === 'not-open') return '标签页未打开';
    if (status === 'error') return '检查出错';
    if (status === 'demo') return '离线演示';
    return status || '未检查';
  }

  function statsOf() {
    return ui.session ? C.askStats(ui.session) : {};
  }

  function askedOf(id) {
    const fromWorker = (ui.members || []).find(m => m.id === id);
    if (fromWorker && typeof fromWorker.asked === 'number') return fromWorker.asked;
    const stat = statsOf()[id];
    return stat ? stat.asked : 0;
  }

  function recommendedId() {
    if (ui.status && ui.status.recommend) return ui.status.recommend;
    const session = ui.session || { memberIds: C.MEMBER_IDS, messages: [] };
    return C.recommendTarget(session);
  }

  /* 输入框的预选：点过/问过谁就是谁；新会话还没有，必须先点一家 */
  function targetId() {
    if (ui.target && activeIds().includes(ui.target)) return ui.target;
    if (ui.status && ui.status.preselect && activeIds().includes(ui.status.preselect)) return ui.status.preselect;
    return ui.session ? C.preselect(ui.session) : null;
  }

  function defaultSummarizer() {
    const list = (ui.session && ui.session.messages) || [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const msg = list[i];
      if (msg.role === 'assistant' && !msg.error && activeIds().includes(msg.from)) return msg.from;
    }
    return recommendedId();
  }

  /* 总结之后又有新消息：旧总结还在，但提示用户最好重新总结 */
  function summaryStale(session) {
    if (!session || !session.summary || !session.summaryAt) return false;
    const at = Date.parse(session.summaryAt);
    if (!Number.isFinite(at)) return false;
    return (session.messages || []).some(msg => msg && (Number(msg.ts) || 0) > at);
  }

  /* ------------------------------------------------------------------ *
   * 渲染
   * ------------------------------------------------------------------ */

  function render() {
    renderTitle();
    renderMessages();
    renderStatus();
    renderComposer();
    renderLoginCard();
    if (ui.drawer === 'open' && ui.drawerTab === 'history') renderHistory();
    if (ui.drawer === 'open' && ui.drawerTab === 'settings') renderSettings();
  }

  function renderTitle() {
    const session = ui.session;
    const input = $('title');
    const expected = session ? session.title : '';
    if (document.activeElement !== input && input.value !== expected) input.value = expected;
    const parts = [];
    if (session) {
      const stats = statsOf();
      const asked = C.MEMBER_IDS.reduce((sum, id) => sum + ((stats[id] && stats[id].asked) || 0), 0);
      parts.push(session.memberIds.length + ' 位 AI');
      if (asked) parts.push('已问 ' + asked + ' 次');
    } else {
      parts.push(ui.demo ? '离线演示 · 不联网' : '写一句问题，点一个名字发送');
    }
    $('subtitle').textContent = parts.join(' · ');
  }

  function loadScrollPosition(sessionId) {
    if (!sessionId) return null;
    if (ui.scrollPositions[sessionId]) return ui.scrollPositions[sessionId];
    try {
      const raw = localStorage.getItem('ai-council-scroll:' + sessionId);
      if (raw) {
        const pos = JSON.parse(raw);
        if (pos && typeof pos.top === 'number') {
          ui.scrollPositions[sessionId] = pos;
          return pos;
        }
      }
    } catch {}
    return null;
  }

  function saveScrollPosition() {
    const box = $('messages');
    const id = ui.session && ui.session.id;
    if (!id || ui.restoringScroll) return;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight <= 4;
    const pos = { top: box.scrollTop, bottom: atBottom };
    ui.scrollPositions[id] = pos;
    try {
      localStorage.setItem('ai-council-scroll:' + id, JSON.stringify(pos));
    } catch {}
  }

  function renderMessages() {
    const box = $('messages');
    const prevTop = box.scrollTop;
    const prevHeight = box.scrollHeight;
    const prevClient = box.clientHeight;
    const wasNearBottom = prevHeight === 0 || prevHeight - prevTop - prevClient < 48;
    const session = ui.session;
    const switched = !!session && session.id !== ui.renderedSessionId;

    // 先决定渲染后的滚动目标，再替换 DOM：状态更新/抽屉开关/重新渲染不能把阅读位置冲掉
    let targetTop = 0;
    if (session) {
      if (switched) {
        const saved = loadScrollPosition(session.id);
        targetTop = saved && !saved.bottom ? saved.top : 'bottom';
      } else if (wasNearBottom) {
        targetTop = 'bottom';
      } else {
        targetTop = prevTop;
      }
      ui.renderedSessionId = session.id;
    } else {
      ui.renderedSessionId = null;
      targetTop = 0;
    }

    ui.restoringScroll = true;
    box.replaceChildren();
    const inner = el('div', undefined, 'inner');
    box.append(inner);

    if (!session || (!session.messages.length && !ui.typing.size)) {
      inner.append(emptyState());
    } else {
      for (const message of session.messages) {
        // 每次用户点名提问前加一条「第 N 问」分隔线；插话不占号
        if (message.role === 'user' && message.kind !== 'note') {
          const sep = el('div', undefined, 'round-sep');
          sep.append(el('span', '第 ' + (message.round || 1) + ' 问'));
          inner.append(sep);
        }
        inner.append(messageRow(message));
      }
      for (const id of ui.typing) inner.append(typingRow(id));
      if (session.summary) inner.append(summaryCard(session));
    }

    if (session) {
      const maxTop = Math.max(0, box.scrollHeight - box.clientHeight);
      box.scrollTop = targetTop === 'bottom' ? maxTop : Math.min(Math.max(0, targetTop), maxTop);
    } else {
      box.scrollTop = 0;
    }
    ui.restoringScroll = false;
  }

  function emptyState() {
    const box = el('div', undefined, 'empty');
    const hero = el('div', undefined, 'hero');
    hero.append(el('div', 'AI Council · 手动点名', 'eyebrow'));
    hero.append(el('h2', '一次只问一家，节奏由你定'));
    hero.append(
      el(
        'p',
        ui.demo
          ? '离线演示：回复由本地 mock 生成，不联网、不会调用任何账号。'
          : '写一句问题，点一个名字发给它；看完回答再决定下一句问谁。',
        'lede'
      )
    );
    const steps = el('div', undefined, 'steps');
    for (const [num, label] of [
      ['1', '写一句问题'],
      ['2', '点图标发送'],
      ['3', '继续追问或导出']
    ]) {
      const step = el('div', undefined, 'step');
      step.append(el('b', num), el('span', label));
      steps.append(step);
    }
    hero.append(steps);
    box.append(hero);

    box.append(el('div', '试试这些问题', 'section-label'));
    const chips = el('div', undefined, 'chips');
    const samples = [
      '这版插件要不要先给团队试用？请给出判断和最该先验证的风险。',
      '我们的 AI 视频工具该先优化导入、样式还是导出？给出优先级和验证方法。',
      '免费额度从 3 次降到 1 次，值不值得？请评估风险和对留存的影响。'
    ];
    for (const text of samples) {
      const chip = button('', 'chip', () => {
        $('input').value = text;
        focusInput();
        autoGrow();
        renderComposer();
      });
      chip.append(el('span', text, 'chip-text'), el('span', '→', 'chip-arrow'));
      chips.append(chip);
    }
    box.append(chips);
    return box;
  }

  function messageRow(message) {
    const isUser = message.role === 'user';
    const row = el('div', undefined, 'msg' + (isUser ? ' right' : ''));
    const member = isUser ? null : memberOf(message.from);
    const avatar = el('div', isUser ? '你' : member.initial, 'avatar');
    avatar.style.setProperty('--c', isUser ? 'var(--accent)' : member.color);
    const wrap = el('div', undefined, 'bubble-wrap');
    const meta = el('div', undefined, 'meta');

    if (isUser) {
      const to = C.MEMBER_BY_ID[message.to];
      meta.append(el('span', to ? '你 → ' + to.name : '你' + (message.kind === 'note' ? '（只记录）' : ''), 'name'));
    } else {
      meta.append(el('span', member.name, 'name'));
    }
    meta.append(el('span', clock(message.ts), 'time'));

    if (isUser) {
      meta.append(
        button('', 'copy', () => copyText(message.text))
      );
      const copyBtn = meta.lastChild;
      copyBtn.append(icon('copy', 11));
      copyBtn.title = '复制';
      copyBtn.setAttribute('aria-label', '复制这条消息');
    } else if (message.error) {
      meta.append(button('重试', 'retry', () => retry(message.from)));
    } else if (String(message.text || '').trim()) {
      meta.append(button('', 'copy', () => copyText(message.text)));
      const copyBtn = meta.lastChild;
      copyBtn.append(icon('copy', 11));
      copyBtn.title = '复制回答';
      copyBtn.setAttribute('aria-label', '复制回答');
    }
    wrap.append(meta);

    if (message.error) {
      const bubble = el('div', message.text, 'bubble error');
      wrap.append(bubble);
    } else if (isUser) {
      wrap.append(el('div', message.text, 'bubble'));
    } else {
      const bubble = el('div', undefined, 'bubble');
      const text = String(message.text || '');
      if (text.trim()) bubble.append(renderMarkdown(text));
      if (Array.isArray(message.images) && message.images.length) {
        bubble.append(imageGallery(message.images, message));
      }
      if (Array.isArray(message.videos) && message.videos.length) {
        bubble.append(videoGallery(message.videos, message));
      }
      if (Array.isArray(message.htmls) && message.htmls.length) {
        bubble.append(htmlArtifacts(message.htmls, message));
      }
      wrap.append(bubble);
    }
    row.append(avatar, wrap);
    return row;
  }

  async function requestImage(image, key) {
    const sessionId = ui.session && ui.session.id;
    try {
      let offset = 0;
      let data = '';
      let mime = image.mime || 'image/png';
      for (let i = 0; i < 128; i += 1) {
        const res = await bridge.request('council:image', { id: image.id, sessionId, offset });
        if (!res || res.error) throw new Error((res && res.error) || '读取失败');
        if (res.mime) mime = res.mime;
        data += String(res.data || '');
        if (res.next === undefined || res.next === null || res.next < 0) break;
        offset = Number(res.next) || 0;
      }
      if (!data) throw new Error('图片为空');
      ui.images.set(key, { url: 'data:' + mime + ';base64,' + data });
    } catch (err) {
      ui.images.set(key, { error: C.errorText(err) });
    }
    render();
  }

  function imageGallery(images, message) {
    const box = el('div', undefined, 'msg-images');
    images.forEach((image, index) => {
      const mime = String((image && image.mime) || 'image/png');
      if (!/^image\/(png|jpeg|webp|gif)$/.test(mime)) return;
      const alt = (image && image.alt) || 'AI 生成的图片';
      const data = String((image && image.data) || '');
      const key = String((image && image.id) || ((message && message.id) || '') + ':' + index);
      let src = '';
      if (data) src = 'data:' + mime + ';base64,' + data;
      else if (image && image.id) {
        const cached = ui.images.get(key);
        if (cached && cached.url) src = cached.url;
        else if (!cached) {
          ui.images.set(key, { loading: true });
          requestImage(image, key);
        }
      }
      if (!src) {
        const cached = ui.images.get(key);
        if (cached && cached.error) box.append(el('div', '图片加载失败：' + cached.error, 'msg-img-pending error'));
        else box.append(el('div', '图片加载中…', 'msg-img-pending'));
        return;
      }
      const img = el('img', undefined, 'msg-img');
      img.src = src;
      img.alt = alt;
      img.title = '点击放大查看';
      img.onclick = () => openImagePreview(src, img.alt);
      box.append(img);
    });
    return box;
  }

  async function requestAsset(kind, artifact, key) {
    const sessionId = ui.session && ui.session.id;
    try {
      let offset = 0;
      let data = '';
      let mime = artifact.mime || (kind === 'video' ? 'video/mp4' : 'image/png');
      let title = artifact.title || '';
      for (let i = 0; i < 512; i += 1) {
        const res = await bridge.request('council:asset', { id: artifact.id, sessionId, offset });
        if (!res || res.error) throw new Error((res && res.error) || '读取失败');
        if (res.mime) mime = res.mime;
        if (res.title) title = res.title;
        data += String(res.data || '');
        if (res.next === undefined || res.next === null || res.next < 0) break;
        offset = Number(res.next) || 0;
      }
      if (!data) throw new Error(kind === 'html' ? 'HTML 为空' : '媒体为空');
      if (kind === 'html') ui.assets.set(key, { text: data, title });
      else ui.assets.set(key, { url: 'data:' + mime + ';base64,' + data });
    } catch (err) {
      ui.assets.set(key, { error: C.errorText(err) });
    }
    render();
  }

  function videoGallery(videos, message) {
    const box = el('div', undefined, 'msg-videos');
    videos.forEach((video, index) => {
      const mime = String((video && video.mime) || 'video/mp4');
      if (!/^video\/(mp4|webm|quicktime|ogg)$/.test(mime)) return;
      const data = String((video && video.data) || '');
      const key = String((video && video.id) || ((message && message.id) || '') + ':v' + index);
      let src = '';
      if (data) src = 'data:' + mime + ';base64,' + data;
      else if (video && video.id) {
        const cached = ui.assets.get(key);
        if (cached && cached.url) src = cached.url;
        else if (!cached) {
          ui.assets.set(key, { loading: true });
          requestAsset('video', video, key);
        }
      }
      if (!src) {
        const cached = ui.assets.get(key);
        if (cached && cached.error) box.append(el('div', '视频加载失败：' + cached.error, 'msg-asset-pending error'));
        else box.append(el('div', '视频加载中…', 'msg-asset-pending'));
        return;
      }
      const node = el('video', undefined, 'msg-video');
      node.controls = true;
      node.playsInline = true;
      node.preload = 'metadata';
      node.src = src;
      if (video && video.alt) node.title = video.alt;
      box.append(node);
    });
    return box;
  }

  function htmlArtifacts(htmls, message) {
    const box = el('div', undefined, 'msg-htmls');
    htmls.forEach((artifact, index) => {
      if (!artifact || String(artifact.kind || 'html') !== 'html') return;
      const key = String((artifact && artifact.id) || ((message && message.id) || '') + ':h' + index);
      let source = String((artifact && artifact.source) || '');
      let title = (artifact && artifact.title) || '交互式 HTML';
      if (!source && artifact && artifact.id) {
        const cached = ui.assets.get(key);
        if (cached && cached.text) {
          source = cached.text;
          title = cached.title || title;
        } else if (!cached) {
          ui.assets.set(key, { loading: true });
          requestAsset('html', artifact, key);
        }
      }
      const card = el('div', undefined, 'msg-html');
      const head = el('div', undefined, 'msg-html-head');
      head.append(el('span', title, 'msg-html-title'));
      if (source) {
        const expand = button('放大', 'msg-html-expand', () => openHtmlPreview(source, title));
        expand.title = '放大预览';
        head.append(expand);
      }
      card.append(head);
      if (!source) {
        const cached = ui.assets.get(key);
        if (cached && cached.error) card.append(el('div', '预览加载失败：' + cached.error, 'msg-asset-pending error'));
        else card.append(el('div', '交互预览加载中…', 'msg-asset-pending'));
        box.append(card);
        return;
      }
      // 必须沙箱隔离：不授予 allow-same-origin，避免 AI 生成的脚本碰到面板 DOM 和桥
      const frame = el('iframe', undefined, 'msg-html-frame');
      frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-downloads allow-pointer-lock allow-popups');
      frame.setAttribute('referrerpolicy', 'no-referrer');
      frame.setAttribute('title', title);
      frame.srcdoc = source;
      card.append(frame);
      box.append(card);
    });
    return box;
  }

  function openHtmlPreview(source, title) {
    const overlay = el('div', undefined, 'html-preview');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', title || '交互预览');
    const box = el('div', undefined, 'html-preview-box');
    const head = el('div', undefined, 'html-preview-head');
    head.append(el('span', title || '交互式 HTML', 'html-preview-title'));
    const closeBtn = button('关闭', 'html-preview-close', () => close());
    head.append(closeBtn);
    const frame = el('iframe', undefined, 'html-preview-frame');
    frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-downloads allow-pointer-lock allow-popups');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.setAttribute('title', title || '交互式 HTML');
    frame.srcdoc = source;
    box.append(head, frame);
    const close = () => {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
    };
    const onKey = event => {
      if (event.key === 'Escape') close();
    };
    overlay.onclick = event => {
      if (event.target === overlay) close();
    };
    document.addEventListener('keydown', onKey);
    overlay.append(box);
    document.body.append(overlay);
  }

  function openImagePreview(src, alt) {
    const overlay = el('div', undefined, 'img-preview');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', alt || '图片预览');
    const img = el('img');
    img.src = src;
    img.alt = alt || '';
    const close = () => {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
    };
    const onKey = event => {
      if (event.key === 'Escape') close();
    };
    overlay.onclick = close;
    document.addEventListener('keydown', onKey);
    overlay.append(img);
    document.body.append(overlay);
  }

  function typingRow(memberId) {
    const member = memberOf(memberId);
    const row = el('div', undefined, 'msg');
    const avatar = el('div', member.initial, 'avatar');
    avatar.style.setProperty('--c', member.color);
    const wrap = el('div', undefined, 'bubble-wrap');
    const meta = el('div', undefined, 'meta');
    meta.append(el('span', member.name, 'name'));
    meta.append(el('span', '正在思考…'));
    wrap.append(meta);
    const bubble = el('div', undefined, 'bubble typing');
    bubble.append(el('i'), el('i'), el('i'));
    wrap.append(bubble);
    row.append(avatar, wrap);
    return row;
  }

  function summaryCard(session) {
    const card = el('div', undefined, 'summary-card');
    const head = el('div', undefined, 'summary-head');
    const titleWrap = el('div', undefined, 'summary-title');
    titleWrap.append(el('div', '决策摘要', 'summary-eyebrow'));
    titleWrap.append(el('h3', '由 ' + (memberOf(session.summaryBy).name || 'AI') + ' 整理'));
    if (summaryStale(session)) titleWrap.append(el('div', '有新内容，建议重新总结一次', 'summary-stale'));
    head.append(titleWrap);
    const actions = el('div', undefined, 'summary-actions');
    const copy = button('复制', '', () => copyText(session.summary));
    copy.title = '复制总结';
    actions.append(copy);
    head.append(actions);
    card.append(head);

    const sections = C.summarySections(session.summary);
    const filled = C.SUMMARY_HEADINGS.filter(h => sections[h]);
    if (!filled.length) {
      const body = el('div', undefined, 'body');
      body.append(renderMarkdown(session.summary));
      card.append(body);
      return card;
    }
    for (const heading of filled) {
      const section = el('div', undefined, 'summary-section');
      section.append(el('div', heading, 'summary-h'));
      const body = el('div', undefined, 'body');
      body.append(renderMarkdown(sections[heading]));
      section.append(body);
      card.append(section);
    }
    return card;
  }

  function renderStatus() {
    const box = $('status');
    box.replaceChildren();
    const status = ui.status || {};
    for (const member of ui.members.length ? ui.members : C.MEMBERS) {
      const item = el('span', undefined, 'member');
      const dotClass = ui.demo ? 'demo' : connectionDot(member);
      const dot = el('span', undefined, 'dot ' + dotClass);
      const asked = askedOf(member.id);
      const label = ui.demo ? member.name : member.name + (connectionDot(member) === 'ok' || connectionDot(member) === 'api' ? '' : ' · ' + memberStatusText(member));
      item.append(dot, el('span', label));
      item.title = member.name + ' · ' + memberStatusText(member) + ' · 已问 ' + asked + ' 次';
      box.append(item);
    }
    box.append(el('span', undefined, 'grow'));

    const progress = el('span', undefined, 'progress');
    if (status.running && status.current) {
      progress.textContent = (status.current.summary ? '正在总结' : '正在回答') + ' · ' + status.current.name;
    } else if (status.running) {
      progress.textContent = '正在跑…';
    } else if (ui.session) {
      const asked = C.MEMBER_IDS.reduce((sum, id) => sum + askedOf(id), 0);
      progress.textContent = '已问 ' + asked + ' 次';
    } else {
      progress.textContent = ui.demo ? '离线演示' : '就绪';
    }
    box.append(progress);
  }

  function renderComposer() {
    const status = ui.status || {};
    const busy = !!status.running;
    const box = $('targets');
    box.replaceChildren();
    const target = targetId();
    const ids = activeIds();
    for (const id of ids) {
      const member = memberOf(id);
      const node = el('button', undefined, 'target');
      node.type = 'button';
      node.dataset.id = id;
      const shortcut = '⌘' + (ids.indexOf(id) + 1);
      node.title = '点一下＝把这句话发给 ' + member.name + '（' + shortcut + '）';
      node.setAttribute('aria-label', node.title);
      node.setAttribute('aria-pressed', String(id === target));
      node.style.setProperty('--c', member.color);
      if (id === target) node.classList.add('on');
      if (busy && ui.typing.has(id)) node.classList.add('working');
      node.disabled = busy;

      const av = el('span', member.initial, 'av');
      av.style.setProperty('--c', member.color);
      node.append(av);
      node.onclick = () => ask(id);
      box.append(node);
    }

    $('btn-stop').hidden = !busy;
    $('btn-stop').disabled = !busy;
    $('btn-export').disabled = !ui.session || !ui.session.messages.length;

    const input = $('input');
    if (input.placeholder !== '写一句问题…') input.placeholder = '写一句问题…';
  }

  function renderLoginCard() {
    const card = $('login-card');
    card.replaceChildren();
    if (ui.demo) {
      card.hidden = true;
      return;
    }
    const webMembers = (ui.members.length ? ui.members : C.MEMBERS).filter(m => m.mode !== 'api');
    const pending = webMembers.filter(m => ui.connection[m.id] !== 'web-logged-in');
    if (!pending.length) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    const text = el('div', undefined, 'grow');
    const names = pending.map(m => memberOf(m.id).name).join('、');
    text.append(el('strong', pending.length === 3 ? '网页模式还没确认登录' : '还有 ' + pending.length + ' 家待确认登录'));
    text.append(
      el(
        'span',
        names + ' 在 Orca 浏览器里登录一次即可，登录态留在 Orca 自己身上。',
        'banner-detail'
      )
    );
    card.append(text);
    card.append(button('打开登录页', 'primary', openLogin));
    card.append(button('检查连接', '', probeAll));
  }

  /* ------------------------------------------------------------------ *
   * 抽屉
   * ------------------------------------------------------------------ */

  function openDrawer(tab) {
    ui.drawer = 'open';
    ui.drawerTab = tab || 'history';
    $('drawer').hidden = false;
    $('backdrop').hidden = false;
    $('tab-history').classList.toggle('on', ui.drawerTab === 'history');
    $('tab-settings').classList.toggle('on', ui.drawerTab === 'settings');
    if (ui.drawerTab === 'history') refreshHistory().then(renderHistory);
    else renderSettings();
  }

  function closeDrawer() {
    ui.drawer = null;
    $('drawer').hidden = true;
    $('backdrop').hidden = true;
  }

  async function refreshHistory() {
    try {
      const result = await bridge.request('council:history:list', {});
      ui.history = result.items || [];
    } catch (err) {
      toast('读取历史失败：' + C.errorText(err));
      ui.history = [];
    }
  }

  function renderHistory() {
    const body = $('drawer-body');
    body.replaceChildren();
    if (!ui.history.length) {
      body.append(el('p', '还没有历史讨论。', 'note'));
      body.append(
        button('新讨论', 'primary', () => {
          closeDrawer();
          newDiscussion();
        })
      );
      return;
    }
    for (const item of ui.history) {
      const isCurrent = !!(ui.session && ui.session.id === item.id);
      const row = el('div', undefined, 'hist-item' + (isCurrent ? ' on' : ''));
      const main = el('div', undefined, 'main');
      main.onclick = () => openHistory(item.id);
      const title = el('div', undefined, 'hist-title');
      title.append(el('span', item.title || '未命名讨论'));
      if (item.hasSummary) title.append(el('span', '已总结', 'hist-badge'));
      main.append(title);
      const who = (item.members || []).map(id => memberOf(id).name).join('、');
      main.append(el('div', '已问 ' + (item.asks || 0) + ' 次 · ' + (item.messages || 0) + ' 条 · ' + who, 'hist-sub'));
      main.append(el('div', dayTime(item.updated), 'hist-sub'));
      row.append(main);
      row.append(
        button('删除', 'ghost del', async event => {
          event.stopPropagation();
          if (!window.confirm('删除这条本地记录？导出过的 Markdown 不受影响。')) return;
          try {
            const result = await bridge.request('council:history:delete', { id: item.id });
            ui.history = result.items || ui.history.filter(x => x.id !== item.id);
            if (ui.session && ui.session.id === item.id) {
              ui.session = null;
              ui.draft = true;
              ui.target = '';
            }
            render();
            renderHistory();
            toast('已删除');
          } catch (err) {
            toast('删除失败：' + C.errorText(err));
          }
        })
      );
      body.append(row);
    }
  }

  async function openHistory(id) {
    try {
      const result = await bridge.request('council:history:get', { id });
      if (result.error) return toast(result.error);
      ui.session = result.session;
      ui.draft = false;
      ui.target = C.preselect(result.session) || '';
      closeDrawer();
      render();
    } catch (err) {
      toast('打开失败：' + C.errorText(err));
    }
  }

  function renderSettings() {
    const body = $('drawer-body');
    body.replaceChildren();
    const openSet = ui.openSettings || (ui.openSettings = new Set());
    body.append(
      el(
        'p',
        '网页模式在 Orca 自带浏览器里操作已登录账号，插件不读取 Cookie；API 模式走官方接口，密钥只存 Orca 加密存储。',
        'note'
      )
    );
    for (const member of C.MEMBERS) {
      const cfg = (ui.config.members && ui.config.members[member.id]) || { mode: 'web', model: member.api.model };
      const block = document.createElement('details');
      block.className = 'setting';
      block.open = openSet.has(member.id);
      block.addEventListener('toggle', () => {
        if (block.open) openSet.add(member.id);
        else openSet.delete(member.id);
      });

      const head = document.createElement('summary');
      head.className = 'head';
      const avatar = el('div', member.initial, 'avatar');
      avatar.style.setProperty('--c', member.color);
      head.append(
        avatar,
        el('span', member.name, 'name'),
        el('span', memberStatusText({ ...member, mode: cfg.mode }), 'state'),
        el('span', '▸', 'chevron')
      );
      block.append(head);

      const settingBody = el('div', undefined, 'setting-body');

      const modeLabel = el('label', '回答方式');
      const mode = el('select');
      for (const [value, text] of [
        ['web', '网页（Orca 浏览器里的账号）'],
        ['api', 'API（官方接口，按量计费）']
      ]) {
        const option = el('option', text);
        option.value = value;
        option.selected = cfg.mode === value;
        mode.append(option);
      }
      mode.onchange = () => saveMember(member.id, { mode: mode.value });
      modeLabel.append(mode);
      settingBody.append(modeLabel);

      const modelLabel = el('label', '模型 ID / 接入点');
      const model = el('input', undefined);
      model.type = 'text';
      model.value = cfg.model || '';
      model.placeholder = member.id === 'doubao' ? '火山方舟推理接入点，如 ep-2026…' : member.api.model;
      model.onchange = () => saveMember(member.id, { model: model.value.trim() });
      modelLabel.append(model);
      settingBody.append(modelLabel);

      const keyLabel = el('label', 'API Key（留空表示不变）');
      const key = el('input');
      key.type = 'password';
      key.autocomplete = 'off';
      key.placeholder = '只在 API 模式用到';
      const keyRow = el('div', undefined, 'row');
      keyRow.append(
        key,
        button('保存', '', async () => {
          const value = key.value.trim();
          if (!value) return toast('没填密钥');
          key.value = '';
          await saveMember(member.id, { mode: 'api', apiKey: value });
          toast(member.name + ' 的密钥已保存到 Orca');
        })
      );
      keyRow.append(
        button('清除', 'ghost danger', async () => {
          if (!window.confirm('清除 ' + member.name + ' 的 API Key？')) return;
          await saveMember(member.id, { apiKey: '' });
          toast(member.name + ' 的密钥已清除');
        })
      );
      keyLabel.append(keyRow);
      settingBody.append(keyLabel);
      block.append(settingBody);
      body.append(block);
    }

    const actions = el('div', undefined, 'settings-actions');
    const loginBtn = button('打开登录页', 'primary', openLogin);
    loginBtn.disabled = ui.loginPending;
    loginBtn.textContent = ui.loginPending ? '正在打开…' : '打开登录页';
    const probeBtn = button('检查连接', '', probeAll);
    probeBtn.disabled = ui.probePending;
    probeBtn.textContent = ui.probePending ? '检查中…' : '检查连接';
    actions.append(loginBtn, probeBtn);
    body.append(actions);
    if (ui.settingsNotice) {
      const notice = el('div', ui.settingsNotice, 'settings-notice');
      notice.setAttribute('role', 'status');
      body.append(notice);
    }

    const hasProbe = ui.probeRunning || Object.keys(ui.probe || {}).length > 0;
    if (hasProbe) {
      const list = el('div', undefined, 'probe-list');
      list.append(el('div', '连接检查', 'probe-title'));
      for (const member of C.MEMBERS) {
        const result = ui.probe && ui.probe[member.id];
        const row = el('div', undefined, 'probe-row');
        const dotClass = result ? probeDot(result.status) : ui.probeRunning ? 'warn' : 'warn';
        row.append(el('span', undefined, 'dot ' + dotClass), el('span', member.name, 'probe-name'));
        const label = result ? probeStatusText(result) : ui.probeRunning ? '检查中…' : '尚未检查';
        row.append(el('span', label, 'probe-state'));
        if (result && result.at) row.append(el('span', clock(Date.parse(result.at)), 'probe-time'));
        if (result) {
          const detail = result.note || result.reply || '';
          if (detail) row.title = String(detail).slice(0, 300);
        }
        list.append(row);
      }
      if (ui.probeRunning) list.append(el('div', '结果会一条一条出现在这里，不需要跳转标签页。', 'probe-hint'));
      body.append(list);
    }

    const risk = el('div', undefined, 'note');
    risk.append(el('strong', '封号风险：'));
    risk.append(
      el(
        'span',
        '网页模式是在你已登录的账号上自动发消息，属于账号自动化，可能触发风控或违反站点条款。手动一家一家问能显著降低频率，但风险不为零；不想承担就把该家切到 API 模式，或用单独的账号登录。'
      )
    );
    body.append(risk);
    body.append(el('div', '导出目录：' + ((ui.config && ui.config.downloads) || '~/Downloads'), 'note'));
    body.append(el('div', '浏览器：登录和发消息都在 Orca 自带浏览器的标签页里进行，插件不读 Cookie。', 'note'));
    body.append(el('div', '隐私：会话只存在本机 JSON 里；内容只发给三家站点或你自己填的 API，不发往别处。', 'note'));
  }

  async function saveMember(id, patch) {
    try {
      const result = await bridge.request('council:config', Object.assign({ memberId: id }, patch));
      if (result.error) return toast(result.error);
      if (result.members) {
        ui.members = result.members;
        syncConnections();
      }
      if (result.config && result.config.members) ui.config.members = result.config.members;
      render();
    } catch (err) {
      toast('保存失败：' + C.errorText(err));
    }
  }

  function syncConnections() {
    ui.connection = {};
    for (const member of ui.members) ui.connection[member.id] = member.connection;
  }

  /* ------------------------------------------------------------------ *
   * 动作
   * ------------------------------------------------------------------ */

  async function ask(memberId) {
    const id = String(memberId || '');
    const member = C.MEMBER_BY_ID[id];
    if (!member) return;
    if ((ui.status || {}).running) return toast('还有一家在回答，等它说完再问下一家');
    const input = $('input');
    const text = input.value.trim();
    ui.target = id;

    if (!text) {
      render();
      focusInput();
      return toast('已选中 ' + member.name + '，写一句后回车发送');
    }

    input.value = '';
    autoGrow();
    render();
    const needsTitle =
      !ui.session ||
      (!ui.session.messages.length && (!ui.session.title || ui.session.title === '新讨论'));
    const payload = { memberId: id, text };
    if (ui.session) payload.sessionId = ui.session.id;
    if (needsTitle) payload.title = text.length > 90 ? text.slice(0, 90) + '…' : text;
    try {
      const result = await bridge.request('council:ask', payload);
      if (result.error) {
        toast(result.error);
        input.value = text;
        autoGrow();
        return;
      }
      if (result.session) {
        ui.session = result.session;
        ui.draft = false;
      }
      render();
    } catch (err) {
      toast('发送失败：' + C.errorText(err));
      input.value = text;
      autoGrow();
    }
  }

  async function note() {
    if ((ui.status || {}).running) return toast('还有一家在回答，等它说完再插话');
    const input = $('input');
    const text = input.value.trim();
    if (!text) {
      focusInput();
      return toast('先写一句你自己的判断或补充');
    }
    input.value = '';
    autoGrow();
    try {
      const result = await bridge.request('council:note', { text });
      if (result.error) {
        toast(result.error);
        input.value = text;
        autoGrow();
        return;
      }
      if (result.session) {
        ui.session = result.session;
        ui.draft = false;
      }
      render();
    } catch (err) {
      toast('记录失败：' + C.errorText(err));
    }
  }

  async function summarize(memberId) {
    if (!ui.session) return toast('还没有可总结的讨论');
    const id = memberId || defaultSummarizer();
    try {
      const result = await bridge.request('council:summarize', { memberId: id });
      if (result.error) toast(result.error);
      else toast('正在由 ' + memberOf(id).name + ' 总结…');
    } catch (err) {
      toast('总结失败：' + C.errorText(err));
    }
  }

  async function retry(memberId) {
    if (!ui.session) return;
    try {
      const result = await bridge.request('council:retry', { memberId });
      if (result.error) toast(result.error);
    } catch (err) {
      toast('重试失败：' + C.errorText(err));
    }
  }

  async function exportMarkdown() {
    if (!ui.session) return toast('还没有可导出的讨论');
    try {
      const result = await bridge.request('council:export', { sessionId: ui.session.id });
      if (result.error) toast(result.error);
      else toast('已导出：' + result.path);
    } catch (err) {
      toast('导出失败：' + C.errorText(err));
    }
  }

  async function stop() {
    try {
      const result = await bridge.request('council:stop', {});
      toast(result.stopped ? '已停止' : '当前没有在跑');
    } catch (err) {
      toast('停止失败：' + C.errorText(err));
    }
  }

  async function newDiscussion() {
    if (ui.status && ui.status.running) {
      try {
        await bridge.request('council:stop', {});
      } catch {
        /* 停不下来也继续新建 */
      }
    }
    ui.typing.clear();
    ui.current = null;
    ui.target = '';
    $('title').value = '';
    $('input').value = '';
    autoGrow();
    try {
      const result = await bridge.request('council:session:new', {});
      if (result.error) {
        toast(result.error);
        return;
      }
      ui.session = result.session || null;
      ui.draft = false;
      if (result.session) {
        const again = await bridge.request('council:status', {});
        if (again.status) ui.status = again.status;
        if (again.members) {
          ui.members = again.members;
          syncConnections();
        }
      }
    } catch (err) {
      toast('新建失败：' + C.errorText(err));
    }
    render();
    focusInput();
  }

  function setSettingsNotice(text) {
    ui.settingsNotice = String(text || '');
    if (ui.drawer === 'open' && ui.drawerTab === 'settings') renderSettings();
  }

  async function openLogin() {
    if (ui.loginPending) return;
    ui.loginPending = true;
    setSettingsNotice('正在打开三家登录页…');
    toast('正在打开三家登录页…');
    try {
      const result = await bridge.request('council:login', {});
      if (result.error) {
        setSettingsNotice('打开登录页失败：' + result.error);
        toast('打开失败：' + result.error);
      } else if (result.opened) {
        const count = Array.isArray(result.tabs) ? result.tabs.length : 3;
        setSettingsNotice('已打开 ' + count + ' 个登录标签页；登录完成后回到面板点「检查连接」。');
        toast('已打开 ' + count + ' 个登录标签页，登录完成后回来点「检查连接」。');
      } else {
        setSettingsNotice('没有打开任何登录页，请稍后重试。');
        toast('没有打开任何登录页，请稍后重试。');
      }
    } catch (err) {
      setSettingsNotice('打开登录页失败：' + C.errorText(err));
      toast('打开失败：' + C.errorText(err));
    } finally {
      ui.loginPending = false;
      if (ui.drawer === 'open' && ui.drawerTab === 'settings') renderSettings();
    }
  }

  async function probeAll() {
    if (ui.probePending) return;
    ui.probePending = true;
    ui.probeRunning = true;
    ui.probe = {};
    setSettingsNotice('正在检查三家登录状态…结果会显示在这里。');
    toast('正在检查三家登录状态…');
    try {
      const result = await bridge.request('council:probe', {});
      if (result.error) {
        ui.probeRunning = false;
        setSettingsNotice('检查失败：' + result.error);
        toast('检查失败：' + result.error);
      } else if (result.busy) {
        setSettingsNotice('已经在检查中，结果会显示在这里。');
        toast('正在检查中…');
      } else if (ui.probeRunning) {
        setSettingsNotice('正在检查；结果会一条一条出现在下面。');
      }
    } catch (err) {
      ui.probeRunning = false;
      setSettingsNotice('检查失败：' + C.errorText(err));
      toast('检查失败：' + C.errorText(err));
    } finally {
      ui.probePending = false;
      if (ui.drawer === 'open' && ui.drawerTab === 'settings') renderSettings();
    }
  }

  async function saveTitle() {
    if (!ui.session) return;
    const title = $('title').value.trim();
    if (!title || title === ui.session.title) return;
    ui.session.title = title;
    try {
      await bridge.request('council:config', { title });
    } catch (err) {
      toast('标题保存失败：' + C.errorText(err));
    }
  }

  async function refreshStatus() {
    try {
      const result = await bridge.request('council:status', {});
      const next = result.session === undefined ? ui.session : result.session;
      if (ui.session && next && ui.session.id !== next.id) ui.target = '';
      if (!ui.draft) ui.session = next;
      if (result.status) {
        ui.status = result.status;
        ui.probeRunning = !!result.status.probing;
      }
      if (result.members) {
        ui.members = result.members;
        syncConnections();
      }
      if (result.config) ui.config = result.config;
      if (result.history) ui.history = result.history;
      if (result.probe) {
        ui.probe = Object.assign({}, result.probe);
        for (const [site, info] of Object.entries(result.probe)) {
          if (info && info.status) {
            ui.connection[site] =
              info.status === 'logged-in'
                ? 'web-logged-in'
                : info.status === 'not-logged-in'
                  ? 'web-not-logged-in'
                  : info.status === 'blocked'
                    ? 'web-blocked'
                    : ui.connection[site];
          }
        }
      }
    } catch (err) {
      toast('连接主进程失败：' + C.errorText(err));
    }
  }

  /* ------------------------------------------------------------------ *
   * 事件流
   * ------------------------------------------------------------------ */

  function applyEvent(event) {
    if (!event || !event.type) return;
    switch (event.type) {
      case 'state': {
        if (event.session !== undefined && !ui.draft) {
          if (ui.session && event.session && ui.session.id !== event.session.id) ui.target = '';
          ui.session = event.session;
        }
        if (event.status) {
          ui.status = event.status;
          if (event.status.current) {
            ui.current = event.status.current;
            ui.typing.add(event.status.current.member);
          } else {
            ui.current = null;
            if (!event.status.running) ui.typing.clear();
          }
        }
        render();
        return;
      }
      case 'session': {
        if (!ui.draft) {
          if (ui.session && event.session && ui.session.id !== event.session.id) ui.target = '';
          ui.session = event.session;
        }
        render();
        return;
      }
      case 'message': {
        if (!ui.session || !event.message) return;
        if (!ui.session.messages.some(m => m.id === event.message.id)) ui.session.messages.push(event.message);
        if (event.message.to) ui.target = event.message.to;
        render();
        return;
      }
      case 'member-start': {
        ui.typing.add(event.member);
        ui.current = { member: event.member, name: event.name, round: event.round };
        ui.status.running = true;
        render();
        return;
      }
      case 'member-done':
      case 'member-error': {
        ui.typing.delete(event.member);
        if (ui.current && ui.current.member === event.member) ui.current = null;
        if (ui.session) {
          const exists = event.messageId && ui.session.messages.some(m => m.id === event.messageId);
          if (!exists) {
            const text = event.type === 'member-done' ? event.text : event.error;
            const images = event.type === 'member-done' && Array.isArray(event.images) ? event.images : [];
            const videos = event.type === 'member-done' && Array.isArray(event.videos) ? event.videos : [];
            const htmls = event.type === 'member-done' && Array.isArray(event.htmls) ? event.htmls : [];
            const last = ui.session.messages[ui.session.messages.length - 1];
            const same = last && last.role === 'assistant' && last.from === event.member && last.round === event.round;
            if (same) {
              last.text = text;
              last.error = event.type === 'member-error';
              if (images.length) last.images = images;
              else delete last.images;
              if (videos.length) last.videos = videos;
              else delete last.videos;
              if (htmls.length) last.htmls = htmls;
              else delete last.htmls;
            } else {
              C.addAssistant(ui.session, event.member, text, {
                round: event.round,
                error: event.type === 'member-error',
                images,
                videos,
                htmls
              });
            }
          }
        }
        render();
        return;
      }
      case 'summary-start': {
        ui.typing.add(event.member);
        ui.current = { member: event.member, name: event.name, summary: true };
        render();
        return;
      }
      case 'summary': {
        ui.typing.delete(event.member);
        ui.current = null;
        if (ui.session) {
          ui.session.summary = event.text;
          ui.session.summaryBy = event.member;
        }
        render();
        return;
      }
      case 'summary-error': {
        ui.typing.delete(event.member);
        toast(event.name + ' 总结失败：' + event.error);
        render();
        return;
      }
      case 'export': {
        toast('已导出：' + event.path);
        return;
      }
      case 'probe-start': {
        ui.probeRunning = true;
        if (ui.drawer === 'open' && ui.drawerTab === 'settings') renderSettings();
        return;
      }
      case 'probe': {
        const result = event.result || {};
        if (result.site) ui.probe = Object.assign({}, ui.probe, { [result.site]: result });
        ui.probeRunning = true;
        ui.connection[result.site] =
          result.status === 'logged-in'
            ? 'web-logged-in'
            : result.status === 'not-logged-in'
              ? 'web-not-logged-in'
              : result.status === 'blocked'
                ? 'web-blocked'
                : ui.connection[result.site];
        const name = memberOf(result.site).name;
        const labels = {
          'logged-in': '已登录',
          'not-logged-in': '未登录',
          blocked: '被人机验证拦住',
          'not-open': '标签页未打开',
          'selector-missing': '页面找不到输入框（可能改版）',
          error: '检查出错',
          demo: '离线演示'
        };
        toast(name + '：' + (labels[result.status] || result.status) + (result.reply ? ' · ' + result.reply.slice(0, 40) + '…' : ''));
        render();
        return;
      }
      case 'probe-done': {
        for (const [site, result] of Object.entries(event.results || {})) {
          ui.probe = Object.assign({}, ui.probe, { [site]: result });
          if (result.status === 'logged-in') ui.connection[site] = 'web-logged-in';
        }
        ui.probeRunning = false;
        const summary = Object.entries(event.results || {})
          .map(([site, result]) => memberOf(site).name + '：' + probeStatusText(result))
          .join('；');
        setSettingsNotice(summary ? '检查完成：' + summary : '检查完成。');
        render();
        return;
      }
      case 'error': {
        toast('出错了：' + event.error);
        ui.typing.clear();
        ui.current = null;
        render();
        return;
      }
      case 'stopped':
      case 'done': {
        ui.typing.clear();
        ui.current = null;
        render();
        refreshStatus().then(render);
        return;
      }
      default:
        return;
    }
  }

  /* ------------------------------------------------------------------ *
   * 绑定
   * ------------------------------------------------------------------ */

  const input = $('input');
  let composing = false;
  let imeRefreshPending = false;
  let suppressFocusin = false;
  let windowBlurred = false;
  let inputFocusedBeforeBlur = false;
  let pointerStartedOnInput = false;
  let lastImeRefresh = 0;

  function autoGrow() {
    input.style.height = 'auto';
    input.style.height = Math.min(140, input.scrollHeight) + 'px';
  }

  /*
   * macOS + Chromium 在焦点从别的输入框 / 浏览器页面 / 其他窗口回到 iframe 的 textarea 时，
   * 可能留下一个旧的 NSTextInputContext（Orca 终端也是用「blur → 下一帧 refocus」修的，见
   * Orca #43235 / #6417）。表现就是光标在输入框里，但输入法卡在英文，焦点挪走再回来才好。
   * 这里在必要时故意重建一次原生输入上下文，并保留原来的光标选区。
   */
  const nextFrame = cb => {
    if (typeof window.requestAnimationFrame === 'function') return window.requestAnimationFrame(cb);
    return setTimeout(cb, 16);
  };

  function refreshImeContext(options) {
    const opt = options || {};
    if (imeRefreshPending || composing) return;
    if (Date.now() - lastImeRefresh < 160) return;
    const active = document.activeElement;
    if (active !== input && !(opt.refocus && (!active || active === document.body))) return;
    let start = null;
    let end = null;
    try {
      start = input.selectionStart;
      end = input.selectionEnd;
    } catch {}
    imeRefreshPending = true;
    lastImeRefresh = Date.now();
    try { input.blur(); } catch {}
    nextFrame(() => {
      imeRefreshPending = false;
      const now = document.activeElement;
      // 如果这一帧里用户已经点了面板里的其他控件，绝不抢焦点
      if (now && now !== document.body && now !== document.documentElement && now !== input) return;
      suppressFocusin = true;
      try { window.focus(); } catch {}
      try {
        input.focus({ preventScroll: true });
      } catch {
        try { input.focus(); } catch {}
      }
      try {
        if (start != null && end != null) input.setSelectionRange(start, end);
      } catch {}
      setTimeout(() => { suppressFocusin = false; }, 0);
    });
  }

  /* 让焦点在下一拍落回输入框，并确保 Orca 面板的 iframe 拿到键盘/输入法焦点 */
  function focusInput() {
    const run = () => {
      if (document.activeElement === input) {
        refreshImeContext();
        return;
      }
      try { window.focus(); } catch {}
      try { input.focus({ preventScroll: true }); } catch { input.focus(); }
    };
    if (document.activeElement === input) run();
    else setTimeout(run, 0);
  }

  // 输入法组合期间不改 DOM/高度，避免打断中文输入
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; autoGrow(); });

  // 焦点从别的输入框 / 页面 / 应用回到输入框：重建一次输入上下文
  document.addEventListener(
    'focusin',
    event => {
      if (event.target !== input || suppressFocusin || imeRefreshPending) return;
      const from = event.relatedTarget;
      const fromField = !!(from && (from.tagName === 'INPUT' || from.tagName === 'TEXTAREA' || from.isContentEditable));
      if (fromField || windowBlurred || !from) {
        windowBlurred = false;
        refreshImeContext();
      }
    },
    true
  );

  // 已经聚焦在输入框里但输入法卡英文时，再点一下输入框也能重建
  input.addEventListener('pointerdown', () => {
    pointerStartedOnInput = document.activeElement === input;
    try { window.focus(); } catch {}
  });
  input.addEventListener('pointerup', () => {
    if (pointerStartedOnInput && document.activeElement === input) refreshImeContext();
  });

  window.addEventListener('blur', () => {
    windowBlurred = true;
    inputFocusedBeforeBlur = document.activeElement === input;
  });
  window.addEventListener('focus', () => {
    if (!windowBlurred) return;
    windowBlurred = false;
    const active = document.activeElement;
    if (active === input || (inputFocusedBeforeBlur && (!active || active === document.body))) {
      refreshImeContext({ refocus: true });
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && document.activeElement === input) refreshImeContext();
  });

  $('btn-stop').onclick = stop;
  $('btn-export').onclick = exportMarkdown;
  $('btn-new').onclick = newDiscussion;
  $('btn-history').onclick = () => openDrawer('history');
  $('btn-settings').onclick = () => openDrawer('settings');
  $('drawer-close').onclick = closeDrawer;
  $('backdrop').onclick = closeDrawer;
  $('tab-history').onclick = () => {
    ui.drawerTab = 'history';
    openDrawer('history');
  };
  $('tab-settings').onclick = () => {
    ui.drawerTab = 'settings';
    openDrawer('settings');
  };

  $('title').addEventListener('change', saveTitle);
  $('title').addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      $('title').blur();
    }
  });

  input.addEventListener('input', event => {
    if (composing || (event && event.isComposing)) return;
    autoGrow();
  });
  input.addEventListener('keydown', event => {
    if (event.isComposing || composing || event.keyCode === 229 || event.which === 229) return;
    // ⌘1/2/3（Windows 上是 Ctrl+1/2/3）：跳过鼠标，直接发给对应一家
    if ((event.metaKey || event.ctrlKey || event.altKey) && ['1', '2', '3'].includes(event.key)) {
      const id = activeIds()[Number(event.key) - 1];
      if (id) {
        event.preventDefault();
        ask(id);
      }
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      const target = targetId();
      if (!target) {
        toast('先点下面一个名字：把这句话发给 ChatGPT、Gemini 还是豆包？');
        const first = $('targets').querySelector('.target');
        if (first) first.focus();
        return;
      }
      ask(target);
    }
  });

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (ui.drawer) closeDrawer();
  });

  bridge.on('council:event', applyEvent);

  // 记住每个会话的阅读位置（内存 + localStorage 兜底），页面重开/切换回来不会跳回顶部或底部
  let scrollSaveFrame = 0;
  $('messages').addEventListener('scroll', () => {
    if (ui.restoringScroll || scrollSaveFrame) return;
    const schedule = window.requestAnimationFrame || (cb => setTimeout(cb, 50));
    scrollSaveFrame = schedule(() => {
      scrollSaveFrame = 0;
      saveScrollPosition();
    });
  });

  /* ------------------------------------------------------------------ *
   * 启动
   * ------------------------------------------------------------------ */

  (async function boot() {
    if (ui.demo) {
      document.documentElement.dataset.demo = '1';
      toast('离线演示：不联网、不登录。把插件装进 Orca 才会真正调用 AI。');
    }
    // 主进程可能比面板晚就绪（开发模式重载、Orca 冷启动都会这样），失败就再试两次
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await refreshStatus();
      if (ui.members && ui.members.length) break;
      await new Promise(resolve => setTimeout(resolve, 700));
    }
    autoGrow();
    render();
    focusInput();
  })();

  // 暴露给自动化测试（不参与界面逻辑）
  window.__council = { ui, applyEvent, ask, note, render, jsonSafe, remoteBridge, renderMarkdown, summaryStale };
})();
