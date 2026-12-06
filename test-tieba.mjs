import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  appSign,
  cleanBduss,
  parseBaiduJsonp,
  parseUnicastPayload,
  extractBdussFromLogin,
  normalizeBarName,
  parseBarList,
  TIEBA_EMOTICONS,
  normalizeReplyEmoticons,
  renderContentBlocks,
  checkReplyContent,
  parseFrsPage,
  parsePbPage,
  parseFloorPage,
  pickStyleRefs,
  createTiebaRuntime
} from './index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
  // 1. 宿主真实 parsePluginManifest 校验（传入环境变量 QQ_AGENT_MANIFEST_JS 时自动启用）
  const manifestModPath = String(process.env.QQ_AGENT_MANIFEST_JS || '').trim();
  if (fs.existsSync(manifestModPath)) {
    const { parsePluginManifest } = await import(pathToFileURL(manifestModPath).href);
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'plugin.json'), 'utf8'));
    const parsed = parsePluginManifest(raw, { dir: __dirname });
    assert.equal(parsed.ok, true, `plugin.json 未通过宿主校验：${parsed.error || '未知错误'}`);
    assert.equal(parsed.manifest.id, 'tieba');
    assert.equal(parsed.manifest.apiVersion, 2);
    assert.equal(parsed.manifest.entry, path.join(__dirname, 'index.mjs'));
    assert.deepEqual(
      parsed.manifest.tools.map((tool) => tool.name),
      ['browse', 'read', 'floor', 'account', 'sign', 'reply', 'style_refs', 'login']
    );
    assert.deepEqual(
      parsed.manifest.httpDomains,
      ['tiebac.baidu.com', 'tieba.baidu.com', 'passport.baidu.com']
    );
    assert.equal(parsed.manifest.tools[7].timeoutMs, 25000);
    assert.deepEqual(parsed.manifest.approvals.map((item) => item.action), ['sign', 'reply']);
    assert.equal(parsed.manifest.quotas.reply, 15);
    assert.equal(parsed.manifest.quotas.sign, 50);
    console.log('✓ 1. 宿主 parsePluginManifest 零报错通过（8 个工具 / 3 个 http 域名 / 2 个审批动作 / 配额已生效）');
  } else {
    console.log('✓ 1. 跳过宿主 manifest 外部路径检查');
  }

  // 2. 纯函数测试
  assert.equal(normalizeBarName(' steam吧 '), 'steam');
  assert.equal(normalizeBarName('吧'), '吧');
  assert.deepEqual(parseBarList('steam吧, 猫咪，动漫\nsteam'), ['steam', '猫咪', '动漫']);
  assert.equal(cleanBduss('BDUSS=AbCdEf0123456789~_-AbCdEf0123456789'), 'AbCdEf0123456789~_-AbCdEf0123456789');
  assert.equal(cleanBduss('short'), '');

  // 扫码登录纯函数：JSONP / unicast 状态机 / BDUSS 双路提取
  assert.deepEqual(parseBaiduJsonp('  cb({"errno":0,"sign":"sig"})  '), { errno: 0, sign: 'sig' });
  assert.deepEqual(parseBaiduJsonp('{"errno":1}'), { errno: 1 });
  assert.equal(parseBaiduJsonp('not-json'), null);

  assert.deepEqual(parseUnicastPayload('cb({"errno":1})'), { kind: 'waiting' });
  assert.deepEqual(parseUnicastPayload('{"errno":2}'), { kind: 'expired', message: '二维码已过期' });
  assert.deepEqual(
    parseUnicastPayload(JSON.stringify({ errno: 0, channel_v: JSON.stringify({ status: 1 }) })),
    { kind: 'scanned' }
  );
  assert.deepEqual(
    parseUnicastPayload(JSON.stringify({ errno: 0, channel_v: { status: 0, v: 'qr-v-token' } })),
    { kind: 'confirmed', v: 'qr-v-token' }
  );
  assert.deepEqual(
    parseUnicastPayload(JSON.stringify({ errno: 0, channel_v: JSON.stringify({ status: 2 }) })),
    { kind: 'cancelled', message: '已在手机端取消登录' }
  );
  assert.equal(parseUnicastPayload('{"errno":9,"errmsg":"boom"}').kind, 'error');

  const cookieBduss = 'QrCookieBdussValue0123456789~_-AbCdEfGhIj';
  const bodyBduss = 'QrBodyBdussValue0123456789~_-AbCdEfGhIjKl';
  assert.equal(extractBdussFromLogin('', [`BDUSS=${cookieBduss}; Path=/; Domain=.baidu.com`]), cookieBduss);
  assert.equal(extractBdussFromLogin(`{'bduss':'${bodyBduss}'}`, []), bodyBduss);
  assert.equal(extractBdussFromLogin('', []), '');

  const sig1 = appSign({ b: '2', a: '1' });
  const sig2 = appSign({ a: '1', b: '2' });
  assert.equal(sig1, sig2);
  assert.equal(sig1.length, 32);

  const rendered = renderContentBlocks([
    { type: 0, text: '这波确实' },
    { type: 2, c: '滑稽' },
    { type: 4, text: '楼主' },
    { type: 3, cdn_src: 'https://tiebapic.baidu.com/a.jpg' }
  ]);
  assert.equal(rendered.text, '这波确实#(滑稽)@楼主[图]');
  assert.deepEqual(rendered.images, ['https://tiebapic.baidu.com/a.jpg']);

  // 贴吧原生黄豆表情：c 优先、内部编号隐藏、外壳不重复嵌套
  assert.ok(TIEBA_EMOTICONS instanceof Set);
  assert.ok(TIEBA_EMOTICONS.has('滑稽') && TIEBA_EMOTICONS.has('流汗滑稽') && TIEBA_EMOTICONS.has('柯基暗中观察'));
  assert.equal(renderContentBlocks([{ type: 2, c: '滑稽', text: 'image_emoticon25' }]).text, '#(滑稽)');
  assert.equal(renderContentBlocks([{ type: 2, text: 'image_emoticon25' }]).text, '[表情]');
  assert.equal(renderContentBlocks([{ type: 2, c: '#(笑眼)' }]).text, '#(笑眼)');

  // 表情写法归一化：命中名单的方括号/带 # 括号统一成 #(表情名)，其它括号原样保留
  assert.equal(normalizeReplyEmoticons('[滑稽]'), '#(滑稽)');
  assert.equal(normalizeReplyEmoticons('［笑眼］'), '#(笑眼)');
  assert.equal(normalizeReplyEmoticons('#（阴险）'), '#(阴险)');
  assert.equal(normalizeReplyEmoticons('＃(吃瓜)'), '#(吃瓜)');
  assert.equal(normalizeReplyEmoticons('今天[滑稽]一下'), '今天#(滑稽)一下');
  assert.equal(normalizeReplyEmoticons('#(滑稽)'), '#(滑稽)');
  assert.equal(normalizeReplyEmoticons('[图]'), '[图]');
  assert.equal(normalizeReplyEmoticons('[不是表情]'), '[不是表情]');
  assert.equal(normalizeReplyEmoticons('(备注)'), '(备注)');

  assert.equal(checkReplyContent('顶').ok, false);
  assert.equal(checkReplyContent('首先我认为这个游戏很好，希望对你有帮助').ok, false);
  assert.equal(checkReplyContent('看这个链接 https://example.com').ok, false);
  assert.equal(checkReplyContent('笑死，这建模看着比宣传片还离谱一点').ok, true);
  const emoReply = checkReplyContent('这游戏确实好玩[滑稽]');
  assert.equal(emoReply.ok, true);
  assert.ok(emoReply.text.includes('#(滑稽)'), '返回正文必须是归一化后的 #(滑稽)');
  assert.equal(checkReplyContent('#(滑稽)').ok, false);
  assert.match(checkReplyContent('#(滑稽)#(笑眼)').reason, /不能只发表情/);
  assert.equal(checkReplyContent('首先我觉得不错[滑稽]，希望对你有帮助').ok, false, '客服腔即便带表情仍应拦截');
  console.log('✓ 2. 签名、富文本块、贴吧黄豆表情归一化、纯表情灌水与客服腔/外链门禁纯函数测试通过');

  // 3. 解析器测试（frs / pb / floor / style_refs）
  const frsParsed = parseFrsPage({
    forum: { id: 707597, name: 'steam', member_num: 100000, post_num: 999999 },
    user_list: [{ id: 101, name_show: '吧友甲' }],
    thread_list: [
      { id: 1001, title: '广告推广贴', is_tiebaplus_ad: 1, reply_num: 0 },
      { id: 1002, title: '置顶吧规', is_top: 1, reply_num: 50, author_id: 101 },
      { id: 1003, title: '夏促买什么游戏好', reply_num: 32, agree_num: 18, author_id: 101, abstract: [{ type: 0, text: '预算一百块' }] },
      { id: 1004, title: '老帖子已看过', reply_num: 12, author_id: 101 }
    ]
  }, { keyword: '夏促', seenMap: { '1004': Date.now() }, nowMs: Date.now() });
  assert.equal(frsParsed.threads.length, 3, '广告贴必须被过滤');
  assert.equal(frsParsed.threads[0].tid, '1003', '关键词命中且未读置顶优先');
  assert.equal(frsParsed.threads[2].isTop, true, '吧规置顶应排到最后');

  const pbParsed = parsePbPage({
    forum: { id: 707597, name: 'steam' },
    thread: { id: 1003, title: '夏促买什么游戏好', reply_num: 32 },
    page: { current_page: 1, total_page: 2 },
    user_list: [
      { id: 101, name_show: '楼主' },
      { id: 102, name_show: '热心老哥' }
    ],
    post_list: [
      { id: 5001, floor: 1, author_id: 101, agree: { agree_num: 10 }, content: [{ type: 0, text: '求推荐几款耐玩的独立游戏' }] },
      { id: 5002, floor: 2, author_id: 102, agree: { agree_num: 28 }, sub_post_number: 2, content: [{ type: 0, text: '空洞骑士加哈迪斯，一百块直接玩到年底' }] }
    ]
  }, { tid: '1003' });
  assert.equal(pbParsed.floors.length, 2);
  assert.equal(pbParsed.floors[1].author, '热心老哥');
  assert.equal(pbParsed.floors[1].agree, 28);
  assert.equal(pbParsed.styleCandidates.length, 1);

  const flParsed = parseFloorPage({
    page: { current_page: 1, total_page: 1, total_count: 1 },
    subpost_list: [{ id: 8001, author: { name_show: '路人乙' }, content: [{ type: 0, text: '确实耐玩' }] }]
  }, { tid: '1003', pid: '5002' });
  assert.equal(flParsed.subReplies[0].author, '路人乙');

  // 远端 JSON 里混入 null / 非对象 / 缺字段的脏数据时，解析器必须跳过而不是抛 TypeError
  const dirtyFloor = parseFloorPage({
    page: { current_page: 1, total_page: 1, total_count: 3 },
    subpost_list: [null, '坏数据', { id: 8002, author: null, content: [{ type: 0, text: '还在' }] }]
  }, { tid: '1003', pid: '5002' });
  assert.equal(dirtyFloor.subReplies.length, 1);
  assert.equal(dirtyFloor.subReplies[0].author, '匿名吧友');
  assert.equal(dirtyFloor.subReplies[0].text, '还在');

  const refs = pickStyleRefs({ steam: [{ text: '空洞骑士加哈迪斯，一百块直接玩到年底', agree: 28, threadTitle: '夏促买什么游戏好' }] }, { kw: 'steam', query: '夏促' });
  assert.equal(refs.refs.length, 1);
  const dirtyRefs = pickStyleRefs({ steam: [null, {}, { text: '这个价确实可以冲', agree: 9 }] }, { kw: 'steam' });
  assert.equal(dirtyRefs.refs.length, 1);
  assert.equal(dirtyRefs.refs[0].text, '这个价确实可以冲');
  console.log('✓ 3. 帖子列表/楼层/楼中楼/风格库解析测试通过（含脏数据兜底）');

  // 4. 运行时全链路测试（游客逛帖 + 熔断 + BDUSS 账号 + 签到 + 四门禁回帖）
  const storage = new Map();
  let fakeNow = Date.parse('2026-12-06T12:00:00+08:00');
  let secretBduss = '';
  let approveSign = true;
  let approveReply = false;
  let quotaReplyLeft = 3;
  let mockHttpMode = 'ok';
  const httpCalls = [];
  const qrBdussToken = 'ScannedQrBdussToken0123456789~_-AbCdEfGhIj';
  let qrQueue = [];
  let qrLoginCalls = 0;
  let lastSecretSet = null;

  function makeQrGate() {
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    return { promise, release };
  }

  const rt = createTiebaRuntime({
    now: () => fakeNow,
    sleepFn: async () => {},
    rng: () => 0.5,
    callHost: async (method, params) => {
      if (method === 'cap.log.write') return { ok: true };
      if (method === 'cap.storage.get') return { value: storage.has(params.key) ? structuredClone(storage.get(params.key)) : null };
      if (method === 'cap.storage.set') { storage.set(params.key, structuredClone(params.value)); return { ok: true }; }
      if (method === 'cap.secrets.get') return { values: secretBduss ? { bduss: secretBduss } : {} };
      if (method === 'cap.secrets.set') {
        lastSecretSet = String(params?.values?.bduss ?? '');
        secretBduss = lastSecretSet;
        return { ok: true };
      }
      if (method === 'cap.approval.check') {
        if (params.action === 'sign') return { approved: approveSign, reason: approveSign ? 'ok' : 'need sign approval' };
        if (params.action === 'reply') return { approved: approveReply, reason: approveReply ? 'ok' : 'need reply approval' };
      }
      if (method === 'cap.quota.consume') {
        if (params.action === 'reply') {
          if (quotaReplyLeft <= 0) return { allowed: false };
          quotaReplyLeft -= 1;
        }
        return { allowed: true };
      }
      if (method === 'cap.http.request') {
        httpCalls.push({ url: params.url, body: params.body, withSetCookies: params.withSetCookies });
        if (params.url.startsWith('https://passport.baidu.com/v2/api/getqrcode')) {
          return {
            status: 200,
            truncated: false,
            body: 'cb({"errno":0,"sign":"MOCK_QR_SIGN","imgurl":"https://passport.baidu.com/qr/mock.png"})'
          };
        }
        if (params.url.startsWith('https://passport.baidu.com/channel/unicast')) {
          const step = qrQueue.shift();
          if (!step) throw new Error('unexpected unicast poll');
          if (step.gate) await step.gate.promise;
          if (step.error) throw step.error;
          return { status: 200, truncated: false, body: step.body };
        }
        if (params.url.startsWith('https://passport.baidu.com/v3/login/main/qrbdusslogin')) {
          qrLoginCalls += 1;
          return {
            status: 200,
            truncated: false,
            setCookies: [`BDUSS=${qrBdussToken}; Path=/; Domain=.baidu.com`],
            body: '{"errno":0}'
          };
        }
        if (mockHttpMode === 'http500') {
          return { status: 500, truncated: false, body: JSON.stringify({ error_code: 0 }) };
        }
        if (mockHttpMode === 'truncated') {
          return { status: 200, truncated: true, body: '{"error_code":0,"thread_list":[' };
        }
        if (mockHttpMode === 'html') {
          return { status: 200, truncated: false, body: '<html><body>upstream error</body></html>' };
        }
        if (mockHttpMode === 'inboxDown'
          && (params.url.endsWith('/c/u/feed/replyme') || params.url.endsWith('/c/u/feed/atme'))) {
          return { status: 200, truncated: false, body: JSON.stringify({ error_code: 110001, error_msg: 'BDUSS 已失效' }) };
        }
        if (mockHttpMode === 'captcha') {
          return { status: 403, truncated: false, body: '<html><title>百度安全验证</title></html>' };
        }
        if (params.url.endsWith('/c/f/frs/page')) {
          return {
            status: 200,
            truncated: false,
            body: JSON.stringify({
              error_code: 0,
              forum: { id: 707597, name: 'steam', member_num: 100000, post_num: 999999 },
              user_list: [{ id: 101, name_show: '吧友甲' }],
              thread_list: [{ id: 11260819946, title: '夏促推荐', reply_num: 20, agree_num: 15, author_id: 101 }]
            })
          };
        }
        if (params.url.endsWith('/c/f/pb/page')) {
          return {
            status: 200,
            truncated: false,
            body: JSON.stringify({
              error_code: 0,
              forum: { id: 707597, name: 'steam' },
              thread: { id: 11260819946, title: '夏促推荐', reply_num: 20 },
              page: { current_page: 1, total_page: 1 },
              user_list: [{ id: 101, name_show: '楼主' }, { id: 102, name_show: '神评老哥' }],
              post_list: [
                { id: 154001, floor: 1, author_id: 101, agree: { agree_num: 5 }, content: [{ type: 0, text: '有啥好玩的' }] },
                { id: 154002, floor: 2, author_id: 102, agree: { agree_num: 33 }, content: [{ type: 0, text: '先买个电子阳痿特效药再说' }] }
              ]
            })
          };
        }
        if (params.url.endsWith('/c/f/pb/floor')) {
          return {
            status: 200,
            truncated: false,
            body: JSON.stringify({
              error_code: 0,
              page: { current_page: 1, total_page: 1, total_count: 1 },
              subpost_list: [{ id: 9001, author: { name_show: '接梗人' }, content: [{ type: 0, text: '太真实了哈哈' }] }]
            })
          };
        }
        if (params.url.endsWith('/c/s/login')) {
          return {
            status: 200,
            truncated: false,
            body: JSON.stringify({ error_code: 0, anti: { tbs: 'mock_tbs_123' }, user: { id: '8888', name_show: '测试鱼' } })
          };
        }
        if (params.url.endsWith('/c/f/forum/like')) {
          return {
            status: 200,
            truncated: false,
            body: JSON.stringify({ error_code: 0, has_more: 0, forum_list: { 'non-gconforum': [{ id: 707597, name: 'steam', level_id: 8 }] } })
          };
        }
        if (params.url.endsWith('/c/u/feed/replyme')) {
          return {
            status: 200,
            truncated: false,
            body: JSON.stringify({ error_code: 0, reply_list: [{ fname: 'steam', thread_id: '11260819946', post_id: '154002', title: '夏促推荐', content: '我也觉得不错', replyer: { name_show: '热情吧友' }, time: 1796520000 }] })
          };
        }
        if (params.url.endsWith('/c/u/feed/atme')) {
          return { status: 200, truncated: false, body: JSON.stringify({ error_code: 0, at_list: [] }) };
        }
        if (params.url.endsWith('/c/c/forum/sign')) {
          return { status: 200, truncated: false, body: JSON.stringify({ error_code: 0, user_info: { user_sign_rank: 42 } }) };
        }
        if (params.url.endsWith('/c/c/post/add')) {
          return { status: 200, truncated: false, body: JSON.stringify({ error_code: 0, pid: '154999' }) };
        }
      }
      throw new Error(`Unexpected cap call: ${method}`);
    }
  });

  rt.setSettings({ favoriteBars: 'steam, 猫咪', allowSign: true, allowReply: false, toneGate: true, replyGapSec: 60 });

  // 游客逛吧 + 读帖 + 自动沉淀风格库 + 楼中楼
  const bRes = await rt.handlers.browse({});
  assert.equal(bRes.count, 1);
  const rRes = await rt.handlers.read({ tid: '11260819946' });
  assert.equal(rRes.floorCount, 2);
  assert.equal(rRes.styleCaptured, 1);
  const fRes = await rt.handlers.floor({ tid: '11260819946', pid: '154002' });
  assert.equal(fRes.subReplies.length, 1);
  const stRefs = await rt.handlers.style_refs({ kw: 'steam', query: '电子阳痿' });
  assert.equal(stRefs.refs.length, 1);
  const guestAcc = await rt.handlers.account({ action: 'status' });
  assert.equal(guestAcc.mode, 'guest_readonly');

  // 风控熔断测试
  mockHttpMode = 'captcha';
  await assert.rejects(() => rt.handlers.browse({ kw: 'steam' }), /熔断/);
  const breakerAcc = await rt.handlers.account({ action: 'status' });
  assert.equal(breakerAcc.mode, 'breaker', '熔断期间状态不能误报成 BDUSS 失效');
  assert.match(breakerAcc.reason, /熔断/);
  assert.ok(breakerAcc.breakerLeftMin > 0);
  mockHttpMode = 'ok';
  await assert.rejects(() => rt.handlers.browse({ kw: 'steam' }), /熔断冷却中/);
  await rt.handlers.account({ action: 'clear_breaker' });
  const afterClear = await rt.handlers.browse({ kw: 'steam' });
  assert.equal(afterClear.threads[0].seen, true, '读过的帖子应标记 seen=true');

  // 错误码 / 截断 / 非 JSON 兜底
  mockHttpMode = 'http500';
  await assert.rejects(() => rt.handlers.browse({ kw: 'steam' }), /HTTP 500/);
  mockHttpMode = 'truncated';
  await assert.rejects(() => rt.handlers.browse({ kw: 'steam' }), /截断/);
  mockHttpMode = 'html';
  await assert.rejects(() => rt.handlers.browse({ kw: 'steam' }), /非 JSON/);
  mockHttpMode = 'ok';

  // 存储被写成非对象时也不能在 markThreadSeen / cacheFid 里抛 TypeError
  storage.set('seen', 'corrupt');
  storage.set('fids', 'corrupt');
  const afterCorrupt = await rt.handlers.browse({ kw: 'steam' });
  assert.equal(afterCorrupt.count, 1);
  assert.equal(typeof storage.get('fids'), 'object');
  const corruptedRead = await rt.handlers.read({ tid: '11260819946' });
  assert.equal(corruptedRead.floorCount, 2);
  assert.equal(typeof storage.get('seen'), 'object');

  // 填入 BDUSS 后测试账号状态、关注、消息中心、签到
  secretBduss = 'MockBdussTokenValue0123456789~_-AbCdEfGhIj';
  const loginAcc = await rt.handlers.account({ action: 'status' });
  assert.equal(loginAcc.loggedIn, true);
  assert.equal(loginAcc.userName, '测试鱼');
  const fol = await rt.handlers.account({ action: 'followed' });
  assert.equal(fol.bars[0].kw, 'steam');
  const inbox = await rt.handlers.account({ action: 'inbox' });
  assert.equal(inbox.items.length, 1);
  mockHttpMode = 'inboxDown';
  await assert.rejects(() => rt.handlers.account({ action: 'inbox' }), /拉取贴吧消息失败/);
  mockHttpMode = 'ok';

  const s1 = await rt.handlers.sign({ kw: 'steam' });
  assert.equal(s1.ok, true);
  const s2 = await rt.handlers.sign({ kw: 'steam' });
  assert.equal(s2.results[0].alreadySigned, true, '同一天重复签到应自动跳过');

  // 验证即使登录了老号，browse() 和 sign(all=true) 也绝不自动去拉老号的历史关注列表 (/c/f/forum/like)
  const likeCallsBefore = httpCalls.filter((c) => c.url.endsWith('/c/f/forum/like')).length;
  rt.setSettings({ favoriteBars: '', allowSign: true, allowReply: false, toneGate: true, replyGapSec: 60 });
  await rt.handlers.browse({});
  rt.setSettings({ favoriteBars: '猫咪', allowSign: true, allowReply: false, toneGate: true, replyGapSec: 60 });
  const sAll = await rt.handlers.sign({ all: true });
  assert.equal(sAll.ok, true);
  assert.deepEqual(sAll.results.map((r) => r.kw), ['猫咪']);
  const likeCallsAfter = httpCalls.filter((c) => c.url.endsWith('/c/f/forum/like')).length;
  assert.equal(likeCallsAfter, likeCallsBefore, 'browse() 与 sign(all=true) 绝不能自动去翻老号历史关注的吧');
  rt.setSettings({ favoriteBars: 'steam, 猫咪', allowSign: true, allowReply: false, toneGate: true, replyGapSec: 60 });

  // 回帖业务护栏测试（审批与配额由宿主 registry.js 统一 gateWrite 管控，插件侧不再重复扣）
  await assert.rejects(() => rt.handlers.reply({ kw: 'steam', tid: '11260819946', content: '这游戏打折确实值' }), /默认关闭/);
  rt.setSettings({ favoriteBars: 'steam', allowSign: true, allowReply: true, toneGate: true, replyGapSec: 60 });
  await assert.rejects(() => rt.handlers.reply({ kw: 'steam', tid: '11260819946', content: '首先我觉得很不错，希望对你有帮助' }), /语风门禁/);
  const rep1 = await rt.handlers.reply({ kw: 'steam', tid: '11260819946', content: '这游戏打折确实值，够玩一整个周末了[滑稽]' });
  assert.equal(rep1.ok, true);
  assert.equal(rep1.pid, '154999');
  const addCall = [...httpCalls].reverse().find((c) => c.url.endsWith('/c/c/post/add'));
  assert.ok(addCall, '回帖应真实 POST 到 /c/c/post/add');
  const postedContent = new URLSearchParams(addCall.body).get('content');
  assert.ok(postedContent.includes('#(滑稽)'), 'POST body 中的 [滑稽] 必须已归一化为 #(滑稽)');
  assert.ok(!postedContent.includes('[滑稽]'), 'POST body 不应残留旧写法 [滑稽]');
  await assert.rejects(() => rt.handlers.reply({ kw: 'steam', tid: '11260819946', content: '再来一条重复回复测试' }), /同一帖子每天只回 1 次/);
  await assert.rejects(() => rt.handlers.reply({ kw: 'steam', tid: '11260819999', content: '冷却期间换个帖子回一条' }), /回帖冷却中/);
  fakeNow += 65_000;
  const rep2 = await rt.handlers.reply({ kw: 'steam', tid: '11260819999', quoteId: '154002', content: '哈哈哈哈太真实了我也囤了一堆没打开' });
  assert.equal(rep2.ok, true);
  assert.equal(rep2.quoteId, '154002');

  // 扫码登录：群聊硬拒绝 / 控制台端到端 / 后台长轮询状态机 / 自动保存 BDUSS / logout
  await assert.rejects(
    () => rt.handlers.login({ action: 'start', channel: 'chat' }, { chatKey: 'group:123', channel: 'chat' }),
    /群聊禁止扫码登录/
  );
  await assert.rejects(
    () => rt.handlers.login({ action: 'logout' }, { chatKey: 'group:123' }),
    /群聊禁止操作贴吧登录态/
  );

  secretBduss = '';
  lastSecretSet = null;
  qrLoginCalls = 0;
  const waitGate = makeQrGate();
  const scanGate = makeQrGate();
  const confirmGate = makeQrGate();
  qrQueue = [
    { gate: waitGate, body: JSON.stringify({ errno: 1 }) },
    { gate: scanGate, body: JSON.stringify({ errno: 0, channel_v: JSON.stringify({ status: 1 }) }) },
    { gate: confirmGate, body: JSON.stringify({ errno: 0, channel_v: JSON.stringify({ status: 0, v: 'mock-qr-confirm-token' }) }) }
  ];

  const started = await rt.handlers.login({ action: 'start', channel: 'console' }, { channel: 'console' });
  assert.equal(started.ok, true);
  assert.equal(started.channel, 'console');
  assert.equal(started.qrcodeDataUrl, 'https://passport.baidu.com/qr/mock.png');

  const pollWaiting = await rt.handlers.login({ action: 'poll', channel: 'console' }, { channel: 'console' });
  assert.equal(pollWaiting.state, 'waiting');
  waitGate.release();
  await new Promise((resolve) => setImmediate(resolve));
  const pollStillWaiting = await rt.handlers.login({ action: 'poll', channel: 'console' }, { channel: 'console' });
  assert.equal(pollStillWaiting.state, 'waiting');

  scanGate.release();
  await new Promise((resolve) => setImmediate(resolve));
  const pollScanned = await rt.handlers.login({ action: 'poll', channel: 'console' }, { channel: 'console' });
  assert.equal(pollScanned.state, 'scanned');

  confirmGate.release();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const pollDone = await rt.handlers.login({ action: 'poll', channel: 'console' }, { channel: 'console' });
  assert.equal(pollDone.ok, true);
  assert.equal(pollDone.state, 'done');
  assert.equal(pollDone.account, '测试鱼');
  assert.equal(secretBduss, qrBdussToken, '扫码确认后应自动把 BDUSS 保存进宿主加密凭据');
  assert.equal(lastSecretSet, qrBdussToken);
  assert.equal(qrLoginCalls, 1);
  assert.ok(
    httpCalls.some((call) => call.url.includes('qrbdusslogin') && call.withSetCookies === true),
    'qrbdusslogin 必须带 withSetCookies: true'
  );

  await assert.rejects(
    () => rt.handlers.login({ action: 'poll', channel: 'console' }, { channel: 'console' }),
    /没有进行中的扫码/
  );

  // 私聊发起：更新二维码、跨会话 poll 拒绝，私聊 logout 清空凭据
  const chatWaitGate = makeQrGate();
  qrQueue = [{ gate: chatWaitGate, body: JSON.stringify({ errno: 1 }) }];
  const chatStarted = await rt.handlers.login({ action: 'start', channel: 'chat' }, { chatKey: 'private:u1', channel: 'chat' });
  assert.equal(chatStarted.channel, 'chat');
  assert.match(chatStarted.note, /控制台/);
  await assert.rejects(
    () => rt.handlers.login({ action: 'poll' }, { chatKey: 'private:u2' }),
    /另一个私聊会话/
  );
  const logoutChat = await rt.handlers.login({ action: 'logout' }, { chatKey: 'private:u1' });
  assert.equal(logoutChat.ok, true);
  assert.match(logoutChat.note, /BDUSS/);
  assert.equal(secretBduss, '');
  chatWaitGate.release();
  await new Promise((resolve) => setImmediate(resolve));

  // 控制台 logout 同样清空凭据
  secretBduss = qrBdussToken;
  const logoutConsole = await rt.handlers.login({ action: 'logout' }, { channel: 'console' });
  assert.equal(logoutConsole.ok, true);
  assert.equal(secretBduss, '');
  assert.equal(lastSecretSet, '');

  // probe() 常驻登录徽标字段
  secretBduss = qrBdussToken;
  const probeRes = await rt.probe();
  assert.equal(probeRes.ok, true);
  assert.equal(probeRes.login, true);
  assert.equal(probeRes.uname, '测试鱼');
  assert.equal(probeRes.measuredAt, fakeNow);
  assert.equal(typeof probeRes.note, 'string');
  assert.match(probeRes.message, /已登录/);

  rt.dispose();
  console.log('✓ 4. 运行时全链路（游客/熔断/错误码与截断/BDUSS 消息兜底/签到/回帖四道门禁/扫码登录端到端）测试通过');

  // 5. --permission 沙箱子进程协议冒烟测试
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--permission',
      `--allow-fs-read=${__dirname}`,
      path.join(__dirname, 'index.mjs')
    ], { stdio: ['pipe', 'pipe', 'pipe'] });

    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    let buf = '';
    const responses = new Map();
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'cap.config.get') {
          child.stdin.write(`${JSON.stringify({ id: msg.id, result: { settings: { favoriteBars: 'steam' } } })}\n`);
        } else if (msg.method === 'cap.storage.get') {
          child.stdin.write(`${JSON.stringify({ id: msg.id, result: { value: {} } })}\n`);
        } else if (msg.id !== undefined) {
          responses.set(msg.id, msg);
          if (msg.id === 1) child.stdin.write(`${JSON.stringify({ id: 2, method: 'ping', params: {} })}\n`);
          if (msg.id === 2) child.stdin.write(`${JSON.stringify({ id: 3, method: 'callTool', params: { name: 'style_refs', args: {} } })}\n`);
          if (msg.id === 3) child.stdin.write(`${JSON.stringify({ id: 4, method: 'shutdown', params: {} })}\n`);
        }
      }
    });
    child.on('exit', (code) => {
      try {
        assert.equal(code, 0, `沙箱子进程异常退出 code=${code} stderr=${stderr}`);
        assert.equal(responses.get(1)?.result?.plugin, 'tieba');
        assert.equal(responses.get(2)?.result?.pong, true);
        assert.deepEqual(responses.get(3)?.result?.bars, []);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
    child.stdin.write(`${JSON.stringify({ id: 1, method: 'init', params: { settings: { favoriteBars: 'steam' } } })}\n`);
  });
  console.log('✓ 5. Node --permission 沙箱子进程 NDJSON 协议冒烟通过');

  console.log('\nALL TIEBA PLUGIN TESTS PASSED!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
