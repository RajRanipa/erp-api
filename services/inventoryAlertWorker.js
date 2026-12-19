import InventoryAlertCheck from '../models/InventoryAlertCheck.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import { lowStockAlertsForTransaction } from './inventoryAlertService.js';
import { queueOperationsAlert } from './operationsAlertService.js';

const LEASE_MS = 120_000;
const POLL_MS = 10_000;
let timer;
let running = false;

export async function processOneInventoryAlertCheck() {
  const now = new Date();
  // If this process dies, another worker can reclaim the check after the
  // lease. The attempt number fences an old worker from deleting a newer claim.
  const check = await InventoryAlertCheck.findOneAndUpdate({
    nextAttemptAt: { $lte: now },
  }, {
    $set: { nextAttemptAt: new Date(+now + LEASE_MS) },
    $inc: { attempts: 1 },
  }, { new: true, sort: { nextAttemptAt: 1, _id: 1 } }).lean();
  if (!check) return false;

  const { _id, companyId, attempts, queuedAt } = check;
  const lease = { _id, companyId, attempts };
  try {
    const transaction = await InventoryTransaction.findOne({ _id, companyId })
      .select('companyId transactionNo referenceType referenceId entries.itemId entries.direction'
        + ' entries.quantity entries.warehouseId entries.processStatus entries.qualityStatus').lean();
    if (!transaction) throw new Error('Stock transaction missing for inventory alert check');
    const alerts = await lowStockAlertsForTransaction(transaction, queuedAt);
    if (!alerts.length) {
      await InventoryAlertCheck.deleteOne(lease);
    } else {
      // Handoff to the existing delivery queue is atomic across all items and
      // channels. A stale worker cannot publish after losing its lease.
      await InventoryAlertCheck.db.transaction(async session => {
        const claimed = await InventoryAlertCheck.deleteOne(lease, { session });
        if (!claimed.deletedCount) return;
        for (const alert of alerts) await queueOperationsAlert(alert, { session });
      });
    }
  } catch (error) {
    const delay = Math.min(15 * 60_000, POLL_MS * 2 ** Math.min(attempts, 7));
    console.warn('[inventory-alert:retry]', {
      transactionId: String(_id), attempts, delayMs: delay, errorType: error.name,
    });
    await InventoryAlertCheck.updateOne(lease, { $set: { nextAttemptAt: new Date(Date.now() + delay) } });
  }
  return true;
}

async function drainInventoryAlerts() {
  if (running) return;
  running = true;
  try {
    for (let i = 0; i < 20; i++) {
      if (!await processOneInventoryAlertCheck()) break;
    }
  } catch (error) {
    console.warn('[inventory-alert:worker]', { errorType: error.name });
  } finally {
    running = false;
  }
}

// As before, creating an alert and enabling external delivery are separate.
// Disabled email/push delivery must not leave the check queue growing.
export function startInventoryAlertWorker() {
  if (timer) return;
  timer = setInterval(drainInventoryAlerts, POLL_MS);
  timer.unref();
  void drainInventoryAlerts();
}
