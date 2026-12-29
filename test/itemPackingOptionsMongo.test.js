import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import ItemPackingOption from '../models/ItemPackingOption.js';
import ItemMaster, { ITEM_MASTER_STATUSES } from '../models/ItemMaster.js';
import ItemFamily from '../models/ItemFamily.js';
import ManufacturingRecipe from '../models/ManufacturingRecipe.js';
import ItemClass from '../models/ItemClass.js';
import InventoryLot from '../models/InventoryLot.js';
import InventorySerial from '../models/InventorySerial.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import DispatchOrder from '../models/DispatchOrder.js';
import Warehouse from '../models/Warehouse.js';
import Party from '../models/Party.js';
import Role from '../models/Role.js';
import Membership from '../models/Membership.js';
import User from '../models/User.js';
import { listPackingMaterials, listPackingOptions, savePackingOption, resolvePackingOption, approvedPackingKey, blanketBaseReceiptKey, gatewayHmiPackingSelection, gatewayPackingSelection } from '../services/itemPackingOptionService.js';
import { deleteItemMaster, listItemMasters } from '../services/itemMasterService.js';
import { createSalesOrder, findSalesItems, assignSalesDispatch } from '../services/salesOrderService.js';
import { captureScan, completeDispatch, removeDispatchScan, getDispatchLoadDetails } from '../services/dispatchService.js';
import { postReceipt } from '../services/inventoryService.js';
import { salesDispatch } from '../services/salesSources.js';
import { generateInventorySerial } from '../utils/serialNumber.js';

const id = () => new mongoose.Types.ObjectId();
test('packing mappings, revision-pinned sales, scanned or bulk dispatch and source billing', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 40000,
}, async t => {
  const db = 'orient_pack_options_' + id();
  await mongoose.connect('mongodb://127.0.0.1:28149/' + db + '?replicaSet=orient_dispatch_test', { serverSelectionTimeoutMS: 5000 });
  try {
    await Promise.all([ItemPackingOption.init(), InventoryTransaction.init(), DispatchOrder.init()]);
    const companyId = id(), userId = id(), warehouseId = id(), customerId = id(), roleId = id();
    const fg = id(), packaging = id(), blanket = id(), box = id(), woven = id(), bagFamily = id(), boardFamily = id();
    const product = id(), board = id(), bomBag = id(), plain = id(), branded = id(), wovenPlain = id(), largerBox = id();
    await ItemClass.collection.insertMany([{ _id: fg, companyId, code: 'FINISHED_GOOD', status: 'active' }, { _id: packaging, companyId, code: 'PACKAGING', status: 'active' }]);
    await ItemFamily.collection.insertMany([[blanket,fg,'BLANKET'], [box,packaging,'BOX'], [woven,packaging,'WOVEN_BAG'], [bagFamily,packaging,'PLASTIC_BAG'], [boardFamily,fg,'BOARD']].map(
      ([_id,itemClassId,code]) => ({ _id,companyId,itemClassId,code,name:code,status:'active' })));
    const itemRow = (_id,familyId,itemClassId,brand,serialTracked = false) => ({
      _id, companyId, familyId, itemClassId, status:'active', sku: String(_id), name: String(_id), attributeFingerprint: String(_id),
      baseUom:'nos', trackingPolicy:{ serialTracked }, capabilities: { inventory:true, manufacturable:itemClassId===fg,
        sellable:itemClassId===fg, consumable:itemClassId===packaging }, attributes:brand?[{code:'brand_type',normalizedValue:brand}]:[],
    });
    await ItemMaster.collection.insertMany([itemRow(product,blanket,fg,null,true),itemRow(board,boardFamily,fg),
      itemRow(plain,box,packaging,'plain'),itemRow(branded,box,packaging,'branded'),itemRow(largerBox,box,packaging,'plain'),
      itemRow(wovenPlain,woven,packaging,'plain')]);
    await ItemMaster.collection.insertOne(itemRow(bomBag, bagFamily, packaging));
    const bagLine = itemId => ({itemId, stage:'PACKING', quantity:1, uom:'nos'});
    const activateBag = (output, bag) => ManufacturingRecipe.updateOne({companyId, outputItemId:output, status:'ACTIVE'},
      { $set: { basisQuantity:1, outputUom:'roll', components:[bagLine(bag)] } }, { upsert:true });
    await activateBag(product, bomBag);
    const setup = { choiceCode:21, unitsPerPack:2, active:true, expectedRevision:0, outerItemId:plain };
    const save = (item, data) => savePackingOption(companyId,userId,item,data);
    let option, boardOption;
    await t.test('master validates the exact SKU, material family, grade, revision, status and company', async () => {
      await assert.rejects(save(product,{...setup,outerItemId:branded}), {code:'PACKING_MATERIAL_MISMATCH'});
      await assert.rejects(save(product,{...setup,outerItemId:wovenPlain}), {code:'PACKING_MATERIAL_MISMATCH'});
      await assert.rejects(save(product,{...setup,choiceCode:10}), {code:'UNEXPECTED_OUTER_PACKAGING'});
      await assert.rejects(save(product,{...setup,unitsPerPack:0}), {code:'INVALID_PACKING_OPTION'});
      await assert.rejects(savePackingOption(id(),userId,product,setup), {code:'ITEM_MASTER_NOT_FOUND'});
      const concurrent = await Promise.all([save(product,setup), save(product,setup)]);
      [option] = concurrent;
      assert.equal(String(concurrent[1]._id),String(option._id));
      assert.equal(option.revision,1);
      assert.equal((await listPackingOptions(companyId,product)).options.length,1);
      await assert.rejects(save(product,{choiceCode:10,unitsPerPack:1,expectedRevision:0,active:true}), {code:'INVALID_PACKING_OPTION'});
      // An inherited bag-only mapping saved before the picker became outer-packaging only.
      await ItemPackingOption.create({companyId,itemId:product,choiceCode:10,unitsPerPack:1,revision:1,active:true});
      boardOption=await save(board,{...setup,outerItemId:largerBox});
      assert.equal(String(boardOption.outerItemId._id), String(largerBox));
      await assert.rejects(resolvePackingOption(companyId,board,option._id,1), {code:'PACKING_OPTION_STALE'});
      const disabled = await save(board,{...setup,outerItemId:largerBox,expectedRevision:1,active:false});
      assert.equal(disabled.revision,2);
      await assert.rejects(resolvePackingOption(companyId,board,boardOption._id,2), {code:'PACKING_OPTION_STALE'});
      boardOption=await save(board,{...setup,outerItemId:largerBox,expectedRevision:2});
      await assert.rejects(save(board,{...setup,outerItemId:plain,expectedRevision:1}), {code:'PACKING_OPTION_STALE'});
      const matched = await listItemMasters(companyId, { familyCode:'BOX', brandType:'plain', view:'picker',status:'active' });
      const options = matched.data;
      assert.deepEqual(options.map(o => String(o._id)).sort(),[plain,largerBox].map(String).sort());
    });
    await t.test('HMI resolves only explicit per-SKU and capacity assignments, or one roll in its BOM bag', async () => {
      const output = id(), wovenBranded = id();
      await ItemMaster.collection.insertMany([itemRow(output,blanket,fg), itemRow(wovenBranded,woven,packaging,'branded')]);
      const select = (type, capacity = 2) => gatewayHmiPackingSelection(companyId, output, type, capacity);
      const draft = { expectedRevision: 0, unitsPerPack: 2, active: true };
      const { hmiPackingTypes } = await listPackingOptions(companyId, output);
      assert.deepEqual(hmiPackingTypes.map(type => type.value), [2,3,4,5]);
      assert.equal((await select(1,1)).baseOnly, true);
      assert.equal((await select(1)).status, 'REVIEW_REQUIRED');
      assert.equal((await select(21)).status, 'REVIEW_REQUIRED');
      await assert.rejects(save(output,{ ...draft, packingItemId: plain, hmiPackingType: 1 }), {code:'INVALID_PACKING_OPTION'});
      await assert.rejects(save(output,{ ...draft, packingItemId: plain, hmiPackingType: 3 }), {code:'PACKING_MATERIAL_MISMATCH'});
      await assert.rejects(save(output,{ ...draft, packingItemId: plain, hmiPackingType: 4 }), {code:'PACKING_MATERIAL_MISMATCH'});
      const manual = await save(output, { ...draft, choiceCode: 21, outerItemId: plain });
      assert.equal((await select(5)).status, 'REVIEW_REQUIRED');
      assert.equal((await gatewayPackingSelection(companyId,output,21,2)).status, 'MATCHED');
      const changes = { ...draft, optionId: manual._id, expectedRevision: manual.revision, hmiPackingType: 5 };
      const assigned = await save(output, changes);
      assert.equal((await save(output, changes)).revision, assigned.revision);
      assert.equal(assigned.revision, 2);
      assert.equal(assigned.choiceCode, 21);
      const options = [{ hmiPackingType:5, material:plain, option:assigned }];
      for (const [hmiPackingType, material] of [[2,wovenBranded],[3,wovenPlain],[4,branded]]) {
        options.push({ hmiPackingType, material, option: await save(output, { ...draft, packingItemId:material, hmiPackingType }) });
      }
      for (const { hmiPackingType, material, option } of options) {
        const match = await select(hmiPackingType);
        assert.equal(match.status, 'MATCHED');
        assert.equal(String(match.packingItemId), String(material));
        assert.equal(String(match.packingOptionId), String(option._id));
        assert.equal(match.choiceCode, option.choiceCode);
        assert.equal(match.revision, option.revision);
        assert.equal(match.hmiPackingType, hmiPackingType);
        assert.equal(match.baseOnly, false);
        assert.equal((await select(hmiPackingType,3)).status, 'REVIEW_REQUIRED');
      }
      const second = { ...draft, packingItemId:largerBox, hmiPackingType:5 };
      await assert.rejects(save(output, second), {code:'HMI_PACKING_OPTION_DUPLICATE'});
      assert.equal((await gatewayHmiPackingSelection(id(),output,5,2)).status, 'REVIEW_REQUIRED');
      await save(output, { ...changes, active:false, expectedRevision:2 });
      assert.equal((await select(5)).status,'REVIEW_REQUIRED');
      const replacement = await save(output, second);
      assert.equal(String((await select(5)).packingOptionId), String(replacement._id));
      await save(output, { ...changes, optionId:replacement._id, expectedRevision:1, hmiPackingType:null });
      assert.equal((await select(5)).status, 'REVIEW_REQUIRED');
      const historic = await ItemPackingOption.findById(replacement._id).select('+history').lean();
      assert.equal(historic.history[0].hmiPackingType, 5);
      await save(output, { ...draft, optionId:manual._id, expectedRevision:3 });
      assert.equal((await select(5)).hmiPackingType, 5);
      assert.equal((await gatewayHmiPackingSelection(companyId,output,5,2,[plain])).status,'REVIEW_REQUIRED');
      await activateBag(output, plain);
      assert.equal((await select(5)).status, 'REVIEW_REQUIRED');
      assert.equal((await gatewayHmiPackingSelection(companyId,output,5,2,[bomBag])).status,'MATCHED');
      await ItemMaster.updateOne({_id:wovenBranded},{attributes:[{code:'brand_type',normalizedValue:'plain'}]});
      assert.equal((await select(2)).status, 'REVIEW_REQUIRED');
      const wovenOption = options.find(row => row.hmiPackingType === 2).option;
      await assert.rejects(resolvePackingOption(companyId,output,wovenOption._id,wovenOption.revision,null,2),
        {code:'PACKING_MATERIAL_MISMATCH'});
      const displayed = await listPackingOptions(companyId,output);
      assert.equal(displayed.options.find(row => row.hmiPackingType === 2).hmiSelectable, false);
      assert.equal(displayed.options.find(row => row.hmiPackingType === 3).hmiSelectable, true);
      const concurrent = await Promise.allSettled([plain,largerBox].map(packingItemId =>
        save(board, {...draft, unitsPerPack:8, packingItemId, hmiPackingType:5})));
      assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(concurrent.find(result => result.status === 'rejected').reason.code, 'HMI_PACKING_OPTION_DUPLICATE');
    });
    await t.test('setup searches active packaging before pagination and preserves existing unavailable options', async () => {
      const output = id(), family = id();
      await ItemFamily.collection.insertOne({ _id:family, companyId, itemClassId:packaging, code:'LINER', name:'Liner', status:'active' });
      const materials = ITEM_MASTER_STATUSES.map(status => ({
        ...itemRow(id(),family,packaging), name:'Liner', sku:'LINER-' + status.toUpperCase(), status,
        searchTokens:['liner'],
      }));
      const first = materials.find(material => material.status === 'active');
      const second = { ...first, _id:id(), sku:'LINER-SECOND', attributeFingerprint:'second' };
      await ItemMaster.collection.insertMany([itemRow(output,blanket,fg), ...materials, second]);
      const picker = await listPackingMaterials(companyId, output, {search:'liner', status:'draft', limit:1});
      assert.equal(picker.data.length, 1);
      assert.equal(picker.meta.hasMore, true);
      const next = await listPackingMaterials(companyId, output, {search:'liner', limit:1, cursor:picker.meta.nextCursor});
      assert.deepEqual([...picker.data,...next.data].map(material => String(material._id)).sort(), [first,second].map(material => String(material._id)).sort());
      const optionInput = material => ({packingItemId:material._id, unitsPerPack:3, active:true, expectedRevision:0});
      for (const material of materials.filter(material => material.status !== 'active')) {
        await assert.rejects(save(output, optionInput(material)), {code:'PACKING_MATERIAL_MISMATCH'});
      }
      const [option, retry, other] = await Promise.all([save(output,optionInput(first)), save(output,optionInput(first)), save(output,optionInput(second))]);
      assert.equal(String(retry._id), String(option._id));
      assert.notEqual(other.choiceCode, option.choiceCode);
      await assert.rejects(save(output, {...optionInput(second), optionId:option._id, expectedRevision:1}), {code:'PACKING_OPTION_DUPLICATE'});
      await ItemMaster.updateOne({_id:first._id}, {status:'blocked'});
      assert.equal((await listPackingOptions(companyId, output)).options.find(row => String(row._id) === String(option._id)).selectable, false);
      await assert.rejects(deleteItemMaster(companyId, first._id, first.sku), {code:'ITEM_DELETE_BLOCKED'});
      const retired = await save(output, {optionId:option._id, unitsPerPack:3, expectedRevision:1, active:false});
      assert.equal(retired.active, false);
      await assert.rejects(save(output, {...optionInput(first),optionId:option._id,expectedRevision:2}), {code:'PACKING_MATERIAL_MISMATCH'});
      await ItemMaster.updateOne({_id:first._id}, {status:'active'});
      assert.equal((await save(output, {...optionInput(first),optionId:option._id,expectedRevision:2})).active, true);
      const otherCapacity = await save(output, {...optionInput(first), unitsPerPack:6});
      assert.equal(otherCapacity.choiceCode, option.choiceCode);
      await assert.rejects(save(output, optionInput({_id:product})), {code:'PACKING_MATERIAL_MISMATCH'});
      await ItemMaster.updateOne({_id:second._id}, {baseUom:'kg'});
      const byWeight = await save(output, {...optionInput(second), unitsPerPack:6});
      assert.equal(byWeight.selectable,true);
      assert.equal(byWeight.materialAvailable,false);
    });
    await t.test('packing choices exclude only materials used in this product’s effective BOM at any stage', async () => {
      const output = id(), alternateBag = id();
      await ItemMaster.collection.insertMany([itemRow(output,boardFamily,fg), itemRow(alternateBag,bagFamily,packaging)]);
      const materialIds = async (itemId = output, query) => (await listPackingMaterials(companyId,itemId,query)).data.map(row => String(row._id));
      const input = material => ({packingItemId:material,unitsPerPack:1,active:true,expectedRevision:0});
      const before = await materialIds();
      assert.ok(before.includes(String(bomBag)));
      assert.ok(before.includes(String(alternateBag)));
      const stored = await save(output,input(plain));
      await ManufacturingRecipe.create({companyId,outputItemId:output,status:'ACTIVE',basisQuantity:1,outputUom:'nos',
        components:[bagLine(bomBag),{...bagLine(plain),stage:'RELEASE'}],
        packingRule:{enabled:true,packItemId:wovenPlain}});
      const ids = await materialIds();
      for (const component of [bomBag,plain,wovenPlain]) {
        assert.ok(!ids.includes(String(component)));
        await assert.rejects(save(output,input(component)), {code:'PACKING_MATERIAL_IN_BOM'});
      }
      assert.ok((await materialIds(product)).includes(String(plain)), 'a different output can still select the box');
      assert.ok(ids.includes(String(alternateBag)));
      const outer = await save(output,input(alternateBag));
      assert.equal(outer.baseOnly,false);
      assert.equal(String(outer.outerItemId._id),String(alternateBag));
      assert.equal(outer.materialAvailable,true);
      assert.equal((await listPackingOptions(companyId,output)).options.find(row => String(row._id) === String(stored._id)).selectable,false);
      await save(output,{optionId:stored._id,unitsPerPack:1,active:false,expectedRevision:1});
      await assert.rejects(save(output,{...input(plain),optionId:stored._id,expectedRevision:2}), {code:'PACKING_MATERIAL_IN_BOM'});
      // Each subsequent page applies the same exclusions, even after its cursor passes an included SKU.
      const firstPage = await listPackingMaterials(companyId,output,{limit:1});
      const later = await materialIds(output,{cursor:firstPage.meta.nextCursor});
      for (const component of [bomBag,plain,wovenPlain]) assert.ok(!later.includes(String(component)));
      await ManufacturingRecipe.updateOne({companyId,outputItemId:output},{effectiveFrom:new Date(Date.now()+86400000)});
      assert.ok((await materialIds()).includes(String(bomBag)));
    });
    await t.test('legacy mappings keep their numeric code, identity and revision when opened from the SKU picker', async () => {
      const output = id(), existingOption = id(), existingBase = id();
      await ItemMaster.collection.insertOne(itemRow(output, blanket, fg));
      await ItemPackingOption.collection.insertMany([
        { _id: existingOption, companyId, itemId: output, outerItemId: plain, choiceCode: 21, unitsPerPack: 2, active: true, revision: 1 },
        { _id: existingBase, companyId, itemId: output, choiceCode: 10, unitsPerPack: 1, active: true, revision: 1 },
      ]);
      const { options } = await listPackingOptions(companyId, output);
      const inherited = options.find(row => row.choiceCode === 10);
      assert.equal(inherited.baseOnly, true);
      assert.equal(inherited.materialAvailable, true);
      assert.equal(inherited.packingItemId, null);
      assert.equal(inherited.selectable, false);
      const fromPicker = await save(output, { packingItemId: plain, unitsPerPack: 2, expectedRevision: 0, active: true });
      assert.equal(String(fromPicker._id), String(existingOption));
      assert.equal(fromPicker.choiceCode, 21);
      assert.equal(fromPicker.revision, 1);
      const edit = await save(output, { optionId: existingOption, packingItemId: largerBox, unitsPerPack: 2, expectedRevision: 1, active: true });
      assert.equal(edit.revision, 2);
      assert.equal(edit.choiceCode, 21);
      const historical = await ItemPackingOption.findById(existingOption).select('+history').lean();
      assert.equal(String(historical.history[0].packingItemId), String(plain));
    });
    await Warehouse.create({_id:warehouseId,companyId,code:'TEST',name:'Test'});
    await Party.collection.insertOne({_id:customerId,companyId,name:'Buyer',code:'BUYER',roles:['CUSTOMER'],status:'active'});
    await User.collection.insertOne({_id:userId,email:'pack@example.test',fullName:'Dispatcher',status:'active',isVerified:true});
    await Role.collection.insertOne({_id:roleId,companyId,key:'dispatcher',permissions:['dispatch:execute'],status:'active'});
    await Membership.collection.insertOne({companyId,userId,roleId,status:'active'});
    const actor={companyId:String(companyId),userId:String(userId)};
    const lot=async(item, lotNo, packingKey, packingLabel, additional = {}, received = 2)=>{
      const receipt=await postReceipt(companyId,userId,{itemId:item,warehouseId,quantity:received,unitCost:10,lotNo,processStatus:additional.processStatus || 'AVAILABLE',idempotencyKey:lotNo});
      const lotId=receipt.transaction.entries[0].lotId;
      await InventoryLot.updateOne({_id:lotId},{$set:{packingKey,packingLabel,...additional}});
      return lotId;
    };
    const label=async(itemId,lotId)=>InventorySerial.create({companyId,itemId,lotId,warehouseId,serialNo:generateInventorySerial()});
    const orderInput=(lines)=>({clientId:String(id()),customerId:String(customerId),vehicleNo:'TEST',lines});
    const line=(item,option,quantity)=>({itemId:String(item),packingOptionId:String(option._id),packingOptionRevision:option.revision,quantity});
    const assign=(order)=>assignSalesDispatch(actor,String(order._id),{clientId:String(id()),warehouseId:String(warehouseId),assignedTo:String(userId)});
    await t.test('the active BOM supplies the only default, and its bag and revision stay pinned after a BOM change', async () => {
      const productId = id();
      const nextBag = id();
      await ItemMaster.collection.insertMany([itemRow(productId,blanket,fg,null,true), itemRow(nextBag,bagFamily,packaging)]);
      await activateBag(productId, bomBag);
      const first = orderInput([{itemId:String(productId),quantity:1}]);
      const catalogRows = await ItemPackingOption.countDocuments({companyId,itemId:productId});
      let pick = (await findSalesItems(actor,String(productId))).find(item=>String(item._id)===String(productId));
      assert.deepEqual(pick.packingOptions.map(row=>[row.label,row.isDefault,row.packingSource]),[['Plastic bag only',true,'BOM']]);
      assert.equal(await ItemPackingOption.countDocuments({companyId,itemId:productId}),catalogRows,'picker makes no catalog writes');
      const [baseChoice] = pick.packingOptions;
      const explicit = await createSalesOrder(actor,orderInput([line(productId,baseChoice,1)]));
      assert.equal(explicit.fulfillmentStatusAtSubmission, 'NEEDS_PRODUCTION_PLANNING');
      const currentReceipt = await lot(productId,'BOM-BAG',blanketBaseReceiptKey(bomBag),'Plastic Bag',{sourceType:'PROD_GATEWAY',
        processStatus:'PACKED',packagingComponents:[{itemId:bomBag,quantity:1,uom:'nos'}]});
      const both = await save(productId,setup);
      pick = (await findSalesItems(actor,String(productId))).find(item=>String(item._id)===String(productId));
      assert.deepEqual(pick.packingOptions.map(row=>row.label),['Plastic bag only','Corrugated box — Plain']);
      assert.equal(pick.packingOptions[1].isDefault,undefined);
      await assert.rejects(createSalesOrder(actor,orderInput([first.lines[0],line(productId,baseChoice,1)])),{code:'DUPLICATE_SALES_ITEM'});
      const order = await createSalesOrder(actor,first);
      assert.equal(order.fulfillmentStatusAtSubmission, 'AVAILABLE');
      assert.equal(String(order.lines[0].packingBomId),String(baseChoice._id));
      assert.equal(String(order.lines[0].packingItemId),String(bomBag));
      assert.equal(String(explicit.lines[0].packingBomId),String(baseChoice._id));
      await ManufacturingRecipe.updateOne({_id:baseChoice._id},{$set:{status:'OBSOLETE'}});
      await ManufacturingRecipe.create({companyId,outputItemId:productId,status:'ACTIVE',basisQuantity:1,outputUom:'roll',revision:2,
        components:[bagLine(nextBag)]});
      await assert.rejects(createSalesOrder(actor,orderInput([line(productId,baseChoice,1)])),{code:'PACKING_OPTION_STALE'});
      const wrongBag = await lot(productId,'NEW-BAG',blanketBaseReceiptKey(nextBag),'Plastic Bag',{sourceType:'MANUAL_RECEIPT',
        processStatus:'PACKED',packagingComponents:[{itemId:nextBag,quantity:1,uom:'nos'}]});
      const boxLot = await lot(productId,'NEW-BOX',approvedPackingKey(both._id,both.revision),'Corrugated box — Plain',{
        processStatus:'PACKED',sourceType:'APPROVED_PACKING',packagingComponents:[{itemId:bomBag,quantity:1,uom:'nos'},{itemId:plain,quantity:0.5,uom:'nos'}]});
      const loaded = await assign(order);
      for (const lotId of [wrongBag,boxLot]) {
        const wrong = await label(productId,lotId);
        await assert.rejects(captureScan(actor,String(loaded._id),wrong.serialNo),{code:'WRONG_DISPATCH_PACKING'});
      }
      const ok = await label(productId,currentReceipt);
      const scanned = await captureScan(actor,String(loaded._id),ok.serialNo);
      assert.equal(String(scanned.scans[0].packingBomId),String(baseChoice._id));
      await completeDispatch(actor,String(loaded._id));
      assert.equal((await InventoryLot.findById(currentReceipt)).onHandQuantity,1);
      assert.equal((await InventoryLot.findById(wrongBag)).onHandQuantity,2);
      assert.equal((await InventoryLot.findById(boxLot)).onHandQuantity,2);
    });
    await t.test('same item in two options scans into its matching line, consumes the exact lots and bills once per SKU',async()=>{
      const wrong=await lot(product,'WRONG','LEGACY','Box');
      const bag=await lot(product,'BAG',blanketBaseReceiptKey(bomBag),'Plastic Bag',{sourceType:'PROD_GATEWAY',processStatus:'PACKED',
        packagingComponents:[{itemId:bomBag,quantity:1,uom:'nos'}]});
      const boxed=await lot(product,'BOX',approvedPackingKey(option._id,1),'Plain box');
      const secondBoxLabel=await label(product,boxed);
      const otherBox=await lot(product,'OTHER-BOX',approvedPackingKey(option._id,1),'Plain box');
      const otherBoxLabel=await label(product,otherBox);
      const unrelated=await label(product,wrong), baseLabel=await label(product,bag), boxLabel=await label(product,boxed);
      const pick=await findSalesItems(actor,'');
      const choices=pick.find(p=>String(p._id)===String(product)).packingOptions;
      assert.equal(choices.length,2);
      const base=choices.find(choice=>choice.isDefault);
      const input=orderInput([line(product,base,1),line(product,option,2)]);
      const sale=await createSalesOrder(actor,input);
      const revised=await save(product,{...setup,outerItemId:largerBox,expectedRevision:1});
      assert.equal(revised.revision,2);
      assert.equal(String((await createSalesOrder(actor,input))._id),String(sale._id));
      const load=await assign(sale);
      assert.equal(load.lines[1].packingOptionRevision,1);
      await assert.rejects(captureScan(actor,String(load._id),unrelated.serialNo),{code:'WRONG_DISPATCH_PACKING'});
      const scanned=await captureScan(actor,String(load._id),boxLabel.serialNo);
      assert.equal(String(scanned.scans[0].packingOptionId),String(option._id));
      await assert.rejects(completeDispatch(actor,String(load._id)),{code:'DISPATCH_INCOMPLETE'});
      await captureScan(actor,String(load._id),baseLabel.serialNo);
      await captureScan(actor,String(load._id),otherBoxLabel.serialNo);
      await assert.rejects(completeDispatch(actor,String(load._id)),{code:'DISPATCH_WHOLE_PACKS_REQUIRED'});
      await removeDispatchScan(actor,String(load._id),otherBoxLabel.serialNo);
      await captureScan(actor,String(load._id),secondBoxLabel.serialNo);
      await completeDispatch(actor,String(load._id));
      await completeDispatch(actor,String(load._id));
      assert.equal((await InventoryLot.findById(wrong)).onHandQuantity,2);
      assert.equal((await InventoryLot.findById(bag)).onHandQuantity,1);
      assert.equal((await InventoryLot.findById(boxed)).onHandQuantity,0);
      assert.equal((await InventorySerial.findById(boxLabel._id)).state,'SOLD');
      const bill=await salesDispatch(actor,String(load._id),null);
      assert.deepEqual(bill.lines.map(l=>l.quantity),[3]);
    });
    await t.test('counter-confirmed stock issues only the selected option revision',async()=>{
      const wrong=await lot(board,'OLD-BOARD',approvedPackingKey(boardOption._id,1),'Prior plain box');
      const right=await lot(board,'BOARD',approvedPackingKey(boardOption._id,boardOption.revision),'Plain box');
      const split=await assign(await createSalesOrder(actor,orderInput([line(board,boardOption,1)])));
      await assert.rejects(completeDispatch(actor,String(split._id),{confirmUnserialized:true}),{code:'DISPATCH_WHOLE_PACKS_REQUIRED'});
      const sale=await createSalesOrder(actor,orderInput([line(board,boardOption,2)]));
      const load=await assign(sale);
      await completeDispatch(actor,String(load._id),{confirmUnserialized:true});
      assert.equal((await InventoryLot.findById(wrong)).onHandQuantity,2);
      assert.equal((await InventoryLot.findById(right)).onHandQuantity,0);
    });
    await t.test('two short physical packs can fulfill a quantity when picking the oldest full pack would split another',async()=>{
      const choice=await save(board,{...setup,outerItemId:largerBox,unitsPerPack:4});
      const key=approvedPackingKey(choice._id,choice.revision);
      const full=await lot(board,'FOUR',key,'Plain box',{},4);
      const firstShort=await lot(board,'THREE-A',key,'Plain box',{},3);
      const secondShort=await lot(board,'THREE-B',key,'Plain box',{},3);
      const load=await assign(await createSalesOrder(actor,orderInput([line(board,choice,6)])));
      const before=await getDispatchLoadDetails(actor,String(load._id));
      assert.deepEqual(before.lines[0].pickPacks.map(p=>p.lotNo).sort(),['THREE-A','THREE-B']);
      await completeDispatch(actor,String(load._id),{confirmUnserialized:true});
      assert.deepEqual((await getDispatchLoadDetails(actor,String(load._id))).lines[0].pickPacks.map(p=>p.lotNo).sort(),['THREE-A','THREE-B']);
      assert.equal((await InventoryLot.findById(full)).onHandQuantity,4);
      assert.equal((await InventoryLot.findById(firstShort)).onHandQuantity,0);
      assert.equal((await InventoryLot.findById(secondShort)).onHandQuantity,0);
    });
    await t.test('two exact plastic bag SKUs route individual PLC rolls to the correct sales and dispatch lines', async () => {
      const first = id(), second = id();
      await ItemMaster.collection.insertMany([first, second].map(bag => itemRow(bag, bagFamily, packaging)));
      const options = [];
      const serials = [];
      for (const [index, bagId] of [first, second].entries()) {
        if (index === 0) await activateBag(product,bagId);
        options.push(await ItemPackingOption.create({ companyId,itemId:product,choiceCode:100 + index,revision:1,
          packingItemId:bagId, baseOnly:true, unitsPerPack:1, active:true }));
        const lotId = await lot(product, 'BASE-BAG-' + index, 'PACK-' + String(index).repeat(20), 'Plastic Bag', {
          sourceType: 'PROD_GATEWAY', processStatus: 'PACKED', packagingComponents: [{ itemId: bagId, quantity: 1, uom: 'nos' }],
        });
        serials.push(await label(product, lotId));
      }
      const onlyFirst = await assign(await createSalesOrder(actor, orderInput([line(product, options[0], 1)])));
      await assert.rejects(captureScan(actor, String(onlyFirst._id), serials[1].serialNo), { code: 'WRONG_DISPATCH_PACKING' });
      const sale = await createSalesOrder(actor, orderInput(options.map(option => line(product, option, 1))));
      assert.deepEqual(sale.lines.map(row => String(row.packingItemId)), [first, second].map(String));
      const load = await assign(sale);
      for (const index of [1, 0]) {
        const updated = await captureScan(actor, String(load._id), serials[index].serialNo);
        assert.equal(String(updated.scans.at(-1).packingOptionId), String(options[index]._id));
      }
      await completeDispatch(actor, String(load._id));
      for (const serial of serials) {
        assert.equal((await InventoryLot.findById(serial.lotId)).onHandQuantity, 1);
      }
    });
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
