# Local PostgreSQL setup

The app has a local Node.js API. PostgreSQL stores document metadata, indexed chunks, original files, assistants, assistant-to-document assignments, conversations, messages, application settings, and notifications. Text extraction and the current keyword-based retrieval remain local; this persistence integration does not add an LLM or semantic vector search.

## Database setup

If needed, connect to the local PostgreSQL server in pgAdmin and run `db/01-create-database.sql` from the maintenance database (usually `postgres`). Then select `documind`, open its Query Tool, and run `db/02-schema.sql`. The schema script creates the tables and indexes; re-running it is safe.

The database contains:

- `documents`: metadata, extracted-text length, and original file bytes (up to 25 MiB per file).
- `document_chunks`: indexed passages and page numbers used for local search and citations.
- `assistants` and `assistant_documents`: assistant configurations and their document access rules.
- `conversations` and `messages`: persistent chat history and citations.
- `app_settings`: application preferences, selected assistant, folders, and usage counters.
- `notifications`: persistent notification history.

## Configure and run the local app

1. If your local connection differs from the defaults (`127.0.0.1:5432`, database `documind`, user `postgres`), copy `.env.example` to `.env` and set the matching `PGHOST`, `PGPORT`, `PGDATABASE`, and `PGUSER` values. If PostgreSQL requires a password, set `PGPASSWORD` in `.env`. Never put the password in browser code or share it in chat.
2. In a terminal opened in the project folder, run `npm start`.
3. Open **http://127.0.0.1:4173**. Do not use the `file:///.../index.html` link or another static server; those do not provide the API.
4. The app should show **Connected to local PostgreSQL**. If it reports an error, check the terminal output, credentials, database name, and that the schema was run in `documind`.

The server binds to `127.0.0.1` by default, so it is only available on this computer. The API includes a health check at `/api/health` and a full application-state endpoint at `/api/state`. When the database is empty, the app migrates the current browser assistants, conversations, settings, and notifications into PostgreSQL. Once the database contains application state, PostgreSQL becomes authoritative and the browser state is refreshed from it at startup. Subsequent changes are saved to PostgreSQL automatically. Existing browser documents up to 25 MiB are copied to PostgreSQL on startup when their local index is available. New uploads are indexed locally and then saved to PostgreSQL; delete and folder changes are also synced. Chunk records are stored instead of a duplicate full-text copy. The existing browser search/indexing algorithm still runs locally; writing chunks to PostgreSQL is persistence, not neural-model fine-tuning. The app keeps a local browser copy as a fallback/cache, but assistants, conversations, messages, settings, and notifications are synchronized to PostgreSQL whenever the local API is connected. The Settings and Clear All Data actions also update the database.

## Scope and safety

This is a local-development setup, not a hosted multi-user service. PostgreSQL credentials stay server-side in `.env`, which is excluded from Git. Do not expose this home-computer database or API directly to the internet. A hosted deployment needs authentication, authorization, TLS, backups, and a securely hosted database.
