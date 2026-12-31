const define = (key, label, description = '') => ({
  key,
  label,
  description,
  module: key.split(':')[0],
});

export const PERMISSION_CATALOG = [
  define('dashboard:read', 'View dashboard'),
  define('settings:read', 'View settings'),
  define('notifications:operations', 'Receive operations alerts', 'Email and mobile alerts for the ERP modules this role can access.'),
  define('notifications:production:manage', 'Manage production report recipients', 'Choose which company members receive production reports by email or mobile.'),
  define('manufacturing:read', 'Open manufacturing workspace'),
  define('crm:read', 'Open CRM workspace'),
  define('warehouse:read', 'Open warehouse workspace'),

  define('companies:create', 'Create company'),
  define('companies:read', 'View company'),
  define('companies:update', 'Update company'),
  define('companies:delete', 'Delete company'),
  define('companies:full', 'Manage company setup'),

  define('users:read', 'View members'),
  define('users:invite:read', 'View invitations'),
  define('users:invite:create', 'Invite members'),
  define('users:invite:resend', 'Resend invitations'),
  define('users:invite:revoke', 'Revoke invitations'),
  define('users:update:role', 'Change member roles'),
  define('users:remove', 'Suspend members'),
  define('users:restore', 'Restore members'),

  define('roles:read', 'View roles'),
  define('roles:create', 'Create roles'),
  define('roles:update', 'Update roles'),
  define('roles:delete', 'Delete roles'),
  define('roles:permissions:update', 'Assign role permissions'),
  define('permissions:read', 'View permission catalogue'),

  define('items:read', 'View items'),
  define('items:create', 'Create items'),
  define('items:update', 'Update items'),
  define('items:delete', 'Delete items'),
  define('items:status:update', 'Change item status'),

  define('bom:read', 'View BOMs'),
  define('bom:create', 'Create draft BOMs'),
  define('bom:update', 'Edit draft BOMs'),
  define('bom:activate', 'Activate BOMs'),
  define('bom:delete', 'Delete draft BOMs'),

  define('inventory:read', 'View inventory'),
  define('inventory:receipt', 'Post manual production receipts'),
  define('inventory:issue', 'Issue inventory'),
  define('inventory:adjust', 'Adjust inventory'),
  define('inventory:quality-hold', 'Request Blanket quality holds', 'Hold eligible rolls out of stock until an inventory supervisor reviews them.'),
  define('inventory:transfer', 'Transfer inventory'),
  define('inventory:repack', 'Repack inventory'),

  define('gateway:read', 'View Gateway Recovery', 'Review pending gateway production records and posting errors.'),
  define('gateway:replay', 'Retry gateway records', 'Requires View Gateway Recovery. Retry selected records and choose a running campaign when the original is missing.'),

  define('dispatch:manage', 'Create and view office dispatch orders'),
  define('dispatch:execute', 'Load and complete assigned dispatch orders'),
  define('salesorders:submit', 'Submit and view own sales orders'),
  define('salesorders:manage', 'Review company sales orders'),
  define('sales:read', 'View sales vouchers, reports and customer balances'),
  define('sales:post', 'Post invoices, payments and sales adjustments'),
  define('sales:reverse', 'Reverse sales vouchers'),
  define('sales:gst', 'Submit sales documents for IRN and e-way bills'),
  define('sales:close', 'Close sales accounting periods'),

  define('warehouses:read', 'View warehouses'),
  define('warehouses:create', 'Create warehouses'),
  define('warehouses:update', 'Update warehouses'),
  define('warehouses:delete', 'Delete warehouses'),

  define('parties:read', 'View business partners'),
  define('parties:write', 'Manage business partners'),
  define('parties:import', 'Import business partners'),
  define('parties:export', 'Export business partners'),

  define('procurement:read', 'View procurement'),
  define('procurement:create', 'Create purchase orders'),
  define('procurement:update', 'Edit purchase orders'),
  define('procurement:submit', 'Submit purchase orders for approval'),
  define('procurement:approve', 'Approve procurement documents'),
  define('procurement:receive', 'Receive goods against purchase orders'),
  define('procurement:return', 'Return purchased goods'),
  define('procurement:invoice', 'Manage purchase invoices'),
  define('procurement:cancel', 'Cancel procurement documents'),

  define('campaigns:read', 'View campaigns'),
  define('campaigns:create', 'Create campaigns'),
  define('campaigns:update', 'Update campaigns'),
  define('campaigns:delete', 'Delete campaigns'),

  define('production:read', 'View production'),
  define('production:create', 'Create production records'),
  define('production:update', 'Update production records'),
  define('board:orders:read', 'View Board sales orders'),
  define('board:plans:read', 'View Board production plans'),
  define('board:plans:create', 'Create Board production plans', 'Use with View Board sales orders.'),
  define('board:plans:update', 'Edit Board draft quantity and priority', 'Use with View Board production plans.'),
  define('board:plans:delete', 'Cancel Board drafts', 'Use with View Board production plans. Keeps the plan in history.'),
  define('board:plans:release', 'Release Board plans for drawing'),
  define('board:mixing:read', 'View Board mixing history'),
  define('board:mixing:create', 'Record Board mixes and issue ingredients'),
  define('board:mixing:delete', 'Void Board mixes and restore ingredients', 'Use with View Board mixing history. Requires a reason.'),
  define('board:drawing:read', 'View the Board drawing queue'),
  define('board:drawing:update', 'Record Board drawing'),
  define('board:drying:read', 'View the Board drying queue'),
  define('board:drying:update', 'Start or complete Board drying'),
  define('board:edging:read', 'View the Board edging and sizing queue'),
  define('board:edging:update', 'Complete Board edging and sizing'),
  define('board:packing:read', 'View the Board packing queue'),
  define('board:packing:update', 'Pack Boards and post finished stock'),
  define('board:quality:update', 'Record Board rejects', 'Use with View the Board edging and sizing queue or View the Board packing queue.'),
  define('board:reports:read', 'View the Board daily work report'),
  define('board:notifications:receive', 'Receive Board work notifications', 'Receive alerts for this role’s Board responsibilities. Email and mobile preferences apply.'),
  define('board:notifications:manager', 'Receive Board manager alerts', 'Use with Receive Board work notifications. View Board sales orders enables new-order alerts. View Board production plans enables packing and reject updates.'),
  define('electricity:read', 'View electricity readings'),
  define('electricity:create', 'Record electricity readings'),

  define('reports:view', 'View reports'),
  define('transactions:approve', 'Approve transactions'),
];

export const ALL_PERMISSION_KEYS = Object.freeze(
  PERMISSION_CATALOG.map(({ key }) => key),
);

export function normalizeRoleKey(value = '') {
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
}
