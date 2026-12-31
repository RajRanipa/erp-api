import { permissionImplies } from './accessControlService.js';

export const OPERATIONS_ALERT_PERMISSION = 'notifications:operations';
export const operationsAlertSourcePermission = Object.freeze({
  gateway: 'gateway:read',
  inventory: 'inventory:read',
  production: 'production:read',
  blanket_quality: 'inventory:adjust',
});

const boardAlertRoles = Object.freeze({
  board_orders: ['board:notifications:manager', 'board:orders:read'],
  board_release: ['board:plans:release'],
  board_mixing: ['board:mixing:read', 'board:mixing:create'],
  board_drawing_planned: ['board:drawing:read', 'board:drawing:update'],
  board_drawing: ['board:drawing:read', 'board:drawing:update'],
  board_drying: ['board:drying:read', 'board:drying:update'],
  board_edging: ['board:edging:read', 'board:edging:update'],
  board_packing: ['board:packing:read', 'board:packing:update'],
  board_packed: ['board:notifications:manager', 'board:plans:read'],
  board_rejects: ['board:notifications:manager', 'board:plans:read'],
});
export const boardAlertSources = Object.freeze(Object.keys(boardAlertRoles));
const mayReceiveBoardAlert = (actor, source) =>
  permissionImplies(actor?.permissions, 'board:notifications:receive')
  && boardAlertRoles[source].every(key => permissionImplies(actor?.permissions, key))
  && (source !== 'board_release' || ['board:plans:read', 'board:drawing:read']
    .some(key => permissionImplies(actor?.permissions, key)));

const objectIdText = value => /^[a-f\d]{24}$/i.test(String(value || ''));

export function canReceiveBackendAlerts(actor, developerIds = process.env.ERP_BACKEND_ALERT_DEVELOPER_USER_IDS) {
  if (actor?.isOwner === true || actor?.role?.isOwner === true) return true;
  const userId = actor?.userId ?? actor?.user?._id;
  if (!objectIdText(userId)) return false;
  return String(developerIds || '').split(',').map(id => id.trim().toLowerCase())
    .some(id => objectIdText(id) && id === String(userId).toLowerCase());
}

export function canReceiveOperationsAlerts(actor, source = null) {
  if (source === 'backend') return canReceiveBackendAlerts(actor);
  if (source === 'bom' || source === 'packing') return actor?.isOwner === true || actor?.role?.isOwner === true;
  if (source && Object.hasOwn(boardAlertRoles, source)) {
    return actor?.isOwner === true || actor?.role?.isOwner === true || mayReceiveBoardAlert(actor, source);
  }
  if (source && !Object.hasOwn(operationsAlertSourcePermission, source)) return false;
  if (actor?.isOwner === true || actor?.role?.isOwner === true) return true;
  if (source === 'blanket_quality' && !permissionImplies(actor?.permissions, 'inventory:read')) return false;
  if (!source && canReceiveBackendAlerts(actor)) return true;
  if (!source && boardAlertSources.some(key => mayReceiveBoardAlert(actor, key))) return true;
  return permissionImplies(actor?.permissions, OPERATIONS_ALERT_PERMISSION)
    && (source ? permissionImplies(actor?.permissions, operationsAlertSourcePermission[source])
      : Object.values(operationsAlertSourcePermission).some(key => permissionImplies(actor?.permissions, key)));
}
