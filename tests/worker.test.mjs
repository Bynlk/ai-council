import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import activate from '../worker.mjs'
import C from '../council.js'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

/* 假 Orca：记录 handler、事件、日志、密钥，全部留在内存里 */
async function harness(options = {}) {
  const handlers = new Map()
  const events = []
  const logs = []
  const secrets = new Map()
  const opened = []
  const root = options.root || (await mkdtemp(join(tmpdir(), 'ai-council-test-')))
  const dirs = {
    support: root,
    sessions: join(root, 'sessions'),
    config: join(root, 'config.json'),
    downloads: join(root, 'Downloads'),
    shots: join(root, 'shots')
  }
  const orca = {
    log: message => logs.push(String(message)),
    panels: {
      handle: (name, fn) => handlers.set(name, fn),
      post: (event, payload) => events.push(payload)
    },
    secrets: {
      get: async key => (secrets.has(key) ? secrets.get(key) : null),
      set: async (key, value) => secrets.set(key, value),
      delete: async key => secrets.delete(key)
    }
  }
  const call = (name, input) => handlers.get(name)(input)
  const started = await activate(orca, {
    dirs,
    log: message => logs.push(String(message)),
    buildAdapters: options.buildAdapters,
    browserOptions: options.browserOptions || { settleMs: 30, pollMs: 10 },
    cliRun: options.cliRun || (async args => {
      if (args[0] === 'tab' && args[1] === 'list') return { tabs: [] }
      if (args[0] === 'tab' && args[1] === 'create') return { browserPageId: 'page-' + args[args.indexOf('--url') + 1].slice(8, 20) }
      return { result: JSON.stringify({}) }
    }),
    pluginRoot: join(import.meta.dirname, '..')
  })
  return { handlers, events, logs, secrets, opened, dirs, orca, call, started, root }
}

/* mock 适配器：可选延迟和失败，便于观察进行中的状态 */
function mockAdapters(options = {}) {
  const calls = []
  const out = {}
  for (const id of C.MEMBER_IDS) {
    const opt = options[id] || {}
    const base = C.mockAdapter(id, opt)
    out[id] = {
      id,
      name: base.name,
      async reply(messages, opts = {}) {
        calls.push({ id, prompt: messages.at(-1).content, round: opts.round, fresh: opts.fresh, summary: !!opts.summary })
        return base.reply(messages, opts)
      }
    }
  }
  return { adapters: out, calls }
}

async function settle(h, timeoutMs = 4000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const status = await h.call('council:status')
    if (!status.status.running) return status
    await wait(20)
  }
  throw new Error('提问没有在预期时间内结束')
}

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true
    await wait(20)
  }
  return false
}

const done = (events, type) => events.filter(e => e.type === type)
const member = (status, id) => status.members.find(m => m.id === id)

test('问一家：只驱动这一家，一条提问 + 一条回答，标题取自第一句', async () => {
  const { adapters, calls } = mockAdapters()
  const h = await harness({ buildAdapters: () => adapters })

  const started = await h.call('council:ask', {
    memberId: 'gemini',
    text: '这版插件要不要先给团队试用？'
  })
  assert.equal(started.started, true)
  assert.ok(started.sessionId)
  await waitFor(() => done(h.events, 'done').length === 1)

  assert.equal(calls.length, 1, '只应该调用被点的那一家')
  assert.equal(calls[0].id, 'gemini')
  assert.equal(calls[0].fresh, true, '第一问要在新对话页开始')

  const status = await h.call('council:status')
  assert.equal(status.session.title, '这版插件要不要先给团队试用？')
  assert.equal(status.session.messages.length, 2)
  assert.equal(status.session.messages[0].to, 'gemini')
  assert.equal(status.session.messages[1].from, 'gemini')
  assert.equal(member(status, 'gemini').asked, 1)
  assert.equal(member(status, 'chatgpt').asked, 0)
  assert.equal(status.status.preselect, 'gemini', '发完预选留在这一家')
  assert.ok(done(h.events, 'message').length === 1)
  assert.equal(done(h.events, 'member-done')[0].member, 'gemini')

  const files = await readdir(h.dirs.sessions)
  assert.ok(files.includes(started.sessionId + '.json'))
  const saved = JSON.parse(await readFile(join(h.dirs.sessions, started.sessionId + '.json'), 'utf8'))
  assert.equal(saved.messages.length, 2)
  await h.started.dispose()
})

test('新建空讨论后的第一问会把标题改成这句话', async () => {
  const { adapters } = mockAdapters()
  const h = await harness({ buildAdapters: () => adapters })
  const fresh = await h.call('council:session:new', {})
  assert.equal(fresh.session.title, '新讨论')
  await h.call('council:ask', { sessionId: fresh.sessionId, memberId: 'gemini', text: '新讨论的第一句问题' })
  await waitFor(() => done(h.events, 'done').length === 1)
  const status = await h.call('council:status')
  assert.equal(status.session.title, '新讨论的第一句问题')
  await h.started.dispose()
})

test('连问同一家、换一家：预选跟着走，统计按家分开', async () => {
  const { adapters, calls } = mockAdapters()
  const h = await harness({ buildAdapters: () => adapters })

  await h.call('council:ask', { memberId: 'chatgpt', text: '先给结论' })
  await waitFor(() => done(h.events, 'done').length === 1)
  await h.call('council:ask', { memberId: 'chatgpt', text: '再说风险' })
  await waitFor(() => done(h.events, 'done').length === 2)
  await h.call('council:ask', { memberId: 'doubao', text: '挑前两家的漏洞' })
  await waitFor(() => done(h.events, 'done').length === 3)

  const status = await h.call('council:status')
  assert.deepEqual(status.members.map(m => m.asked), [2, 0, 1])
  assert.equal(status.status.preselect, 'doubao')
  assert.equal(status.status.recommend, 'gemini', '推荐优先给还没问过的')
  assert.equal(status.session.messages.length, 6)
  assert.equal(calls[0].fresh, true, 'ChatGPT 本场第一次')
  assert.equal(calls[1].fresh, false, '同一家追问留在同一会话')
  assert.equal(calls[2].fresh, true, '换一家第一次回到它的新对话页')
  assert.equal(calls[0].prompt, '先给结论')
  assert.equal(calls[1].prompt, '再说风险', '同一家追问只发用户原话')
  assert.ok(calls[2].prompt.includes('先做小样本验证'), '换一家要带上前面回答')
  assert.ok(calls[2].prompt.includes('挑前两家的漏洞'))
  assert.ok(!calls[2].prompt.includes('AI 智囊团'), '不暴露玩法')
  assert.ok(!calls[2].prompt.includes('@'), '不要求 @ 引用')
  await h.started.dispose()
})

test('只记录我说的：进记录、不调 AI，下一家能在提示词里看到', async () => {
  const { adapters, calls } = mockAdapters()
  const h = await harness({ buildAdapters: () => adapters })
  await h.call('council:ask', { memberId: 'chatgpt', text: '先给结论' })
  await waitFor(() => done(h.events, 'done').length === 1)

  const note = await h.call('council:note', { text: '预算只有两周，别给半年计划' })
  assert.equal(note.message.kind, 'note')
  assert.equal(calls.length, 1, '插话不触发任何请求')

  await h.call('council:ask', { memberId: 'gemini', text: '按这个前提重排' })
  await waitFor(() => done(h.events, 'done').length === 2)
  assert.ok(calls[1].prompt.includes('预算只有两周'))
  assert.equal(member(await h.call('council:status'), 'gemini').asked, 1, '插话不计入提问次数')
  await h.started.dispose()
})

test('未知成员：直接报错，不写会话也不调 AI', async () => {
  const { adapters, calls } = mockAdapters()
  const h = await harness({ buildAdapters: () => adapters })
  const bad = await h.call('council:ask', { memberId: 'claude', text: 'hi' })
  assert.equal(bad.code, 'BAD_MEMBER')
  assert.equal(calls.length, 0)
  const status = await h.call('council:status')
  assert.equal(status.session, null)
  await h.started.dispose()
})

test('正在回答时再点一家会拒绝（BUSY），不会并发驱动两个标签页', async () => {
  const { adapters } = mockAdapters({ chatgpt: { delay: 120 } })
  const h = await harness({ buildAdapters: () => adapters })
  await h.call('council:ask', { memberId: 'chatgpt', text: '慢慢说' })
  const busy = await h.call('council:ask', { memberId: 'gemini', text: '我也说' })
  assert.equal(busy.code, 'BUSY')
  await settle(h)
  await h.started.dispose()
})

test('council:stop 中断当前回答，已发出的提问保留在记录里', async () => {
  const { adapters } = mockAdapters({ chatgpt: { delay: 400 } })
  const h = await harness({ buildAdapters: () => adapters })
  await h.call('council:ask', { memberId: 'chatgpt', text: '慢慢说' })
  await waitFor(() => done(h.events, 'member-start').length >= 1)
  const stop = await h.call('council:stop')
  assert.equal(stop.stopped, true)
  await waitFor(() => done(h.events, 'stopped').length === 1)
  const status = await h.call('council:status')
  assert.equal(status.status.running, false)
  assert.equal(status.session.messages.length, 1, '被中断的回答不落盘，提问还在')
  await h.started.dispose()
})

test('总结：可以指定总结者，产出五节并自动导出 Markdown', async () => {
  const { adapters, calls } = mockAdapters()
  const h = await harness({ buildAdapters: () => adapters })
  await h.call('council:ask', { memberId: 'chatgpt', text: '狐映应该先优化什么' })
  await waitFor(() => done(h.events, 'done').length === 1)

  const started = await h.call('council:summarize', { memberId: 'doubao' })
  assert.equal(started.started, true)
  await waitFor(() => done(h.events, 'export').length === 1)

  const summaryCall = calls.filter(c => c.summary)
  assert.equal(summaryCall.length, 1)
  assert.equal(summaryCall[0].id, 'doubao', '指定了豆包就只问豆包')

  const summary = done(h.events, 'summary')[0]
  assert.ok(summary)
  for (const heading of C.SUMMARY_HEADINGS) assert.ok(summary.text.includes('## ' + heading))
  assert.deepEqual(summary.missing, [])

  const exported = done(h.events, 'export')[0]
  assert.ok(exported.path.startsWith(h.dirs.downloads))
  const md = await readFile(exported.path, 'utf8')
  assert.ok(md.includes('# 狐映应该先优化什么'))
  assert.ok(md.includes('你 → ChatGPT'))
  assert.ok(md.includes('## 总结'))
  assert.ok(md.includes('由 豆包 汇总'))

  const manual = await h.call('council:export', {})
  assert.ok(manual.path.endsWith('.md'))
  assert.notEqual(manual.path, exported.path, '同名文件不应互相覆盖')
  await h.started.dispose()
})

test('历史列表 / 读取 / 删除；会话可从磁盘恢复', async () => {
  const { adapters } = mockAdapters()
  const h = await harness({ buildAdapters: () => adapters })
  const first = await h.call('council:ask', { memberId: 'chatgpt', text: '第一个讨论' })
  await settle(h)
  await h.call('council:ask', { memberId: 'gemini', text: '再补一句' })
  await settle(h)

  const list = await h.call('council:history:list')
  assert.equal(list.items.length, 1)
  assert.equal(list.items[0].title, '第一个讨论')
  assert.equal(list.items[0].asks, 2)
  assert.equal(list.items[0].messages, 4)
  assert.deepEqual(list.items[0].members, C.MEMBER_IDS)

  const got = await h.call('council:history:get', { id: first.sessionId })
  assert.equal(got.session.title, '第一个讨论')

  const fresh = await h.call('council:session:new', { title: '第二个讨论' })
  assert.equal(fresh.session.title, '第二个讨论')
  assert.equal(fresh.session.messages.length, 0)
  await h.call('council:ask', { memberId: 'doubao', text: '第二轮讨论' })
  await settle(h)
  assert.equal(done(h.events, 'done').length, 3)

  const deleted = await h.call('council:history:delete', { id: first.sessionId })
  assert.equal(deleted.deleted, true)
  assert.equal(deleted.items.length, 1)
  assert.equal(deleted.items[0].id, fresh.sessionId)
  assert.equal((await h.call('council:history:get', { id: first.sessionId })).error, '找不到这个会话')
  assert.equal((await h.call('council:history:get', { id: '../x' })).code, 'BAD_ID')

  // 新 worker 启动时载入最近一个会话
  await h.started.dispose()
  const again = await harness({ buildAdapters: () => ({}), root: h.root })
  const status = await again.call('council:status')
  assert.equal(status.session.id, fresh.sessionId)
  assert.equal(status.history.length, 1)
  await again.started.dispose()
})

test('设置写入：模式、模型、密钥只进 secrets，不进日志和配置', async () => {
  const h = await harness({ buildAdapters: () => ({}) })
  const result = await h.call('council:config', {
    memberId: 'doubao',
    mode: 'api',
    model: 'ep-2026-abc',
    apiKey: 'sk-very-secret-value'
  })
  assert.equal(result.config.members.doubao.mode, 'api')
  const status = await h.call('council:status')
  const doubao = member(status, 'doubao')
  assert.equal(doubao.mode, 'api')
  assert.equal(doubao.model, 'ep-2026-abc')
  assert.equal(doubao.connection, 'api')

  assert.equal(h.secrets.get('api-doubao'), 'sk-very-secret-value')
  const config = await readFile(h.dirs.config, 'utf8')
  assert.ok(!config.includes('sk-very-secret-value'), '配置里不能出现密钥')
  assert.ok(!h.logs.join('\n').includes('sk-very-secret-value'), '日志里不能出现密钥')

  await h.call('council:config', { memberId: 'doubao', apiKey: '' })
  assert.equal(h.secrets.has('api-doubao'), false)
  const cleared = await h.call('council:status')
  assert.equal(member(cleared, 'doubao').connection, 'api-no-key')
  await h.started.dispose()
})

test('登录：在三家标签页里打开登录页，不读任何登录数据', async () => {
  const created = []
  const revealed = []
  const evalled = []
  const h = await harness({
    buildAdapters: () => ({}),
    cliRun: async args => {
      if (args[0] === 'tab' && args[1] === 'list') return { tabs: [] }
      if (args[0] === 'tab' && args[1] === 'create') {
        created.push(args)
        return { browserPageId: 'page-' + created.length }
      }
      if (args[0] === 'tab' && args[1] === 'switch') {
        revealed.push(args)
        return { switched: true }
      }
      if (args[0] === 'eval') {
        evalled.push(args)
        return { result: JSON.stringify({ url: 'u', loggedOut: true }) }
      }
      throw Object.assign(new Error('不该调用：' + args.join(' ')), { code: 'UNEXPECTED' })
    }
  })
  const login = await h.call('council:login', {})
  assert.equal(login.opened, true)
  assert.equal(login.tabs.length, 3)
  assert.equal(created.length, 3)
  assert.equal(revealed.length, 3)
  assert.ok(revealed.every(args => args.includes('--focus')), '登录页要切到前台让用户看见')
  assert.deepEqual(
    created.map(args => args[args.indexOf('--url') + 1]),
    ['https://chatgpt.com/', 'https://gemini.google.com/app', 'https://www.doubao.com/chat/']
  )
  assert.equal(evalled.length, 0, '登录过程不应该往页面里求值')
  assert.ok(!h.logs.join('\n').includes('cookie'), '日志里不该出现 cookie 相关内容')

  const only = await h.call('council:login', { sites: ['gemini'] })
  assert.equal(only.tabs.length, 1)
  assert.equal(only.tabs[0].url, 'https://gemini.google.com/app')
  await h.started.dispose()
})

test('探测：已登录才发测试问题，未登录如实记录', async () => {
  const pages = new Map([
    ['https://chatgpt.com/', 'page-chatgpt'],
    ['https://gemini.google.com/app', 'page-gemini'],
    ['https://www.doubao.com/chat/', 'page-doubao']
  ])
  const sentTo = new Set()
  const created = []
  const byUrl = {
    'https://chatgpt.com/': [
      { url: 'https://chatgpt.com/', loggedIn: true, inputSel: '#prompt-textarea', sendSel: '#send', answers: [] },
      { url: 'https://chatgpt.com/', answers: ['水在 4°C 密度最大是因为氢键。'] }
    ],
    'https://gemini.google.com/app': [{ url: 'https://gemini.google.com/app', loggedOut: true }],
    'https://www.doubao.com/chat/': [{ url: 'https://www.doubao.com/chat/', blocked: true }]
  }
  const h = await harness({
    buildAdapters: () => ({}),
    cliRun: async args => {
      if (args[0] === 'tab' && args[1] === 'list') {
        return { tabs: [...pages.entries()].map(([url, id]) => ({ browserPageId: id, url })) }
      }
      if (args[0] === 'tab' && args[1] === 'create') {
        created.push(args)
        return { browserPageId: 'unexpected' }
      }
      if (args[0] === 'screenshot') return { path: '' }
      if (['fill', 'keypress', 'click'].includes(args[0])) {
        const page = args[args.indexOf('--page') + 1]
        if (args[0] === 'fill') sentTo.add(page)
        return { ok: true }
      }
      if (args[0] === 'eval') {
        const page = args[args.indexOf('--page') + 1]
        const url = [...pages.entries()].find(([, id]) => id === page)?.[0]
        if (!byUrl[url]) throw Object.assign(new Error('未知页面 ' + page), { code: 'NO_PAGE' })
        // 填过字之后才“长”出回复，模拟真实页面
        const answered = sentTo.has(page)
        const state = byUrl[url][answered ? 1 : 0]
        return { result: JSON.stringify(state) }
      }
      throw Object.assign(new Error('不该调用：' + args.join(' ')), { code: 'UNEXPECTED' })
    }
  })
  const probe = await h.call('council:probe', {})
  assert.equal(probe.started, true)
  await waitFor(() => h.events.filter(e => e.type === 'probe').length === 3, 8000)
  const results = h.events.filter(e => e.type === 'probe').map(e => e.result)
  const by = Object.fromEntries(results.map(r => [r.site, r]))

  assert.equal(by.chatgpt.status, 'logged-in')
  assert.ok(by.chatgpt.reply.includes('氢键'), '应该记录真实抓到的回复')
  assert.equal(by.gemini.status, 'not-logged-in')
  assert.equal(by.gemini.reply, '')
  assert.equal(by.doubao.status, 'blocked')
  assert.equal(created.length, 0, '检查连接不应新建/切换标签页')

  const status = await h.call('council:status')
  assert.equal(member(status, 'chatgpt').connection, 'web-logged-in')
  assert.equal(member(status, 'gemini').connection, 'web-not-logged-in')
  assert.equal(member(status, 'doubao').connection, 'web-blocked')
  assert.equal(status.status.browser.kind, 'orca')
  await h.started.dispose()
})

test('检查连接：没有打开的标签页只报 not-open，不新建标签页、不跳到对话框', async () => {
  const created = []
  const h = await harness({
    buildAdapters: () => ({}),
    cliRun: async args => {
      if (args[0] === 'tab' && args[1] === 'list') return { tabs: [] }
      if (args[0] === 'tab' && args[1] === 'create') {
        created.push(args)
        return { browserPageId: 'should-not-create' }
      }
      if (args[0] === 'tab' && args[1] === 'switch') {
        created.push(args)
        return { switched: true }
      }
      throw Object.assign(new Error('不该调用：' + args.join(' ')), { code: 'UNEXPECTED' })
    }
  })
  const probe = await h.call('council:probe', {})
  assert.equal(probe.started, true)
  await waitFor(() => h.events.filter(e => e.type === 'probe').length === 3, 8000)
  const results = h.events.filter(e => e.type === 'probe').map(e => e.result)
  assert.ok(results.every(r => r.status === 'not-open'), '没有标签页应报 not-open：' + JSON.stringify(results))
  assert.equal(created.length, 0, '不应创建或切换任何标签页')
  await h.started.dispose()
})

test('图片回复：事件和会话响应不把 base64 整段塞过桥，面板用 council:image 分片取回整张图', async () => {
  const png = 'A'.repeat(700000)
  const adapters = {}
  for (const id of C.MEMBER_IDS) {
    adapters[id] = {
      id,
      name: C.MEMBER_BY_ID[id].name,
      async reply() {
        return { text: '', images: [{ mime: 'image/png', data: png, alt: '大图' }] }
      }
    }
  }
  const h = await harness({ buildAdapters: () => adapters })
  await h.call('council:ask', { memberId: 'chatgpt', text: '画图' })
  await settle(h, 4000)

  const done = h.events.find(e => e.type === 'member-done')
  assert.equal(done.images.length, 1)
  assert.equal(done.images[0].data, undefined, '事件里不带 base64')
  assert.equal(done.images[0].mime, 'image/png')
  assert.ok(done.images[0].id, '图片要有 id')
  const id = done.images[0].id

  const status = await h.call('council:status')
  assert.equal(status.session.messages[1].images[0].data, undefined, '状态响应里不带 base64')
  assert.ok(JSON.stringify(status).length < 1024 * 1024, '状态响应必须低于桥的 1MiB 上限')

  let offset = 0
  let collected = ''
  let chunks = 0
  let last
  for (let guard = 0; guard < 20; guard += 1) {
    last = await h.call('council:image', { id, sessionId: status.session.id, offset })
    assert.ok(JSON.stringify(last).length < 1024 * 1024, '每片都低于 1MiB')
    collected += last.data
    chunks += 1
    if (last.next < 0) break
    offset = last.next
  }
  assert.equal(collected, png)
  assert.ok(chunks >= 2, '大图应分片返回：' + chunks)

  const file = JSON.parse(await readFile(join(h.dirs.sessions, status.session.id + '.json'), 'utf8'))
  assert.equal(file.messages[1].images[0].data, png, '磁盘会话保留完整图片')
  assert.ok(C.toMarkdown(file).includes('data:image/png;base64,' + png.slice(0, 20)), '导出 Markdown 带图片')
  await h.started.dispose()
})

test('视频与交互 HTML：事件/状态不带大段内容，面板用 council:asset 分片取回', async () => {
  const video = 'V'.repeat(300000)
  const html = '<!DOCTYPE html><html><body><h1>流程图</h1>' + '中'.repeat(240000) + '</body></html>'
  const adapters = {}
  for (const id of C.MEMBER_IDS) {
    adapters[id] = {
      id,
      name: C.MEMBER_BY_ID[id].name,
      async reply() {
        return {
          text: '看这里',
          videos: [{ mime: 'video/mp4', data: video, alt: '视频' }],
          htmls: [{ kind: 'html', title: '交互流程图', source: html }]
        }
      }
    }
  }
  const h = await harness({ buildAdapters: () => adapters })
  await h.call('council:ask', { memberId: 'doubao', text: '视频和流程图' })
  await settle(h, 4000)

  const done = h.events.find(e => e.type === 'member-done')
  assert.equal(done.videos.length, 1)
  assert.equal(done.videos[0].data, undefined, '事件里不带视频正文')
  assert.equal(done.htmls.length, 1)
  assert.equal(done.htmls[0].source, undefined, '事件里不带 HTML 源码')
  assert.ok(done.htmls[0].size > 200000)

  const status = await h.call('council:status')
  const msg = status.session.messages[1]
  assert.equal(msg.videos[0].data, undefined)
  assert.equal(msg.htmls[0].source, undefined)
  assert.ok(JSON.stringify(status).length < 1024 * 1024, '状态响应必须低于桥的 1MiB 上限')

  async function fetchAsset(id, kind) {
    let offset = 0
    let collected = ''
    let chunks = 0
    let last
    for (let guard = 0; guard < 20; guard += 1) {
      last = await h.call('council:asset', { id, sessionId: status.session.id, offset })
      assert.ok(JSON.stringify(last).length < 1024 * 1024, '每片都低于 1MiB')
      collected += last.data
      chunks += 1
      if (last.next < 0) break
      offset = last.next
    }
    assert.equal(last.kind, kind)
    return { collected, chunks }
  }
  const v = await fetchAsset(msg.videos[0].id, 'video')
  assert.equal(v.collected, video)
  assert.ok(v.chunks >= 2, '视频应分片：' + v.chunks)
  const p = await fetchAsset(msg.htmls[0].id, 'html')
  assert.equal(p.collected, html)
  assert.ok(p.chunks >= 2, 'HTML 应分片：' + p.chunks)

  const file = JSON.parse(await readFile(join(h.dirs.sessions, status.session.id + '.json'), 'utf8'))
  assert.equal(file.messages[1].videos[0].data, video, '磁盘保留完整视频')
  assert.equal(file.messages[1].htmls[0].source, html, '磁盘保留完整 HTML')
  assert.ok(C.toMarkdown(file).includes('<video controls'))
  await h.started.dispose()
})

test('网页模式只驱动被点的那一个标签页，并自动把这家标成已登录', async () => {
  const calls = []
  const h = await harness({
    cliRun: async args => {
      calls.push(args)
      if (args[0] === 'tab' && args[1] === 'list') {
        return {
          tabs: [
            { browserPageId: 'p-chatgpt', url: 'https://chatgpt.com/c/1' },
            { browserPageId: 'p-gemini', url: 'https://gemini.google.com/app' },
            { browserPageId: 'p-doubao', url: 'https://www.doubao.com/chat/1' }
          ]
        }
      }
      if (args[0] === 'evaluate' || args[0] === 'fill' || args[0] === 'click' || args[0] === 'keypress') return { ok: true }
      if (args[0] === 'exec') return { ok: true }
      if (args[0] === 'eval') {
        const page = args[args.indexOf('--page') + 1]
        const seen = calls.filter(c => c[0] === 'eval' && c[c.indexOf('--page') + 1] === page).length
        const base = { url: 'u', loggedIn: true, inputSel: '#prompt-textarea', sendSel: '#send', answers: [] }
        // 打开新对话页后的确认 + 发送前快照 + 第一次轮询都还没有回复
        if (seen <= 3) return { result: JSON.stringify(base) }
        return { result: JSON.stringify({ ...base, answers: ['来自' + page + '的回答'] }) }
      }
      throw Object.assign(new Error('不该调用：' + args.join(' ')), { code: 'UNEXPECTED' })
    }
  })
  const before = await h.call('council:status')
  assert.equal(member(before, 'gemini').connection, 'web-unknown')

  const started = await h.call('council:ask', { memberId: 'gemini', text: '网页模式测试' })
  assert.equal(started.started, true)
  await settle(h, 8000)

  const finished = h.events.filter(e => e.type === 'member-done')
  assert.equal(finished.length, 1)
  assert.equal(finished[0].member, 'gemini')
  assert.equal(finished[0].text, '来自p-gemini的回答')
  assert.equal(h.events.filter(e => e.type === 'member-error').length, 0)

  const filled = calls.filter(c => c[0] === 'fill')
  assert.equal(filled.length, 1, '只有被点的那一家被填字')
  assert.equal(filled[0][filled[0].indexOf('--page') + 1], 'p-gemini')
  assert.ok(calls.some(c => c[0] === 'exec' && String(c.join(' ')).includes('https://gemini.google.com/app')), '第一问要回到新对话页')
  assert.ok(!calls.some(c => c[0] === 'fill' && String(c.join(' ')).includes('p-chatgpt')), '不该碰别家的标签页')

  const after = await h.call('council:status')
  assert.equal(member(after, 'gemini').connection, 'web-logged-in')
  assert.equal(member(after, 'chatgpt').connection, 'web-unknown')
  await h.started.dispose()
})
