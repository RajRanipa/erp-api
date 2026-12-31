import { queueOperationsAlert } from './operationsAlertService.js';

const stageLabels = Object.freeze({
  orders: 'New Board sales order',
  release: 'Board plan ready to release',
  mixing: 'Board production released for mixing',
  drawing_planned: 'Board drawing plan added',
  drawing: 'Board plan ready for drawing',
  drying: 'Boards ready for drying',
  edging: 'Boards ready for edging and sizing',
  packing: 'Boards ready for packing',
  packed: 'Board packing recorded',
  rejects: 'Board rejects recorded',
});

export function queueBoardWorkAlert(companyId, stage, eventId, reference, quantity, session, detail) {
  const count = quantity === 1 ? '1 board' : `${quantity} boards`;
  return queueOperationsAlert({
    key: `board:${stage}:${eventId}`, source: `board_${stage}`, companyId,
    title: stageLabels[stage], body: `${reference} · ${count}. ${detail || 'Open the Board workspace in ERP.'}`,
  }, { session });
}
