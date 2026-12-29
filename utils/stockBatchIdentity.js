const normalizedLabel = value => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Packing identity is the recorded type, never the physical lot/box number.
 * In particular, approved option revisions and legacy material combinations
 * with the same display label are not interchangeable.
 */
export function stockPackingIdentity(lot) {
  if (!lot) return null;
  const savedKey = String(lot.packingKey ?? '').trim().toUpperCase();
  if (savedKey) return savedKey === 'UNPACKED' ? 'UNPACKED' : `KEY:${savedKey}`;

  const label = normalizedLabel(lot.packingLabel);
  const components = [...(lot.packagingComponents || [])]
    .map(row => [String(row.itemId ?? ''), Number(row.quantity), normalizedLabel(row.uom)])
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  if (label && label !== 'unpacked') return `LEGACY:${JSON.stringify([label, components])}`;
  if (components.length || lot.processStatus === 'PACKED') return null;
  return 'UNPACKED';
}

export function stockBatchKey(itemId, lot) {
  const packing = stockPackingIdentity(lot);
  return itemId && packing ? `${itemId}|${packing}` : null;
}

export function oneStockBatch(keys) {
  return keys.length < 2 || (Boolean(keys[0]) && keys.every(key => key === keys[0]));
}
