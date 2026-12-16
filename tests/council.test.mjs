import test from 'node:test'
import assert from 'node:assert/strict'
import C from '../council.js'

const ids = C.MEMBER_IDS

/* 假适配器：记录每次调用，返回可预测的文本 */
function recorder(lines = {}) {
  const calls = []
  const adapters = {}
  for (const id of ids) {
    adapters[id] = {
      id,
      name: C.MEMBER_BY_ID[id].name,
      async reply(messages, opts = {}) {
        const prompt = messages.at(-1).content
        calls.push({ id, round: opts.round, prompt, summary: !!opts.summary, fresh: opts.fresh })
        const value = typeof lines[id] === 'function' ? lines[id](prompt, opts) : lines[id]
        if (value instanceof Error) throw value
        if (value) return value
        if (opts.summary) {
          return C.SUMMARY_HEADINGS.map(h => '## ' + h + '\n- ' + id + ' 的' + h).join('\n\n')
        }
        return '【' + id + '】回答'
      }
    }
  }
  return { calls, adapters }
}

const ask = (session, adapters, member, text, extra = {}) => {
  const events = []
  return C.runTurn({ session, adapters, member, text, emit: e => events.push(e), ...extra }).then(result => ({
    result,
    events
  }))
}

test('问一家只驱动这一家：一条提问 + 一条回答，别家不被打扰', async () => {
  const session = C.createSession({ title: '这版插件要不要先给团队试用？' })
  const { calls, adapters } = recorder()
  const { result, events } = await ask(session, adapters, 'gemini', '这版插件要不要先给团队试用？')

  assert.equal(result.member, 'gemini')
  assert.equal(calls.length, 1, '只应该调用一次适配器')
  assert.equal(calls[0].id, 'gemini')
  assert.equal(session.messages.length, 2)
  assert.equal(session.messages[0].role, 'user')
  assert.equal(session.messages[0].to, 'gemini')
  assert.equal(session.messages[0].kind, 'ask')
  assert.equal(session.messages[0].round, 1)
  assert.equal(session.messages[1].from, 'gemini')
  assert.equal(session.messages[1].round, 1)
  assert.deepEqual(
    events.map(e => e.type),
    ['message', 'member-start', 'member-done', 'done']
  )
  assert.equal(events[0].message.to, 'gemini')
  assert.equal(session.lastTarget, 'gemini')
})

test('连问同一家：轮次递增、提问次数累加，预选留在原家', async () => {
  const session = C.createSession({ title: '预算只有两周' })
  const { adapters } = recorder()
  await ask(session, adapters, 'chatgpt', '先给结论')
  await ask(session, adapters, 'chatgpt', '再说风险和验证方式')

  const stats = C.askStats(session)
  assert.equal(stats.chatgpt.asked, 2)
  assert.equal(stats.gemini.asked, 0)
  assert.equal(C.currentRound(session), 2)
  assert.equal(C.preselect(session), 'chatgpt', '发完保持预选，接着打字回车还是这家')
})

test('新会话没有预选：必须手动选一家（避免误发）', () => {
  const session = C.createSession({ title: '空讨论' })
  assert.equal(C.preselect(session), null)
  // 旧会话里存过的 lastTarget 也只在成员仍然存在时才认
  session.lastTarget = 'unknown'
  assert.equal(C.preselect(session), null)
})

test('推荐顺序：没问过的优先 → 问得最少的 → 最久没问的', () => {
  const session = C.createSession({ title: '推荐' })
  assert.equal(C.recommendTarget(session), 'chatgpt', '谁都没问过时按成员顺序')

  C.addAssistant(session, 'chatgpt', '甲', { round: 1 })
  assert.equal(C.recommendTarget(session), 'gemini')

  C.addUser(session, '问豆包', { round: 2, to: 'doubao' })
  C.addAssistant(session, 'doubao', '乙', { round: 2 })
  assert.equal(C.recommendTarget(session), 'gemini', '只剩 Gemini 没说话')

  C.addAssistant(session, 'gemini', '丙', { round: 3 })
  // 三家都说过话：挑问得最少的；一样多时挑最久没问的（chatgpt 最早）
  assert.equal(C.recommendTarget(session), 'chatgpt')
})

test('每家在本场第一次被点名才回新对话页，之后留在同一会话', async () => {
  const session = C.createSession({ title: '新对话' })
  const { calls, adapters } = recorder()
  await ask(session, adapters, 'chatgpt', '第一个问题')
  await ask(session, adapters, 'gemini', '第二个问题')
  await ask(session, adapters, 'chatgpt', '第三个问题')
  assert.equal(calls[0].fresh, true, 'ChatGPT 本场第一次')
  assert.equal(calls[1].fresh, true, 'Gemini 本场第一次，也要避开旧对话')
  assert.equal(calls[2].fresh, false, 'ChatGPT 追问留在同一会话')
})

/* 提示词不泄露「多 AI 玩法」：任何发给站点的文字都只像普通用户自己打的字。 */
const LEAK_WORDS = ['AI 智囊团', '智囊团', '群聊', '手动点名', '多 AI', '成员', '@', '讨论记录', '第 1 问', '第 2 问', '要求：']

test('首问只发用户原话，不带任何玩法或系统口吻', async () => {
  const session = C.createSession({ title: '一首歌唱歌的声音换成我的音色，有什么办法吗' })
  const { calls, adapters } = recorder()
  const text = '一首歌唱歌的声音换成我的音色，有什么办法吗'
  await ask(session, adapters, 'doubao', text)
  assert.equal(calls[0].prompt, text)
  for (const word of LEAK_WORDS) assert.ok(!calls[0].prompt.includes(word), '不应出现：' + word)
  for (const name of ['ChatGPT', 'Gemini', '豆包']) assert.ok(!calls[0].prompt.includes(name))
})

test('同一家追问只发用户原话，不把上一轮回答贴回去', async () => {
  const session = C.createSession({ title: '继续追问' })
  const { calls, adapters } = recorder({ gemini: '我上一轮说：建议先用现成工具。' })
  await ask(session, adapters, 'gemini', '第一问')
  await ask(session, adapters, 'gemini', '有类似的模型吗？')
  assert.equal(calls[1].prompt, '有类似的模型吗？')
  assert.ok(!calls[1].prompt.includes('我上一轮说'))
})

test('换一家时默认带匿名背景，但没有成员名、@ 或玩法字眼', async () => {
  const session = C.createSession({ title: '先做功能还是先做留存？' })
  const { calls, adapters } = recorder({
    chatgpt: '我主张先留存：没有留存，功能都是自嗨。@Gemini 你怎么看？'
  })
  await ask(session, adapters, 'chatgpt', '你怎么看？')
  C.runNote(session, '预算只有两周，别给半年计划')
  await ask(session, adapters, 'gemini', '你同意吗？')

  const second = calls[1].prompt
  assert.ok(second.includes('我主张先留存'), '要带上别家回答的内容')
  assert.ok(second.includes('预算只有两周'), '要带上用户自己的补充说明')
  assert.ok(second.includes('你同意吗？'), '要带用户这一问')
  assert.ok(!second.includes('@'), '旧回答里的 @ 要清掉')
  for (const word of LEAK_WORDS) assert.ok(!second.includes(word), '不应出现：' + word)
  for (const name of ['ChatGPT', 'Gemini', '豆包']) {
    assert.ok(!second.includes(name), '不应出现成员名：' + name)
  }
})

test('从别家切回先前问过的一家：带上别家的回答，不重复贴它自己的旧回答', async () => {
  const session = C.createSession({ title: '来回切换' })
  const { calls, adapters } = recorder({
    chatgpt: 'CHATGPT 第一轮回答',
    gemini: 'GEMINI 补充回答'
  })
  await ask(session, adapters, 'chatgpt', '先问甲')
  await ask(session, adapters, 'gemini', '再问乙')
  await ask(session, adapters, 'chatgpt', '回头再问甲')

  const third = calls[2].prompt
  assert.ok(third.includes('GEMINI 补充回答'), '切回来时要看到期间别家的回答')
  assert.ok(third.includes('回头再问甲'))
  assert.ok(!third.includes('CHATGPT 第一轮回答'), '它自己上一轮已在站点会话里，不重复贴')
})

test('只记录我说的：作为用户自己的补充说明进入下一问', async () => {
  const session = C.createSession({ title: '补充前提' })
  const { calls, adapters } = recorder()
  C.runNote(session, '预算只有两周，别给半年计划')
  await ask(session, adapters, 'chatgpt', '按这个前提重排一下')
  assert.ok(calls[0].prompt.includes('预算只有两周'))
  assert.ok(calls[0].prompt.includes('按这个前提重排一下'))
  for (const word of LEAK_WORDS) assert.ok(!calls[0].prompt.includes(word), '不应出现：' + word)
})

test('单家失败只留错误气泡，不自动换人也不重发', async () => {
  const session = C.createSession({ title: '失败' })
  const { calls, adapters } = recorder({ gemini: new Error('网页未登录') })
  const { result, events } = await ask(session, adapters, 'gemini', '在吗')

  assert.equal(result.error, '网页未登录')
  assert.equal(calls.length, 1)
  assert.equal(session.messages.length, 2)
  assert.equal(session.messages[1].error, true)
  assert.equal(session.messages[1].to, 'gemini')
  assert.ok(events.some(e => e.type === 'member-error' && e.member === 'gemini'))
  assert.equal(C.lastFailure(session).member, 'gemini')
})

test('重试补回同一条回答，不重复提问、不换轮次', async () => {
  const session = C.createSession({ title: '重试' })
  const failing = recorder({ chatgpt: new Error('超时') })
  await ask(session, failing.adapters, 'chatgpt', '为什么要先做测量？')
  const roundBefore = C.currentRound(session)

  const ok = recorder({ chatgpt: '因为现在没有数据。' })
  const events = []
  await C.retryMember({ session, adapters: ok.adapters, member: 'chatgpt', emit: e => events.push(e) })

  assert.equal(ok.calls.length, 1)
  assert.ok(ok.calls[0].prompt.includes('为什么要先做测量？'), '重试要用回原来那一问')
  assert.equal(ok.calls[0].round, roundBefore)
  assert.equal(session.messages.length, 2, '错误消息被替换，不应多出一条提问')
  assert.equal(session.messages[1].text, '因为现在没有数据。')
  assert.equal(session.messages[1].error, undefined)
  assert.equal(C.currentRound(session), roundBefore)
  assert.ok(events.some(e => e.type === 'member-done' && e.retry))
})

test('图片回复：空文本加图片也算有效回答，图片存进消息并随事件带出', async () => {
  const session = C.createSession({ title: '画图' })
  const { adapters } = recorder({
    chatgpt: { text: '', images: [{ mime: 'image/png', data: 'iVBORw0KGgo=', alt: '已生成图像 1' }] }
  })
  const { result, events } = await ask(session, adapters, 'chatgpt', '画一条深海小鱼')
  assert.equal(result.error, undefined)
  assert.equal(result.text, '')
  assert.equal(session.messages.length, 2)
  const imgs = session.messages[1].images
  assert.equal(imgs.length, 1)
  assert.ok(imgs[0].id, '每张图片要有稳定 id，方便面板分片取图')
  assert.equal(imgs[0].mime, 'image/png')
  assert.equal(imgs[0].data, 'iVBORw0KGgo=')
  assert.equal(imgs[0].alt, '已生成图像 1')
  const done = events.find(e => e.type === 'member-done')
  assert.equal(done.images.length, 1)
  assert.equal(done.images[0].mime, 'image/png')
})

test('非法图片数据被丢掉；只有非法图片没有文本时仍按空回复报错', async () => {
  const session = C.createSession({ title: '过滤' })
  const { adapters } = recorder({
    chatgpt: {
      text: '看图',
      images: [
        { mime: 'text/html', data: 'PGh0bWw+' },
        { mime: 'image/png', data: '不是 base64' },
        { mime: 'image/jpeg', data: 'iVBORw0KGgo=' }
      ]
    }
  })
  await ask(session, adapters, 'chatgpt', '看图')
  assert.equal(session.messages[1].images.length, 1)
  assert.equal(session.messages[1].images[0].mime, 'image/jpeg')
  assert.equal(session.messages[1].images[0].data, 'iVBORw0KGgo=')

  const bad = C.createSession({ title: '坏图' })
  const { adapters: badAdapters } = recorder({
    chatgpt: { text: '  ', images: [{ mime: 'image/svg+xml', data: 'PHN2Zz4=' }] }
  })
  const { result } = await ask(bad, badAdapters, 'chatgpt', '画图')
  assert.equal(result.error, '回复为空')
})

test('导出 Markdown 带上图片 data URL', async () => {
  const session = C.createSession({ title: '带图' })
  C.addAssistant(session, 'chatgpt', '', { round: 1, images: [{ mime: 'image/png', data: 'iVBORw0KGgo=' }] })
  const md = C.toMarkdown(session)
  assert.ok(md.includes('![ChatGPT 生成的图片](data:image/png;base64,iVBORw0KGgo=)'))
})

test('只记录我说的：进讨论记录，但不调用任何 AI', async () => {
  const session = C.createSession({ title: '插话' })
  const { calls, adapters } = recorder()
  const message = C.runNote(session, '预算只有两周，别给半年计划')

  assert.equal(calls.length, 0)
  assert.equal(message.role, 'user')
  assert.equal(message.kind, 'note')
  assert.equal(message.to, undefined)
  assert.equal(session.messages.length, 1)
  assert.ok(message.id)
  // 插话出现在下一家的提示词里
  await ask(session, adapters, 'chatgpt', '按这个前提重排一下')
  assert.ok(calls[0].prompt.includes('预算只有两周'))
})

test('总结：指定哪家就只用哪家，失败也不偷偷换人', async () => {
  const session = C.createSession({ title: '总结' })
  const { adapters } = recorder({ chatgpt: '甲', gemini: '乙' })
  await ask(session, adapters, 'chatgpt', '问题')
  await ask(session, adapters, 'gemini', '问题')

  const fixed = recorder({ doubao: new Error('豆包打不开') })
  const events = []
  await assert.rejects(
    C.runSummary({ session, adapters: fixed.adapters, member: 'doubao', emit: e => events.push(e) }),
    /豆包打不开|没能给出总结/
  )
  assert.equal(fixed.calls.length, 1, '指定了豆包就不许换别家')
  assert.ok(events.some(e => e.type === 'summary-error' && e.member === 'doubao'))
  assert.equal(session.summary, '')
})

test('总结：没指定时按推荐顺序来，第一家失败才换下一家', async () => {
  const session = C.createSession({ title: '自动挑总结者' })
  const { adapters } = recorder({ chatgpt: '甲', gemini: '乙', doubao: '丙' })
  await ask(session, adapters, 'gemini', '问题')
  await ask(session, adapters, 'doubao', '问题')

  const flaky = recorder({ gemini: new Error('点不开'), doubao: '豆包总结' })
  await C.runSummary({ session, adapters: flaky.adapters })
  assert.equal(flaky.calls[0].id, 'gemini', '先试最近说过话的那家')
  assert.ok(flaky.calls[0].summary)
  assert.equal(session.summaryBy, 'doubao')
  assert.equal(session.summary, '豆包总结')
  assert.equal(C.summarySections('## 共识\n- 一').共识, '- 一')
})

test('总结提示词用普通用户口吻，不出现多 AI 或成员名', async () => {
  const session = C.createSession({ title: '方案总结' })
  const { adapters } = recorder({ chatgpt: '先做小样本验证', gemini: '先算成本再决定' })
  await ask(session, adapters, 'chatgpt', '先做功能还是先做留存？')
  await ask(session, adapters, 'gemini', '预算呢？')

  const out = recorder()
  await C.runSummary({ session, adapters: out.adapters, member: 'doubao' })
  const prompt = out.calls[0].prompt
  for (const heading of C.SUMMARY_HEADINGS) assert.ok(prompt.includes('## ' + heading), '五节标题要齐')
  assert.ok(prompt.includes('先做小样本验证'))
  assert.ok(prompt.includes('先算成本再决定'))
  assert.ok(prompt.includes('先做功能还是先做留存？'))
  for (const word of ['AI 智囊团', '智囊团', '多 AI', '成员', '@', '讨论记录', '各方', '发言']) {
    assert.ok(!prompt.includes(word), '不应出现：' + word)
  }
  for (const name of ['ChatGPT', 'Gemini', '豆包']) assert.ok(!prompt.includes(name), '不应出现成员名：' + name)
})

test('导出的 Markdown 记得每一问是谁答的', async () => {
  const session = C.createSession({ title: '导出测试' })
  const { adapters } = recorder({ chatgpt: '甲的回答', gemini: '乙的回答' })
  await ask(session, adapters, 'chatgpt', '第一问')
  C.runNote(session, '我的补充')
  await ask(session, adapters, 'gemini', '第二问')
  session.summary = '## 共识\n- 都同意先小范围'
  session.summaryBy = 'gemini'

  const md = C.toMarkdown(session)
  assert.ok(md.includes('# 导出测试'))
  assert.ok(md.includes('你 → ChatGPT'))
  assert.ok(md.includes('甲的回答'))
  assert.ok(md.includes('我的补充'))
  assert.ok(md.includes('你 → Gemini'))
  assert.ok(md.includes('由 Gemini 汇总'))
  assert.ok(C.exportName(session, Date.UTC(2026, 0, 2, 3, 4)).startsWith('ai-council-导出测试-'))
})

test('旧会话（有 round/muted/轮数设置）还能读出统计，不会崩', async () => {
  const legacy = {
    id: 's-old',
    title: '旧会话',
    created: '2026-12-01T00:00:00.000Z',
    updated: '2026-12-01T00:00:00.000Z',
    memberIds: ids.slice(),
    muted: ['doubao'],
    settings: { rounds: 2, allowChallenge: true },
    messages: [
      { id: 'a', ts: 1, role: 'user', from: 'user', text: '议题', round: 1 },
      { id: 'b', ts: 2, role: 'assistant', from: 'chatgpt', text: '甲', round: 1 },
      { id: 'c', ts: 3, role: 'assistant', from: 'gemini', text: '乙', round: 1 }
    ],
    summary: '',
    summaryBy: '',
    summaryAt: ''
  }
  const stats = C.askStats(legacy)
  assert.equal(stats.chatgpt.answered, 1)
  assert.equal(stats.gemini.answered, 1)
  assert.equal(stats.doubao.answered, 0)
  assert.deepEqual(C.activeMembers(legacy), ['chatgpt', 'gemini'])
  assert.ok(C.toMarkdown(legacy).includes('乙'))
  assert.equal(C.preselect(legacy), null, '旧会话没有预选，必须先手动选一家')
})

test('视频与交互 HTML 回复：清洗、入库、事件、导出都支持', async () => {
  const video = 'V'.repeat(120000)
  const html = '<!DOCTYPE html><html><body><h1>3D 太阳系</h1></body></html>'
  const clean = C.normalizeReply({
    text: '看视频和预览',
    videos: [{ mime: 'video/mp4', data: video }, { mime: 'text/plain', data: 'bad' }, { mime: 'video/webm', data: 'not base64!' }],
    htmls: [{ kind: 'html', title: '3D 太阳系', source: html }, { kind: 'markdown', source: '# x' }]
  })
  assert.equal(clean.videos.length, 1)
  assert.ok(clean.videos[0].id)
  assert.equal(clean.htmls.length, 1)
  assert.equal(clean.htmls[0].title, '3D 太阳系')

  const session = C.createSession({ title: '富媒体' })
  const adapters = {
    chatgpt: {
      id: 'chatgpt',
      name: 'ChatGPT',
      async reply() {
        return { text: '', videos: [{ mime: 'video/mp4', data: 'AAAA' }], htmls: [{ kind: 'html', title: '流程图', source: html }] }
      }
    }
  }
  const events = []
  await C.runTurn({ session, adapters, member: 'chatgpt', text: '生成视频和流程图', emit: e => events.push(e) })
  const done = events.find(e => e.type === 'member-done')
  assert.equal(done.videos.length, 1)
  assert.equal(done.htmls.length, 1)
  assert.equal(session.messages[1].videos[0].mime, 'video/mp4')
  assert.equal(session.messages[1].htmls[0].source, html)
  const answers = C.roundAnswers(session, 1)
  assert.equal(answers.chatgpt, '（回复了 1 个视频）（包含 1 个交互预览）')
  const md = C.toMarkdown(session)
  assert.ok(md.includes('<video controls src="data:video/mp4;base64,AAAA"></video>'))
  assert.ok(md.includes('**交互预览：流程图**'))
  assert.ok(md.includes('```html'))
  assert.ok(md.includes('<h1>3D 太阳系</h1>'))
})

test('未知成员直接报错，不发请求', async () => {
  const session = C.createSession({ title: 'x' })
  const { calls, adapters } = recorder()
  await assert.rejects(() => C.runTurn({ session, adapters, member: 'claude', text: 'hi' }), /未知的 AI 成员/)
  assert.equal(calls.length, 0)
  assert.equal(session.messages.length, 0)
})
