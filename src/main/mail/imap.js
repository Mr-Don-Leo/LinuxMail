'use strict';

const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { serializeParsed, fallbackName } = require('./parse');

function clientFor(account, credentials) {
  return new ImapFlow({
    host: account.incoming.host,
    port: account.incoming.port,
    secure: account.incoming.security === 'ssl',
    auth: { user: credentials.user, pass: credentials.password },
    logger: false
  });
}

// One persistent connection per account. Connecting + logging in costs
// seconds per operation, so reuse the session and reconnect on failure.
const pool = new Map(); // accountId -> Promise<ImapFlow>

function isConnectionError(err) {
  const msg = (err && err.message) || '';
  return (err && (err.code === 'NoConnection' || err.code === 'ECONNRESET' || err.code === 'EPIPE')) ||
    /socket|connection|closed|timeout/i.test(msg);
}

async function getClient(account, credentials) {
  const existing = pool.get(account.id);
  if (existing) {
    try {
      const client = await existing;
      if (client.usable) return client;
    } catch (_) { /* fall through to reconnect */ }
    pool.delete(account.id);
  }
  const connecting = (async () => {
    const client = clientFor(account, credentials);
    const evict = () => {
      if (pool.get(account.id) === connecting) pool.delete(account.id);
    };
    client.on('error', evict);
    client.on('close', evict);
    await client.connect();
    return client;
  })();
  pool.set(account.id, connecting);
  try {
    return await connecting;
  } catch (err) {
    if (pool.get(account.id) === connecting) pool.delete(account.id);
    throw err;
  }
}

async function withClient(account, credentials, fn) {
  try {
    return await fn(await getClient(account, credentials));
  } catch (err) {
    if (!isConnectionError(err)) throw err;
    // Stale session (idle disconnect, network blip): retry once fresh.
    pool.delete(account.id);
    return fn(await getClient(account, credentials));
  }
}

async function closePool() {
  const clients = [...pool.values()];
  pool.clear();
  await Promise.allSettled(clients.map(async (p) => {
    const client = await p;
    await client.logout().catch(() => client.close());
  }));
}

async function dropClient(accountId) {
  // Forget a pooled session so the next call logs in with fresh credentials.
  const existing = pool.get(accountId);
  if (!existing) return;
  pool.delete(accountId);
  try {
    const client = await existing;
    await client.logout().catch(() => client.close());
  } catch (_) { /* connection never came up */ }
}

async function verify(account, credentials) {
  // One-shot connection — never pooled (used for candidate accounts).
  const client = clientFor(account, credentials);
  await client.connect();
  await client.logout().catch(() => client.close());
}

const SPECIAL_ORDER = { '\\Inbox': 0, '\\Drafts': 1, '\\Sent': 2, '\\Archive': 3, '\\Junk': 4, '\\Trash': 5 };

async function listMailboxes(account, credentials) {
  return withClient(account, credentials, async (client) => {
    const boxes = await client.list({ statusQuery: { messages: true, unseen: true } });
    const mapped = boxes
      .filter((box) => !box.flags || !box.flags.has('\\Noselect'))
      .map((box) => ({
        path: box.path,
        name: box.name,
        specialUse: box.specialUse || (box.path.toUpperCase() === 'INBOX' ? '\\Inbox' : null),
        messages: box.status ? box.status.messages : null,
        unseen: box.status ? box.status.unseen : null
      }));
    mapped.sort((a, b) => {
      const ra = a.specialUse in SPECIAL_ORDER ? SPECIAL_ORDER[a.specialUse] : 9;
      const rb = b.specialUse in SPECIAL_ORDER ? SPECIAL_ORDER[b.specialUse] : 9;
      return ra !== rb ? ra - rb : a.path.localeCompare(b.path);
    });
    return mapped;
  });
}

async function listMessages(account, credentials, mailbox, offset = 0, limit = 30, query = '') {
  return withClient(account, credentials, async (client) => {
    const lock = await client.getMailboxLock(mailbox);
    try {
      let range;
      let total;

      if (query) {
        // Server-side search across headers and body, newest first.
        const uids = (await client.search({ text: query }, { uid: true })) || [];
        total = uids.length;
        const page = uids.reverse().slice(offset, offset + limit);
        if (!page.length) return { total, messages: [] };
        range = { set: page.join(','), uid: true };
      } else {
        total = client.mailbox.exists;
        if (!total) return { total: 0, messages: [] };
        // Newest messages have the highest sequence numbers.
        const end = total - offset;
        if (end < 1) return { total, messages: [] };
        const start = Math.max(1, end - limit + 1);
        range = { set: `${start}:${end}`, uid: false };
      }

      const messages = [];
      for await (const msg of client.fetch(range.set, {
        uid: true,
        envelope: true,
        flags: true,
        bodyStructure: true,
        size: true
      }, { uid: range.uid })) {
        const from = msg.envelope.from && msg.envelope.from[0];
        messages.push({
          uid: msg.uid,
          subject: msg.envelope.subject || '(no subject)',
          from: from ? { name: from.name || '', address: from.address || '' } : null,
          date: msg.envelope.date ? msg.envelope.date.toISOString() : null,
          seen: msg.flags.has('\\Seen'),
          flagged: msg.flags.has('\\Flagged'),
          answered: msg.flags.has('\\Answered'),
          hasAttachments: hasAttachmentParts(msg.bodyStructure),
          size: msg.size || 0
        });
      }
      messages.sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.uid - a.uid);
      return { total, messages };
    } finally {
      lock.release();
    }
  });
}

function hasAttachmentParts(node) {
  if (!node) return false;
  if (node.disposition === 'attachment') return true;
  if (Array.isArray(node.childNodes)) return node.childNodes.some(hasAttachmentParts);
  return false;
}

// Fewer, larger partial fetches: each one is a server round trip, and the
// imapflow default (64 KB) made multi-MB messages take minutes.
const CHUNK_SIZE = 1024 * 1024;
// Messages above this size are opened part by part so attachments are
// never downloaded just to read the text.
const FULL_DOWNLOAD_LIMIT = 2 * 1024 * 1024;
const INLINE_IMAGE_LIMIT = 2 * 1024 * 1024;

async function readStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function downloadPart(client, uid, part) {
  const { meta, content } = await client.download(String(uid), part, { uid: true, chunkSize: CHUNK_SIZE });
  return { meta, content: await readStream(content) };
}

function decodedSize(node) {
  const size = node.size || 0;
  return node.encoding === 'base64' ? Math.floor(size * 3 / 4) : size;
}

// Splits a bodystructure into the text bodies, cid-referenced images and
// real attachments, without downloading anything.
function classifyParts(root) {
  const out = { plain: null, html: null, images: [], attachments: [] };
  const walk = (node) => {
    if (Array.isArray(node.childNodes) && node.type !== 'message/rfc822') {
      node.childNodes.forEach(walk);
      return;
    }
    const part = node.part || '1';
    const params = node.parameters || {};
    const dispParams = node.dispositionParameters || {};
    const isAttachment = node.disposition === 'attachment';
    if (!isAttachment && node.type === 'text/plain' && !out.plain) { out.plain = part; return; }
    if (!isAttachment && node.type === 'text/html' && !out.html) { out.html = part; return; }
    let filename = dispParams.filename || params.name;
    const cid = node.id ? String(node.id).replace(/[<>]/g, '') : null;
    if (!isAttachment && cid && /^image\//.test(node.type || '')) {
      out.images.push({ part, cid, filename, contentType: node.type, size: decodedSize(node) });
      return;
    }
    if (!filename && node.type === 'message/rfc822') {
      filename = ((node.envelope && node.envelope.subject) || 'message') + '.eml';
    }
    out.attachments.push({
      part,
      filename: filename || fallbackName(node.type, out.attachments.length + 1),
      contentType: node.type || 'application/octet-stream',
      size: decodedSize(node)
    });
  };
  walk(root);
  return out;
}

async function downloadText(client, uid, part) {
  // Match mailparser, which normalizes line endings to LF.
  return (await downloadPart(client, uid, part)).content.toString('utf8').replace(/\r\n/g, '\n');
}

async function fetchMessageByParts(client, uid, bodyStructure) {
  const parts = classifyParts(bodyStructure);
  const head = await client.fetchOne(String(uid), { headers: true }, { uid: true });
  // Parsing the header block alone gives mailparser-shaped addresses.
  const parsed = await simpleParser(head.headers);

  const html = parts.html ? await downloadText(client, uid, parts.html) : null;
  let text = parts.plain ? await downloadText(client, uid, parts.plain) : '';
  if (!text && html) {
    // mailparser derives plain text from HTML (used when quoting replies).
    text = (await simpleParser('Content-Type: text/html; charset=utf-8\r\n\r\n' + html)).text || '';
  }

  const attachments = parts.attachments.map((att) => ({ ...att }));
  for (const img of parts.images) {
    const wanted = html && html.includes('cid:' + img.cid) && img.size <= INLINE_IMAGE_LIMIT;
    if (!wanted) {
      attachments.push({ part: img.part, filename: img.filename, contentType: img.contentType, size: img.size });
      continue;
    }
    const { content } = await downloadPart(client, uid, img.part);
    attachments.push({
      part: img.part, cid: img.cid, filename: img.filename, contentType: img.contentType, size: content.length, content
    });
  }

  return serializeParsed({ ...parsed, html, text, attachments });
}

async function fetchMessage(account, credentials, mailbox, uid) {
  return withClient(account, credentials, async (client) => {
    const lock = await client.getMailboxLock(mailbox);
    try {
      const info = await client.fetchOne(String(uid), { size: true, bodyStructure: true }, { uid: true });
      let result;
      if (info && info.bodyStructure && info.size > FULL_DOWNLOAD_LIMIT) {
        result = await fetchMessageByParts(client, uid, info.bodyStructure);
      } else {
        const { content } = await client.download(String(uid), undefined, { uid: true, chunkSize: CHUNK_SIZE });
        result = serializeParsed(await simpleParser(content));
      }
      await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
      return result;
    } finally {
      lock.release();
    }
  });
}

async function fetchAttachment(account, credentials, mailbox, uid, index) {
  return withClient(account, credentials, async (client) => {
    const lock = await client.getMailboxLock(mailbox);
    try {
      if (typeof index === 'string') {
        // Bodystructure part id from a part-by-part fetch: download only it.
        const { meta, content } = await downloadPart(client, uid, index);
        return { filename: meta.filename || null, content };
      }
      const { content } = await client.download(String(uid), undefined, { uid: true, chunkSize: CHUNK_SIZE });
      const parsed = await simpleParser(content);
      const att = (parsed.attachments || [])[index];
      if (!att) throw new Error('Attachment not found');
      return { filename: att.filename || null, content: att.content };
    } finally {
      lock.release();
    }
  });
}

async function setFlag(account, credentials, mailbox, uid, flag, value) {
  const allowed = { seen: '\\Seen', flagged: '\\Flagged' };
  const imapFlag = allowed[flag];
  if (!imapFlag) throw new Error('Unsupported flag: ' + flag);
  return withClient(account, credentials, async (client) => {
    const lock = await client.getMailboxLock(mailbox);
    try {
      if (value) await client.messageFlagsAdd(String(uid), [imapFlag], { uid: true });
      else await client.messageFlagsRemove(String(uid), [imapFlag], { uid: true });
    } finally {
      lock.release();
    }
  });
}

async function deleteMessage(account, credentials, mailbox, uid) {
  return withClient(account, credentials, async (client) => {
    const boxes = await client.list();
    const trash = boxes.find((b) => b.specialUse === '\\Trash');
    const lock = await client.getMailboxLock(mailbox);
    try {
      if (trash && trash.path !== mailbox) {
        await client.messageMove(String(uid), trash.path, { uid: true });
      } else {
        await client.messageDelete(String(uid), { uid: true });
      }
    } finally {
      lock.release();
    }
  });
}

async function emptyMailbox(account, credentials, mailbox) {
  return withClient(account, credentials, async (client) => {
    const lock = await client.getMailboxLock(mailbox);
    try {
      if (client.mailbox.exists > 0) {
        await client.messageDelete('1:*');
      }
    } finally {
      lock.release();
    }
  });
}

async function appendMessage(account, credentials, specialUse, raw, flags) {
  // Save a sent message into the account's Sent folder (if one exists).
  return withClient(account, credentials, async (client) => {
    const boxes = await client.list();
    const target = boxes.find((b) => b.specialUse === specialUse);
    if (!target) return false;
    await client.append(target.path, raw, flags || ['\\Seen']);
    return true;
  });
}

module.exports = {
  closePool,
  dropClient,
  verify,
  listMailboxes,
  listMessages,
  fetchMessage,
  fetchAttachment,
  setFlag,
  deleteMessage,
  emptyMailbox,
  appendMessage
};
