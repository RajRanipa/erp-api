import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import ItemClass from '../models/ItemClass.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import ManufacturingRecipe, { effectiveRecipeFilter } from '../models/ManufacturingRecipe.js';
import ProductionOrder from '../models/ProductionOrder.js';
import '../models/User.js';
import { transitionItemMaster } from '../services/itemMasterService.js';
import { activateRecipe, createRecipe, deleteDraftRecipe, listOrderBomOptions } from '../services/manufacturingService.js';

test('active finished goods can receive BOM drafts while the existing effective revision stays in use', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
}, async () => {
  const companyId = new mongoose.Types.ObjectId();
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_item_activation_${companyId}?replicaSet=orient_dispatch_test`,
    { serverSelectionTimeoutMS: 5000 });
  try {
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    async function approvedItem(classCode, familyCode, baseUom, capabilities) {
      const itemClass = await ItemClass.create({ companyId, code: classCode, name: classCode });
      const family = await ItemFamily.create({
        companyId, itemClassId: itemClass._id, code: familyCode, name: familyCode,
        uomPolicy: { baseUom }, skuPrefix: familyCode, status: 'active',
      });
      return ItemMaster.create({
        companyId, itemClassId: itemClass._id, familyId: family._id, sku: familyCode, name: familyCode,
        baseUom, attributeFingerprint: familyCode, status: 'approved', capabilities,
      });
    }
    const bag = await approvedItem('PACKAGING', 'PLASTIC_BAG', 'nos', { purchasable: true, consumable: true });
    const blanket = await approvedItem('FINISHED_GOOD', 'BLANKET', 'roll', { manufacturable: true });
    const activate = item => transitionItemMaster(companyId, item._id, null, 'active');
    assert.equal((await activate(bag)).status, 'active');
    assert.equal((await activate(blanket)).status, 'active');
    const definition = {
      outputItemId: blanket._id, components: [{ itemId: bag._id, quantity: 1, stage: 'PACKING' }],
    };
    const firstId = await createRecipe(companyId, null, definition);
    const effectiveBom = () => ManufacturingRecipe.exists(effectiveRecipeFilter(companyId, blanket._id));
    assert.equal(await effectiveBom(), null);
    assert.equal((await ItemMaster.findById(blanket._id)).status, 'active');
    await transitionItemMaster(companyId, blanket._id, null, 'blocked');
    assert.equal((await activate(blanket)).status, 'active');

    await activateRecipe(companyId, firstId, null);
    const replacementId = await createRecipe(companyId, null, { ...definition, bomId: firstId });
    assert.ok((await effectiveBom())._id.equals(firstId));
    assert.equal((await ManufacturingRecipe.findById(replacementId)).status, 'DRAFT');
    await activateRecipe(companyId, replacementId, null);
    assert.ok((await effectiveBom())._id.equals(replacementId));
    assert.equal((await ManufacturingRecipe.findById(firstId)).status, 'OBSOLETE');
    await assert.rejects(deleteDraftRecipe(companyId, firstId), { code: 'RECIPE_NOT_DRAFT' });
    await assert.rejects(deleteDraftRecipe(companyId, replacementId), { code: 'RECIPE_NOT_DRAFT' });
    const draftId = await createRecipe(companyId, null, { ...definition, bomId: firstId });
    const options = await listOrderBomOptions(companyId, { outputFamilyCode: 'BLANKET', status: 'DRAFT' });
    assert.deepEqual(options.map(row => String(row._id)), [String(replacementId)]);
    assert.equal(options[0].components, undefined);
    assert.equal(options[0].notes, undefined);
    const order = await ProductionOrder.collection.insertOne({ companyId, recipeId: draftId });
    await assert.rejects(deleteDraftRecipe(companyId, draftId), { code: 'BOM_REVISION_IN_USE' });
    await ProductionOrder.collection.deleteOne({ _id: order.insertedId });
    await deleteDraftRecipe(companyId, draftId);
    assert.equal(await ManufacturingRecipe.exists({ _id: draftId }), null);
    assert.ok((await effectiveBom())._id.equals(replacementId));
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
