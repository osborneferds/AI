const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const ROOT = __dirname;
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4173);
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_BODY_BYTES = 192 * 1024 * 1024;
const MAX_CHUNKS = 60000;
const MAX_CHUNK_TEXT_BYTES = 160 * 1024 * 1024;
const MAX_TEXT_LENGTH = 30 * 1024 * 1024;
const pool = new Pool({
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE || 'documind',
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || undefined
});

pool.on('error', error => console.error('Unexpected PostgreSQL pool error:', error));

function sendJson(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(value));
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) tooLarge = true;
      if (!tooLarge) chunks.push(chunk);
    });
    request.on('end', () => {
      if (tooLarge) {
        const error = new Error('Request body exceeds the 192 MiB limit');
        error.status = 413;
        reject(error);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const error = new Error('Request body must be valid JSON');
        error.status = 400;
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

function validateDocument(body) {
  const doc = body && body.document;
  if (!doc || typeof doc !== 'object') throw badRequest('Document metadata is required');
  if (typeof doc.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(doc.id)) throw badRequest('Invalid document id');
  if (typeof doc.name !== 'string' || !doc.name.trim() || doc.name.length > 255) throw badRequest('Document name must be 1–255 characters');
  if (!['pdf', 'docx', 'txt'].includes(doc.type)) throw badRequest('Unsupported document type');
  if (!Number.isSafeInteger(doc.size) || doc.size < 0 || doc.size > MAX_FILE_BYTES) throw badRequest('Document size must be between 0 and 25 MiB');
  if (!['ready', 'error', 'processing'].includes(doc.status)) throw badRequest('Invalid document status');
  if (typeof doc.folder !== 'string' || !doc.folder.trim() || doc.folder.length > 100) throw badRequest('Invalid folder name');
  if (!Number.isSafeInteger(doc.textLength) || doc.textLength < 0 || doc.textLength > MAX_TEXT_LENGTH) throw badRequest('Extracted text length must be between 0 and 30 MiB');
  if (!Array.isArray(body.chunks) || body.chunks.length > MAX_CHUNKS) throw badRequest(`Chunks must be an array with at most ${MAX_CHUNKS} entries`);
  let chunkTextBytes = 0;
  for (const chunk of body.chunks) {
    if (!chunk || typeof chunk.text !== 'string' || !chunk.text.trim() || chunk.text.length > 100000) throw badRequest('Each chunk must contain 1–100,000 characters');
    if (chunk.page != null && (!Number.isSafeInteger(chunk.page) || chunk.page < 1)) throw badRequest('Chunk page must be a positive integer');
    chunkTextBytes += Buffer.byteLength(chunk.text, 'utf8');
    if (chunkTextBytes > MAX_CHUNK_TEXT_BYTES) throw badRequest('Combined chunk text exceeds the 160 MiB limit');
  }

  let originalFile = null;
  if (body.originalFileBase64 != null) {
    if (typeof body.originalFileBase64 !== 'string') throw badRequest('Original file must be base64 text');
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body.originalFileBase64)) throw badRequest('Original file is not valid base64');
    originalFile = Buffer.from(body.originalFileBase64, 'base64');
    if (originalFile.length !== doc.size || originalFile.length > MAX_FILE_BYTES) throw badRequest('Original file size does not match document metadata');
  }
  return { doc, originalFile };
}

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

async function saveDocument(request, response) {
  const body = await readJson(request);
  const { doc, originalFile } = validateDocument(body);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO documents
         (id, name, type, size_bytes, folder, status, original_file, extracted_text,
          text_length, training_version, error, uploaded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         type = EXCLUDED.type,
         size_bytes = EXCLUDED.size_bytes,
         folder = EXCLUDED.folder,
         status = EXCLUDED.status,
         original_file = COALESCE(EXCLUDED.original_file, documents.original_file),
         extracted_text = NULL,
         text_length = EXCLUDED.text_length,
         training_version = EXCLUDED.training_version,
         error = EXCLUDED.error`,
      [
        doc.id, doc.name.trim(), doc.type, doc.size, doc.folder.trim(), doc.status,
        originalFile, doc.textLength,
        doc.trainingVersion || null, doc.error || null,
        Number.isFinite(doc.uploadedAt) ? new Date(doc.uploadedAt) : new Date()
      ]
    );
    await client.query('DELETE FROM document_chunks WHERE document_id = $1', [doc.id]);
    if (body.chunks.length) {
      await client.query(
        `INSERT INTO document_chunks (id, document_id, chunk_index, page, content)
         SELECT $1 || '-' || (chunk.ordinality - 1)::text,
                $1,
                (chunk.ordinality - 1)::integer,
                chunk.page,
                chunk.content
         FROM unnest($2::text[], $3::integer[]) WITH ORDINALITY
           AS chunk(content, page, ordinality)`,
        [doc.id, body.chunks.map(chunk => chunk.text), body.chunks.map(chunk => chunk.page || null)]
      );
    }
    await client.query('COMMIT');
    sendJson(response, 201, { id: doc.id, status: 'saved' });
  } catch (error) {
    await client.query('ROLLBACK').catch(rollbackError => console.error('Database rollback failed:', rollbackError));
    throw error;
  } finally {
    client.release();
  }
}

async function listDocuments(response) {
  const result = await pool.query(
    `SELECT d.id, d.name, d.type, d.size_bytes, d.folder, d.status, d.text_length,
            d.training_version, d.error, d.uploaded_at, d.original_file IS NOT NULL AS has_original_file,
            c.id AS chunk_id, c.page AS chunk_page, c.content AS chunk_content
     FROM documents d
     LEFT JOIN document_chunks c ON c.document_id = d.id
     ORDER BY d.uploaded_at DESC, c.chunk_index`
  );
  const documents = new Map();
  for (const row of result.rows) {
    let doc = documents.get(row.id);
    if (!doc) {
      doc = {
        id: row.id,
        name: row.name,
        type: row.type,
        size: Number(row.size_bytes),
        folder: row.folder,
        status: row.status,
        textLength: row.text_length,
        trainingVersion: row.training_version,
        error: row.error,
        uploadedAt: new Date(row.uploaded_at).getTime(),
        hasOriginalFile: row.has_original_file,
        chunks: [],
        pages: []
      };
      documents.set(row.id, doc);
    }
    if (row.chunk_id) {
      doc.chunks.push({
        id: row.chunk_id,
        docId: row.id,
        docName: row.name,
        page: row.chunk_page,
        text: row.chunk_content
      });
      if (row.chunk_page && !doc.pages.includes(row.chunk_page)) doc.pages.push(row.chunk_page);
    }
  }
  sendJson(response, 200, [...documents.values()]);
}

async function sendOriginalFile(id, response) {
  const result = await pool.query('SELECT name, type, original_file FROM documents WHERE id = $1', [id]);
  const row = result.rows[0];
  if (!row) return sendJson(response, 404, { error: 'Document not found' });
  if (!row.original_file) return sendJson(response, 404, { error: 'Original file is not stored for this document' });
  const contentTypes = { pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', txt: 'text/plain; charset=utf-8' };
  response.writeHead(200, {
    'Content-Type': contentTypes[row.type],
    'Content-Length': row.original_file.length,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store'
  });
  response.end(row.original_file);
}



function validId(value, label = 'id') {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value)) throw badRequest('Invalid ' + label);
  return value;
}

function timestamp(value, fallback = new Date()) {
  const date = value == null ? fallback : new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date;
}

async function getAppState(response) {
  const [settingsResult, assistantsResult, linksResult, conversationsResult, messagesResult, notificationsResult] = await Promise.all([
    pool.query('SELECT settings FROM app_settings WHERE id = 1'),
    pool.query('SELECT id, name, icon, color, description, system_prompt, include_all_documents, created_at FROM assistants ORDER BY created_at, id'),
    pool.query('SELECT assistant_id, document_id FROM assistant_documents ORDER BY assistant_id, document_id'),
    pool.query('SELECT id, assistant_id, title, created_at, updated_at FROM conversations ORDER BY updated_at DESC, created_at DESC'),
    pool.query('SELECT id, conversation_id, role, content, citations, created_at FROM messages ORDER BY created_at, id'),
    pool.query('SELECT id, title, message, type, is_read, created_at FROM notifications ORDER BY created_at DESC')
  ]);
  const stored = settingsResult.rows[0]?.settings || {};
  const links = new Map();
  for (const row of linksResult.rows) {
    if (!links.has(row.assistant_id)) links.set(row.assistant_id, []);
    links.get(row.assistant_id).push(row.document_id);
  }
  const messages = new Map();
  for (const row of messagesResult.rows) {
    if (!messages.has(row.conversation_id)) messages.set(row.conversation_id, []);
    messages.get(row.conversation_id).push({
      id: row.id, role: row.role, content: row.content,
      citations: row.citations || [], ts: new Date(row.created_at).getTime()
    });
  }
  const hasData = Boolean(settingsResult.rows.length || assistantsResult.rows.length || conversationsResult.rows.length || notificationsResult.rows.length);
  return sendJson(response, 200, {
    hasData,
    assistants: assistantsResult.rows.map(row => ({
      id: row.id, name: row.name, icon: row.icon, color: row.color,
      description: row.description, systemPrompt: row.system_prompt,
      docIds: row.include_all_documents ? 'all' : (links.get(row.id) || []),
      createdAt: new Date(row.created_at).getTime()
    })),
    conversations: conversationsResult.rows.map(row => ({
      id: row.id, assistantId: row.assistant_id, title: row.title,
      createdAt: new Date(row.created_at).getTime(),
      updatedAt: new Date(row.updated_at).getTime(),
      messages: messages.get(row.id) || []
    })),
    notifications: notificationsResult.rows.map(row => ({
      id: row.id, title: row.title, message: row.message,
      type: row.type, read: row.is_read, timestamp: new Date(row.created_at).getTime()
    })),
    settings: stored.settings || {},
    currentAssistantId: stored.currentAssistantId || null,
    folders: Array.isArray(stored.folders) ? stored.folders : ['General', 'HR', 'Finance', 'Legal'],
    usage: stored.usage || { questionsAsked: 0, documentsProcessed: 0, storageUsedMB: 0 }
  });
}

async function saveAppState(request, response) {
  const body = await readJson(request);
  if (!body || typeof body !== 'object') throw badRequest('Application state is required');
  const assistants = Array.isArray(body.assistants) ? body.assistants : [];
  const conversations = Array.isArray(body.conversations) ? body.conversations : [];
  const notifications = Array.isArray(body.notifications) ? body.notifications.slice(0, 100) : [];
  if (assistants.length > 500 || conversations.length > 5000 || notifications.length > 100) throw badRequest('Application state exceeds supported record limits');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const assistantIds = [];
    for (const assistant of assistants) {
      const id = validId(assistant.id, 'assistant id');
      if (typeof assistant.name !== 'string' || !assistant.name.trim() || assistant.name.length > 160) throw badRequest('Assistant name is required and must be at most 160 characters');
      const includeAll = assistant.docIds === 'all' || !Array.isArray(assistant.docIds);
      await client.query(
        'INSERT INTO assistants (id,name,icon,color,description,system_prompt,include_all_documents,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name,icon=EXCLUDED.icon,color=EXCLUDED.color,description=EXCLUDED.description,system_prompt=EXCLUDED.system_prompt,include_all_documents=EXCLUDED.include_all_documents',
        [id, assistant.name.trim(), String(assistant.icon || '🤖').slice(0, 16),
          /^#[0-9a-fA-F]{6}$/.test(assistant.color || '') ? assistant.color : '#2563EB',
          String(assistant.description || '').slice(0, 2000), String(assistant.systemPrompt || '').slice(0, 20000),
          includeAll, timestamp(assistant.createdAt)]
      );
      assistantIds.push(id);
      await client.query('DELETE FROM assistant_documents WHERE assistant_id = $1', [id]);
      if (!includeAll && assistant.docIds.length) {
        const documentIds = [...new Set(assistant.docIds.map(value => validId(value, 'document id')))];
        await client.query('INSERT INTO assistant_documents (assistant_id,document_id) SELECT $1,id FROM documents WHERE id = ANY($2::text[]) ON CONFLICT DO NOTHING', [id, documentIds]);
      }
    }
    if (assistantIds.length) await client.query('DELETE FROM assistants WHERE NOT (id = ANY($1::text[]))', [assistantIds]);
    else await client.query('DELETE FROM assistants');

    const conversationIds = [];
    for (const conversation of conversations) {
      const id = validId(conversation.id, 'conversation id');
      const assistantId = conversation.assistantId && assistantIds.includes(conversation.assistantId) ? conversation.assistantId : null;
      await client.query(
        'INSERT INTO conversations (id,assistant_id,title,created_at,updated_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET assistant_id=EXCLUDED.assistant_id,title=EXCLUDED.title,updated_at=EXCLUDED.updated_at',
        [id, assistantId, String(conversation.title || 'New conversation').slice(0, 500),
          timestamp(conversation.createdAt), timestamp(conversation.updatedAt || conversation.createdAt)]
      );
      conversationIds.push(id);
      await client.query('DELETE FROM messages WHERE conversation_id = $1', [id]);
      const entries = Array.isArray(conversation.messages) ? conversation.messages : [];
      if (entries.length > 20000) throw badRequest('A conversation contains too many messages');
      for (let index = 0; index < entries.length; index++) {
        const message = entries[index];
        const messageId = validId(message.id || (id + '_' + index), 'message id');
        if (!['user', 'assistant'].includes(message.role)) throw badRequest('Invalid message role');
        if (typeof message.content !== 'string' || message.content.length > 200000) throw badRequest('Message content is invalid or too long');
        await client.query(
          'INSERT INTO messages (id,conversation_id,role,content,citations,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
          [messageId, id, message.role, message.content, JSON.stringify(Array.isArray(message.citations) ? message.citations : []), timestamp(message.ts)]
        );
      }
    }
    if (conversationIds.length) await client.query('DELETE FROM conversations WHERE NOT (id = ANY($1::text[]))', [conversationIds]);
    else await client.query('DELETE FROM conversations');

    const notificationIds = [];
    for (const notification of notifications) {
      const id = validId(notification.id, 'notification id');
      if (typeof notification.title !== 'string' || typeof notification.message !== 'string') throw badRequest('Notification title and message are required');
      const type = ['success', 'info', 'warning', 'error'].includes(notification.type) ? notification.type : 'info';
      await client.query(
        'INSERT INTO notifications (id,title,message,type,is_read,created_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title,message=EXCLUDED.message,type=EXCLUDED.type,is_read=EXCLUDED.is_read',
        [id, notification.title.slice(0, 200), notification.message.slice(0, 2000), type, Boolean(notification.read), timestamp(notification.timestamp)]
      );
      notificationIds.push(id);
    }
    if (notificationIds.length) await client.query('DELETE FROM notifications WHERE NOT (id = ANY($1::text[]))', [notificationIds]);
    else await client.query('DELETE FROM notifications');

    const storedState = {
      settings: body.settings && typeof body.settings === 'object' ? body.settings : {},
      currentAssistantId: typeof body.currentAssistantId === 'string' ? body.currentAssistantId : null,
      folders: Array.isArray(body.folders) ? body.folders.filter(v => typeof v === 'string').slice(0, 200) : ['General'],
      usage: body.usage && typeof body.usage === 'object' ? body.usage : {}
    };
    await client.query('INSERT INTO app_settings (id,settings,updated_at) VALUES (1,$1::jsonb,now()) ON CONFLICT (id) DO UPDATE SET settings=EXCLUDED.settings,updated_at=now()', [JSON.stringify(storedState)]);
    await client.query('COMMIT');
    return sendJson(response, 200, { status: 'saved' });
  } catch (error) {
    await client.query('ROLLBACK').catch(rollbackError => console.error('Database rollback failed:', rollbackError));
    throw error;
  } finally {
    client.release();
  }
}

async function clearAppState(response) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM assistants');
    await client.query('DELETE FROM conversations');
    await client.query('DELETE FROM notifications');
    await client.query('DELETE FROM app_settings');
    await client.query('COMMIT');
    return sendJson(response, 200, { status: 'cleared' });
  } catch (error) {
    await client.query('ROLLBACK').catch(rollbackError => console.error('Database rollback failed:', rollbackError));
    throw error;
  } finally {
    client.release();
  }
}

async function handleApi(request, response, url) {
  if (request.method === 'GET' && url.pathname === '/api/health') {
    await pool.query('SELECT 1');
    return sendJson(response, 200, { status: 'ok', database: 'connected' });
  }
  if (request.method === 'GET' && url.pathname === '/api/state') return getAppState(response);
  if (request.method === 'PUT' && url.pathname === '/api/state') return saveAppState(request, response);
  if (request.method === 'DELETE' && url.pathname === '/api/state') return clearAppState(response);
  if (request.method === 'GET' && url.pathname === '/api/documents') return listDocuments(response);
  if (request.method === 'POST' && url.pathname === '/api/documents') return saveDocument(request, response);
  if (request.method === 'DELETE' && url.pathname === '/api/documents') {
    await pool.query('DELETE FROM documents');
    return sendJson(response, 200, { status: 'cleared' });
  }

  const fileMatch = url.pathname.match(/^\/api\/documents\/([a-zA-Z0-9_-]{1,100})\/file$/);
  if (request.method === 'GET' && fileMatch) return sendOriginalFile(fileMatch[1], response);

  const folderMatch = url.pathname.match(/^\/api\/documents\/([a-zA-Z0-9_-]{1,100})\/folder$/);
  if (request.method === 'PATCH' && folderMatch) {
    const body = await readJson(request);
    if (typeof body.folder !== 'string' || !body.folder.trim() || body.folder.length > 100) throw badRequest('Folder name must be 1–100 characters');
    const result = await pool.query('UPDATE documents SET folder = $2 WHERE id = $1', [folderMatch[1], body.folder.trim()]);
    if (!result.rowCount) return sendJson(response, 404, { error: 'Document not found' });
    return sendJson(response, 200, { status: 'updated' });
  }

  const docMatch = url.pathname.match(/^\/api\/documents\/([a-zA-Z0-9_-]{1,100})$/);
  if (request.method === 'DELETE' && docMatch) {
    const result = await pool.query('DELETE FROM documents WHERE id = $1', [docMatch[1]]);
    if (!result.rowCount) return sendJson(response, 404, { error: 'Document not found' });
    return sendJson(response, 200, { status: 'deleted' });
  }
  return sendJson(response, 404, { error: 'API route not found' });
}

function serveStatic(url, response) {
  const routes = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/index.html': ['index.html', 'text/html; charset=utf-8'],
    '/dist.css': ['dist.css', 'text/css; charset=utf-8']
  };
  const entry = routes[url.pathname];
  if (!entry) return sendJson(response, 404, { error: 'Not found' });
  const filePath = path.join(ROOT, entry[0]);
  fs.readFile(filePath, (error, content) => {
    if (error) {
      console.error(`Could not read ${entry[0]}:`, error);
      return sendJson(response, 500, { error: 'Could not load application file' });
    }
    response.writeHead(200, {
      'Content-Type': entry[1],
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-cache'
    });
    response.end(content);
  });
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/api/')) {
    try {
      await handleApi(request, response, url);
    } catch (error) {
      console.error('API request failed:', error);
      if (!response.headersSent) {
        sendJson(response, error.status || 500, {
          error: error.status ? error.message : 'The API request failed. Check the server log for details.'
        });
      }
    }
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return sendJson(response, 405, { error: 'Method not allowed' });
  serveStatic(url, response);
});

server.listen(PORT, HOST, () => {
  console.log(`DocuMind local app listening at http://${HOST}:${PORT}`);
  console.log(`PostgreSQL target: ${process.env.PGHOST || '127.0.0.1'}:${process.env.PGPORT || 5432}/${process.env.PGDATABASE || 'documind'}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => pool.end().finally(() => process.exit(0)));
  });
}
