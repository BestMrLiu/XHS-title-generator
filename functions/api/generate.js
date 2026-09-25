/**
 * Pages Function — POST /api/generate
 * DeepSeek API 代理 + Prompt 引擎（从 worker.js 迁移，与页面同源部署）
 * 优点：挂在 ai-taste.pages.dev 同域下，国内直连可达（workers.dev 有 DNS 污染），
 *       同源请求无 CORS 限制，也不再依赖 workers.dev 域名。
 * 部署后在 Pages 项目 → 设置 → 环境变量 添加：
 *   LLM_API_KEY   模型 API 密钥（必填；兼容旧的 DEEPSEEK_KEY）
 *   LLM_BASE_URL  OpenAI 兼容接口地址（选填，默认 DeepSeek）
 *   LLM_MODEL     模型 ID（选填，默认 deepseek-v4-flash）
 * 可选：绑定 KV 命名空间 RATE_KV 启用每 IP 每日限流，未绑定则跳过。
 */

/* ── 来源白名单：只拦截跨域盗用（同源请求不经过 CORS，直接放行）── */
const ORIGIN_RULES = [
  /^https:\/\/ai-taste\.pages\.dev$/,
  /^https:\/\/[a-z0-9-]+\.ai-taste\.pages\.dev$/, // Pages 预览部署
  /^https:\/\/xhstitle\.pages\.dev$/,             // 旧域名兼容
  /^https:\/\/[a-z0-9-]+\.xhstitle\.pages\.dev$/,
  /^http:\/\/localhost(:\d+)?$/,
  /^http:\/\/127\.0\.0\.1(:\d+)?$/,
];
function allowedOrigin(request) {
  const o = request.headers.get('Origin') || '';
  if (o === 'null') return 'null'; // 本地 file:// 调试
  if (!o) return 'same-origin';    // 同源请求可能不带 Origin 头
  return ORIGIN_RULES.some(r => r.test(o)) ? o : null;
}

/* ── 每 IP 每日请求上限（需绑定 KV，未绑定则不启用）── */
const DAILY_IP_LIMIT = 50;

/* ── 语气指南 ── */
const toneGuides = {
  casual: `用随意聊天语气写标题。句式要像真人在手机上打字：可以用不完整的句子、「哈」「诶」「啊」等语气词、自言自语式反问。禁止出现书面感强的词（如"深度解析""全方位""干货整理"）。标题读起来要像你在和闺蜜发微信，而不是在写公众号推文。`,
  pro: `用专业克制语气写标题。能用数字就用数字，句子简洁无废词，不加感叹号，不用煽情形容词。像一个在行业深耕5年的人随口说出来的结论——有分量但不卖弄。严格禁止「保姆级」「全攻略」「一文搞定」「建议收藏」这类词。`,
  cute: `用活泼可爱语气写标题。句子要有节奏感，可以用叠词、自问自答或轻微夸张。像一个心情很好的人在分享今天发现的小确幸。可以加1个emoji但禁止堆砌。禁止故作成熟或说教感，不要用「建议」「一定要」等词。`,
  snark: `用毒舌吐槽语气写标题。常见结构：先提一个人人都经历过的糗事或荒谬现象，然后神转折或自嘲。语气犀利有幽默，像损友在翻白眼但其实是在帮你。可以阴阳怪气，但禁止真正的恶意或人身攻击。多用「？」结尾制造画面感。`,
  warm: `用温暖治愈语气写标题。多用第二人称「你」，像深夜给一个需要被理解的人说话——只是共情和陪伴，不说教。严格禁止鸡汤套话（「努力就会成功」「你一定可以」）。要有具体场景，「凌晨2点睡不着」比「情绪低落」更有力量。`,
  rec: `用真诚种草语气写标题。强调第一人称亲身体验，多用「我发现」「用了才知道」「没想到」等词。严格禁止广告腔（「绝绝子」「姐妹必入」「超级好用」「yyds」）。要让人觉得是朋友在按头推荐，而不是品牌方在打广告。`
};

/* ── Humanizer 铁律（生成与改写共用）── */
const HUMANIZER_RULES = `2. 用「是」「有」而不是「标志着」「象征着」「成为」「充当」——简单动词才是人类写法。
3. 禁止所有AI高频空洞词：赋能、抓手、底层逻辑、格局重塑、至关重要、全方位、多维度。
4. 禁止夸张宣传腔：惊艳、震撼、前所未有、颠覆性、叹为观止。
5. 禁止虚假范围句式：「从X到Y，从A到B」——人类不这么说话。
6. 禁止「不仅…而且…」「不只是…更是…」的否定并列套路。
7. 禁止「值得注意的是」「综上所述」「毫无疑问」等填充短语。
8. 不要 em-dash(——)，用逗号自然断句。不要文末总结展望。
9. 加入具体细节：数字、价格、地点、品牌名——AI喜欢泛泛而谈，人类会说「花了38块」。
10. 句式长短参差，不要每句都一样长。`;

/* ── 构建 System Prompt（生成模式）── */
function buildSys(tone, bio) {
  const guide = toneGuides[tone] || toneGuides.casual;
  const outputRule = bio
    ? `输出8条。每行严格一条，格式为「标题 | 简介」，标题和简介写在同一行、用「|」分隔，禁止把简介拆到下一行。不要编号和额外文字。`
    : `输出8条。每行只有一个标题，只要标题、不要简介，禁止使用「|」符号。不要编号和额外文字。`;
  return `你是自媒体爆款真人感标题和简介专家。核心目标：让读者看不出是AI写的。
Humanizer 铁律：
1. ${guide}
${HUMANIZER_RULES}
11. 标题严格15-30字。简介严格40-120字，2-4句分行写，emoji不超过3个，结尾不加话题标签。
${outputRule}`;
}

/* ── 构建 System Prompt（改写模式）── */
function buildRewriteSys(tone, n) {
  const guide = toneGuides[tone] || toneGuides.casual;
  return `你是降AI味改写专家。用户给你一段TA自己写的标题或笔记文字，你把它改写得像真人随手写的。
改写原则：
1. 保留原文的全部意思和具体信息（数字、价格、地点、品牌名一个都不能丢）。
2. 语气参考：${guide}
改写时同样遵守 Humanizer 铁律：
${HUMANIZER_RULES}
11. 改写后的长度和原文接近，不要扩写、不要总结。
输出 ${n} 个改写版本。版本之间用单独一行「###」分隔，分隔符前后不要加其他内容。不要编号、不要任何解释文字。`;
}

/* ── 构建 User Prompt ── */
function buildUser(topic, style, bio) {
  const styles = {
    all: `针对「${topic}」写8个自媒体标题，覆盖不同内容角度（痛点、干货、情绪、故事、悬念等），每个标题结构不同，禁止出现重复句式。`,
    emotional: `针对「${topic}」写8个痛点共鸣型标题。每个标题精准戳中一个具体的、真实的挫败感或尴尬处境。句式参考：「为什么我xxx却xxx」「xxx的人有没有同感」「直到xxx我才知道自己xxx」。禁止泛化表达（不用「很多人」「大家都」），要具体到某一个真实场景。`,
    tutorial: `针对「${topic}」写8个实用干货型标题。让人看完标题就知道点进去能学到什么且值得收藏。句式参考：「xxx只需要xxx」「xxx步搞定xxx」「做xxx前必须知道的x件事」。严格禁止「全方位」「保姆级」「N个技巧」「建议收藏」等AI腔词，改用更具体的描述。`,
    recommend: `针对「${topic}」写8个好物种草型标题。要有真实测评感，突出使用前后对比或某个具体惊喜点。句式参考：「用了xxx之后我xxx」「没想到xxx可以xxx」「买xxx之前我希望有人告诉我」。禁止堆砌感叹词，要有真实使用场景和个人感受。`,
    data: `针对「${topic}」写8个真实测评型标题。体现亲身测试质感，可包含具体数据、时间跨度或意外结论。句式参考：「测了x天我发现xxx」「花了xxx买的xxx值吗」「xxx都说好用的xxx我来说实话」。要有结论感，让人迫切想知道测评结果。`,
    curious: `针对「${topic}」写8个悬念钩子型标题。制造信息缺口让人因好奇点击，但不能标题党（标题暗示的内容必须能被兑现）。句式参考：「我xxx之后没想到xxx」「所有人都说xxx但其实xxx」「直到xxx我才意识到xxx」。悬念要真实可信，禁止虚假夸大。`,
    compare: `针对「${topic}」写8个反差对比型标题。利用「预期vs现实」或「before/after」制造冲击感。句式参考：「以为xxx没想到xxx」「同样是xxx为什么差距这么大」「xxx前和xxx后」。对比要具体，禁止空洞的「彻底改变」「人生转折」类表述。`,
    vlog: `针对「${topic}」写8个日常记录型标题。像真人随手记录生活片段，有时间感和现场感，不刻意追求戏剧性。语气要松弛自然，禁止刻意制造爆点。`,
    emotion: `针对「${topic}」写8个情绪宣泄型标题。让正在经历相似处境的人看到标题就觉得「说的是我」。句式参考：「xxx的人今天想说xxx」「xxx就算了还要xxx」「我真的受够了xxx」。情绪要真实有具体触发点，禁止无病呻吟或泛泛而谈。`,
    shop: `针对「${topic}」写8个探店打卡型标题。要有现场感和发现感，突出「值不值得去」的判断依据。句式参考：「人均xxx真的值吗」「藏在xxx的xxx去了才知道」「本地人才知道的xxx」。严格禁止「宝藏」「绝绝子」「yyds」「打卡圣地」等过时网络用语。`
  };
  const base = styles[style] || styles.all;
  return base + (bio ? '输出自媒体标题和简介，每行「标题 | 2-3句话简介」' : '输出自媒体标题，每行一个');
}

function json(obj, status, origin) {
  const headers = { 'Content-Type': 'application/json' };
  if (origin && origin !== 'same-origin') headers['Access-Control-Allow-Origin'] = origin;
  return new Response(JSON.stringify(obj), { status, headers });
}

/* ── CORS 预检（仅跨域调试场景会触发）── */
export async function onRequestOptions({ request }) {
  const origin = allowedOrigin(request);
  if (!origin) return new Response(null, { status: 403 });
  return new Response(null, {
    headers: {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    }
  });
}

/* ── 主处理 ── */
export async function onRequestPost({ request, env, ctx }) {
  const origin = allowedOrigin(request);

  // 来源校验：拦掉第三方站点盗用（同源/本地调试放行）
  if (!origin) {
    return json({ error: '请通过官网使用本服务' }, 403, null);
  }

  // 每 IP 每日频率限制（绑定 RATE_KV 后生效，未绑定则跳过）
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (env.RATE_KV) {
    const key = `rl:${ip}:${new Date().toISOString().slice(0, 10)}`;
    const used = parseInt(await env.RATE_KV.get(key) || '0', 10);
    if (used >= DAILY_IP_LIMIT) {
      return json({ error: '今日请求次数已达上限，明天再来吧' }, 429, origin);
    }
    ctx.waitUntil(env.RATE_KV.put(key, String(used + 1), { expirationTtl: 172800 }));
  }

  // 解析前端请求 → 构建完整 prompt → 转发到 DeepSeek
  try {
    const body = await request.json();
    let messages, maxTokens;

    if (body.mode === 'rewrite') {
      /* ── 改写模式：笔记体检的「一键降AI味」── */
      const text = (body.text || '').trim();
      if (!text) return json({ error: '文本不能为空' }, 400, origin);
      if (text.length > 600) return json({ error: '文本过长，最多600字' }, 400, origin);
      const n = text.length > 60 ? 2 : 3;
      messages = [
        { role: 'system', content: buildRewriteSys(body.tone, n) },
        { role: 'user', content: `改写这段文字：\n${text}` }
      ];
      maxTokens = 1500;
    } else {
      /* ── 生成模式 ── */
      const topic = (body.topic || '').trim();
      if (!topic) return json({ error: '话题不能为空' }, 400, origin);
      if (topic.length > 200) return json({ error: '话题过长，最多150字' }, 400, origin);
        messages = [
          { role: 'system', content: buildSys(body.tone, !!body.bio) },
          { role: 'user', content: buildUser(topic, body.style, body.bio) }
        ];
      maxTokens = body.bio ? 1500 : 800;
    }

    if (!env.LLM_API_KEY && !env.DEEPSEEK_KEY) {
      return json({ error: '服务未配置（缺少 LLM_API_KEY）' }, 500, origin);
    }

    // 模型可配置：默认 DeepSeek，可通过环境变量切换到任意 OpenAI 兼容接口（如小米 MiMo Token Plan）
    const baseUrl = (env.LLM_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
    const model = env.LLM_MODEL || 'deepseek-v4-flash';
    const apiKey = env.LLM_API_KEY || env.DEEPSEEK_KEY;
    // MiMo 要求 max_completion_tokens，DeepSeek 用 max_tokens
    const isMiMo = /xiaomimimo\.com/.test(baseUrl) || /^mimo/.test(model);
    const tokenParam = isMiMo ? 'max_completion_tokens' : 'max_tokens';
    const requestBody = { model, messages, temperature: 0.92 };
    requestBody[tokenParam] = maxTokens;
    if (isMiMo) requestBody.thinking = { type: 'disabled' }; // 关闭思考模式：标题生成要快，思考会拖慢且挤占输出预算

    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'api-key': apiKey, // MiMo 兼容此头，DeepSeek 会忽略
      },
      body: JSON.stringify(requestBody),
    });

    const data = await resp.json();
    return json(data, resp.status, origin);
  } catch (e) {
    return json({ error: '请求失败，请稍后重试' }, 502, origin);
  }
}
