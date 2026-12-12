/**
 * VETRINIZER — Cloudflare Worker Proxy + Static Asset Router
 * Deployed at: https://vetri-studio.kongkinh193.workers.dev
 *
 * Add your secret in Cloudflare Dashboard:
 *   Workers & Pages -> vetri-studio -> Settings -> Variables and Secrets -> Add Secret
 *   Name:  GEMINI_API_KEY
 *   Value: <your Google AI Studio API key>
 */

const ALLOWED_MODELS = new Set([
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-4-neon'
]);

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Health check on GET /api
    if (request.method === 'GET' && (url.pathname === '/api' || url.pathname === '/api/')) {
      return new Response(JSON.stringify({
        ok: true,
        service: 'VETRINIZER Gemini Proxy',
        keyConfigured: Boolean(env.GEMINI_API_KEY)
      }), {
        status: 200,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }

    // Serve static app files for any non-API GET request
    if (request.method === 'GET' && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'Method not allowed. Send POST to /api.' }), {
        status: 405,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }

    if (!env.GEMINI_API_KEY) {
      return new Response(JSON.stringify({ error: 'Server GEMINI_API_KEY secret is not configured in Cloudflare.' }), {
        status: 500,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }

    try {
      const { model, prompt, generationConfig } = await request.json();
      const chosenModel = ALLOWED_MODELS.has(model) ? model : 'gemini-3.5-flash-lite';

      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 24000) {
        return new Response(JSON.stringify({ error: 'Invalid or oversized prompt.' }), {
          status: 400,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
        });
      }

      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(chosenModel)}:generateContent`;
      const upstream = await fetch(geminiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': env.GEMINI_API_KEY
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: generationConfig || { temperature: 0.5 }
        })
      });

      const data = await upstream.json();
      if (!upstream.ok) {
        return new Response(JSON.stringify({ error: data.error?.message || 'Gemini API error' }), {
          status: upstream.status,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
        });
      }

      const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
      return new Response(JSON.stringify({ text, model: chosenModel }), {
        status: 200,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message || 'Proxy error' }), {
        status: 500,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }
  }
};
