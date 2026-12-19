import { AppError } from './errorHandler.js';

const fields = ['length', 'width', 'thickness'];

export const GATEWAY_SIZE_CODE_MAP = Object.freeze({
  1: Object.freeze({ length: 7300, width: 610, thickness: 25 }),
  2: Object.freeze({ length: 3650, width: 610, thickness: 50 }),
  3: Object.freeze({ length: 7320, width: 610, thickness: 25 }),
  4: Object.freeze({ length: 7620, width: 610, thickness: 25 }),
  5: Object.freeze({ length: 7300, width: 610, thickness: 12 }),
  8: Object.freeze({ length: 7300, width: 610, thickness: 6 }),
  9: Object.freeze({ length: 7300, width: 610, thickness: 8 }),
  10: Object.freeze({ length: 7300, width: 610, thickness: 13 }),
});

function readDimensions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { length, width, thickness } = value;
  return [length, width, thickness].every(dimension => Number.isSafeInteger(dimension) && dimension > 0)
    ? { length, width, thickness }
    : null;
}

export function resolveGatewayDimensions({ dimensions, sizeCode }) {
  return dimensions == null ? GATEWAY_SIZE_CODE_MAP[Number(sizeCode)] || null : readDimensions(dimensions);
}

export function parseGatewaySizeFields(record, productCode) {
  const sizeCode = record.sizeCode === undefined ? undefined : Number(record.sizeCode);
  if (sizeCode !== undefined && !Number.isFinite(sizeCode)) {
    throw new AppError('sizeCode must be a finite number', {
      statusCode: 400, code: 'INVALID_GATEWAY_RECORD',
    });
  }

  if (record.dimensions === undefined) {
    if (sizeCode !== undefined) return { sizeCode };
    if (productCode !== 1 && productCode !== 4) return {};
    throw new AppError('A size code or dimensions are required for this gateway product', {
      statusCode: 400, code: 'INVALID_GATEWAY_DIMENSIONS',
    });
  }

  const dimensions = readDimensions(record.dimensions);
  if (!dimensions || Object.keys(record.dimensions).length !== fields.length
    || !fields.every(field => Object.hasOwn(record.dimensions, field))) {
    throw new AppError('dimensions must contain length, width, and thickness as positive whole millimetres', {
      statusCode: 400, code: 'INVALID_GATEWAY_DIMENSIONS',
    });
  }
  const legacy = GATEWAY_SIZE_CODE_MAP[sizeCode];
  if (legacy && fields.some(field => dimensions[field] !== legacy[field])) {
    throw new AppError(`dimensions do not match gateway sizeCode ${sizeCode}`, {
      statusCode: 400, code: 'INVALID_GATEWAY_DIMENSIONS',
    });
  }
  return sizeCode === undefined ? { dimensions } : { dimensions, sizeCode };
}
