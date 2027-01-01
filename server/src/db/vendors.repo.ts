import { VendorSchema, type Vendor } from '@volt/shared';
import { OWNER_ID, transaction, type Database } from './connection.js';

export class VendorDuplicateIdError extends Error {
  constructor(id: string) {
    super(`Vendor ID "${id}" already exists`);
    this.name = 'VendorDuplicateIdError';
  }
}

export async function listVendors(db: Database): Promise<Vendor[]> {
  const { rows } = await db.query('SELECT * FROM vendors WHERE owner_id=$1 ORDER BY id', [
    OWNER_ID,
  ]);
  return VendorSchema.array().parse(rows);
}

export async function getVendorById(db: Database, id: string): Promise<Vendor | null> {
  const { rows } = await db.query('SELECT * FROM vendors WHERE owner_id=$1 AND id=$2', [
    OWNER_ID,
    id,
  ]);
  return rows[0] ? VendorSchema.parse(rows[0]) : null;
}

export async function insertVendorIfAbsent(db: Database, vendor: Vendor): Promise<boolean> {
  const v = VendorSchema.parse(vendor);
  const result = await db.query(
    `INSERT INTO vendors(owner_id,id,name,normalized_name,aliases,tax_id,status,created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(owner_id,id) DO NOTHING`,
    [
      OWNER_ID,
      v.id,
      v.name,
      v.normalized_name,
      JSON.stringify(v.aliases),
      v.tax_id,
      v.status,
      v.created_at,
    ],
  );
  return result.rowCount === 1;
}

function computeNextVendorId(rows: Vendor[]): string {
  let maxNumeric = 0;
  for (const row of rows) {
    const match = /^VND-?(\d+)$/i.exec(row.id.trim());
    if (!match?.[1]) continue;
    const num = Number.parseInt(match[1], 10);
    if (Number.isFinite(num) && num > maxNumeric) {
      maxNumeric = num;
    }
  }
  const next = maxNumeric + 1;
  return `VND${String(next).padStart(3, '0')}`;
}

// Preserve sequential ID allocation and alias checks across concurrent registrations.
async function vendorsForValidation(client: Database) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('vendors:' || $1::text, 0))", [
    OWNER_ID,
  ]);
  return listVendors(client);
}

export async function createVendorTransactionally(
  db: Database,
  prepareVendor: (nextId: string, existingVendors: Vendor[], client: Database) => Promise<Vendor>,
): Promise<Vendor> {
  return transaction(db, async (client) => {
    const vendors = await vendorsForValidation(client);
    const vendor = VendorSchema.parse(
      await prepareVendor(computeNextVendorId(vendors), vendors, client),
    );
    if (!(await insertVendorIfAbsent(client, vendor))) throw new VendorDuplicateIdError(vendor.id);
    return vendor;
  });
}

export async function updateVendorTransactionally(
  db: Database,
  vendorId: string,
  prepareUpdate: (existing: Vendor, otherVendors: Vendor[]) => Vendor,
): Promise<Vendor | null> {
  return transaction(db, async (client) => {
    const vendors = await vendorsForValidation(client);
    const existing = vendors.find((v) => v.id === vendorId);
    if (!existing) return null;
    const v = VendorSchema.parse(
      prepareUpdate(
        existing,
        vendors.filter((v) => v.id !== vendorId),
      ),
    );
    const { rows } = await client.query(
      `UPDATE vendors SET name=$3, normalized_name=$4, aliases=$5, tax_id=$6, status=$7
       WHERE owner_id=$1 AND id=$2 RETURNING *`,
      [
        OWNER_ID,
        vendorId,
        v.name,
        v.normalized_name,
        JSON.stringify(v.aliases),
        v.tax_id,
        v.status,
      ],
    );
    return rows[0] ? VendorSchema.parse(rows[0]) : null;
  });
}

export type DeleteVendorResult =
  | { deleted: true; id: string; vendor: Vendor }
  | { deleted: false; reason: 'not_found' }
  | {
      deleted: false;
      reason: 'in_use';
      vendor: Vendor;
      purchaseOrderCount: number;
      runCount: number;
    };

export async function deleteVendorById(
  db: Database,
  vendorId: string,
): Promise<DeleteVendorResult> {
  return transaction(db, async (client) => {
    const vendor = await getVendorById(client, vendorId);
    if (!vendor) return { deleted: false, reason: 'not_found' };
    const { rows } = await client.query<{ pos: number; runs: number }>(
      `SELECT (SELECT count(*) FROM purchase_orders WHERE owner_id=$1 AND vendor_id=$2) AS pos,
              (SELECT count(*) FROM runs WHERE owner_id=$1 AND vendor_id=$2) AS runs`,
      [OWNER_ID, vendorId],
    );
    const { pos, runs } = rows[0];
    if (pos || runs)
      return { deleted: false, reason: 'in_use', vendor, purchaseOrderCount: pos, runCount: runs };
    await client.query('DELETE FROM vendors WHERE owner_id=$1 AND id=$2', [OWNER_ID, vendorId]);
    return { deleted: true, id: vendorId, vendor };
  });
}
