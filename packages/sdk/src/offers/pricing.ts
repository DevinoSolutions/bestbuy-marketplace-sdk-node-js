/**
 * Pricing helpers for the offer write (OF24): validation of the `discount` and `all_prices`
 * inputs, and the pure builder that restates an OF21 read as a complete OF24 record.
 *
 * Wire facts (official Mirakl seller OpenAPI, OF21 + OF24; see
 * docs/research/bestbuy-api-contracts.md):
 *  - OF24 is a full replace: "You must send all offer fields. Offer fields that are not sent
 *    are reset to their default value", and a missing `discount` is deleted.
 *  - Read shape: `discount.discount_price` / `origin_price` / `ranges[]`; the top-level `price`
 *    of a discounted offer is the DISCOUNTED price (Mirakl's own OF21 example: price 49,
 *    discount.origin_price 50).
 *  - Write shape: `discount.price` (not to be used with `ranges`), `all_prices[]` with
 *    `unit_origin_price`, `unit_discount_price`, `channel_code`, `discount_*_date` and
 *    `volume_prices[]` (`quantity_threshold`, `unit_origin_price` required).
 */
import { BestBuyValidationError } from "../errors/index.js";
import {
  requireNonEmptyString,
  requireNonNegativeNumber,
  requirePositiveInteger,
} from "../schemas/inputs.js";
import type {
  Offer,
  OfferAllPricesInput,
  OfferDiscount,
  OfferDiscountInput,
  OfferPricing,
  OfferUpdateChanges,
  OfferUpdateEntry,
  OfferVolumePrice,
  OfferVolumePriceInput,
} from "../types.js";

const BUILD_CONTEXT = "offers.buildUpdateFromOffer";

function buildError(path: string, message: string): BestBuyValidationError {
  return new BestBuyValidationError(`Invalid argument for ${BUILD_CONTEXT}`, {
    issues: [{ path, message, code: "invalid_value" }],
  });
}

function nonEmpty(value: string | null | undefined): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

// ---------------------------------------------------------------------------
// Validation of the write inputs (run by `offers.update`)
// ---------------------------------------------------------------------------

function checkDiscount(discount: OfferDiscountInput, at: string, context: string): void {
  if (discount.price !== undefined) {
    requireNonNegativeNumber(discount.price, `${at}.price`, context);
  }
  if (discount.start_date !== undefined) {
    requireNonEmptyString(discount.start_date, `${at}.start_date`, context);
  }
  if (discount.end_date !== undefined) {
    requireNonEmptyString(discount.end_date, `${at}.end_date`, context);
  }
  (discount.ranges ?? []).forEach((range, index) => {
    requireNonNegativeNumber(range?.price, `${at}.ranges[${index}].price`, context);
    requirePositiveInteger(
      range.quantity_threshold,
      `${at}.ranges[${index}].quantity_threshold`,
      context,
    );
  });
}

function checkAllPrices(prices: readonly OfferAllPricesInput[], at: string, context: string): void {
  prices.forEach((price, index) => {
    const here = `${at}[${index}]`;
    if (price?.unit_origin_price !== undefined) {
      requireNonNegativeNumber(price.unit_origin_price, `${here}.unit_origin_price`, context);
    }
    if (price.unit_discount_price !== undefined && price.unit_discount_price !== null) {
      requireNonNegativeNumber(price.unit_discount_price, `${here}.unit_discount_price`, context);
    }
    (price.volume_prices ?? []).forEach((tier, tierIndex) => {
      const tierAt = `${here}.volume_prices[${tierIndex}]`;
      requirePositiveInteger(tier?.quantity_threshold, `${tierAt}.quantity_threshold`, context);
      requireNonNegativeNumber(tier.unit_origin_price, `${tierAt}.unit_origin_price`, context);
      if (tier.unit_discount_price !== undefined && tier.unit_discount_price !== null) {
        requireNonNegativeNumber(
          tier.unit_discount_price,
          `${tierAt}.unit_discount_price`,
          context,
        );
      }
    });
  });
}

/**
 * Checks the pricing objects of every `offers.update` record before anything is sent. Records
 * without a `discount` or `all_prices` are not touched: the SDK adds no defaults.
 */
export function validateOfferPricing(entries: readonly OfferUpdateEntry[], context: string): void {
  entries.forEach((entry, index) => {
    const at = `offers[${index}]`;
    if (entry?.discount !== undefined && entry.discount !== null) {
      checkDiscount(entry.discount, `${at}.discount`, context);
    }
    if (entry?.all_prices !== undefined && entry.all_prices !== null) {
      checkAllPrices(entry.all_prices, `${at}.all_prices`, context);
    }
  });
}

// ---------------------------------------------------------------------------
// Read -> write mapping
// ---------------------------------------------------------------------------

/** The unit price without discounts, for a pricing block or a volume tier. */
function originOf(block: {
  price?: number;
  unit_origin_price?: number | null;
  unit_discount_price?: number | null;
}): number | undefined {
  if (isNumber(block.unit_origin_price)) return block.unit_origin_price;
  // With no discount, Mirakl's `price` IS the origin price.
  if (!isNumber(block.unit_discount_price) && isNumber(block.price)) return block.price;
  return undefined;
}

/** The offer's price before any discount; see the module note on the top-level `price`. */
function basePrice(offer: Offer): number {
  if (isNumber(offer.discount?.origin_price)) return offer.discount.origin_price;
  const fallback = offer.all_prices?.find((entry) => entry.channel_code == null);
  const origin = fallback === undefined ? undefined : originOf(fallback);
  return origin ?? offer.price;
}

function carryDiscount(discount: OfferDiscount | null | undefined): OfferDiscountInput | undefined {
  if (discount === null || discount === undefined) return undefined;
  const ranges = discount.ranges ?? [];
  const out: OfferDiscountInput = {};
  if (ranges.some((range) => range.quantity_threshold > 1)) {
    // Mirakl: `price` is "not to be used when ranges are specified".
    out.ranges = ranges.map((range) => ({
      price: range.price,
      quantity_threshold: range.quantity_threshold,
    }));
  } else {
    const single = ranges.find((range) => range.quantity_threshold === 1) ?? ranges[0];
    const price = isNumber(discount.discount_price) ? discount.discount_price : single?.price;
    if (!isNumber(price)) return undefined; // nothing to carry: do not invent a discount
    out.price = price;
  }
  const start = nonEmpty(discount.start_date);
  const end = nonEmpty(discount.end_date);
  if (start !== undefined) out.start_date = start;
  if (end !== undefined) out.end_date = end;
  return out;
}

function carryVolumeTier(tier: OfferVolumePrice, at: string): OfferVolumePriceInput {
  const origin = originOf(tier);
  if (origin === undefined) throw buildError(`${at}.unit_origin_price`, "is missing on the read");
  const out: OfferVolumePriceInput = {
    quantity_threshold: tier.quantity_threshold,
    unit_origin_price: origin,
  };
  if (isNumber(tier.unit_discount_price)) out.unit_discount_price = tier.unit_discount_price;
  return out;
}

function carryPricing(entry: OfferPricing, at: string): OfferAllPricesInput {
  const origin = originOf(entry);
  if (origin === undefined) throw buildError(`${at}.unit_origin_price`, "is missing on the read");
  const out: OfferAllPricesInput = {
    channel_code: entry.channel_code ?? null,
    discount_start_date: entry.discount_start_date ?? null,
    discount_end_date: entry.discount_end_date ?? null,
    unit_origin_price: origin,
  };
  if (isNumber(entry.unit_discount_price)) out.unit_discount_price = entry.unit_discount_price;
  if (entry.volume_prices !== undefined && entry.volume_prices !== null) {
    out.volume_prices = entry.volume_prices.map((tier, index) =>
      carryVolumeTier(tier, `${at}.volume_prices[${index}]`),
    );
  }
  return out;
}

/**
 * `all_prices` is carried only when it says something `price` + `discount` cannot: a channel
 * price, or a volume tier above quantity 1. The default single-tier block Best Buy returns on
 * every offer merely restates them, and re-sending it would add a pricing structure to a line
 * that never had one.
 */
function carryAllPrices(offer: Offer): OfferAllPricesInput[] | undefined {
  const entries = offer.all_prices ?? [];
  const informative = entries.some(
    (entry) =>
      entry.channel_code != null ||
      (entry.volume_prices ?? []).some((tier) => tier.quantity_threshold > 1),
  );
  if (!informative) return undefined;
  return entries.map((entry, index) => carryPricing(entry, `offer.all_prices[${index}]`));
}

/** Builds the complete OF24 record for `offer`, applying `changes` on top. */
export function buildUpdateFromOffer(
  offer: Offer,
  changes: OfferUpdateChanges | undefined,
): OfferUpdateEntry {
  const shopSku = nonEmpty(offer?.shop_sku);
  if (shopSku === undefined) throw buildError("offer.shop_sku", "is missing");

  const productSku = nonEmpty(offer.product_sku);
  const hasProduct = changes?.product_id !== undefined && changes.product_id_type !== undefined;
  if ((changes?.product_id === undefined) !== (changes?.product_id_type === undefined)) {
    // An identifier is only meaningful with its type: `SKU` ids and `UPC-A` ids differ.
    throw buildError("changes.product_id", "and changes.product_id_type must be given together");
  }
  if (!hasProduct && productSku === undefined) {
    throw buildError(
      "offer.product_sku",
      "is missing: pass changes.product_id and changes.product_id_type, or read the offer " +
        "with offers.list / offers.get",
    );
  }
  const stateCode = changes?.state_code ?? nonEmpty(offer.state_code);
  if (stateCode === undefined) {
    throw buildError("offer.state_code", "is missing: pass changes.state_code");
  }

  const entry: OfferUpdateEntry = {
    shop_sku: shopSku,
    // VERIFIED live: `SKU` with the Best Buy product sku (contracts doc, OF24).
    product_id: productSku ?? "",
    product_id_type: "SKU",
    price: basePrice(offer),
    quantity: offer.quantity,
    state_code: stateCode,
    update_delete: "update",
  };

  const logisticClass = nonEmpty(offer.logistic_class?.code);
  if (logisticClass !== undefined) entry.logistic_class = logisticClass;
  const description = nonEmpty(offer.description);
  if (description !== undefined) entry.description = description;
  const internal = nonEmpty(offer.internal_description);
  if (internal !== undefined) entry.internal_description = internal;
  const info = nonEmpty(offer.price_additional_info);
  if (info !== undefined) entry.price_additional_info = info;
  if (isNumber(offer.leadtime_to_ship)) entry.leadtime_to_ship = offer.leadtime_to_ship;
  if (isNumber(offer.min_quantity_alert)) entry.min_quantity_alert = offer.min_quantity_alert;
  if (isNumber(offer.min_order_quantity)) entry.min_order_quantity = offer.min_order_quantity;
  if (isNumber(offer.max_order_quantity)) entry.max_order_quantity = offer.max_order_quantity;
  if (isNumber(offer.package_quantity)) entry.package_quantity = offer.package_quantity;
  const taxCode = nonEmpty(offer.product_tax_code);
  if (taxCode !== undefined) entry.product_tax_code = taxCode;
  // Mirakl resets this to false when omitted, so only a `true` needs restating.
  if (offer.allow_quote_requests === true) entry.allow_quote_requests = true;
  const availableStart = nonEmpty(offer.available_start_date);
  if (availableStart !== undefined) entry.available_started = availableStart;
  const availableEnd = nonEmpty(offer.available_end_date);
  if (availableEnd !== undefined) entry.available_ended = availableEnd;
  const fields = (offer.offer_additional_fields ?? []).flatMap((field) =>
    typeof field.value === "string" ? [{ code: field.code, value: field.value }] : [],
  );
  if (fields.length > 0) entry.offer_additional_fields = fields;

  const discount = carryDiscount(offer.discount);
  if (discount !== undefined) entry.discount = discount;
  const allPrices = carryAllPrices(offer);
  if (allPrices !== undefined) entry.all_prices = allPrices;

  // The caller's changes win. `undefined` means "as read"; `null` drops the two pricing objects.
  const { discount: discountChange, all_prices: allPricesChange, ...scalars } = changes ?? {};
  Object.assign(
    entry,
    Object.fromEntries(Object.entries(scalars).filter(([, value]) => value !== undefined)),
  );
  if (discountChange === null) delete entry.discount;
  else if (discountChange !== undefined) entry.discount = discountChange;
  if (allPricesChange === null) delete entry.all_prices;
  else if (allPricesChange !== undefined) entry.all_prices = allPricesChange;

  requireNonNegativeNumber(entry.price, "price", BUILD_CONTEXT);
  if (!Number.isInteger(entry.quantity) || entry.quantity < 0) {
    throw buildError("quantity", "must be an integer, 0 or greater");
  }
  validateOfferPricing([entry], BUILD_CONTEXT);
  return entry;
}
