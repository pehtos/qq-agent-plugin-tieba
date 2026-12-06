// 百度贴吧 · qq-agent-plus 原生沙箱插件（apiVersion 2）
//
// 设计原则：
//   - 单文件、零第三方依赖、不 spawn curl、不越权写本地磁盘；
//   - 全链路走贴吧 App 端协议（tiebac.baidu.com），绕开阿里云机房 IP 访问网页版 403 百度安全验证；
//   - 免登录（游客模式）即可逛吧、读帖、看高赞热评、展开楼中楼与沉淀各吧神评风格库；
//   - 填入 BDUSS（宿主 secrets 加密存储）后解锁关注列表、@我/回复我消息中心、每日签到与默认关闭的四门禁回帖；
//   - 进程内串行请求 + 随机抖动限速 + 撞风控自动熔断，保护账号与出口 IP。
import crypto from 'node:crypto';
import process from 'node:process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID = 'tieba';
export const PLUGIN_VERSION = '1.0.0';

const APP_BASE = 'https://tiebac.baidu.com';
const WEB_BASE = 'https://tieba.baidu.com';
const APP_UA = 'bdtb for Android 12.60.1.0';
const APP_CLIENT_VERSION = '12.60.1.0';
const QR_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const HTTP_MAX_CHARS = 524288;
const SHANGHAI_OFFSET_MS = 8 * 3600_000;
const QR_TTL_MS = 5 * 60_000;

/** 把外部 JSON / 本地存储里的脏值收敛成普通对象，避免对 null/数组/原始值赋值时抛 TypeError */
function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

const MAX_SEEN_THREADS = 250;
const MAX_FID_CACHE = 120;
const MAX_STYLE_BARS = 16;
const MAX_STYLE_PER_BAR = 20;
const MAX_REPLY_HISTORY = 60;

// 贴吧线上实测与经典原生泡泡表情名（回帖时统一写成 #(表情名)）
export const TIEBA_EMOTICONS = new Set([
  '滑稽', '笑眼', '乖', '小乖', '呵呵', '哈哈', '吐舌', '阴险', '花心', '黑线',
  '真棒', '怒', '太开心', 'OK', '茶杯', '勉强', '柯基暗中观察', '喷', '笑尿', '不听',
  '泪', '惊哭', '捂嘴笑', '吃瓜', '冷', '玫瑰', '你懂的', '汗', '狂汗', '委屈',
  '疑问', '鄙视', '不高兴', '惊讶', '开心', '酷', '啊', '咦', '吐', '钱',
  '睡觉', '生气', '爱心', '心碎', '胜利', '大拇指', '弱', '药丸', '蜡烛', '沙发',
  '太阳', '蛋糕', '音乐', 'haha', '小红脸', '懒得理', '犀利', '流汗滑稽', '酸', '狗头'
]);

// 吸收 dsh-tieba-dive 的客服腔拦截词表：拒绝 AI 腔和长篇说教，保持自然社区口语
const TONE_GATE_PATTERNS = [
  { re: /(?:首先|其次|再次|最后|综上所述|总而言之|值得注意的是|需要指出的是)/, label: '公文/AI 列表腔' },
  { re: /(?:希望对你有所帮助|希望对你有帮助|如有疑问|欢迎随时|祝你生活愉快|很高兴为您)/, label: '客服结束语' },
  { re: /(?:作为一个|身为一名).{0,8}(?:AI|人工智能|助手|语言模型)/i, label: '自我暴露 AI 身份' },
  { re: /https?:\/\/\S+|www\.\S+/i, label: '包含外链（贴吧易秒删）' }
];

// ── 纯函数工具集（便于直接单测）──────────────────────────────────────────

export function shanghaiDay(ms = Date.now()) {
  const d = new Date(Number(ms) + SHANGHAI_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatShanghaiTime(secOrMs) {
  const n = Number(secOrMs);
  if (!Number.isFinite(n) || n <= 0) return '';
  const ms = n < 1e11 ? n * 1000 : n;
  const d = new Date(ms + SHANGHAI_OFFSET_MS);
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

export function normalizeBarName(kw) {
  let s = String(kw ?? '').replace(/\0/g, '').trim();
  if (s.length > 1 && s.endsWith('吧')) s = s.slice(0, -1).trim();
  return s.slice(0, 40);
}

export function parseBarList(raw) {
  return String(raw ?? '')
    .split(/[\n,，、;；]+/)
    .map((x) => normalizeBarName(x))
    .filter(Boolean)
    .filter((v, i, arr) => arr.indexOf(v) === i)
    .slice(0, 30);
}

export function cleanBduss(raw) {
  const s = String(raw ?? '').trim().replace(/\s+/g, '');
  if (!s) return '';
  const match = /(?:^|;)BDUSS=([^;]+)/i.exec(s);
  const val = match ? match[1] : s.replace(/^BDUSS=/i, '');
  if (val.length < 30 || !/^[\x21-\x7e]+$/.test(val)) return '';
  return val;
}

/** 解析百度 passport 返回的 JSON / JSONP（callback(...) 或裸 JSON），失败返回 null */
export function parseBaiduJsonp(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const candidates = [text];
  if (!text.startsWith('{') && !text.startsWith('[')) {
    const wrapped = /^[\s\S]*?\(([\s\S]*)\)\s*;?\s*$/.exec(text);
    if (wrapped) candidates.push(wrapped[1].trim());
  }
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch { /* 继续尝试下一种形态 */ }
  }
  return null;
}

/** 解析 passport /channel/unicast 长轮询返回体，归一成扫码状态机事件 */
export function parseUnicastPayload(raw) {
  const json = parseBaiduJsonp(raw);
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return { kind: 'error', errno: null, message: '无法解析扫码状态响应' };
  }
  const errno = Number(json.errno);
  if (errno === 1) return { kind: 'waiting' };
  if (errno === 2) return { kind: 'expired', message: '二维码已过期' };
  if (errno === 0) {
    let cv = json.channel_v;
    if (typeof cv === 'string') {
      try { cv = JSON.parse(cv); } catch { cv = null; }
    }
    if (cv && typeof cv === 'object' && !Array.isArray(cv)) {
      const status = Number(cv.status);
      if (status === 1) return { kind: 'scanned' };
      if (status === 0 && cv.v) return { kind: 'confirmed', v: String(cv.v) };
      if (status === 2) return { kind: 'cancelled', message: '已在手机端取消登录' };
    }
    return { kind: 'error', errno, message: '扫码状态数据格式异常' };
  }
  const message = String(json.errmsg || json.error_msg || json.msg || '扫码状态异常').trim() || '扫码状态异常';
  return { kind: 'error', errno: Number.isFinite(errno) ? errno : null, message };
}

/** 从 qrbdusslogin 的 Set-Cookie 或响应体双路提取并校验 BDUSS */
export function extractBdussFromLogin(body, setCookies) {
  for (const cookie of Array.isArray(setCookies) ? setCookies : []) {
    const rawCookie = String(cookie ?? '');
    if (!/BDUSS=/i.test(rawCookie)) continue;
    const value = cleanBduss(rawCookie);
    if (value) return value;
  }
  const match = /['"]?bduss['"]?\s*:\s*['"]([^'"]{30,})['"]/i.exec(String(body || ''));
  if (match) {
    const value = cleanBduss(match[1]);
    if (value) return value;
  }
  return '';
}

/** 贴吧 App 端请求签名：md5(按 key 字典序拼接 "k=v" + "tiebaclient!!!") */
export function appSign(params) {
  const keys = Object.keys(params).sort();
  const raw = keys.map((k) => `${k}=${params[k]}`).join('');
  return crypto.createHash('md5').update(raw).update('tiebaclient!!!').digest('hex');
}

export function encodeSignedAppBody(params) {
  const clean = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    clean[k] = String(v);
  }
  const signed = { ...clean, sign: appSign(clean) };
  return new URLSearchParams(signed).toString();
}

/** 去掉表情名可能自带的外壳（#(...)、[...]）并 trim；无外壳则原样返回 */
function stripEmoticonShell(raw) {
  let name = String(raw ?? '').trim();
  const shell = /^[#＃]?\s*(?:[（(]([\s\S]*)[)）]|[\[［]([\s\S]*)[\]］])$/.exec(name);
  if (shell) name = String(shell[1] ?? shell[2] ?? '').trim();
  return name;
}

/**
 * 把回帖正文里的贴吧表情写法归一化成标准 `#(表情名)`：
 *   - 半角/全角方括号：[滑稽]、［笑眼］
 *   - 带 # / ＃ 的半角/全角括号：#（阴险）、＃(吃瓜)
 * 未命中 TIEBA_EMOTICONS 的方括号/括号（[图]、(备注) 等）原样保留。
 */
export function normalizeReplyEmoticons(raw) {
  return String(raw ?? '')
    .replace(/[#＃]?\s*[\[［]\s*([^\[\]［］\s]{1,12})\s*[\]］]/g,
      (match, name) => (TIEBA_EMOTICONS.has(name) ? `#(${name})` : match))
    .replace(/[#＃]\s*[（(]\s*([^()（）\s]{1,12})\s*[)）]/g,
      (match, name) => (TIEBA_EMOTICONS.has(name) ? `#(${name})` : match));
}

/** 把贴吧 App JSON 的 content[] 富文本块压成人类可读纯文本 + 图片列表 */
export function renderContentBlocks(blocks, { maxChars = 600 } = {}) {
  const list = Array.isArray(blocks) ? blocks : [];
  const parts = [];
  const images = [];
  const seenImg = new Set();

  for (const b of list) {
    if (!b || typeof b !== 'object') continue;
    const type = Number(b.type);
    if (type === 0 || type === 9 || type === 18) {
      const txt = String(b.text ?? '');
      if (txt) parts.push(txt);
    } else if (type === 1) {
      const txt = String(b.text || b.link || '').trim();
      if (txt) parts.push(txt);
    } else if (type === 2) {
      // 贴吧协议里 b.c 是表情官方中文名，b.text 通常是内部编号（如 image_emoticon25）
      const nameFromC = stripEmoticonShell(b.c);
      if (nameFromC) {
        parts.push(`#(${nameFromC})`);
      } else {
        const nameFromText = stripEmoticonShell(b.text);
        if (nameFromText) {
          parts.push(/^image_emoticon\d*$/i.test(nameFromText) ? '[表情]' : `#(${nameFromText})`);
        }
      }
    } else if (type === 3) {
      const img = String(b.cdn_src || b.big_cdn_src || b.origin_src || b.src || '').trim();
      if (img && !seenImg.has(img)) {
        seenImg.add(img);
        images.push(img);
      }
      parts.push('[图]');
    } else if (type === 4) {
      const at = String(b.text || '').trim();
      if (at) parts.push(at.startsWith('@') ? at : `@${at}`);
    } else if (type === 5) {
      parts.push('[视频]');
    } else if (type === 10) {
      parts.push('[语音]');
    } else if (typeof b.text === 'string' && b.text.trim()) {
      parts.push(b.text.trim());
    }
  }

  const text = parts
    .join('')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
  return { text: clipped, fullLength: text.length, images };
}

/** 检查回帖正文（长度 + 可选客服腔门禁 + 禁外链 + 纯表情灌水防护） */
export function checkReplyContent(content, { toneGate = true } = {}) {
  const text = normalizeReplyEmoticons(String(content ?? '').replace(/\0/g, '')).trim();
  if (text.length < 4) return { ok: false, reason: '回复太短（至少 4 个字）' };
  if (text.length > 350) return { ok: false, reason: '回复太长（请压到 350 字以内）' };
  if (toneGate) {
    for (const rule of TONE_GATE_PATTERNS) {
      if (rule.re.test(text)) {
        return { ok: false, reason: `触发回帖语风门禁（${rule.label}），请换更自然的贴吧口语重写` };
      }
    }
  }
  const plainText = text.replace(/#\([^()\s]{1,12}\)/g, '').replace(/\s+/g, '');
  if (plainText.length < 2) {
    return { ok: false, reason: '不能只发表情，请带上实际回复内容' };
  }
  return { ok: true, text };
}

/** 解析 /c/f/frs/page 响应 */
export function parseFrsPage(json, { fallbackKw = '', keyword = '', limit = 12, seenMap = {}, nowMs = Date.now(), dedupeDays = 7 } = {}) {
  const forum = json?.forum && typeof json.forum === 'object' ? json.forum : {};
  const kw = normalizeBarName(forum.name || fallbackKw);
  const fid = String(forum.id || '').trim();
  const userMap = new Map();
  for (const u of Array.isArray(json?.user_list) ? json.user_list : []) {
    if (u?.id != null) {
      userMap.set(String(u.id), String(u.name_show || u.name || '').trim());
    }
  }

  const dedupeMs = Math.max(1, Number(dedupeDays) || 7) * 86_400_000;
  const rows = [];
  for (const t of Array.isArray(json?.thread_list) ? json.thread_list : []) {
    if (!t || !t.id) continue;
    if (Number(t.is_tiebaplus_ad) === 1 || Number(t.thread_type) === 70) continue;
    const tid = String(t.id);
    const title = String(t.title || '').replace(/\s+/g, ' ').trim();
    const abs = renderContentBlocks(t.abstract || t.rich_abstract, { maxChars: 140 });
    const displayTitle = title || abs.text.slice(0, 48);
    if (!displayTitle) continue;

    const seenAt = Number(seenMap[tid] || 0);
    const seen = seenAt > 0 && (nowMs - seenAt) < dedupeMs;
    const agree = Number(t.agree?.agree_num ?? t.agree_num ?? 0) || 0;
    const replyNum = Number(t.reply_num ?? t.comment_num ?? 0) || 0;
    const author = String(t.author?.name_show || t.author?.name || userMap.get(String(t.author_id || '')) || '').trim();

    rows.push({
      tid,
      title: displayTitle.slice(0, 80),
      abstract: abs.text,
      author,
      replyNum,
      agree,
      isTop: Number(t.is_top) === 1,
      isGood: Number(t.is_good) === 1,
      lastTime: formatShanghaiTime(t.last_time_int || t.create_time),
      seen
    });
  }

  // 置顶放后面，未读优先，关键词命中置前
  const kwNeedle = String(keyword || '').trim().toLowerCase();
  rows.sort((a, b) => {
    if (kwNeedle) {
      const ha = (`${a.title} ${a.abstract}`).toLowerCase().includes(kwNeedle) ? 1 : 0;
      const hb = (`${b.title} ${b.abstract}`).toLowerCase().includes(kwNeedle) ? 1 : 0;
      if (ha !== hb) return hb - ha;
    }
    if (a.isTop !== b.isTop) return a.isTop ? 1 : -1;
    if (a.seen !== b.seen) return a.seen ? 1 : -1;
    return 0;
  });

  const max = Math.max(3, Math.min(20, Math.round(Number(limit) || 12)));
  return {
    kw,
    fid,
    forumInfo: {
      memberNum: Number(forum.member_num) || 0,
      postNum: Number(forum.post_num) || 0,
      slogan: String(forum.slogan || '').trim().slice(0, 80)
    },
    threads: rows.slice(0, max)
  };
}

/** 解析 /c/f/pb/page 响应 */
export function parsePbPage(json, { tid = '', limit = 12, withImages = false } = {}) {
  const thread = json?.thread && typeof json.thread === 'object' ? json.thread : {};
  const forum = json?.forum && typeof json.forum === 'object' ? json.forum : {};
  const pageInfo = json?.page && typeof json.page === 'object' ? json.page : {};

  const userMap = new Map();
  for (const u of Array.isArray(json?.user_list) ? json.user_list : []) {
    if (u?.id != null) {
      userMap.set(String(u.id), {
        id: String(u.id),
        name: String(u.name_show || u.name || '').trim(),
        portrait: String(u.portrait || '').trim()
      });
    }
  }

  const max = Math.max(3, Math.min(25, Math.round(Number(limit) || 12)));
  const postList = Array.isArray(json?.post_list) ? json.post_list : [];
  const floors = [];
  const styleCandidates = [];

  for (const p of postList.slice(0, max)) {
    if (!p || !p.id) continue;
    const floor = Number(p.floor) || 0;
    const user = userMap.get(String(p.author_id || '')) || {
      id: String(p.author_id || ''),
      name: String(p.author?.name_show || p.author?.name || '').trim(),
      portrait: String(p.author?.portrait || '').trim()
    };
    const rendered = renderContentBlocks(p.content, { maxChars: floor === 1 ? 1200 : 380 });
    const agree = Number(p.agree?.agree_num ?? p.agree_num ?? 0) || 0;
    const subCount = Number(p.sub_post_number) || 0;

    const subPreview = [];
    const rawSubs = Array.isArray(p.sub_post_list?.sub_post_list) ? p.sub_post_list.sub_post_list : [];
    for (const sp of rawSubs.slice(0, 3)) {
      const spUser = userMap.get(String(sp.author_id || ''))?.name || String(sp.author?.name_show || sp.author?.name || '').trim();
      const spText = renderContentBlocks(sp.content, { maxChars: 140 }).text;
      if (spText) subPreview.push({ id: String(sp.id || ''), author: spUser, text: spText });
    }

    const row = {
      pid: String(p.id),
      floor,
      author: user.name || '匿名吧友',
      agree,
      time: formatShanghaiTime(p.time),
      text: rendered.text || '(纯图/无文字)',
      imageCount: rendered.images.length,
      subCount,
      ...(subPreview.length ? { subPreview } : {}),
      ...(withImages && rendered.images.length ? { images: rendered.images.slice(0, 4) } : {})
    };
    floors.push(row);

    // 挑非一楼的高赞短评沉淀到该吧风格参考库（过滤水贴与过长正文）
    if (floor > 1 && agree >= 5 && rendered.text.length >= 6 && rendered.text.length <= 120 && !/^\[图\]+$/.test(rendered.text)) {
      styleCandidates.push({
        pid: row.pid,
        text: rendered.text,
        agree,
        threadTitle: String(thread.title || '').slice(0, 40)
      });
    }
  }

  return {
    tid: String(thread.id || tid),
    kw: normalizeBarName(forum.name || ''),
    fid: String(forum.id || ''),
    title: String(thread.title || '').replace(/\s+/g, ' ').trim(),
    replyNum: Number(thread.reply_num) || 0,
    page: Number(pageInfo.current_page) || 1,
    totalPages: Number(pageInfo.total_page) || 1,
    url: `https://tieba.baidu.com/p/${String(thread.id || tid)}`,
    floors,
    styleCandidates
  };
}

/** 解析 /c/f/pb/floor 响应 */
export function parseFloorPage(json, { tid = '', pid = '' } = {}) {
  const list = Array.isArray(json?.subpost_list) ? json.subpost_list : [];
  const subs = list
    .filter((sp) => sp && typeof sp === 'object' && !Array.isArray(sp))
    .slice(0, 25)
    .map((sp) => {
      const rendered = renderContentBlocks(sp.content, { maxChars: 240 });
      return {
        spid: String(sp.id || ''),
        author: String(sp.author?.name_show || sp.author?.name || '').trim() || '匿名吧友',
        agree: Number(sp.agree?.agree_num ?? 0) || 0,
        time: formatShanghaiTime(sp.time),
        text: rendered.text || '(无文字)'
      };
    });
  const parent = json?.post && typeof json.post === 'object' ? {
    pid: String(json.post.id || pid),
    floor: Number(json.post.floor) || 0,
    author: String(json.post.author?.name_show || json.post.author?.name || '').trim(),
    text: renderContentBlocks(json.post.content, { maxChars: 240 }).text
  } : null;

  return {
    tid: String(tid),
    pid: String(pid),
    page: Number(json?.page?.current_page) || 1,
    totalPages: Number(json?.page?.total_page) || 1,
    totalCount: Number(json?.page?.total_count) || subs.length,
    parent,
    subReplies: subs
  };
}

/** 检索某吧风格库参考语感 */
export function pickStyleRefs(styleBank, { kw = '', query = '', limit = 4 } = {}) {
  const bank = styleBank && typeof styleBank === 'object' ? styleBank : {};
  const cleanItems = (items) => (Array.isArray(items) ? items : [])
    .filter((it) => it && typeof it === 'object' && typeof it.text === 'string' && it.text.trim());
  const normKw = normalizeBarName(kw);
  if (!normKw) {
    return {
      bars: Object.entries(bank).map(([name, items]) => ({
        kw: name,
        count: cleanItems(items).length
      }))
    };
  }
  const items = cleanItems(bank[normKw]);
  const max = Math.max(1, Math.min(10, Math.round(Number(limit) || 4)));
  const q = String(query || '').trim().toLowerCase();
  const scored = items.map((it) => {
    let score = Math.min(50, Number(it.agree) || 0);
    if (q) {
      const hay = `${it.text || ''} ${it.threadTitle || ''}`.toLowerCase();
      for (const tok of q.split(/\s+/).filter((s) => s.length >= 2)) {
        if (hay.includes(tok)) score += 40;
      }
    }
    return { it, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return {
    kw: normKw,
    total: items.length,
    refs: scored.slice(0, max).map((x) => ({
      text: x.it.text,
      agree: x.it.agree,
      context: x.it.threadTitle || ''
    }))
  };
}

// ── 协议层与运行时（可注入 cap 方便全套单测）─────────────────────────────

export function createTiebaRuntime({ callHost, now = () => Date.now(), sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)), rng = Math.random } = {}) {
  let settings = {};
  let lastReqAt = 0;
  let serialChain = Promise.resolve();
  let cachedLogin = { bdussHash: '', tbs: '', uid: '', name: '', at: 0 };
  let pendingQr = null;
  let disposed = false;

  function setSettings(next) {
    settings = next && typeof next === 'object' ? { ...next } : {};
  }

  function cfgNum(key, def, min, max) {
    const n = Number(settings[key]);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, n));
  }

  async function log(level, message) {
    try { await callHost('cap.log.write', { level, message: String(message || '').slice(0, 300) }); } catch { /* ignore */ }
  }

  async function storeGet(key, fallback = null) {
    try {
      const res = await callHost('cap.storage.get', { key });
      return res && 'value' in res && res.value !== null && res.value !== undefined ? res.value : fallback;
    } catch {
      return fallback;
    }
  }

  async function storeSet(key, value) {
    await callHost('cap.storage.set', { key, value });
  }

  async function getBduss() {
    try {
      const res = await callHost('cap.secrets.get', {});
      return cleanBduss(res?.values?.bduss || '');
    } catch {
      return '';
    }
  }

  async function checkBreaker() {
    const b = await storeGet('breaker', null);
    if (b && Number(b.until) > now()) {
      const mins = Math.max(1, Math.ceil((Number(b.until) - now()) / 60_000));
      const err = new Error(`贴吧风控熔断冷却中（剩余约 ${mins} 分钟，原因：${b.reason || '风控'}）；可用 account(action="clear_breaker") 手动解除`);
      err.code = 'TIEBA_BREAKER';
      throw err;
    }
  }

  async function tripBreaker(reason) {
    const mins = cfgNum('breakerMinutes', 30, 5, 720);
    const until = now() + mins * 60_000;
    await storeSet('breaker', { until, reason: String(reason || '风控').slice(0, 80), at: now() });
    await log('warn', `触发风控熔断 ${mins} 分钟：${reason}`);
    return { until, mins };
  }

  function enqueueSerial(task) {
    const next = serialChain.then(task, task);
    serialChain = next.catch(() => {});
    return next;
  }

  async function appPost(pathname, params = {}, { bypassBreaker = false } = {}) {
    if (!bypassBreaker) await checkBreaker();
    return enqueueSerial(async () => {
      if (!bypassBreaker) await checkBreaker();
      const baseGap = cfgNum('intervalMs', 1200, 500, 5000);
      const jitter = Math.round((rng() * 2 - 1) * Math.min(250, baseGap * 0.2));
      const waitMs = (lastReqAt + Math.max(300, baseGap + jitter)) - now();
      if (waitMs > 0) await sleepFn(waitMs);
      lastReqAt = now();

      const fullParams = {
        _client_type: '2',
        _client_version: APP_CLIENT_VERSION,
        ...params
      };
      const body = encodeSignedAppBody(fullParams);
      const res = await callHost('cap.http.request', {
        url: `${APP_BASE}${pathname}`,
        method: 'POST',
        headers: {
          'user-agent': APP_UA,
          'content-type': 'application/x-www-form-urlencoded',
          'accept-language': 'zh-CN,zh;q=0.9'
        },
        body,
        maxChars: HTTP_MAX_CHARS
      });

      const status = Number(res?.status) || 0;
      const raw = String(res?.body || '');
      if (status === 403 || /百度安全验证/.test(raw)) {
        const tripped = await tripBreaker(`HTTP ${status || 403} 百度安全验证`);
        throw new Error(`被百度安全验证拦住了，已自动熔断 ${tripped.mins} 分钟`);
      }
      if (status >= 400) {
        throw new Error(`贴吧接口请求失败（HTTP ${status}）：${raw.slice(0, 80) || '无响应体'}`);
      }
      if (res?.truncated) {
        throw new Error(`贴吧响应体积过大被截断（>${HTTP_MAX_CHARS} 字节），请减小 limit 或换一页`);
      }
      let json = null;
      try {
        json = JSON.parse(raw);
      } catch {
        throw new Error(`贴吧接口返回非 JSON（HTTP ${status}）：${raw.slice(0, 80)}`);
      }
      const errCode = Number(json?.error_code ?? json?.error?.errno ?? 0);
      const errMsg = String(json?.error_msg || json?.error?.errmsg || '').trim();
      if (errCode === 220034 || errCode === 230308 || /验证|频繁|风控|验证码/.test(errMsg)) {
        const tripped = await tripBreaker(`err ${errCode} ${errMsg}`);
        throw new Error(`贴吧返回风控限制（${errCode} ${errMsg}），已自动熔断 ${tripped.mins} 分钟`);
      }
      return { status, json, errCode, errMsg };
    });
  }

  /** 使用 BDUSS 通过 App /c/s/login 拿到 tbs 与账号名（10 分钟内存缓存） */
  async function verifyLogin(bduss, { force = false } = {}) {
    if (!bduss) return { loggedIn: false, tbs: '', uid: '', name: '', reason: '未在控制台配置 BDUSS' };
    const hash = crypto.createHash('sha256').update(bduss).digest('hex').slice(0, 12);
    if (!force && cachedLogin.bdussHash === hash && cachedLogin.tbs && (now() - cachedLogin.at) < 10 * 60_000) {
      return { loggedIn: true, tbs: cachedLogin.tbs, uid: cachedLogin.uid, name: cachedLogin.name };
    }
    const { json, errCode, errMsg } = await appPost('/c/s/login', { bdusstoken: bduss });
    const tbs = String(json?.anti?.tbs || '').trim();
    const uid = String(json?.user?.id || '').trim();
    const name = String(json?.user?.name_show || json?.user?.name || '').trim();
    if (errCode === 0 && tbs) {
      cachedLogin = { bdussHash: hash, tbs, uid, name, at: now() };
      return { loggedIn: true, tbs, uid, name };
    }
    // 兜底尝试 /dc/common/tbs（仅在 App login 未返回 tbs 时）
    try {
      const r2 = await callHost('cap.http.request', {
        url: `${WEB_BASE}/dc/common/tbs`,
        method: 'GET',
        headers: { 'user-agent': APP_UA, cookie: `BDUSS=${bduss}` },
        maxChars: 4096
      });
      const j2 = JSON.parse(String(r2?.body || '{}'));
      if (String(j2.is_login) === '1' && j2.tbs) {
        cachedLogin = { bdussHash: hash, tbs: String(j2.tbs), uid: '', name: '', at: now() };
        return { loggedIn: true, tbs: String(j2.tbs), uid: '', name: '' };
      }
    } catch { /* ignore fallback error */ }
    return { loggedIn: false, tbs: '', uid: '', name: '', reason: errMsg || `登录校验失败（error_code=${errCode}），BDUSS 可能已过期` };
  }

  async function cacheFid(kw, fid) {
    const k = normalizeBarName(kw);
    const f = String(fid || '').trim();
    if (!k || !f) return;
    const map = asRecord(await storeGet('fids', {}));
    if (map[k] === f) return;
    map[k] = f;
    const entries = Object.entries(map).slice(-MAX_FID_CACHE);
    await storeSet('fids', Object.fromEntries(entries));
  }

  async function resolveFid(kw) {
    const k = normalizeBarName(kw);
    const map = await storeGet('fids', {});
    if (map[k]) return String(map[k]);
    const { json, errCode, errMsg } = await appPost('/c/f/frs/page', { kw: k, pn: '1', rn: '5', sort_type: '0' });
    if (errCode !== 0) throw new Error(`找不到「${k}吧」（${errMsg || errCode}）`);
    const fid = String(json?.forum?.id || '').trim();
    if (!fid) throw new Error(`拿不到「${k}吧」的 fid，请确认吧名拼写`);
    await cacheFid(k, fid);
    return fid;
  }

  async function markThreadSeen(tid) {
    const id = String(tid || '').trim();
    if (!id) return;
    const seen = asRecord(await storeGet('seen', {}));
    seen[id] = now();
    const entries = Object.entries(seen)
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .slice(0, MAX_SEEN_THREADS);
    await storeSet('seen', Object.fromEntries(entries));
  }

  async function absorbStyleCandidates(kw, candidates) {
    const k = normalizeBarName(kw);
    if (!k || !Array.isArray(candidates) || !candidates.length) return 0;
    const bank = asRecord(await storeGet('styleBank', {}));
    const list = (Array.isArray(bank[k]) ? bank[k] : [])
      .filter((x) => x && typeof x === 'object' && !Array.isArray(x));
    const have = new Set(list.map((x) => x.pid));
    let added = 0;
    for (const c of candidates) {
      if (!c?.pid || have.has(c.pid)) continue;
      have.add(c.pid);
      list.push({ pid: c.pid, text: c.text, agree: c.agree, threadTitle: c.threadTitle || '', at: now() });
      added += 1;
    }
    if (added === 0) return 0;
    list.sort((a, b) => (Number(b.agree) || 0) - (Number(a.agree) || 0));
    bank[k] = list.slice(0, MAX_STYLE_PER_BAR);
    const barEntries = Object.entries(bank).slice(-MAX_STYLE_BARS);
    await storeSet('styleBank', Object.fromEntries(barEntries));
    return added;
  }

  async function fetchFollowedBars(bduss, { page = 1, pageSize = 50 } = {}) {
    const { json, errCode, errMsg } = await appPost('/c/f/forum/like', {
      BDUSS: bduss,
      friend_uid: '0',
      page_no: String(Math.max(1, Math.round(Number(page) || 1))),
      page_size: String(Math.max(10, Math.min(100, Math.round(Number(pageSize) || 50))))
    });
    if (errCode !== 0) throw new Error(`拉取关注的吧失败（${errMsg || errCode}）`);
    const fl = json?.forum_list || {};
    const rows = [...(Array.isArray(fl['non-gconforum']) ? fl['non-gconforum'] : []), ...(Array.isArray(fl.gconforum) ? fl.gconforum : [])];
    const bars = [];
    for (const r of rows) {
      const name = normalizeBarName(r?.name || '');
      if (!name) continue;
      bars.push({
        kw: name,
        fid: String(r?.id || ''),
        level: Number(r?.level_id) || 0,
        slogan: String(r?.slogan || '').slice(0, 50)
      });
    }
    return { bars, hasMore: Number(json?.has_more) === 1 };
  }

  /**
   * 后台长轮询百度扫码通道：unicast 是 20s 长轮询，不能阻塞控制台每 3s 一次的 poll，
   * 所以由该协程在后台持续消费，把结果实时写进 session.state。
   */
  async function watchBaiduQr(session) {
    let consecutiveErrors = 0;
    while (!disposed
      && !session.stopped
      && pendingQr === session
      && (now() - session.at) < QR_TTL_MS
      && (session.state === 'waiting' || session.state === 'scanned')) {
      let res;
      try {
        res = await callHost('cap.http.request', {
          url: 'https://passport.baidu.com/channel/unicast?channel_id=' + encodeURIComponent(session.sign)
            + '&tpl=tb&gid=' + session.gid + '&callback=&apiver=v3&tt=' + now(),
          method: 'GET',
          headers: { 'user-agent': QR_UA, referer: 'https://tieba.baidu.com/' },
          maxChars: 16384
        }, 25000);
      } catch (err) {
        // 长轮询空闲超时是正常现象，重置连续错误计数后继续下一轮
        if (/超时|timeout|abort/i.test(String(err?.message || err))) {
          consecutiveErrors = 0;
          continue;
        }
        consecutiveErrors += 1;
        if (consecutiveErrors > 3) {
          session.state = 'error';
          session.note = `扫码状态轮询失败：${err?.message || err}`;
          return;
        }
        continue;
      }

      consecutiveErrors = 0;
      const parsed = parseUnicastPayload(res?.body);
      if (parsed.kind === 'waiting') continue;
      if (parsed.kind === 'scanned') {
        session.state = 'scanned';
        continue;
      }
      if (parsed.kind === 'expired' || parsed.kind === 'cancelled' || parsed.kind === 'error') {
        session.state = parsed.kind;
        session.note = parsed.message || '扫码登录失败';
        return;
      }
      if (parsed.kind !== 'confirmed') continue;

      try {
        const r2 = await callHost('cap.http.request', {
          url: `https://passport.baidu.com/v3/login/main/qrbdusslogin?v=${now()}&bduss=${encodeURIComponent(parsed.v)}&u=${encodeURIComponent('https://tieba.baidu.com/')}&loginVersion=v4&qrcode=1&tpl=tb&apiver=v3&traceid=&callback=`,
          method: 'GET',
          headers: { 'user-agent': QR_UA, referer: 'https://tieba.baidu.com/' },
          maxChars: 16384,
          withSetCookies: true
        }, 25000);
        const bduss = extractBdussFromLogin(r2?.body, r2?.setCookies);
        if (!bduss) {
          session.state = 'error';
          session.note = '手机已确认但未提取到 BDUSS，请重试';
          return;
        }
        await callHost('cap.secrets.set', { values: { bduss } });
        const login = await verifyLogin(bduss, { force: true });
        if (login.loggedIn) {
          session.state = 'done';
          session.account = login.name || '贴吧账号';
          session.note = '登录成功，BDUSS 已加密保存并立即生效';
        } else {
          session.state = 'unverified';
          session.account = '';
          session.note = '凭据已保存但校验暂未通过：' + (login.reason || '稍后可点检测登录复查');
        }
      } catch (err) {
        session.state = 'error';
        session.note = `保存扫码登录凭据失败：${err?.message || err}`;
      }
      return;
    }
  }

  // ── 8 个工具处理器 ──
  const handlers = {
    async browse(args = {}) {
      let kw = normalizeBarName(args.kw || '');
      if (!kw) {
        const favs = parseBarList(settings.favoriteBars);
        if (favs.length > 0) {
          kw = favs[Math.floor(rng() * favs.length)];
        }
      }
      if (!kw) kw = 'steam';

      const page = Math.max(1, Math.min(20, Math.round(Number(args.page) || 1)));
      const sort = ['reply', 'create', 'good'].includes(args.sort) ? args.sort : 'reply';
      const limit = Math.max(3, Math.min(20, Math.round(Number(args.limit) || 12)));
      const params = {
        kw,
        pn: String(page),
        rn: String(Math.min(25, limit + 6)),
        sort_type: sort === 'create' ? '1' : '0',
        ...(sort === 'good' ? { is_good: '1' } : {})
      };

      const { json, errCode, errMsg } = await appPost('/c/f/frs/page', params);
      if (errCode !== 0) throw new Error(`逛「${kw}吧」失败（${errMsg || errCode}）`);
      const seenMap = await storeGet('seen', {});
      const parsed = parseFrsPage(json, {
        fallbackKw: kw,
        keyword: args.keyword || '',
        limit,
        seenMap,
        nowMs: now(),
        dedupeDays: cfgNum('dedupeDays', 7, 1, 30)
      });
      if (parsed.fid) await cacheFid(parsed.kw, parsed.fid);
      return {
        kw: parsed.kw,
        fid: parsed.fid,
        page,
        sort,
        forumInfo: parsed.forumInfo,
        count: parsed.threads.length,
        threads: parsed.threads
      };
    },

    async read(args = {}) {
      const tid = String(args.tid || '').trim();
      if (!/^\d{5,20}$/.test(tid)) throw new Error('tid 必须是纯数字帖子 ID');
      const page = Math.max(1, Math.min(50, Math.round(Number(args.page) || 1)));
      const limit = Math.max(3, Math.min(25, Math.round(Number(args.limit) || 12)));
      const params = {
        kz: tid,
        pn: String(page),
        rn: String(Math.min(30, limit + 2)),
        with_floor: '1',
        floor_rn: '3',
        r: args.hotOnly === true ? '1' : '0',
        lz: args.lzOnly === true ? '1' : '0'
      };
      const { json, errCode, errMsg } = await appPost('/c/f/pb/page', params);
      if (errCode !== 0) throw new Error(`读取帖子 ${tid} 失败（${errMsg || errCode}）`);

      const parsed = parsePbPage(json, { tid, limit, withImages: args.withImages === true });
      if (parsed.kw && parsed.fid) await cacheFid(parsed.kw, parsed.fid);
      await markThreadSeen(tid);
      const absorbed = await absorbStyleCandidates(parsed.kw, parsed.styleCandidates);
      return {
        tid: parsed.tid,
        kw: parsed.kw,
        fid: parsed.fid,
        title: parsed.title,
        url: parsed.url,
        replyNum: parsed.replyNum,
        page: parsed.page,
        totalPages: parsed.totalPages,
        floorCount: parsed.floors.length,
        styleCaptured: absorbed,
        floors: parsed.floors
      };
    },

    async floor(args = {}) {
      const tid = String(args.tid || '').trim();
      const pid = String(args.pid || '').trim();
      if (!/^\d{5,20}$/.test(tid) || !/^\d{5,24}$/.test(pid)) {
        throw new Error('tid 和 pid 都必须是纯数字 ID');
      }
      const page = Math.max(1, Math.min(20, Math.round(Number(args.page) || 1)));
      const { json, errCode, errMsg } = await appPost('/c/f/pb/floor', {
        kz: tid,
        pid,
        pn: String(page)
      });
      if (errCode !== 0) throw new Error(`展开楼中楼失败（${errMsg || errCode}）`);
      return parseFloorPage(json, { tid, pid });
    },

    async account(args = {}) {
      const action = ['status', 'followed', 'inbox', 'clear_breaker'].includes(args.action) ? args.action : 'status';
      if (action === 'clear_breaker') {
        await storeSet('breaker', null);
        return { ok: true, message: '已手动解除贴吧风控熔断冷却' };
      }
      const bduss = await getBduss();
      if (action === 'status') {
        const breaker = await storeGet('breaker', null);
        const breakerLeftMin = breaker && Number(breaker.until) > now()
          ? Math.ceil((Number(breaker.until) - now()) / 60_000)
          : 0;
        const replyLedger = await storeGet('replyLedger', { day: '', count: 0, lastAt: 0 });
        const today = shanghaiDay(now());
        const todayReplies = replyLedger?.day === today ? Number(replyLedger.count) || 0 : 0;
        const signLedger = await storeGet('signLedger', { day: '', bars: [] });
        const todaySigned = signLedger?.day === today && Array.isArray(signLedger.bars) ? signLedger.bars : [];
        let login;
        if (breakerLeftMin > 0) {
          login = {
            loggedIn: false,
            name: '',
            uid: '',
            reason: `贴吧风控熔断冷却中（剩余约 ${breakerLeftMin} 分钟），暂不校验登录态`
          };
        } else if (!bduss) {
          login = { loggedIn: false, name: '', uid: '', reason: '游客只读模式（未配置 BDUSS）' };
        } else {
          login = await verifyLogin(bduss).catch((e) => ({ loggedIn: false, reason: e?.message || '校验失败' }));
        }
        return {
          mode: breakerLeftMin > 0 ? 'breaker' : (bduss ? (login.loggedIn ? 'logged_in' : 'bduss_invalid') : 'guest_readonly'),
          loggedIn: Boolean(login.loggedIn),
          userName: login.name || '',
          reason: login.loggedIn ? '' : (login.reason || ''),
          favoriteBars: parseBarList(settings.favoriteBars),
          allowSign: settings.allowSign !== false,
          allowReply: settings.allowReply === true,
          toneGate: settings.toneGate !== false,
          todaySignedCount: todaySigned.length,
          todayReplies,
          breakerLeftMin
        };
      }

      if (!bduss) throw new Error('该操作需要登录态：请先在控制台「插件 → 百度贴吧 → 账号」中填入 BDUSS');
      const page = Math.max(1, Math.min(10, Math.round(Number(args.page) || 1)));

      if (action === 'followed') {
        const res = await fetchFollowedBars(bduss, { page, pageSize: 50 });
        return { page, count: res.bars.length, hasMore: res.hasMore, bars: res.bars };
      }

      // action === 'inbox'：合并 @我 + 回复我
      const failures = [];
      const fetchFeed = (kind, pathname) => appPost(pathname, { BDUSS: bduss, pn: String(page) })
        .then((res) => {
          if (res.errCode !== 0) {
            failures.push({ kind, code: res.errCode, message: res.errMsg || `error_code=${res.errCode}` });
          }
          return res;
        })
        .catch((e) => {
          failures.push({ kind, code: e?.code || 'E_FEED', message: e?.message || '请求失败' });
          return { errCode: -1, errMsg: e?.message || '', json: {} };
        });
      const [replyRes, atRes] = await Promise.all([
        fetchFeed('reply', '/c/u/feed/replyme'),
        fetchFeed('at', '/c/u/feed/atme')
      ]);
      if (failures.some((f) => f.code === 'TIEBA_BREAKER')) {
        const err = new Error(`贴吧消息中心暂不可用：${failures.map((f) => f.message).join('；')}`);
        err.code = 'TIEBA_BREAKER';
        throw err;
      }
      if (replyRes.errCode !== 0 && atRes.errCode !== 0) {
        const err = new Error(`拉取贴吧消息失败：${failures.map((f) => f.message).join('；') || '两个消息接口都不可用'}`);
        err.code = 'TIEBA_INBOX_FAILED';
        throw err;
      }
      const mapItem = (kind, raw) => ({
        kind,
        kw: normalizeBarName(raw?.fname || ''),
        tid: String(raw?.thread_id || ''),
        pid: String(raw?.post_id || ''),
        title: String(raw?.title || '').slice(0, 60),
        content: String(raw?.content || '').slice(0, 160),
        from: String(raw?.replyer?.name_show || raw?.replyer?.name || '').trim(),
        isFloor: String(raw?.is_floor || '') === '1',
        time: formatShanghaiTime(raw?.time)
      });
      const replies = (Array.isArray(replyRes.json?.reply_list) ? replyRes.json.reply_list : []).slice(0, 10).map((x) => mapItem('reply', x));
      const ats = (Array.isArray(atRes.json?.at_list) ? atRes.json.at_list : []).slice(0, 10).map((x) => mapItem('at', x));
      return {
        page,
        replyCount: replies.length,
        atCount: ats.length,
        items: [...replies, ...ats].slice(0, 15),
        ...(failures.length ? { partial: true, errors: failures } : {})
      };
    },

    async sign(args = {}) {
      if (settings.allowSign === false) {
        throw new Error('贴吧签到已在控制台设置里关闭');
      }
      const bduss = await getBduss();
      if (!bduss) throw new Error('贴吧签到需要先在控制台「插件 → 百度贴吧 → 账号」中填入 BDUSS');
      const login = await verifyLogin(bduss);
      if (!login.loggedIn) throw new Error(login.reason || 'BDUSS 无效或已过期');

      const today = shanghaiDay(now());
      const signLedger = await storeGet('signLedger', { day: today, bars: [] });
      const signedSet = new Set(signLedger?.day === today && Array.isArray(signLedger.bars) ? signLedger.bars : []);

      let targets = [];
      if (args.all === true) {
        const favs = parseBarList(settings.favoriteBars);
        targets = [...new Set(favs)].filter((k) => !signedSet.has(k)).slice(0, 10);
      } else {
        const single = normalizeBarName(args.kw || '');
        if (!single) throw new Error('请指定要签到的吧名 kw，或传 all=true');
        targets = [single];
      }

      if (targets.length === 0) {
        return { ok: true, today, skippedAll: true, message: '今天要签的吧都已经签过啦' };
      }

      // 写开关、免批/审批与每日配额已由宿主 registry.js 统一 gateWrite 管控，此处不重复检查或双扣配额
      const autoFollow = args.autoFollow !== false;
      const results = [];
      for (const kw of targets) {
        if (signedSet.has(kw)) {
          results.push({ kw, ok: true, alreadySigned: true });
          continue;
        }
        try {
          const fid = await resolveFid(kw);
          let r = await appPost('/c/c/forum/sign', { BDUSS: bduss, fid, kw, tbs: login.tbs });
          // 160002 = 今日已签；160003/110001 = 尚未关注该吧
          if (r.errCode === 160002) {
            signedSet.add(kw);
            results.push({ kw, ok: true, alreadySigned: true });
            continue;
          }
          if (r.errCode !== 0 && autoFollow && /关注|喜欢|会员|160003|110001/.test(`${r.errCode} ${r.errMsg}`)) {
            await appPost('/c/c/forum/like', { BDUSS: bduss, fid, tbs: login.tbs }).catch(() => {});
            r = await appPost('/c/c/forum/sign', { BDUSS: bduss, fid, kw, tbs: login.tbs });
          }
          if (r.errCode === 0 || r.errCode === 160002) {
            signedSet.add(kw);
            results.push({
              kw,
              ok: true,
              alreadySigned: r.errCode === 160002,
              rank: r.json?.user_info?.user_sign_rank || null
            });
          } else {
            results.push({ kw, ok: false, error: r.errMsg || `error_code=${r.errCode}` });
          }
        } catch (err) {
          results.push({ kw, ok: false, error: err?.message || '签到异常' });
          if (err?.code === 'TIEBA_BREAKER') break;
        }
      }

      await storeSet('signLedger', { day: today, bars: [...signedSet].slice(-100) });
      return {
        ok: results.some((x) => x.ok),
        today,
        totalSignedToday: signedSet.size,
        results
      };
    },

    async reply(args = {}) {
      if (settings.allowReply !== true) {
        throw new Error('公开回帖默认关闭；如需开启，请先在控制台「插件 → 百度贴吧 → 签到与回帖防护」打开「允许公开回帖」');
      }
      const kw = normalizeBarName(args.kw || '');
      const tid = String(args.tid || '').trim();
      const quoteId = String(args.quoteId || '').trim();
      if (!kw) throw new Error('缺少吧名 kw');
      if (!/^\d{5,20}$/.test(tid)) throw new Error('tid 必须是纯数字帖子 ID');
      if (quoteId && !/^\d{5,24}$/.test(quoteId)) throw new Error('quoteId 必须是纯数字楼层 pid');
      if (typeof args.content !== 'string') throw new Error('回复正文必须是字符串');

      const toneCheck = checkReplyContent(args.content, { toneGate: settings.toneGate !== false });
      if (!toneCheck.ok) throw new Error(toneCheck.reason);

      const bduss = await getBduss();
      if (!bduss) throw new Error('公开回帖需要先在控制台填入贴吧 BDUSS');

      // 冷却与单帖同日去重检查
      const today = shanghaiDay(now());
      const replyLedger = await storeGet('replyLedger', { day: today, count: 0, lastAt: 0, tids: [] });
      const sameDay = replyLedger?.day === today;
      const tidsToday = sameDay && Array.isArray(replyLedger.tids) ? replyLedger.tids : [];
      if (tidsToday.includes(tid)) {
        throw new Error(`今天已经在帖子 ${tid} 下回过一次，为防刷屏同一帖子每天只回 1 次`);
      }
      const gapSec = cfgNum('replyGapSec', 60, 15, 600);
      const lastAt = Number(replyLedger?.lastAt) || 0;
      if (lastAt > 0 && (now() - lastAt) < gapSec * 1000) {
        const waitSec = Math.ceil((gapSec * 1000 - (now() - lastAt)) / 1000);
        throw new Error(`回帖冷却中，请再等 ${waitSec} 秒`);
      }

      // 写开关、免批/审批与每日配额已由宿主 registry.js 统一 gateWrite 管控，此处保留防客服腔/去重/冷却护栏
      const login = await verifyLogin(bduss);
      if (!login.loggedIn) throw new Error(login.reason || 'BDUSS 无效或已过期');
      const fid = await resolveFid(kw);

      const postParams = {
        BDUSS: bduss,
        anonymous: '1',
        content: toneCheck.text,
        fid,
        is_ad: '0',
        kw,
        tbs: login.tbs,
        tid,
        ...(quoteId ? { quote_id: quoteId, repostid: quoteId } : {})
      };

      const { json, errCode, errMsg } = await appPost('/c/c/post/add', postParams);
      if (errCode !== 0) {
        throw new Error(`贴吧拒绝了这条回帖（${errCode} ${errMsg || '请检查账号等级或稍后再试'}）`);
      }

      const nextCount = (sameDay ? Number(replyLedger.count) || 0 : 0) + 1;
      await storeSet('replyLedger', {
        day: today,
        count: nextCount,
        lastAt: now(),
        tids: [...tidsToday, tid].slice(-20)
      });
      const history = await storeGet('replyHistory', []);
      const nextHist = [...(Array.isArray(history) ? history : []), {
        at: now(),
        day: today,
        kw,
        tid,
        quoteId: quoteId || '',
        pid: String(json?.pid || ''),
        preview: toneCheck.text.slice(0, 60)
      }].slice(-MAX_REPLY_HISTORY);
      await storeSet('replyHistory', nextHist);
      await log('info', `已在「${kw}吧」帖子 ${tid}${quoteId ? ` 楼层 ${quoteId}` : ''} 发表回帖`);

      return {
        ok: true,
        kw,
        tid,
        quoteId: quoteId || '',
        pid: String(json?.pid || ''),
        todayReplies: nextCount
      };
    },

    async style_refs(args = {}) {
      const bank = await storeGet('styleBank', {});
      return pickStyleRefs(bank, {
        kw: args.kw || '',
        query: args.query || '',
        limit: args.limit || 4
      });
    },

    async login(args = {}, context = {}) {
      const action = ['start', 'poll', 'status', 'logout'].includes(args.action) ? args.action : 'status';
      const chatKey = String(context?.chatKey || '');
      if (action === 'status') return await probe();

      if (action === 'logout') {
        if (chatKey.startsWith('group:')) {
          throw new Error('群聊禁止操作贴吧登录态：请改为私聊机器人，或在控制台「插件 → 百度贴吧 → 账号」操作');
        }
        if (pendingQr) {
          pendingQr.stopped = true;
          pendingQr = null;
        }
        cachedLogin = { bdussHash: '', tbs: '', uid: '', name: '', at: 0 };
        await callHost('cap.secrets.set', { values: { bduss: '' } });
        return { ok: true, note: '已退出百度贴吧登录，BDUSS 凭据已清除' };
      }

      if (action === 'start') {
        const channel = (args.channel === 'console' || context?.channel === 'console') ? 'console' : 'chat';
        if (chatKey.startsWith('group:')) {
          throw new Error('群聊禁止扫码登录贴吧：请私聊机器人，或在控制台「插件 → 百度贴吧 → 扫码登录」操作');
        }
        if (pendingQr) {
          pendingQr.stopped = true;
          pendingQr = null;
        }
        const gid = crypto.randomUUID().toUpperCase();
        const res = await callHost('cap.http.request', {
          url: 'https://passport.baidu.com/v2/api/getqrcode?lp=pc&qrloginfrom=pc&gid=' + gid + '&callback=&apiver=v3&tt=' + now() + '&tpl=tb',
          method: 'GET',
          headers: { 'user-agent': QR_UA, referer: 'https://tieba.baidu.com/' },
          maxChars: 16384
        }, 25000);
        const payload = parseBaiduJsonp(res?.body);
        if (!payload || Number(payload.errno) !== 0 || !payload.sign || !payload.imgurl) {
          const reason = String(payload?.errmsg || payload?.error_msg || payload?.msg || '百度返回数据异常').trim() || '百度返回数据异常';
          throw new Error(`生成贴吧登录二维码失败：${reason}`);
        }
        const imgurl = String(payload.imgurl);
        const qrcodeDataUrl = imgurl.startsWith('http') ? imgurl : `https://${imgurl}`;
        const session = {
          sign: String(payload.sign),
          gid,
          qrcodeDataUrl,
          origin: channel,
          chatKey,
          at: now(),
          state: 'waiting',
          account: '',
          note: '',
          stopped: false
        };
        pendingQr = session;
        void watchBaiduQr(session);
        if (channel === 'console') {
          return {
            ok: true,
            channel: 'console',
            qrcodeDataUrl,
            note: '请用手机「百度贴吧 App」或「百度 App」扫这个二维码并在手机上点确认（5 分钟内有效）。'
          };
        }
        return {
          ok: true,
          channel: 'chat',
          qrcodeDataUrl,
          note: '已生成贴吧登录二维码链接，请在浏览器打开或扫码确认后告诉我「好了」（5 分钟内有效）；也推荐直接在控制台「插件 → 百度贴吧 → 扫码登录」弹窗扫码。'
        };
      }

      // action === 'poll'
      const session = pendingQr;
      if (!session || (now() - session.at) >= QR_TTL_MS) {
        pendingQr = null;
        throw new Error('没有进行中的扫码，或二维码已过期：请重新点扫码登录');
      }
      const channel = (args.channel === 'console' || context?.channel === 'console') ? 'console' : 'chat';
      if (session.origin === 'console') {
        if (channel !== 'console') {
          throw new Error('这个二维码是在控制台发起的，请回到控制台「插件 → 百度贴吧 → 扫码登录」继续扫码');
        }
      } else if (chatKey !== session.chatKey) {
        throw new Error('这个二维码是在另一个私聊会话中发起的，请回到原对话继续扫码');
      }

      const state = session.state;
      const note = session.note || '';
      if (state === 'waiting' || state === 'scanned') {
        return { ok: true, state, note };
      }
      if (state === 'done' || state === 'unverified') {
        pendingQr = null;
        return { ok: true, state, account: session.account || '', note };
      }
      pendingQr = null;
      const reason = note || ({
        expired: '二维码已过期',
        cancelled: '已在手机端取消登录',
        error: '扫码登录失败，请重试'
      })[state] || '扫码登录失败，请重试';
      throw new Error(reason);
    }
  };

  async function probe() {
    const measuredAt = now();
    const favs = parseBarList(settings.favoriteBars);
    const sampleKw = favs[0] || 'steam';
    const bduss = await getBduss();
    try {
      const { errCode } = await appPost('/c/f/frs/page', { kw: sampleKw, pn: '1', rn: '3', sort_type: '0' }, { bypassBreaker: true });
      if (errCode !== 0) {
        const message = `贴吧 App 接口连通异常（error_code=${errCode}）`;
        return { ok: false, message, login: false, uname: '', measuredAt, note: message };
      }
      if (!bduss) {
        return {
          ok: true,
          message: `贴吧就绪（游客只读模式 · 常逛 ${favs.length} 个吧 · App 协议连通正常；填入 BDUSS 或扫码登录可解锁签到与消息）`,
          login: false,
          uname: '',
          measuredAt,
          note: `游客只读模式 · 常逛 ${favs.length} 个吧 · App 协议连通正常`
        };
      }
      const login = await verifyLogin(bduss, { force: true });
      if (!login.loggedIn) {
        const reason = login.reason || '可能已过期';
        return {
          ok: true,
          message: `贴吧读帖连通正常，但已填 BDUSS 校验未通过（${reason}）`,
          login: false,
          uname: '',
          measuredAt,
          note: `BDUSS 校验未通过：${reason}`
        };
      }
      return {
        ok: true,
        message: `贴吧就绪（已登录：${login.name || '账号有效'} · 常逛 ${favs.length} 个吧 · 回帖${settings.allowReply === true ? '已开' : '默认关闭'}）`,
        login: true,
        uname: login.name || '',
        measuredAt,
        note: `已登录：${login.name || '账号有效'}`
      };
    } catch (err) {
      const message = `贴吧探测失败：${err?.message || err}`;
      return { ok: false, message, login: false, uname: '', measuredAt, note: message };
    }
  }

  /** 宿主 shutdown 时调用：停掉后台扫码长轮询，避免进程退出前残留请求 */
  function dispose() {
    disposed = true;
    if (pendingQr) {
      pendingQr.stopped = true;
      pendingQr = null;
    }
  }

  return { setSettings, handlers, probe, dispose };
}

// ── NDJSON 宿主通信入口（直接执行时启动）──────────────────────────────────

function startStdioPlugin() {
  let reqSeq = 1;
  const pending = new Map();

  function send(msg) {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  }

  function callHost(method, params = {}, timeoutMs = 18000) {
    return new Promise((resolve, reject) => {
      const id = reqSeq++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`宿主能力调用超时：${method}`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      send({ id, method, params });
    });
  }

  const runtime = createTiebaRuntime({ callHost });

  async function handleRequest(msg) {
    const { id, method, params = {} } = msg;
    try {
      if (method === 'init') {
        if (params.settings && typeof params.settings === 'object') {
          runtime.setSettings(params.settings);
        }
        send({ id, result: { ok: true, plugin: PLUGIN_ID, version: PLUGIN_VERSION } });
        return;
      }
      if (method === 'ping') {
        send({ id, result: { pong: true } });
        return;
      }
      if (method === 'probe') {
        const cfg = await callHost('cap.config.get', {}).catch(() => null);
        if (cfg?.settings) runtime.setSettings(cfg.settings);
        const res = await runtime.probe();
        send({ id, result: res });
        return;
      }
      if (method === 'shutdown') {
        runtime.dispose();
        send({ id, result: { ok: true } });
        setTimeout(() => process.exit(0), 20);
        return;
      }
      if (method === 'callTool') {
        const cfg = await callHost('cap.config.get', {}).catch(() => null);
        if (cfg?.settings) runtime.setSettings(cfg.settings);
        const name = String(params.name || '').trim();
        const fn = runtime.handlers[name];
        if (!fn) throw new Error(`未知贴吧工具：${name}`);
        const result = await fn(params.args || {}, params.context || {});
        send({ id, result });
        return;
      }
      send({ id, error: { code: 'E_UNKNOWN_METHOD', message: `不支持的方法：${method}` } });
    } catch (err) {
      send({ id, error: { code: err?.code || 'E_TIEBA', message: String(err?.message || err) } });
    }
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (!msg.method && msg.id !== undefined && pending.has(msg.id)) {
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || msg.error.code || '宿主错误'));
      else waiter.resolve(msg.result);
      return;
    }
    if (msg.method && msg.id !== undefined) {
      void handleRequest(msg);
    }
  });
  rl.on('close', () => process.exit(0));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startStdioPlugin();
}
