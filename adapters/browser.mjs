/*
 * 浏览器适配器：驱动 Orca 自带的浏览器标签页。
 *
 * 为什么不用 Playwright + 外部 Chrome：
 *   - Orca 面板没有网络访问，也拿不到别的窗口；
 *   - 外部 Chrome 要借同一个用户配置，反复启停会碰上 profile 锁，
 *     还会因为密码库参数变化让已有登录态失效；
 *   - Orca 内嵌浏览器本身就有完整的自动化命令，登录态存在它自己的持久分区里。
 *
 * 所以这里只做一件事：调用 ORCA 的命令行，在标签页里填字、回车、读回复。
 *
 * 明确不做的事：
 *   - 不调用 `cookie get`，不读取、不导出、不打印任何 Cookie 或 token；
 *   - 不伪造 UA、不绕过人机验证；遇到验证就报 blocked 交给人处理。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, mkdir, copyFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import C from '../council.js';

export const SITES = ['chatgpt', 'gemini', 'doubao'];

export const PROBE_QUESTION = '用一句中文说明：为什么水在 4°C 密度最大';

export function siteConfigPath(root, site) {
  return join(root, 'selectors', site + '.json');
}

export async function loadSiteConfig(root, site) {
  const raw = await readFile(siteConfigPath(root, site), 'utf8');
  const cfg = JSON.parse(raw);
  return Object.assign({ id: site, settleMs: 2500, timeoutMs: 150000 }, cfg);
}

export async function loadAllSiteConfigs(root) {
  const out = {};
  for (const site of SITES) out[site] = await loadSiteConfig(root, site);
  return out;
}

export function resolveCli(env = process.env) {
  return env.ORCA_CLI_COMMAND || 'orca';
}

/* ---------------- 命令行调用 ---------------- */

function errorFromEnvelope(data, fallback) {
  const err = data && data.error ? data.error : null;
  const message = (err && (err.message || err.code)) || fallback || 'Orca CLI 调用失败';
  return Object.assign(new Error(message), {
    code: (err && err.code) || 'CLI_ERROR',
    data: err && err.data
  });
}

export function createCliRunner(options = {}) {
  const cli = options.cli || resolveCli();
  const timeoutMs = options.timeoutMs || 60000;
  const exec = options.exec || promisify(execFile);

  return async function run(args, opts = {}) {
    const argv = args.concat('--json');
    let stdout;
    try {
      const out = await exec(cli, argv, {
        timeout: opts.timeoutMs || timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: opts.env || process.env
      });
      stdout = out.stdout;
    } catch (err) {
      // CLI 把结构化错误写在 stdout 里，退出码非 0；先尝试解析
      const raw = err && (err.stdout || '');
      if (raw) {
        try {
          const data = JSON.parse(raw);
          if (data && data.ok === false) throw errorFromEnvelope(data, err.message);
        } catch (parseErr) {
          if (parseErr && parseErr.code && parseErr.code !== 'CLI_ERROR') throw parseErr;
        }
      }
      const wrapped = Object.assign(
        new Error('Orca CLI 执行失败：' + String((err && err.message) || err).split('\n')[0].slice(0, 200)),
        { code: (err && err.code) === 'ENOENT' ? 'NO_CLI' : 'CLI_SPAWN_FAILED' }
      );
      throw wrapped;
    }
    let data;
    try {
      data = JSON.parse(stdout);
    } catch {
      throw Object.assign(new Error('Orca CLI 返回了非 JSON 输出（可能版本不匹配）'), { code: 'CLI_BAD_OUTPUT' });
    }
    if (data && data.ok === false) throw errorFromEnvelope(data);
    return data && data.result !== undefined ? data.result : data;
  };
}

/* ---------------- 页面脚本 ---------------- */

/*
 * 一段通用脚本：把配置里的选择器翻译成页面状态。
 *
 * 选择器支持两种写法：
 *   - 纯 CSS，例如 [data-testid='to_login_button']
 *   - 文字标记，例如 text=登录 或 button:has-text('登录')
 *     （querySelector 本身不支持按文字选，这里自己做一次短文本匹配，
 *       只认可见、文字不超过 40 字的元素，避免匹配到整块容器）
 *
 * 判断顺序固定为 blocked → loggedOut → loggedIn：
 * 未登录页面上常常也有输入框，只有先确认「登录入口在」才不会把未登录误判成已登录。
 */
export function pageScript(cfg) {
  const spec = JSON.stringify({
    input: cfg.input || [],
    send: cfg.send || [],
    answer: cfg.answer || [],
    busy: cfg.busy || [],
    blocked: (cfg.login && cfg.login.blocked) || [],
    loggedOut: (cfg.login && cfg.login.loggedOut) || [],
    loggedIn: (cfg.login && cfg.login.loggedIn) || [],
    stripPrefix: cfg.stripPrefix || []
  });
  return `(() => {
  const c = ${spec};
  const isVisible = el => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0';
  };
  const textNeedle = s => {
    if (s.startsWith('text=')) return s.slice(5);
    const m = /:has-text\\(['"]([^'"]+)['"]\\)/.exec(s);
    return m ? m[1] : '';
  };
  const baseOf = s => s.replace(/:has-text\\([^)]*\\)/, '') || '*';
  const matches = s => {
    const needle = textNeedle(s);
    if (needle) {
      const base = baseOf(s) === '*' ? 'button,a,[role=button],[role=link],span,div' : baseOf(s);
      try {
        return Array.from(document.querySelectorAll(base)).some(el => {
          const txt = (el.innerText || '').trim();
          return txt && txt.length <= 40 && txt.includes(needle) && isVisible(el);
        });
      } catch (e) { return false; }
    }
    // 同一选择器可能匹配多个节点（例如侧栏里还有一份隐藏的账号入口），
    // 只要有一个可见就算命中；只看第一个节点会把「已登录」误判成缺失。
    try { return Array.from(document.querySelectorAll(s)).some(isVisible); } catch (e) { return false; }
  };
  const anyOf = list => (list || []).some(matches);
  const firstVisible = list => (list || []).find(s => matches(s)) || '';
  const texts = list => {
    for (const s of list || []) {
      if (textNeedle(s)) continue;
      try {
        let list2 = Array.from(document.querySelectorAll(s)).map(n => (n.innerText || '').trim()).filter(Boolean);
        // 有的站点把「XXX 说：」也放在回答节点里，去掉以免面板里重复一遍名字
        if (list2.length && c.stripPrefix) {
          list2 = list2.map(t => {
            let out = t;
            for (const pre of c.stripPrefix) if (out.startsWith(pre)) out = out.slice(pre.length).trim();
            return out;
          }).filter(Boolean);
        }
        if (list2.length) return list2;
      } catch (e) {}
    }
    return [];
  };
  return JSON.stringify({
    url: location.href,
    title: document.title,
    inputSel: firstVisible(c.input),
    sendSel: firstVisible(c.send),
    answers: texts(c.answer),
    busy: anyOf(c.busy),
    blocked: anyOf(c.blocked),
    loggedOut: anyOf(c.loggedOut),
    loggedIn: anyOf(c.loggedIn)
  });
})()`;
}

export function statusFromState(state) {
  if (!state) return 'selector-missing';
  if (state.blocked) return 'blocked';
  if (state.loggedOut) return 'not-logged-in';
  if (state.loggedIn) return 'logged-in';
  return 'selector-missing';
}

export function samePage(url, match) {
  if (!url || !match) return false;
  try {
    const a = new URL(url);
    const b = new URL(match);
    return a.origin === b.origin && a.pathname.startsWith(b.pathname.replace(/\/$/, '') || '/');
  } catch {
    return String(url).startsWith(String(match));
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/* ---------------- 驱动 ---------------- */

export class OrcaBrowser {
  constructor(options = {}) {
    this.root = options.root;
    this.run = options.run || createCliRunner({ cli: options.cli, timeoutMs: options.cliTimeoutMs });
    this.log = options.log || (() => {});
    this.settleMs = options.settleMs;
    this.pollMs = options.pollMs;
    this.configs = options.configs || null;
    this.pages = new Map();
  }

  async configsFor(site) {
    if (!this.configs) this.configs = await loadAllSiteConfigs(this.root);
    return this.configs[site];
  }

  async tabs() {
    const result = await this.run(['tab', 'list']);
    return (result && result.tabs) || [];
  }

  async ensurePage(site, options = {}) {
    const cfg = await this.configsFor(site);
    const cached = this.pages.get(site);
    if (cached) return cached;
    const tabs = await this.tabs();
    const existing = tabs.find(t => samePage(t.url, cfg.match || cfg.url));
    if (existing) {
      this.pages.set(site, existing.browserPageId);
      return existing.browserPageId;
    }
    if (options.create === false) {
      throw Object.assign(new Error('还没有打开 ' + site + ' 的标签页'), { code: 'NO_TAB' });
    }
    const args = ['tab', 'create', '--url', cfg.url];
    if (options.focus) args.push('--focus');
    const created = await this.run(args);
    const id = created && created.browserPageId;
    if (!id) throw Object.assign(new Error('没能打开 Orca 标签页：' + site), { code: 'NO_TAB' });
    this.pages.set(site, id);
    return id;
  }

  /* 把标签页切到前台，否则用户看不到、也就没法在里面登录 */
  async reveal(site) {
    const page = await this.ensurePage(site);
    await this.run(['tab', 'switch', '--page', page, '--focus'], { timeoutMs: 30000 }).catch(err => {
      this.log('切到前台失败（不影响功能）：' + (err && err.message ? err.message : err));
    });
    return page;
  }

  /* tab 被关掉或换掉时，重开一次再重试 */
  async withPage(site, task, options = {}) {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const page = await this.ensurePage(site, options);
      try {
        return await task(page);
      } catch (err) {
        lastError = err;
        const code = err && err.code;
        if (code === 'browser_tab_not_found' || code === 'browser_no_tab' || code === 'browser_stale_ref') {
          this.pages.delete(site);
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  async stateOn(page, cfg) {
    const result = await this.run(['eval', '--page', page, '--expression', pageScript(cfg)], { timeoutMs: 45000 });
    const raw = result && result.result !== undefined ? result.result : result;
    if (typeof raw !== 'string') return raw || null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async state(site, options = {}) {
    const cfg = await this.configsFor(site);
    return this.withPage(site, page => this.stateOn(page, cfg), options);
  }

  async status(site, options = {}) {
    const cfg = await this.configsFor(site);
    let state;
    try {
      state = await this.state(site, options);
    } catch (err) {
      if (err && err.code === 'NO_TAB') {
        return {
          site,
          status: 'not-open',
          url: cfg.url,
          hint: '还没有打开 ' + cfg.url + ' 标签页；先在设置里点「打开登录页」，或向这家问一次后再检查。'
        };
      }
      throw err;
    }
    const status = statusFromState(state);
    const out = { site, status, url: (state && state.url) || cfg.url };
    if (status === 'selector-missing') out.hint = '页面上找不到登录标记，可能改版；改 selectors/' + site + '.json';
    return out;
  }

  async screenshot(site, path, options = {}) {
    const page = await this.ensurePage(site, options);
    const result = await this.run(['screenshot', '--page', page], { timeoutMs: 60000 });
    if (!result || !result.path) return '';
    if (path) {
      await mkdir(dirname(path), { recursive: true }).catch(() => {});
      await copyFile(result.path, path).catch(() => {});
      return path;
    }
    return result.path;
  }

  /*
   * 回到「新对话」页再开始：否则第一轮会接在你上次打开的那条旧对话后面，
   * 模型会带着旧上下文回答，也会弄乱你自己在用的会话。
   */
  async openFresh(site, page, cfg) {
    await this.run(['exec', '--page', page, '--command', 'open ' + cfg.url], { timeoutMs: 45000 });
    const deadline = Date.now() + 25000;
    const pollMs = this.pollMs || cfg.pollMs || 800;
    while (Date.now() < deadline) {
      await sleep(pollMs);
      const st = await this.stateOn(page, cfg);
      if (st && st.inputSel) return true;
    }
    return false;
  }

  /*
   * 发一句提示词并等回复稳定。
   * 返回 { status, text }；非 ok 不抛错，由上层决定怎么展示。
   */
  async send(site, prompt, options = {}) {
    const cfg = await this.configsFor(site);
    const timeoutMs = options.timeoutMs || cfg.timeoutMs || 150000;
    const settleMs = this.settleMs || cfg.settleMs || 2500;
    const pollMs = this.pollMs || cfg.pollMs || 800;

    return this.withPage(site, async page => {
      if (options.fresh) {
        const ready = await this.openFresh(site, page, cfg);
        if (!ready) {
          return { status: 'selector-missing', text: '', hint: '新对话页没加载出来（输入框一直没出现）' };
        }
      }
      const before = await this.stateOn(page, cfg);
      if (!before) return { status: 'selector-missing', text: '', hint: '读不到页面状态' };
      if (before.blocked) return { status: 'blocked', text: '' };
      if (before.loggedOut) return { status: 'not-logged-in', text: '' };

      const inputSel = before.inputSel;
      if (!inputSel) return { status: 'selector-missing', text: '', hint: '找不到输入框，站点可能改版' };

      await this.run(['fill', '--page', page, '--selector', inputSel, '--value', prompt], { timeoutMs: 45000 });

      const sendSel = before.sendSel || '';
      if (sendSel) {
        await this.run(['click', '--page', page, '--selector', sendSel], { timeoutMs: 30000 }).catch(() =>
          this.run(['keypress', '--page', page, '--key', 'Enter'], { timeoutMs: 30000 })
        );
      } else {
        await this.run(['keypress', '--page', page, '--key', 'Enter'], { timeoutMs: 30000 });
      }

      const beforeText = before.answers.length ? before.answers[before.answers.length - 1] : '';
      const started = Date.now();
      let last = '';
      let stableSince = 0;
      let sawNew = false;

      while (Date.now() - started < timeoutMs) {
        if (options.signal && options.signal.aborted) {
          const err = new Error('已停止');
          err.code = 'ABORTED';
          throw err;
        }
        await sleep(pollMs);
        const now = await this.stateOn(page, cfg);
        if (!now) continue;
        if (now.blocked) return { status: 'blocked', text: '' };
        const answers = now.answers || [];
        const newest = answers.length ? answers[answers.length - 1] : '';
        if (answers.length > before.answers.length || (newest && newest !== beforeText)) sawNew = true;

        if (sawNew && newest) {
          if (newest === last) {
            if (!now.busy && Date.now() - stableSince >= settleMs) return { status: 'ok', text: newest };
          } else {
            last = newest;
            stableSince = Date.now();
          }
        } else if (now.busy) {
          stableSince = Date.now();
        }
      }
      return { status: 'timeout', text: last, hint: '等待回复超时（' + Math.round(timeoutMs / 1000) + ' 秒）' };
    }, { create: options.create !== false });
  }

  adapter(site) {
    const self = this;
    const member = C.MEMBER_BY_ID[site];
    return {
      id: site,
      name: member ? member.name : site,
      mode: 'browser',
      async reply(messages, opts = {}) {
        const prompt = messages[messages.length - 1].content;
        const result = await self.send(site, prompt, { signal: opts.signal, fresh: opts.fresh });
        if (result.status === 'ok') return result.text;
        const labels = {
          'not-logged-in': '这个 Orca 标签页还没登录，请在那页里登录一次',
          blocked: '页面出现人机验证/拦截，请手动在该标签页完成后再试',
          'selector-missing': '页面结构变了，找不到输入框或回复（改 selectors/' + site + '.json）',
          timeout: '等待网页回复超时'
        };
        throw Object.assign(new Error(labels[result.status] || '网页模式失败：' + result.status), {
          code: String(result.status || 'error').toUpperCase().replace(/-/g, '_')
        });
      }
    };
  }
}
