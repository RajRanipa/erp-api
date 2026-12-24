import dotenv from 'dotenv';
import mongoose from 'mongoose';
import Campaign from '../models/Campaign.js';
import ItemMaster from '../models/ItemMaster.js';
import ManufacturingRecipe from '../models/ManufacturingRecipe.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import {
  resolveGatewayItem,
  resolveGatewayWarehouseId,
} from '../services/gatewayInventoryService.js';
import {
  blanketBagForReceipt, eligibleGatewayPlasticBagItems, gatewayBlanketPackingComponents,
} from '../services/inventoryService.js';
import { resolveGatewayDimensions } from '../utils/gatewayDimensions.js';

dotenv.config();

const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
const companyId = process.env.GATEWAY_COMPANY_ID;
if (!mongoUri || !mongoose.isValidObjectId(companyId)) {
  console.error('MONGO_URI and a valid GATEWAY_COMPANY_ID are required');
  process.exit(1);
}

await mongoose.connect(mongoUri, { autoCreate: false, autoIndex: false });
try {
  const [warehouseId, campaign, items, recipes, recentRecords] = await Promise.all([
    resolveGatewayWarehouseId(companyId),
    Campaign.findOne({ companyId, status: 'RUNNING' }).select('_id name').lean(),
    ItemMaster.find({ companyId }).select(
      '_id familyId itemClassId sku name status baseUom catchUom trackingPolicy capabilities',
    ).populate({ path: 'familyId', select: 'code status', match: { companyId } })
      .populate({ path: 'itemClassId', select: 'code', match: { companyId } }).lean(),
    ManufacturingRecipe.find({ companyId, status: 'ACTIVE' })
      .select('outputItemId components basisQuantity effectiveFrom effectiveTo')
      .lean(),
    ProductionBlanketRoll.find({ companyId })
      .sort({ at: -1, _id: -1 })
      .limit(200)
      .select('productCode moduleStripCount temperatureValue densityValue sizeCode dimensions')
      .lean(),
  ]);
  const itemById = new Map(items.map(item => [String(item._id), item]));
  const fallbackItems = eligibleGatewayPlasticBagItems(items);
  const configuredItems = items
    .filter(item => item.capabilities?.inventory && item.familyId?.status === 'active')
    .map(item => ({
      itemId: item._id,
      familyCode: item.familyId.code,
      sku: item.sku,
      name: item.name,
      status: item.status,
      baseUom: item.baseUom,
      catchUom: item.catchUom,
      serialTracked: Boolean(item.trackingPolicy?.serialTracked),
    }));
  const uniqueRecords = new Map();
  for (const record of recentRecords) {
    const dimensions = resolveGatewayDimensions(record);
    const key = [
      record.productCode,
      record.moduleStripCount,
      record.temperatureValue,
      record.densityValue,
      dimensions ? `${dimensions.length}×${dimensions.width}×${dimensions.thickness}` : record.sizeCode,
    ].join(':');
    if (!uniqueRecords.has(key)) uniqueRecords.set(key, record);
  }
  const mappings = [];
  for (const record of uniqueRecords.values()) {
    let resolved;
    try {
      resolved = await resolveGatewayItem({ companyId, ...record });
    } catch (error) {
      if (!['INVALID_SIZE_CODE', 'INVALID_GATEWAY_DIMENSIONS'].includes(error?.code)) throw error;
      resolved = { status: 'FAILED', message: error.message };
    }
    mappings.push({
      plc: {
        productCode: record.productCode,
        moduleStripCount: record.moduleStripCount,
        temperature: record.temperatureValue,
        density: record.densityValue,
        sizeCode: record.sizeCode,
        dimensions: resolveGatewayDimensions(record),
      },
      familyCode: resolved.familyCode,
      status: resolved.status,
      itemId: resolved.item?._id || null,
      sku: resolved.item?.sku || null,
      message: resolved.message,
    });
  }
  const now = new Date();
  const activeBoms = new Map(recipes.map(recipe => [String(recipe.outputItemId), recipe]));
  const missingBoms = [];
  const invalidBlanketBoms = [];
  const gatewayPackingIssues = [];
  for (const item of items) {
    if (!item.capabilities?.manufacturable || item.status !== 'active' || item.itemClassId?.code !== 'FINISHED_GOOD') continue;
    const recipe = activeBoms.get(String(item._id));
    if (!recipe || recipe.effectiveFrom > now || (recipe.effectiveTo && recipe.effectiveTo < now)) missingBoms.push(item.sku);
    if (item.familyId?.code !== 'BLANKET') continue;
    const components = recipe?.components.filter(row => row.stage?.trim().toUpperCase() === 'PACKING');
    const packingRecipe = recipe && {
      ...recipe,
      components,
      items: components.map(row => itemById.get(String(row.itemId))).filter(Boolean),
    };
    try {
      blanketBagForReceipt(packingRecipe, item.sku, now);
    } catch (error) {
      if (!error.statusCode) throw error;
      invalidBlanketBoms.push({ sku: item.sku, reason: error.message });
    }
    try {
      gatewayBlanketPackingComponents(packingRecipe, item.sku, now, fallbackItems);
    } catch (error) {
      if (!error.statusCode) throw error;
      gatewayPackingIssues.push({ sku: item.sku, reason: error.message });
    }
  }
  const blanketPackingReady = invalidBlanketBoms.length === 0;
  const gatewaySetupReady = Boolean(warehouseId && campaign)
    && gatewayPackingIssues.length === 0
    && mappings.every(mapping => ['RESOLVED', 'NOT_APPLICABLE'].includes(mapping.status));
  console.log(JSON.stringify({
    gatewayCompanyId: companyId,
    warehouseReady: Boolean(warehouseId),
    warehouseId,
    runningCampaignReady: Boolean(campaign),
    runningCampaign: campaign,
    inventoryRuntime: 'CURRENT_ONLY',
    configuredItems,
    finishedGoodsMissingEffectiveBom: missingBoms,
    mandatoryPlasticBagPacking: {
      ready: blanketPackingReady, invalidBlanketBoms, gatewayIssues: gatewayPackingIssues,
      eligibleFallbackItems: fallbackItems.map(({ _id, sku, name }) => ({ itemId: _id, sku, name })),
    },
    recentSpecificationMappings: mappings,
    gatewaySetupReady,
    ready: gatewaySetupReady && blanketPackingReady && missingBoms.length === 0,
  }, null, 2));
} finally {
  await mongoose.disconnect();
}
