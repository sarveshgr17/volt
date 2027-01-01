import type {
  NormalisedInvoice,
  PoMatchResult,
  VendorMatchResult,
} from '@volt/shared';
import type { Database } from '../../db/connection.js';
import { listPurchaseOrders } from '../../db/purchase-orders.repo.js';
import { listVendors } from '../../db/vendors.repo.js';
import { matchPurchaseOrder } from '../../rules/po-match.js';

export interface PoMatchStageResult {
  poMatch: PoMatchResult;
  outputSnapshot: Record<string, unknown>;
}

/**
 * Stage 5 (po_match): explicitly match single PO reference via matchPurchaseOrder.
 */
export async function runPoMatchStage(
  db: Database,
  normalised: NormalisedInvoice,
  vendorMatch: VendorMatchResult,
  asOf: string,
): Promise<PoMatchStageResult> {
  const purchaseOrders = await listPurchaseOrders(db);
  const vendors = await listVendors(db);
  const poMatch = matchPurchaseOrder(
    normalised,
    vendorMatch,
    purchaseOrders,
    asOf,
    vendors,
  );

  return {
    poMatch,
    outputSnapshot: { ...poMatch },
  };
}
