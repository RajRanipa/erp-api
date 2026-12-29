import { permissionImplies } from './accessControlService.js';

export const OPERATIONS_ALERT_PERMISSION = 'notifications:operations';
export const operationsAlertSourcePermission = Object.freeze({
  gateway: 'gateway:read',
  inventory: 'inventory:read',
  production: 'production:read',
  blanket_quality: 'inventory:adjust',
});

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
  if (source && !Object.hasOwn(operationsAlertSourcePermission, source)) return false;
  if (actor?.isOwner === true || actor?.role?.isOwner === true) return true;
  if (source === 'blanket_quality' && !permissionImplies(actor?.permissions, 'inventory:read')) return false;
  if (!source && canReceiveBackendAlerts(actor)) return true;
  return permissionImplies(actor?.permissions, OPERATIONS_ALERT_PERMISSION)
    && (source ? permissionImplies(actor?.permissions, operationsAlertSourcePermission[source])
      : Object.values(operationsAlertSourcePermission).some(key => permissionImplies(actor?.permissions, key)));
}
