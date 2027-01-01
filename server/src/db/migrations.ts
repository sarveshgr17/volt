import { transaction, type Database } from './connection.js';

// PostgreSQL starts a new history. M2 adds attempts and ledger, M3 adds user FKs.
const migrations = [
  {
    id: '001_postgres',
    sql: `
    CREATE TABLE vendors (
      owner_id uuid NOT NULL, id text NOT NULL,
      name text NOT NULL CHECK (btrim(name) <> ''),
      normalized_name text NOT NULL CHECK (btrim(normalized_name) <> ''),
      aliases jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(aliases) = 'array'
        AND NOT jsonb_path_exists(aliases, '$[*] ? (@.type() != "string")')),
      tax_id text, status text NOT NULL CHECK (status IN ('approved', 'blocked')),
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_id,id), UNIQUE(owner_id,normalized_name), UNIQUE(owner_id,tax_id)
    );
    CREATE INDEX idx_vendors_status ON vendors(owner_id,status);

    CREATE TABLE uploaded_files (
      owner_id uuid NOT NULL, id uuid NOT NULL,
      file_name text NOT NULL, mime_type text NOT NULL CHECK (mime_type = 'application/pdf'),
      size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 10485760),
      sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
      content bytea NOT NULL CHECK (octet_length(content) = size_bytes),
      created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(owner_id,id)
    );
    CREATE INDEX idx_files_hash ON uploaded_files(owner_id,sha256);

    CREATE TABLE purchase_orders (
      owner_id uuid NOT NULL, id text NOT NULL, vendor_id text NOT NULL, uploaded_file_id uuid,
      currency text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
      line_items jsonb NOT NULL CHECK (jsonb_typeof(line_items) = 'array' AND jsonb_array_length(line_items) BETWEEN 1 AND 100),
      subtotal_cents bigint NOT NULL CHECK (subtotal_cents >= 0),
      tax_cents bigint NOT NULL CHECK (tax_cents >= 0),
      total_cents bigint NOT NULL CHECK (total_cents = subtotal_cents + tax_cents),
      valid_from date NOT NULL, valid_until date NOT NULL CHECK (valid_until >= valid_from),
      status text NOT NULL CHECK (status IN ('open','closed')),
      created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(owner_id,id),
      FOREIGN KEY(owner_id,vendor_id) REFERENCES vendors(owner_id,id),
      FOREIGN KEY(owner_id,uploaded_file_id) REFERENCES uploaded_files(owner_id,id)
    );
    CREATE INDEX idx_po_vendor_id ON purchase_orders(owner_id,vendor_id);
    CREATE INDEX idx_po_status ON purchase_orders(owner_id,status);
    CREATE INDEX idx_po_file ON purchase_orders(owner_id,uploaded_file_id);

    CREATE TABLE runs (
      owner_id uuid NOT NULL, id text NOT NULL,
      status text NOT NULL CHECK (status IN ('queued','running','completed','failed')),
      origin text NOT NULL CHECK (origin IN ('upload','sample','seed')),
      file_name text NOT NULL, uploaded_file_id uuid NOT NULL,
      file_hash text NOT NULL CHECK (file_hash ~ '^[0-9a-f]{64}$'),
      vendor_id text, vendor_name_norm text, po_id text, invoice_number_norm text,
      invoice_date date, invoice_total_cents bigint,
      decision text CHECK (decision IN ('Approve','Flag for review','Reject','Request info')),
      risk_score integer CHECK (risk_score BETWEEN 0 AND 100),
      decision_reasons jsonb CHECK (jsonb_typeof(decision_reasons) = 'array'),
      billed_lines jsonb CHECK (jsonb_typeof(billed_lines) = 'array'),
      explanation text, vendor_email_draft text,
      reviewer_decision text CHECK (reviewer_decision IN ('approved','rejected')),
      reviewer_note text, reviewed_at timestamptz,
      settings_snapshot jsonb NOT NULL CHECK (jsonb_typeof(settings_snapshot) = 'object'),
      error_message text, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
      PRIMARY KEY(owner_id,id),
      FOREIGN KEY(owner_id,uploaded_file_id) REFERENCES uploaded_files(owner_id,id),
      FOREIGN KEY(owner_id,vendor_id) REFERENCES vendors(owner_id,id),
      FOREIGN KEY(owner_id,po_id) REFERENCES purchase_orders(owner_id,id)
    );
    CREATE INDEX idx_runs_file ON runs(owner_id,uploaded_file_id);
    CREATE INDEX idx_runs_status ON runs(owner_id,status);
    CREATE INDEX idx_runs_decision ON runs(owner_id,decision);
    CREATE INDEX idx_runs_po_id ON runs(owner_id,po_id);
    CREATE INDEX idx_runs_vendor_id ON runs(owner_id,vendor_id);
    CREATE INDEX idx_runs_vendor_name_norm ON runs(owner_id,vendor_name_norm);
    CREATE INDEX idx_runs_invoice_number_norm ON runs(owner_id,invoice_number_norm);
    CREATE INDEX idx_runs_created_at ON runs(owner_id,created_at DESC,id DESC);
    CREATE INDEX idx_runs_duplicates ON runs(owner_id,vendor_id,invoice_number_norm,invoice_total_cents);

    CREATE TABLE stage_logs (
      owner_id uuid NOT NULL, id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, run_id text NOT NULL,
      stage text NOT NULL CHECK (stage IN ('intake','extraction','normalisation','vendor_check','po_match','rules','decision','explanation')),
      status text NOT NULL CHECK (status IN ('running','success','failed','skipped')),
      input jsonb, output jsonb, error text, started_at timestamptz NOT NULL,
      ended_at timestamptz CHECK (ended_at >= started_at), duration_ms integer CHECK (duration_ms >= 0),
      UNIQUE(owner_id,run_id,stage), FOREIGN KEY(owner_id,run_id) REFERENCES runs(owner_id,id)
    );
    CREATE INDEX idx_stage_logs_run_id ON stage_logs(owner_id,run_id,id);

    CREATE TABLE extraction_cache (
      owner_id uuid NOT NULL, file_hash text NOT NULL CHECK (file_hash ~ '^[0-9a-f]{64}$'),
      extraction_version text NOT NULL, model text NOT NULL, extracted_json jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(owner_id,file_hash,extraction_version)
    );
    CREATE TABLE settings (
      owner_id uuid NOT NULL, key text NOT NULL CHECK (key IN (
        'tolerance_bps','tax_rounding_tolerance_cents','duplicate_window_days','low_confidence_threshold',
        'vendor_match_probable_threshold','vendor_match_lookalike_threshold','vendor_match_ambiguity_margin',
        'tax_id_warn_distance','max_upload_size_mb','max_pages')),
      value jsonb NOT NULL CHECK (jsonb_typeof(value) = 'number'
        AND (key <> 'max_upload_size_mb' OR (value::numeric BETWEEN 1 AND 10 AND value::numeric = trunc(value::numeric)))),
      updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(owner_id,key)
    );
  `,
  },
];

export async function runMigrations(db: Database): Promise<string[]> {
  const applied: string[] = [];
  for (const migration of migrations) {
    const changed = await transaction(db, async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('volt:migrations:' || current_schema(), 0))",
      );
      await client.query(`CREATE TABLE IF NOT EXISTS _migrations (
        id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
      const result = await client.query('SELECT id FROM _migrations WHERE id = $1', [migration.id]);
      if (result.rowCount) return false;
      await client.query(migration.sql);
      await client.query('INSERT INTO _migrations(id) VALUES ($1)', [migration.id]);
      return true;
    });
    if (changed) applied.push(migration.id);
  }
  return applied;
}
