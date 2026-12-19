import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import { gatewayIdentityForRecord, resolveGatewayItem } from '../services/gatewayInventoryService.js';

const id = () => new mongoose.Types.ObjectId();

test('gateway matches one active company item in one query and refuses ambiguous mappings', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
}, async () => {
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_mapping_test_${id()}?replicaSet=orient_dispatch_test`, {
    serverSelectionTimeoutMS: 5000, monitorCommands: true,
  });
  try {
    await Promise.all([ItemFamily.init(), ItemMaster.init()]);
    const companyId = id();
    const otherCompany = id();
    const familyId = id();
    const spec = { companyId, productCode: 1, temperatureValue: 1260, densityValue: 128 };
    const direct = { ...spec, dimensions: { length: 7300, width: 610, thickness: 8 } };
    const legacy = { ...spec, companyId: String(companyId), sizeCode: 9 };
    const attributes = gatewayIdentityForRecord(direct).attributes;
    const item = (sku, overrides) => ({
      companyId, familyId, sku, status: 'active', attributeFingerprint: sku, attributes,
      capabilities: { inventory: true }, baseUom: 'roll', catchUom: 'kg', catchMode: 'MEASURED',
      trackingPolicy: { serialTracked: true }, ...overrides,
    });
    await ItemFamily.collection.insertMany([
      { _id: familyId, companyId, code: 'BLANKET', status: 'archived' },
      { companyId: otherCompany, code: 'BLANKET', status: 'active' },
    ]);
    assert.match((await resolveGatewayItem(legacy)).message, /family BLANKET was not found/);
    await ItemFamily.collection.updateOne({ _id: familyId }, { $set: { status: 'active' } });
    await ItemMaster.collection.insertMany([
      item('OTHER-COMPANY', { companyId: otherCompany }),
      item('OTHER-FAMILY', { familyId: id() }),
      item('INACTIVE', { status: 'archived' }),
      item('NO-INVENTORY', { capabilities: { inventory: false } }),
      item('WRONG-SIZE', { attributes: gatewayIdentityForRecord({ ...spec, sizeCode: 8 }).attributes }),
    ]);
    assert.match((await resolveGatewayItem(direct)).message, /No active BLANKET/);
    const { insertedId } = await ItemMaster.collection.insertOne(item('ROLL'));
    const reads = [];
    const client = mongoose.connection.getClient();
    const observe = ({ commandName }) => {
      if (['find', 'aggregate'].includes(commandName)) reads.push(commandName);
    };
    client.on('commandStarted', observe);
    const resolved = await resolveGatewayItem(legacy);
    client.off('commandStarted', observe);
    assert.deepEqual(reads, ['aggregate']);
    assert.equal(resolved.status, 'RESOLVED');
    assert.deepEqual(resolved.item._id, insertedId);
    assert.equal(resolved.item.sku, 'ROLL');
    assert.equal(resolved.item.trackingPolicy.serialTracked, true);
    assert.deepEqual(await resolveGatewayItem(direct), resolved);

    await ItemMaster.collection.insertOne(item('SECOND-ROLL'));
    const ambiguous = await resolveGatewayItem(direct);
    assert.equal(ambiguous.item, null);
    assert.equal(ambiguous.status, 'PENDING_MAPPING');
    assert.match(ambiguous.message, /Multiple active BLANKET/);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
