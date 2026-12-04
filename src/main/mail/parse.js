'use strict';

// Shared serialization of parsed messages (used by IMAP and POP3 backends).
// Inline "cid:" images are embedded as data: URIs so HTML bodies render
// with images in the right places. Every part stays in the attachment list
// (inline ones are flagged) so any image can still be saved.

const INLINE_LIMIT = 2 * 1024 * 1024; // per-image cap for data: embedding

function cleanName(name) {
  return String(name || '').replace(/^['"\s]+|['"\s]+$/g, '');
}

const EXTENSIONS = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/bmp': 'bmp', 'image/svg+xml': 'svg', 'image/tiff': 'tiff', 'image/heic': 'heic',
  'application/pdf': 'pdf', 'application/zip': 'zip', 'text/plain': 'txt',
  'text/html': 'html', 'text/calendar': 'ics', 'message/rfc822': 'eml'
};

// Name for a part that came without a filename, e.g. "image-2.png".
function fallbackName(contentType, n) {
  const type = String(contentType || '').toLowerCase().split(';')[0].trim();
  const ext = EXTENSIONS[type];
  const base = (type.startsWith('image/') ? 'image-' : 'attachment-') + n;
  return ext ? base + '.' + ext : base;
}

function flattenAddresses(obj, out) {
  if (!obj) return out;
  for (const entry of Array.isArray(obj) ? obj : [obj]) {
    for (const v of entry.value || []) {
      if (v.group) flattenAddresses({ value: v.group }, out);
      else if (v.address || v.name) out.push({ name: cleanName(v.name), address: v.address || '' });
    }
  }
  return out;
}

function addressText(addr) {
  if (!addr) return '';
  if (Array.isArray(addr)) return addr.map((a) => a.text).filter(Boolean).join(', ');
  return addr.text || '';
}

function serializeParsed(parsed) {
  const attachments = parsed.attachments || [];
  let html = typeof parsed.html === 'string' ? parsed.html : null;
  const inline = new Set();

  if (html) {
    for (const att of attachments) {
      // mailparser flags every part inside multipart/related as `related`
      // and embeds the cid-referenced ones into parsed.html itself.
      if (att.related) {
        inline.add(att);
        continue;
      }
      // Fallback for cid references mailparser left untouched.
      const cid = att.cid || (att.contentId ? String(att.contentId).replace(/[<>]/g, '') : null);
      if (!cid || !att.content || att.content.length > INLINE_LIMIT) continue;
      const marker = 'cid:' + cid;
      if (html.includes(marker)) {
        const dataUri = 'data:' + (att.contentType || 'image/png') + ';base64,' +
          att.content.toString('base64');
        html = html.split(marker).join(dataUri);
        inline.add(att);
      }
    }
  }

  return {
    subject: parsed.subject || '(no subject)',
    from: parsed.from ? parsed.from.text : '',
    fromAddr: flattenAddresses(parsed.from, []),
    to: addressText(parsed.to),
    toAddr: flattenAddresses(parsed.to, []),
    cc: addressText(parsed.cc),
    ccAddr: flattenAddresses(parsed.cc, []),
    date: parsed.date ? parsed.date.toISOString() : null,
    messageId: parsed.messageId || null,
    inReplyTo: parsed.inReplyTo || null,
    references: parsed.references || null,
    html,
    text: parsed.text || '',
    // index is the position in the full attachment array (or, for IMAP
    // messages opened part by part, the bodystructure part id) so the
    // download fetches exactly this part. Inline images are listed too:
    // otherwise images in the body, or related parts the body never
    // shows, could not be saved at all.
    attachments: attachments.map((att, i) => ({
      index: att.part || i,
      filename: att.filename || fallbackName(att.contentType, i + 1),
      contentType: att.contentType || 'application/octet-stream',
      size: att.size || (att.content ? att.content.length : 0),
      inline: inline.has(att)
    }))
  };
}

module.exports = { serializeParsed, cleanName, fallbackName };
