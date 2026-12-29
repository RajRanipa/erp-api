import express from 'express';
import {
  changeMasterItemStatus,
  createAttributeDefinition,
  createItemClass,
  createItemFamily,
  createMasterItem,
  deleteMasterItem,
  getFamilyForm,
  getItemMasterSetup,
  getMasterItem,
  getMasterItemEditContext,
  getMasterItemDeletionAssessment,
  listMasterItems,
  listMasterItemOptions,
  updateItemFamily,
  updateMasterItem,
} from '../controllers/itemMasterController.js';
import auth, { roleAuth } from '../middleware/authMiddleware.js';
import { getItemPackingMaterials, getItemPackingOptions, putItemPackingOption } from '../controllers/itemPackingOptionController.js';

const router = express.Router();
const masterOwner = (req, res, next) => {
  if (req.user?.isOwner) return next();
  return res.status(403).json({ success: false, code: 'ITEM_MASTER_OWNER_REQUIRED',
    message: 'Only the workspace owner can open or manage Item Master.' });
};
const itemPickerOrOwner = (req, res, next) => req.query.view === 'picker'
  ? next() : masterOwner(req, res, next);

router.use(auth);

router.get('/setup', roleAuth('items:read'), getItemMasterSetup);
router.post('/classes', masterOwner, createItemClass);
router.post('/attributes', masterOwner, createAttributeDefinition);
router.post('/families', masterOwner, createItemFamily);
router.put('/families/:id', masterOwner, updateItemFamily);
router.get('/families/:id/form', masterOwner, getFamilyForm);

router.get('/items', roleAuth('items:read'), itemPickerOrOwner, listMasterItems);
router.get('/items/options', roleAuth('items:read'), listMasterItemOptions);
router.post('/items', masterOwner, createMasterItem);
router.get(
  '/items/:id/deletion-assessment',
  masterOwner,
  getMasterItemDeletionAssessment,
);
router.get('/items/:id/edit-context', masterOwner, getMasterItemEditContext);
router.get('/items/:id/packing-options', masterOwner, getItemPackingOptions);
router.get('/items/:id/packing-materials', masterOwner, getItemPackingMaterials);
router.put('/items/:id/packing-options', masterOwner, putItemPackingOption);
router.get('/items/:id', roleAuth('items:read'), getMasterItem);
router.put('/items/:id', masterOwner, updateMasterItem);
router.patch('/items/:id/status', masterOwner, changeMasterItemStatus);
router.delete('/items/:id', masterOwner, deleteMasterItem);

export default router;
