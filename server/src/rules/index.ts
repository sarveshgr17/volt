import {
  DeterministicEvaluationSchema,
  type DeterministicEvaluation,
  type ExtractedInvoice,
  type PurchaseOrder,
  type RunRecord,
  type SettingsMap,
  type Vendor,
} from '@volt/shared';
import type { Database } from '../db/connection.js';
import {
  getPurchaseOrderBillingLedger,
  listPurchaseOrders,
  type PoBillingLedger,
} from '../db/purchase-orders.repo.js';
import { findDuplicateCandidates } from '../db/runs.repo.js';
import { getAllSettings } from '../db/settings.repo.js';
import { listVendors } from '../db/vendors.repo.js';
import { decideOutcome } from './decision.js';
import { evaluateAllRules } from './evaluate-rules.js';
import { normaliseInvoice } from './normalisation.js';
import { lookupPo, matchPurchaseOrder } from './po-match.js';
import { matchVendor } from './vendor-match.js';

export interface DeterministicDependencies {
  vendors: ReadonlyArray<Vendor>;
  purchaseOrders: ReadonlyArray<PurchaseOrder>;
  settings: SettingsMap;
  asOf?: string;
  duplicateCandidates?: ReadonlyArray<RunRecord>;
  getPoLedger?: (poId: string) => PoBillingLedger;
}

export interface DbEvaluationOptions {
  currentRunId?: string;
  asOf?: string;
  settings?: SettingsMap;
}

/**
 * Evaluate an extracted invoice deterministically using supplied domain data.
 */
export function evaluateInvoiceDeterministic(
  extracted: ExtractedInvoice,
  deps: DeterministicDependencies,
): DeterministicEvaluation {
  const asOf = deps.asOf ?? new Date().toISOString().slice(0, 10);
  const normalised = normaliseInvoice(extracted);
  const vendorMatch = matchVendor(normalised, deps.vendors, deps.settings);
  const poMatch = matchPurchaseOrder(
    normalised,
    vendorMatch,
    deps.purchaseOrders,
    asOf,
    deps.vendors,
  );

  const poLedger =
    poMatch.outcome === 'found' && poMatch.po !== null && deps.getPoLedger
      ? deps.getPoLedger(poMatch.po.id)
      : null;

  const evaluation = evaluateAllRules({
    invoice: normalised,
    vendorMatch,
    poMatch,
    poLedger,
    duplicateCandidates: deps.duplicateCandidates ?? [],
    settings: deps.settings,
    asOf,
  });

  const outcome = decideOutcome({
    vendorMatch,
    poMatch,
    rules: evaluation.rules,
    billedLines: evaluation.billedLines,
  });

  return DeterministicEvaluationSchema.parse({
    normalised,
    vendor_match: vendorMatch,
    po_match: poMatch,
    rules: evaluation.rules,
    decision: outcome.decision,
    risk_score: outcome.risk_score,
    decision_reasons: outcome.decision_reasons,
    billed_lines: outcome.billed_lines,
  });
}

/**
 * Evaluate an extracted invoice deterministically against the PostgreSQL repositories.
 * Uses excludeRunId (currentRunId) when reading PO ledger and duplicate candidates so
 * an already-persisted current run is never double-counted.
 */
export async function evaluateInvoiceFromDb(
  db: Database,
  extracted: ExtractedInvoice,
  options: DbEvaluationOptions = {},
): Promise<DeterministicEvaluation> {
  const vendors = await listVendors(db);
  const purchaseOrders = await listPurchaseOrders(db);
  const settings = options.settings ?? (await getAllSettings(db));
  const excludeId = options.currentRunId ?? '';

  const reference = normaliseInvoice(extracted).po_reference_norm;
  const po = reference ? lookupPo(reference, purchaseOrders) : null;
  const ledger = po ? await getPurchaseOrderBillingLedger(db, po.id, options.currentRunId) : null;

  return evaluateInvoiceDeterministic(extracted, {
    vendors,
    purchaseOrders,
    settings,
    asOf: options.asOf,
    duplicateCandidates: await findDuplicateCandidates(db, excludeId),
    getPoLedger: ledger ? () => ledger : undefined,
  });
}

export * from './normalisation.js';
export * from './vendor-match.js';
export * from './po-match.js';
export * from './types.js';
export * from './invoice-rules.js';
export * from './po-rules.js';
export * from './line-items-vs-po.js';
export * from './duplicate-detection.js';
export * from './evaluate-rules.js';
export * from './decision.js';
