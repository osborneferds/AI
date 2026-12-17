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

async function handleApi(request, response, url) {
  if (request.method === 'GET' && url.pathname === '/api/health') {
    await pool.query('SELECT 1');
    return sendJson(response, 200, { status: 'ok', database: 'connected' });
  }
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
