import { permissionImplies } from './accessControlService.js';

export const OPERATIONS_ALERT_PERMISSION = 'notifications:operations';
export const operationsAlertSourcePermission = Object.freeze({
  gateway: 'inventory:receipt',
  inventory: 'inventory:read',
  production: 'production:read',
});

export function canReceiveOperationsAlerts(actor, source = null) {
  if (actor?.isOwner === true || actor?.role?.isOwner === true) return true;
  return permissionImplies(actor?.permissions, OPERATIONS_ALERT_PERMISSION)
    && (source ? permissionImplies(actor?.permissions, operationsAlertSourcePermission[source])
      : Object.values(operationsAlertSourcePermission).some(key => permissionImplies(actor?.permissions, key)));
}
