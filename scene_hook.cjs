const crypto = require('node:crypto');
function stripText(text) {
  return text
    .replace(/<!--scene-illustration-->[\s\S]*?<!--\/scene-illustration-->/g, '[此前附有场景配图]')
    // Recognize our paired image/view links without putting HTML into the chat UI.
    .replace(/!\[这一刻\]\((https:\/\/[^/\s)]+)\/images\/([a-f0-9]{48})\)\s*\[查看配图进度与原图\]\(\1\/p\/\2\)/g, '[此前附有场景配图]');
}
function stripOwnIllustrations(message) {
  if (typeof message.content === 'string') return { ...message, content: stripText(message.content) };
  if (Array.isArray(message.content)) return { ...message, content: message.content.map(p => p.type === 'text' ? { ...p, text: stripText(p.text || '') } : p) };
  return message;
}
function createHook({ url, token, enabled = false, fetchImpl = fetch, timeoutMs = 40000 }) {
  return async function illustrationSuffix({ body, content, signal }) {
    if (!enabled || !content?.trim() || !url || !token || signal?.aborted) return '';
    const messages = [...(body.messages || []), { role: 'assistant', content }]
      .filter(m => ['user','assistant'].includes(m.role))
      .map(stripOwnIllustrations)
      .map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content : Array.isArray(m.content)
        ? m.content.filter(p => p.type === 'text').map(p => p.text || '').join('\n') : '' }))
      .filter(m => m.content.trim()).slice(-8).map(m => ({ ...m, content: m.content.slice(-6000) }));
    const conversationId = String(body.conversation_id || body.metadata?.conversation_id || 'heartbeat-default').slice(0,200);
    const requestId = crypto.createHash('sha256').update(JSON.stringify(messages)).digest('hex');
    try {
      const response = await fetchImpl(url, { method: 'POST', redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type':'application/json' },
        body: JSON.stringify({ conversationId, requestId, messages }),
      });
      if (!response.ok) { await response.body?.cancel(); return ''; }
      const result = await response.json();
      if (!result.draw || !/^[a-f0-9]{48}$/.test(result.id)) return '';
      const page = new URL(result.page_url), image = new URL(result.image_url);
      if (page.protocol !== 'https:' || image.origin !== page.origin || page.username || page.password || image.username || image.password ||
          page.pathname !== `/p/${result.id}` || image.pathname !== `/images/${result.id}`) return '';
      return `\n\n![这一刻](${image.href})\n[查看配图进度与原图](${page.href})`;
    } catch { return ''; }
  };
}
module.exports = { createHook, stripOwnIllustrations };
