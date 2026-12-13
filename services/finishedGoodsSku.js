import { AppError } from '../utils/errorHandler.js';

const familyCodes = Object.freeze({ BLANKET: 'BL', BOARD: 'BO', BULK: 'BU', MODULE: 'MO' });
export const usesFinishedGoodsSku = family => family?.itemClassId?.code === 'FINISHED_GOOD'
  && Object.hasOwn(familyCodes, family.code);

function invalidSpec(field, message) {
  return new AppError(message, { statusCode: 400, code: 'INVALID_FINISHED_GOOD_SKU_SPEC', details: { field } });
}

export function finishedGoodsTemperature(value) {
  const raw = String(value ?? '').trim();
  const number = Number(raw);
  if (!/^\d+(?:\.\d+)?$/.test(raw) || !Number.isFinite(number) || number <= 0) {
    throw invalidSpec('classification_temperature', 'A positive classification temperature in °C is required for the finished-good SKU.');
  }
  return number;
}

export const finishedGoodsSpecWidths = Object.freeze({ density: 3, length: 4, width: 3, thickness: 3 });

export function validateFinishedGoodsSkuNumber(field, value) {
  if (value === undefined || value === null || value === '') return 0;
  const width = finishedGoodsSpecWidths[field];
  const label = field[0].toUpperCase() + field.slice(1);
  const number = Number(value);
  if (!['string', 'number'].includes(typeof value) || !Number.isInteger(number)
    || number <= 0 || number >= 10 ** width) {
    throw invalidSpec(field, `${label} must be a whole number from 1 to ${10 ** width - 1} to fit the finished-good SKU.`);
  }
  return number;
}

const digitCodes = '0ABCDEFGHI';
const encodeDimension = digits => [...digits].map(digit => digitCodes[Number(digit)]).join('');

export function buildFinishedGoodsSku(family, specs) {
  if (!Object.hasOwn(familyCodes, family)) {
    throw invalidSpec('family', 'Structured finished-good SKUs are defined for Blanket, Board, Bulk, and Module.');
  }
  const temperature = finishedGoodsTemperature(specs?.classification_temperature);
  const band = temperature > 1425 ? 'UH' : temperature > 1260 ? 'HT' : temperature === 1260 ? 'RT' : 'LT';
  const segment = field => String(validateFinishedGoodsSkuNumber(field, specs?.[field]))
    .padStart(finishedGoodsSpecWidths[field], '0');
  return `FG${familyCodes[family]}${band}${segment('density')}${encodeDimension(segment('length'))}${encodeDimension(segment('width'))}${segment('thickness')}`;
}
