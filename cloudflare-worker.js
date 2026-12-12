/**
 * VETRINIZER — Free Cloudflare Worker Proxy (No User API Key Required)
 *
 * Setup (~2 minutes):
 * 1. Open https://dash.cloudflare.com -> Workers & Pages -> Create Worker -> name it "vetrinizer-proxy".
 * 2. Paste this code and click "Deploy".
 * 3. Go to Worker Settings -> Variables and Secrets -> Add Secret:
 *      Name:  GEMINI_API_KEY
 *      Value: <your Google AI Studio API key>
 * 4. Copy your Worker URL (e.g., https://vetrinizer-proxy.yourname.workers.dev)
 *    and paste it into VETRINIZER -> Connection Settings -> Cloudflare Proxy,
 *    OR put it inside DEFAULT_PROXY_URL in www/index.html so every user connects automatically.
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
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'Method not allowed' }), {
        status: 405,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }

    if (!env.GEMINI_API_KEY) {
      return new Response(JSON.stringify({ error: 'Server GEMINI_API_KEY secret is not configured.' }), {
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
          generationConfig: generationConfig || { temperature: 0.75 }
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
