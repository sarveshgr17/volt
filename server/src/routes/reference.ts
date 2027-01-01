import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  CreatePurchaseOrderResponseSchema,
  CreateVendorResponseSchema,
  DeleteVendorResponseSchema,
  ExtractPurchaseOrderResponseSchema,
  PurchaseOrdersListResponseSchema,
  SamplesListResponseSchema,
  SettingsResponseSchema,
  UpdateSettingsRequestSchema,
  VendorsListResponseSchema,
} from '@volt/shared';
import type { AppEnv } from '../config/env.js';
import type { Database } from '../db/connection.js';
import {
  getPurchaseOrderById,
  getPurchaseOrderWithBalanceById,
  listPurchaseOrdersWithBalances,
} from '../db/purchase-orders.repo.js';
import { getRunStats } from '../db/runs.repo.js';
import {
  getAllSettings,
  SettingsValidationError,
  updateSettingsValidated,
} from '../db/settings.repo.js';
import { listVendors } from '../db/vendors.repo.js';
import {
  createIpRateLimiter,
  DEFAULT_PO_CREATE_RATE_LIMIT,
  DEFAULT_PO_EXTRACT_RATE_LIMIT,
  DEFAULT_PO_UPDATE_RATE_LIMIT,
  DEFAULT_SETTINGS_UPDATE_RATE_LIMIT,
  DEFAULT_VENDOR_CREATE_RATE_LIMIT,
  DEFAULT_VENDOR_DELETE_RATE_LIMIT,
  DEFAULT_VENDOR_UPDATE_RATE_LIMIT,
  type RateLimitRuleOptions,
} from '../middleware/rate-limit.js';
import type { GeminiRetryDelayOptions, GeminiTextClient } from '../services/gemini-client.js';
import {
  createInMemoryPdfUploadMiddleware,
  DEFAULT_TEST_INVOICES_DIR,
  loadSampleManifest,
} from '../services/intake-files.js';
import {
  BoundedPoExtractionCache,
  extractPurchaseOrderFromPdfBuffer,
  PoExtractionError,
} from '../services/po-extraction.js';
import {
  PoRegistrationError,
  registerPurchaseOrder,
  updatePurchaseOrder,
} from '../services/po-registration.js';
import {
  registerVendor,
  removeVendor,
  updateVendor,
  VendorRegistrationError,
} from '../services/vendor-registration.js';
import { storePdf } from '../db/uploaded-files.repo.js';
import { sendPdf } from './pdf.js';
import { sendApiError } from './api-error.js';

export interface ReferenceRouterOptions {
  db: Database;
  env?: Pick<AppEnv, 'geminiApiKey' | 'geminiModel' | 'geminiFallbackModel'>;
  testInvoicesDir?: string;
  poExtractionGeminiClient?: GeminiTextClient;
  poExtractionCache?: BoundedPoExtractionCache;
  poExtractionTimeoutMs?: number;
  poExtractionRetry?: GeminiRetryDelayOptions;
  rateLimits?: {
    createVendor?: RateLimitRuleOptions;
    updateVendor?: RateLimitRuleOptions;
    deleteVendor?: RateLimitRuleOptions;
    extractPurchaseOrder?: RateLimitRuleOptions;
    createPurchaseOrder?: RateLimitRuleOptions;
    updatePurchaseOrder?: RateLimitRuleOptions;
    updateSettings?: RateLimitRuleOptions;
  };
}

export function createReferenceRouter(options: ReferenceRouterOptions): Router {
  const { db } = options;
  const testInvoicesDir = options.testInvoicesDir ?? DEFAULT_TEST_INVOICES_DIR;
  const geminiEnv = options.env ?? {
    geminiApiKey: undefined,
    geminiModel: 'gemini-3.5-flash-lite',
    geminiFallbackModel: 'gemini-3.1-flash-lite',
  };
  const poExtractionCache = options.poExtractionCache ?? new BoundedPoExtractionCache();
  const router = Router();

  const createVendorRateLimiter = createIpRateLimiter({
    maxRequests:
      options.rateLimits?.createVendor?.maxRequests ?? DEFAULT_VENDOR_CREATE_RATE_LIMIT.maxRequests,
    windowMs:
      options.rateLimits?.createVendor?.windowMs ?? DEFAULT_VENDOR_CREATE_RATE_LIMIT.windowMs,
    nowMs: options.rateLimits?.createVendor?.nowMs,
    message:
      options.rateLimits?.createVendor?.message ??
      'Too many vendor creation requests from this IP address; please wait before retrying',
  });

  const extractPoRateLimiter = createIpRateLimiter({
    maxRequests:
      options.rateLimits?.extractPurchaseOrder?.maxRequests ??
      DEFAULT_PO_EXTRACT_RATE_LIMIT.maxRequests,
    windowMs:
      options.rateLimits?.extractPurchaseOrder?.windowMs ?? DEFAULT_PO_EXTRACT_RATE_LIMIT.windowMs,
    nowMs: options.rateLimits?.extractPurchaseOrder?.nowMs,
    message:
      options.rateLimits?.extractPurchaseOrder?.message ??
      'Too many purchase order extraction requests from this IP address; please wait before retrying',
  });

  const createPoRateLimiter = createIpRateLimiter({
    maxRequests:
      options.rateLimits?.createPurchaseOrder?.maxRequests ??
      DEFAULT_PO_CREATE_RATE_LIMIT.maxRequests,
    windowMs:
      options.rateLimits?.createPurchaseOrder?.windowMs ?? DEFAULT_PO_CREATE_RATE_LIMIT.windowMs,
    nowMs: options.rateLimits?.createPurchaseOrder?.nowMs,
    message:
      options.rateLimits?.createPurchaseOrder?.message ??
      'Too many purchase order creation requests from this IP address; please wait before retrying',
  });

  const updateVendorRateLimiter = createIpRateLimiter({
    maxRequests:
      options.rateLimits?.updateVendor?.maxRequests ?? DEFAULT_VENDOR_UPDATE_RATE_LIMIT.maxRequests,
    windowMs:
      options.rateLimits?.updateVendor?.windowMs ?? DEFAULT_VENDOR_UPDATE_RATE_LIMIT.windowMs,
    nowMs: options.rateLimits?.updateVendor?.nowMs,
    message:
      options.rateLimits?.updateVendor?.message ??
      'Too many vendor update requests from this IP address; please wait before retrying',
  });

  const deleteVendorRateLimiter = createIpRateLimiter({
    maxRequests:
      options.rateLimits?.deleteVendor?.maxRequests ?? DEFAULT_VENDOR_DELETE_RATE_LIMIT.maxRequests,
    windowMs:
      options.rateLimits?.deleteVendor?.windowMs ?? DEFAULT_VENDOR_DELETE_RATE_LIMIT.windowMs,
    nowMs: options.rateLimits?.deleteVendor?.nowMs,
    message:
      options.rateLimits?.deleteVendor?.message ??
      'Too many vendor deletion requests from this IP address; please wait before retrying',
  });

  const updatePoRateLimiter = createIpRateLimiter({
    maxRequests:
      options.rateLimits?.updatePurchaseOrder?.maxRequests ??
      DEFAULT_PO_UPDATE_RATE_LIMIT.maxRequests,
    windowMs:
      options.rateLimits?.updatePurchaseOrder?.windowMs ?? DEFAULT_PO_UPDATE_RATE_LIMIT.windowMs,
    nowMs: options.rateLimits?.updatePurchaseOrder?.nowMs,
    message:
      options.rateLimits?.updatePurchaseOrder?.message ??
      'Too many purchase order update requests from this IP address; please wait before retrying',
  });

  const updateSettingsRateLimiter = createIpRateLimiter({
    maxRequests:
      options.rateLimits?.updateSettings?.maxRequests ??
      DEFAULT_SETTINGS_UPDATE_RATE_LIMIT.maxRequests,
    windowMs:
      options.rateLimits?.updateSettings?.windowMs ?? DEFAULT_SETTINGS_UPDATE_RATE_LIMIT.windowMs,
    nowMs: options.rateLimits?.updateSettings?.nowMs,
    message:
      options.rateLimits?.updateSettings?.message ??
      'Too many settings update requests from this IP address; please wait before retrying',
  });

  const poUploadMiddleware = createInMemoryPdfUploadMiddleware({
    getMaxUploadSizeMb: async () => (await getAllSettings(db)).max_upload_size_mb,
  });

  router.get('/stats', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(await getRunStats(db));
  });

  router.get('/vendors', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(VendorsListResponseSchema.parse({ items: await listVendors(db) }));
  });

  router.post('/vendors', createVendorRateLimiter, async (req, res, next) => {
    try {
      const vendor = await registerVendor(db, req.body);
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json(CreateVendorResponseSchema.parse({ vendor }));
    } catch (err) {
      if (err instanceof VendorRegistrationError) {
        sendApiError(res, err.status, err.code, err.message, err.details);
        return;
      }
      next(err);
    }
  });

  router.patch('/vendors/:id', updateVendorRateLimiter, async (req, res, next) => {
    try {
      const vendorId = typeof req.params.id === 'string' ? req.params.id : '';
      const vendor = await updateVendor(db, vendorId, req.body);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(CreateVendorResponseSchema.parse({ vendor }));
    } catch (err) {
      if (err instanceof VendorRegistrationError) {
        sendApiError(res, err.status, err.code, err.message, err.details);
        return;
      }
      next(err);
    }
  });

  router.delete('/vendors/:id', deleteVendorRateLimiter, async (req, res, next) => {
    try {
      const vendorId = typeof req.params.id === 'string' ? req.params.id : '';
      const result = await removeVendor(db, vendorId);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(DeleteVendorResponseSchema.parse(result));
    } catch (err) {
      if (err instanceof VendorRegistrationError) {
        sendApiError(res, err.status, err.code, err.message, err.details);
        return;
      }
      next(err);
    }
  });

  router.get('/purchase-orders', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(
      PurchaseOrdersListResponseSchema.parse({
        items: await listPurchaseOrdersWithBalances(db),
      }),
    );
  });

  router.post(
    '/purchase-orders/extract',
    extractPoRateLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      const contentType = req.headers['content-type'] ?? '';
      if (!contentType.toLowerCase().includes('multipart/form-data')) {
        sendApiError(
          res,
          400,
          'INVALID_REQUEST',
          'Upload a single purchase order PDF using multipart/form-data ("file")',
        );
        return;
      }
      await poUploadMiddleware(req, res, next);
    },
    async (req: Request, res: Response, next: NextFunction) => {
      if (!req.file) {
        sendApiError(
          res,
          400,
          'MISSING_FILE',
          'Attach a purchase order PDF file under field "file"',
        );
        return;
      }

      const abortController = new AbortController();
      const handleClose = (): void => {
        if (!res.writableFinished) {
          abortController.abort();
        }
      };
      res.once('close', handleClose);

      try {
        const draft = await extractPurchaseOrderFromPdfBuffer(
          db,
          {
            buffer: req.file.buffer,
            originalFileName: req.file.originalname,
            env: geminiEnv,
          },
          {
            geminiClient: options.poExtractionGeminiClient,
            cache: poExtractionCache,
            timeoutMs: options.poExtractionTimeoutMs,
            retry: options.poExtractionRetry,
            signal: abortController.signal,
          },
        );
        if (res.writableEnded || res.destroyed) return;
        const file = await storePdf(db, draft.file_name, req.file.buffer);
        res.setHeader('Cache-Control', 'no-store');
        res
          .status(200)
          .json(ExtractPurchaseOrderResponseSchema.parse({ draft, uploaded_file_id: file.id }));
      } catch (err) {
        if (res.writableEnded || res.destroyed) return;
        if (err instanceof PoExtractionError) {
          if (err.code === 'EXTRACTION_CANCELLED') {
            res.end();
            return;
          }
          sendApiError(res, err.status, err.code, err.message);
          return;
        }
        next(err);
      } finally {
        res.off('close', handleClose);
      }
    },
  );

  router.post('/purchase-orders', createPoRateLimiter, async (req, res, next) => {
    try {
      const purchaseOrder = await registerPurchaseOrder(db, req.body);
      res.setHeader('Cache-Control', 'no-store');
      res
        .status(201)
        .json(CreatePurchaseOrderResponseSchema.parse({ purchase_order: purchaseOrder }));
    } catch (err) {
      if (err instanceof PoRegistrationError) {
        sendApiError(res, err.status, err.code, err.message, err.details);
        return;
      }
      next(err);
    }
  });

  router.get('/purchase-orders/:id/file', async (req, res) => {
    const po = await getPurchaseOrderById(db, req.params.id);
    await sendPdf(db, res, po?.uploaded_file_id);
  });

  router.get('/purchase-orders/:id', async (req, res) => {
    const poId = req.params.id ?? '';
    const po = await getPurchaseOrderWithBalanceById(db, poId);
    if (!po) {
      sendApiError(res, 404, 'PO_NOT_FOUND', `Purchase order "${poId}" was not found`);
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(po);
  });

  router.patch('/purchase-orders/:id', updatePoRateLimiter, async (req, res, next) => {
    try {
      const poId = typeof req.params.id === 'string' ? req.params.id : '';
      const purchaseOrder = await updatePurchaseOrder(db, poId, req.body);
      res.setHeader('Cache-Control', 'no-store');
      res
        .status(200)
        .json(CreatePurchaseOrderResponseSchema.parse({ purchase_order: purchaseOrder }));
    } catch (err) {
      if (err instanceof PoRegistrationError) {
        sendApiError(res, err.status, err.code, err.message, err.details);
        return;
      }
      next(err);
    }
  });

  router.get('/settings', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(SettingsResponseSchema.parse({ settings: await getAllSettings(db) }));
  });

  router.patch('/settings', updateSettingsRateLimiter, async (req, res, next) => {
    const parsed = UpdateSettingsRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      sendApiError(
        res,
        400,
        'INVALID_REQUEST',
        parsed.error.issues[0]?.message ?? 'Invalid settings update payload',
        parsed.error.issues,
      );
      return;
    }

    try {
      const settings = await updateSettingsValidated(db, parsed.data);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(SettingsResponseSchema.parse({ settings }));
    } catch (err) {
      if (err instanceof SettingsValidationError) {
        sendApiError(res, err.status, err.code, err.message, err.details);
        return;
      }
      next(err);
    }
  });

  router.get('/samples', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(
      SamplesListResponseSchema.parse({
        items: loadSampleManifest(testInvoicesDir),
      }),
    );
  });

  return router;
}
