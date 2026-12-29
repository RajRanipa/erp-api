import { AppError } from '../utils/errorHandler.js';

const bagDimensions = ['bag_width_in', 'bag_length_in'];
const boxDimensions = ['width', 'length', 'thickness'];
const brandCodes = new Map([['branded', 'BR'], ['plain', 'PL'], ['br', 'BR'], ['pl', 'PL']]);
const families = {
  PLASTIC_BAG: { prefix: 'PAPL', dimensions: bagDimensions, fields: ['grade', ...bagDimensions] },
  WOVEN_BAG: { prefix: 'PAWO', dimensions: bagDimensions, fields: ['brand_type', ...bagDimensions, 'print_color'] },
  BOX: { prefix: 'PABO', dimensions: boxDimensions, fields: ['brand_type', ...boxDimensions] },
};

export const usesPackagingSku = family => family?.itemClassId?.code === 'PACKAGING'
  && Object.hasOwn(families, family.code);
export const isPackagingSkuField = (family, code) => families[family]?.fields.includes(code) ?? false;
export const isPackagingDimension = (family, code) => families[family]?.dimensions.includes(code) ?? false;

function invalid(field, message) {
  return new AppError(message, { statusCode: 400, code: 'INVALID_PACKAGING_SKU_SPEC', details: { field } });
}

// A number stored by Item Master must reproduce the exact same decimal digits on a later edit.
function decimalString(number) {
  return String(number).replace(/^(\d)(?:\.(\d+))?e-(\d+)$/, (_, first, rest = '', exponent) =>
    `0.${'0'.repeat(Number(exponent) - 1)}${first}${rest}`);
}

export function packagingDimensionValue(field, value) {
  const raw = typeof value === 'number' ? decimalString(value) : typeof value === 'string' ? value.trim() : '';
  const match = /^(\d*)(?:\.(\d+))?$/.exec(raw);
  const number = Number(raw);
  const unit = bagDimensions.includes(field) ? 'in' : 'mm';
  const name = ({ bag_width_in: 'Bag width', bag_length_in: 'Bag length', width: 'Width',
    length: 'Length', thickness: 'Height / thickness' })[field];
  if (!match || !Number.isFinite(number) || number <= 0) {
    throw invalid(field, `Enter a positive ${name.toLowerCase()} in ${unit} for the packaging SKU.`);
  }
  const whole = match[1].replace(/^0+/, '') || '0';
  const fraction = (match[2] || '').replace(/0+$/, '');
  const canonical = fraction ? `${whole}.${fraction}` : whole;
  if (canonical !== decimalString(number)) {
    throw invalid(field, `${name} has more decimal digits than Item Master can store exactly.`);
  }
  return canonical;
}

export function buildPackagingSku(family, specs = {}) {
  const format = families[family];
  if (!Object.hasOwn(families, family)) throw invalid('family', 'Select Plastic Bag, Woven Bag, or Box.');
  let type;
  if (family === 'PLASTIC_BAG') {
    const grade = String(specs.grade ?? '').trim();
    if (!/^[a-z]+$/i.test(grade)) throw invalid('grade', 'Enter the plastic bag grade as a letter code, for example HD or LD.');
    type = grade.toUpperCase();
  } else {
    const brand = String(specs.brand_type ?? '').trim().toLowerCase();
    type = brandCodes.get(brand);
    if (!type) throw invalid('brand_type', 'Choose Branded or Plain for the packaging SKU.');
  }
  if (family === 'WOVEN_BAG' && (specs.width != null || specs.length != null)) {
    throw invalid('bag_width_in', 'Enter woven bag width and length in inches in the bag measurement fields.');
  }
  const isBox = family === 'BOX';
  const maxDigits = isBox ? 4 : 2;
  const dimensions = format.dimensions.map(field => {
    const value = packagingDimensionValue(field, specs[field]);
    if (value.split('.')[0].length > maxDigits) {
      throw invalid(field, `The whole-number part of each ${isBox ? 'box' : 'bag'} size must fit in ${maxDigits} digits.`);
    }
    return value;
  });
  // Delimit larger boxes so their new codes cannot collide with compact legacy codes.
  const size = isBox && dimensions.some(value => Number(value) >= 1000)
    ? dimensions.map(value => value.replace('.', 'P')).join('X')
    : dimensions.map(value => {
      const [whole, fraction = ''] = value.split('.');
      return whole.padStart(isBox ? 3 : 2, '0') + fraction;
    }).join('');
  let suffix = '';
  if (family === 'WOVEN_BAG') {
    const color = String(specs.print_color ?? '').trim().toUpperCase();
    suffix = color === 'RED' ? 'R' : color === 'BLUE' ? 'B' : color;
    if (!/^[A-Z]$/.test(suffix)) throw invalid('print_color', 'Enter Red, Blue, or a single print colour code for the woven bag.');
  }
  const sku = format.prefix + type + size + suffix;
  if (sku.length > 100) throw invalid('sku', 'These specifications exceed the 100-character Item SKU limit.');
  return sku;
}
