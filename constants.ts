// The port the server listens on unless PORT says otherwise.
export const PORT = 4000;

// An upload is held in memory while it is read, so keep it small.
export const MAX_UPLOAD_BYTES = 5_000_000;

export const MAX_LEDGER_ROWS = 20_000;

// The Workers AI model. Set WORKERS_AI_MODEL only to override this default.
export const DEFAULT_WORKERS_AI_MODEL = "@cf/meta/llama-3.1-8b-instruct-fast";
