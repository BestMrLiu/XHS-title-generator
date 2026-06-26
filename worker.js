/**
 * Cloudflare Worker — DeepSeek API 代理
 * 部署后设置环境变量 DEEPSEEK_KEY=sk-xxx
 */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // CORS 预检
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400',
        }
      });
    }

    // 只接受 POST /api/generate
    if (request.method !== 'POST' || url.pathname !== '/api/generate') {
      return new Response('Not Found', { status: 404 });
    }

    // 简易 IP 频率限制（单 IP 每天 50 次）
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const today = new Date().toISOString().slice(0, 10);
    const rateKey = `rate:${ip}:${today}`;

    // 使用 KV 做频率限制（如果未绑定 KV 则跳过快检查）
    if (env.RATE_KV) {
      const count = parseInt(await env.RATE_KV.get(rateKey) || '0');
      if (count >= 50) {
        return new Response(JSON.stringify({ error: '今日请求次数已达上限，请明天再试' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
        });
      }
      ctx.waitUntil(env.RATE_KV.put(rateKey, String(count + 1), { expirationTtl: 86400 }));
    }

    // 转发到 DeepSeek API
    try {
      const body = await request.json();
      const resp = await fetch('https://api.deepseek.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${env.DEEPSEEK_KEY}`,
        },
        body: JSON.stringify(body),
      });

      const data = await resp.json();

      return new Response(JSON.stringify(data), {
        status: resp.status,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        }
      });
    } catch (e) {
      return new Response(JSON.stringify({ error: '请求失败，请稍后重试' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }
  }
};
