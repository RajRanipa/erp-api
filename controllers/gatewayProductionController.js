import { ingestBlanketBatch } from "../services/gatewayProductionService.js";
import { AppError, handleError } from "../utils/errorHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import ItemMaster from "../models/ItemMaster.js";
import { listPackingOptions } from "../services/itemPackingOptionService.js";

export async function gatewayPackingOptions(req, res) {
  try {
    const companyId = process.env.GATEWAY_COMPANY_ID;
    if (!companyId) throw new AppError("Gateway company is not configured.", { statusCode: 503, code: "GATEWAY_NOT_CONFIGURED" });
    const sku = req.params.sku.trim().toUpperCase();
    const item = await ItemMaster.findOne({ companyId, sku, status: 'active' }).select('_id sku baseUom').lean();
    if (!item) throw new AppError("Active product SKU was not found.", { statusCode: 404, code: "ITEM_MASTER_NOT_FOUND" });
    const { options } = await listPackingOptions(companyId, item._id);
    const available = options.filter(option => option.active && option.materialAvailable);
    return sendSuccess(res, { data: { sku: item.sku, baseUom: item.baseUom, options: available.map(option => ({
      packingOptionId: option._id, revision: option.revision, choiceCode: option.choiceCode,
      hmiPackingType: option.hmiSelectable ? option.hmiPackingType : null,
      label: option.label, unitsPerPack: option.unitsPerPack, outerSku: option.outerItemId?.sku ?? null,
      packingSku: option.packingItemId?.sku ?? option.outerItemId?.sku ?? null, baseOnly: option.baseOnly,
    })) } });
  } catch (error) {
    return handleError(res, error, req);
  }
}

export async function ingestBlanketProduction(req, res) {
  const startedAt = performance.now();
  const gatewayId = String(req.body?.gatewayId || req.get('X-Gateway-ID') || 'unknown');
  const clientBatchId = String(req.body?.clientBatchId || req.get('X-Idempotency-Key') || 'unknown');
  const records = Array.isArray(req.body?.records) ? req.body.records : [];
  console.info('[gateway:received]', JSON.stringify({
    gatewayId,
    clientBatchId,
    records: records.length,
    recordIds: records.map(record => String(record?.recordId || 'unknown')),
    requestId: req.requestId || null,
  }));
  try {
    const companyId = process.env.GATEWAY_COMPANY_ID;
    if (!companyId) {
      throw new AppError("Gateway company is not configured.", {
        statusCode: 503,
        code: "GATEWAY_NOT_CONFIGURED",
      });
    }

    const result = await ingestBlanketBatch({
      companyId,
      payload: req.body,
    });

    const ingestMs = Math.round(performance.now() - startedAt);
    res.locals.serverTimings?.push(`gateway_ingest;dur=${ingestMs}`);
    console.info('[gateway:processed]', JSON.stringify({
      gatewayId,
      clientBatchId,
      batchId: String(result.batchId),
      status: result.status,
      inserted: result.summary?.inserted || 0,
      duplicates: result.summary?.duplicates || 0,
      postedToInventory: result.summary?.postedToInventory || 0,
      inventoryPending: result.summary?.inventoryPending || 0,
      failed: result.summary?.failed || 0,
      ingestMs,
    }));

    return sendSuccess(res, {
      message: "Gateway production batch processed.",
      data: result,
    });
  } catch (err) {
    console.error('[gateway:failed]', JSON.stringify({
      gatewayId,
      clientBatchId,
      records: records.length,
      code: err?.code || 'GATEWAY_REQUEST_FAILED',
      message: String(err?.message || err),
      requestId: req.requestId || null,
      ingestMs: Math.round(performance.now() - startedAt),
    }));
    return handleError(res, err, req);
  }
}
