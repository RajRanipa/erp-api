import { AppError } from '../utils/errorHandler.js';

const invalid = message => new AppError(message, { statusCode: 400, code: 'INVALID_SALES_VOUCHER' });
const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
const percent = 100_000n; // Percentages have three decimal places.
const unionTerritories = new Set(['04', '26', '31', '35', '38', '97']);

// Domestic codes from https://docs.ewaybillgst.gov.in/apidocs/state-code.html
export function validateStateCode(value) {
  const code = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : '';
  if (!/^(?:0?[1-9]|1\d|2[0-4679]|3[0-8]|97)$/.test(code)) {
    throw invalid('Enter a valid domestic GST state code.');
  }
  return code.padStart(2, '0');
}

export function validateGstin(value) {
  const gstin = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/.test(gstin)) {
    throw invalid('Enter a valid 15-character GSTIN.');
  }
  validateStateCode(gstin.slice(0, 2));
  return gstin;
}

// Preserve exact base-10 inputs until display and storage. Reject numbers that
// cannot round-trip at the requested precision through a numeric schema field.
function decimal(value, places, label) {
  const text = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : '';
  if (text.length > 32 || !/^\d+(?:\.\d+)?$/.test(text)) throw invalid(`Enter a valid ${label}.`);
  const [whole, fraction = ''] = text.split('.');
  if (fraction.length > places) throw invalid(`Use at most ${places} decimal places for ${label}.`);
  const digits = fraction.padEnd(places, '0');
  const scaled = BigInt(whole + digits);
  const number = Number(scaled) / 10 ** places;
  if (scaled > maxSafe || number.toFixed(places) !== `${BigInt(whole)}.${digits}`) {
    throw invalid(`The ${label} is too large to record accurately.`);
  }
  return { scaled, number };
}

export function parseAmountPaise(amount) {
  const { scaled } = decimal(amount, 2, 'amount');
  if (scaled <= 0n) throw invalid('Amount must be positive.');
  return Number(scaled);
}

// Round positive rational amounts half up, including ties at exactly 0.5 paise.
const round = (numerator, denominator) => (numerator + denominator / 2n) / denominator;

function checkedText(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw invalid(`Enter a ${label} of up to ${max} characters.`);
  }
  return value.trim();
}

function priceLine(line, index, local, taxInclusive) {
  const label = `line ${index + 1}`;
  if (!line || typeof line !== 'object' || Array.isArray(line)) throw invalid(`Invalid ${label}.`);
  const description = checkedText(line.description, 500, `${label} description`);
  const unit = checkedText(line.unit, 32, `${label} unit`);
  const hsn = checkedText(line.hsn, 8, `${label} HSN/SAC`);
  if (!/^\d{4}(?:\d{2}){0,2}$/.test(hsn) || /^0+$/.test(hsn)) {
    throw invalid(`Enter a 4, 6 or 8 digit HSN/SAC on ${label}.`);
  }
  const quantity = decimal(line.quantity, 6, `${label} quantity`);
  const rate = decimal(line.rate, 4, `${label} rate`);
  const discount = decimal(line.discountPercent === undefined ? 0 : line.discountPercent, 3, `${label} discount`);
  const gst = decimal(line.gstRate, 3, `${label} GST rate`);
  if (quantity.scaled <= 0n || rate.scaled <= 0n) throw invalid(`Enter a positive quantity and rate on ${label}.`);
  if (discount.scaled >= percent) throw invalid(`Discount must be below 100% on ${label}.`);
  if (gst.scaled > percent) throw invalid(`GST rate exceeds 100% on ${label}.`);

  // Quantity in millionths × rate in ten-thousandths of INR → paise.
  const gross = round(quantity.scaled * rate.scaled, 100_000_000n);
  const discountPaise = round(gross * discount.scaled, percent);
  const net = gross - discountPaise;
  // CGST Rule 35 for inclusive pricing. Round each local component equally,
  // then derive the taxable balance so the agreed inclusive price stays exact.
  const divisor = taxInclusive ? percent + gst.scaled : percent;
  const cgst = local ? round(net * gst.scaled, divisor * 2n) : 0n;
  const igst = local ? 0n : round(net * gst.scaled, divisor);
  const tax = 2n * cgst + igst;
  const taxable = taxInclusive ? net - tax : net;
  const total = taxable + tax;
  if (taxable <= 0n) throw invalid(`Taxable amount must be at least one paisa on ${label}.`);
  if (gross > maxSafe || total > maxSafe) throw invalid(`Amount too large on ${label}.`);
  return {
    ...line, description, hsn, unit, quantity: quantity.number, rate: rate.number,
    discountPercent: discount.number, gstRate: gst.number,
    discountPaise: Number(discountPaise), taxablePaise: Number(taxable),
    cgstPaise: Number(cgst), sgstPaise: Number(cgst), igstPaise: Number(igst), totalPaise: Number(total),
  };
}

export function calculateSale(input) {
  const { lines, sellerStateCode, placeOfSupply, taxInclusive = false, roundOff = false } = input ?? {};
  if (!Array.isArray(lines) || !lines.length || lines.length > 1000) throw invalid('Enter 1 to 1,000 sales lines.');
  if (typeof taxInclusive !== 'boolean' || typeof roundOff !== 'boolean') throw invalid('Check the tax and rounding options.');
  const local = validateStateCode(sellerStateCode) === validateStateCode(placeOfSupply);
  const totals = { taxablePaise: 0, discountPaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, totalPaise: 0 };
  const priced = Array.from(lines, (line, index) => {
    const row = priceLine(line, index, local, taxInclusive);
    for (const key of Object.keys(totals)) {
      totals[key] += row[key];
      if (!Number.isSafeInteger(totals[key])) throw invalid('Sales total too large.');
    }
    return row;
  });
  const total = BigInt(totals.totalPaise);
  const rounded = roundOff ? round(total, 100n) * 100n : total;
  if (rounded <= 0n || rounded > maxSafe) throw invalid('Check the rounded sales total.');
  return { lines: priced, ...totals, roundOffPaise: Number(rounded - total), totalPaise: Number(rounded) };
}

function entry(account, debit) {
  return { account, debitPaise: Math.max(0, debit), creditPaise: Math.max(0, -debit) };
}

export function salesJournal(input) {
  const { kind, totals, paymentMode, amountPaise, sellerStateCode } = input ?? {};
  if (kind === 'RECEIPT' || kind === 'REFUND') {
    if (!['CASH', 'BANK'].includes(paymentMode)) throw invalid('Choose cash or bank for this payment.');
    if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) throw invalid('Enter a positive payment in paise.');
    const debit = kind === 'RECEIPT' ? amountPaise : -amountPaise;
    return [entry(paymentMode, debit), entry('RECEIVABLES', -debit)];
  }
  if (!['INVOICE', 'DEBIT_NOTE', 'CREDIT_NOTE'].includes(kind)) throw invalid('Invalid sales voucher type.');
  const { taxablePaise, cgstPaise, sgstPaise, igstPaise, roundOffPaise, totalPaise } = totals ?? {};
  if (![taxablePaise, cgstPaise, sgstPaise, igstPaise, totalPaise].every(n => Number.isSafeInteger(n) && n >= 0)
      || !taxablePaise || !totalPaise || cgstPaise !== sgstPaise || (igstPaise && cgstPaise)
      || !Number.isSafeInteger(roundOffPaise) || roundOffPaise < -49 || roundOffPaise > 50
      // A final credit after a partial adjustment carries the original invoice
      // rounding. The remaining credit itself may still include paise.
      || (kind !== 'CREDIT_NOTE' && roundOffPaise && totalPaise % 100)) {
    throw invalid('Invalid sales voucher totals.');
  }
  const territory = sellerStateCode !== undefined && unionTerritories.has(validateStateCode(sellerStateCode));
  const direction = kind === 'CREDIT_NOTE' ? -1 : 1;
  const journal = [
    entry('RECEIVABLES', direction * totalPaise),
    entry('SALES', -direction * taxablePaise),
    entry('OUTPUT_CGST', -direction * cgstPaise),
    entry(territory ? 'OUTPUT_UTGST' : 'OUTPUT_SGST', -direction * sgstPaise),
    entry('OUTPUT_IGST', -direction * igstPaise),
    entry('ROUND_OFF', -direction * roundOffPaise),
  ].filter(row => row.debitPaise || row.creditPaise);
  const difference = journal.reduce((net, row) => net + BigInt(row.debitPaise) - BigInt(row.creditPaise), 0n);
  if (difference !== 0n) throw invalid('Sales voucher debits and credits do not balance.');
  return journal;
}
