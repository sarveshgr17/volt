import {
  BilledLineSchema,
  PoLedgerEntrySchema,
  PurchaseOrderSchema,
  PurchaseOrderWithBalanceSchema,
  type PoLedgerEntry,
  type PurchaseOrder,
  type PurchaseOrderWithBalance,
} from '@volt/shared';
import { OWNER_ID, transaction, safeInteger, type Database } from './connection.js';

/**
 * Reconcile spec.md Section 4 qualifying runs rule with Section 11
 * ("Reject, Request info, and Failed runs never consume PO budget"):
 * - Completed 'Approve' runs qualify unless reviewer_decision = 'rejected'.
 * - Completed 'Flag for review' runs qualify only when reviewer_decision = 'approved'.
 * - 'Reject', 'Request info', 'failed', 'queued', and 'running' runs never qualify.
 */
const QUALIFYING_RUN_SQL_PREDICATE = `
  status = 'completed'
  AND (
    (decision = 'Approve' AND (reviewer_decision IS NULL OR reviewer_decision != 'rejected'))
    OR (decision = 'Flag for review' AND reviewer_decision = 'approved')
  )
`;

interface QualifyingRunRow {
  id: string;
  po_id: string;
  invoice_number_norm: string | null;
  invoice_total_cents: number | null;
  billed_lines: unknown;
  decision: string;
  reviewer_decision: string | null;
  created_at: string;
}

export interface PoBillingLedger {
  entries: PoLedgerEntry[];
  billed_total_cents: number;
  billed_quantity_by_line: Record<number, number>;
}

const QUANTITY_SCALE = 10_000;

function toQuantityE4(quantity: number): number {
  return Math.round(quantity * QUANTITY_SCALE);
}

function fromQuantityE4(quantityE4: number): number {
  const value = quantityE4 / QUANTITY_SCALE;
  return Object.is(value, -0) ? 0 : value;
}

function accumulateBilledLinesE4(
  billedQuantityE4ByLine: Record<number, number>,
  rawBilledLines: unknown,
): void {
  if (rawBilledLines === null) {
    return;
  }
  const billedLines = BilledLineSchema.array().parse(rawBilledLines);
  for (const line of billedLines) {
    if (line.quantity !== null) {
      billedQuantityE4ByLine[line.po_line_number] =
        (billedQuantityE4ByLine[line.po_line_number] ?? 0) + toQuantityE4(line.quantity);
    }
  }
}

function quantityMapFromE4(
  quantityE4ByLine: Readonly<Record<number, number>>,
): Record<number, number> {
  const result: Record<number, number> = {};
  for (const [lineNum, qtyE4] of Object.entries(quantityE4ByLine)) {
    result[Number(lineNum)] = fromQuantityE4(qtyE4);
  }
  return result;
}

function aggregateQualifyingRows(rows: ReadonlyArray<QualifyingRunRow>): PoBillingLedger {
  let billedTotalCents = 0n;
  const billedQuantityE4ByLine: Record<number, number> = {};
  const entries: PoLedgerEntry[] = [];

  for (const row of rows) {
    const amountCents = row.invoice_total_cents ?? 0;
    billedTotalCents += BigInt(amountCents);
    accumulateBilledLinesE4(billedQuantityE4ByLine, row.billed_lines);

    entries.push(
      PoLedgerEntrySchema.parse({
        run_id: row.id,
        invoice_number_norm: row.invoice_number_norm,
        amount_cents: amountCents,
        decision: row.decision,
        reviewer_decision: row.reviewer_decision,
        created_at: row.created_at,
      }),
    );
  }

  return {
    entries,
    billed_total_cents: safeInteger(billedTotalCents),
    billed_quantity_by_line: quantityMapFromE4(billedQuantityE4ByLine),
  };
}

function buildPurchaseOrderWithBalanceFromTotals(
  po: PurchaseOrder,
  vendorName: string,
  billedTotalCents: number,
  billedQuantityE4ByLine: Readonly<Record<number, number>>,
): PurchaseOrderWithBalance {
  const lineBalances = po.line_items.map((line) => {
    const billedQtyE4 = billedQuantityE4ByLine[line.line_number] ?? 0;
    const remainingQtyE4 = toQuantityE4(line.quantity) - billedQtyE4;
    return {
      ...line,
      billed_quantity: fromQuantityE4(billedQtyE4),
      remaining_quantity: fromQuantityE4(remainingQtyE4),
    };
  });

  return PurchaseOrderWithBalanceSchema.parse({
    ...po,
    vendor_name: vendorName,
    billed_cents: billedTotalCents,
    // Keep remaining balance as signed integer cents (never clamped to zero).
    remaining_balance_cents: po.total_cents - billedTotalCents,
    line_balances: lineBalances,
  });
}

function buildPurchaseOrderWithBalance(
  po: PurchaseOrder,
  vendorName: string,
  ledger: PoBillingLedger,
): PurchaseOrderWithBalance {
  const billedQtyE4ByLine: Record<number, number> = {};
  for (const [lineNum, qty] of Object.entries(ledger.billed_quantity_by_line)) {
    billedQtyE4ByLine[Number(lineNum)] = toQuantityE4(qty);
  }
  return buildPurchaseOrderWithBalanceFromTotals(
    po,
    vendorName,
    ledger.billed_total_cents,
    billedQtyE4ByLine,
  );
}

export async function listPurchaseOrders(db: Database): Promise<PurchaseOrder[]> {
  const { rows } = await db.query('SELECT * FROM purchase_orders WHERE owner_id=$1 ORDER BY id', [
    OWNER_ID,
  ]);
  return PurchaseOrderSchema.array().parse(rows);
}

export async function getPurchaseOrderById(
  db: Database,
  id: string,
): Promise<PurchaseOrder | null> {
  const { rows } = await db.query('SELECT * FROM purchase_orders WHERE owner_id=$1 AND id=$2', [
    OWNER_ID,
    id,
  ]);
  return rows[0] ? PurchaseOrderSchema.parse(rows[0]) : null;
}

export async function insertPurchaseOrderIfAbsent(
  db: Database,
  po: PurchaseOrder,
): Promise<boolean> {
  const p = PurchaseOrderSchema.parse(po);
  const result = await db.query(
    `INSERT INTO purchase_orders(owner_id,id,vendor_id,uploaded_file_id,currency,line_items,subtotal_cents,tax_cents,
      total_cents,valid_from,valid_until,status,created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(owner_id,id) DO NOTHING`,
    [
      OWNER_ID,
      p.id,
      p.vendor_id,
      p.uploaded_file_id,
      p.currency,
      JSON.stringify(p.line_items),
      p.subtotal_cents,
      p.tax_cents,
      p.total_cents,
      p.valid_from,
      p.valid_until,
      p.status,
      p.created_at,
    ],
  );
  return result.rowCount === 1;
}

export async function createPurchaseOrderTransactionally(
  db: Database,
  preparePo: (existingPos: PurchaseOrder[], client: Database) => Promise<PurchaseOrder>,
): Promise<PurchaseOrderWithBalance> {
  return transaction(db, async (client) => {
    const po = await preparePo(await listPurchaseOrders(client), client);
    if (!(await insertPurchaseOrderIfAbsent(client, po)))
      throw new Error('Purchase order already exists');
    const created = await getPurchaseOrderWithBalanceById(client, po.id);
    if (!created) throw new Error('Could not reload purchase order');
    return created;
  });
}

export async function updatePurchaseOrderTransactionally(
  db: Database,
  poId: string,
  prepareUpdate: (existing: PurchaseOrder) => Pick<PurchaseOrder, 'status' | 'valid_until'>,
) {
  return transaction(db, async (client) => {
    const existing = await getPurchaseOrderById(client, poId);
    if (!existing) return null;
    const next = prepareUpdate(existing);
    await client.query(
      'UPDATE purchase_orders SET status=$3,valid_until=$4 WHERE owner_id=$1 AND id=$2',
      [OWNER_ID, poId, next.status, next.valid_until],
    );
    return await getPurchaseOrderWithBalanceById(client, poId);
  });
}

async function qualifyingRuns(db: Database, poId?: string, excludeRunId?: string) {
  const { rows } = await db.query<QualifyingRunRow>(
    `SELECT id,po_id,invoice_number_norm,invoice_total_cents,billed_lines,decision,reviewer_decision,created_at
     FROM runs WHERE owner_id=$1 AND po_id IS NOT NULL AND ($2::text IS NULL OR po_id=$2)
       AND ($3::text IS NULL OR id<>$3) AND ${QUALIFYING_RUN_SQL_PREDICATE}
     ORDER BY created_at,id`,
    [OWNER_ID, poId, excludeRunId],
  );
  return rows;
}

export async function getPurchaseOrderBillingLedger(
  db: Database,
  poId: string,
  excludeRunId?: string,
): Promise<PoBillingLedger> {
  return aggregateQualifyingRows(await qualifyingRuns(db, poId, excludeRunId));
}

async function ordersWithBalances(db: Database, poId?: string) {
  const { rows } = await db.query<PurchaseOrder & { vendor_name: string }>(
    `SELECT po.*, v.name AS vendor_name FROM purchase_orders po
     JOIN vendors v ON v.owner_id=po.owner_id AND v.id=po.vendor_id
     WHERE po.owner_id=$1 AND ($2::text IS NULL OR po.id=$2) ORDER BY po.id`,
    [OWNER_ID, poId],
  );
  const runs = new Map<string, QualifyingRunRow[]>();
  for (const run of await qualifyingRuns(db, poId)) {
    const group = runs.get(run.po_id) ?? [];
    group.push(run);
    runs.set(run.po_id, group);
  }
  return rows.map((row) =>
    buildPurchaseOrderWithBalance(
      PurchaseOrderSchema.parse(row),
      row.vendor_name,
      aggregateQualifyingRows(runs.get(row.id) ?? []),
    ),
  );
}

export async function getPurchaseOrderWithBalanceById(
  db: Database,
  poId: string,
): Promise<PurchaseOrderWithBalance | null> {
  return (await ordersWithBalances(db, poId))[0] ?? null;
}

export async function listPurchaseOrdersWithBalances(
  db: Database,
): Promise<PurchaseOrderWithBalance[]> {
  return ordersWithBalances(db);
}
