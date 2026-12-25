/**
 * Runtime validation for Best Buy (Mirakl) wire payloads.
 *
 * Mirakl is JSON-native: numbers arrive as numbers, booleans as booleans, dates as ISO-8601
 * strings. That is the whole reason this SDK can be thin. Two habits keep it honest anyway:
 *
 * - Every object schema is **loose** (`z.looseObject`, the zod-4 spelling of `passthrough`),
 *   so fields the operator adds survive validation instead of being stripped.
 * - Every response is parsed, so a shape change surfaces as a
 *   {@link BestBuyValidationError} at the call site rather than as `undefined` three layers
 *   deeper.
 *
 * Shapes marked VERIFIED in `docs/research/bestbuy-api-contracts.md` were parsed from real
 * read-only responses captured against the live shop (2026-09-11, 2026-09-16 and
 * 2026-10-10); the rest are still **ASSUMPTION**. Fields the live payloads carry are typed here; fields only Mirakl's
 * documentation mentions are typed optional so an operator that omits them still parses.
 */
import { z } from "zod";
import { BestBuyValidationError, type BestBuyValidationIssue } from "../errors/index.js";

/** Maps zod issues onto the SDK transport-independent issue shape. */
function issuesFrom(error: z.ZodError): BestBuyValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.map((segment) => String(segment)).join("."),
    message: issue.message,
    code: issue.code,
  }));
}

/** Parses a value against a schema, throwing {@link BestBuyValidationError} on mismatch. */
export function parseWith<S extends z.ZodType>(
  schema: S,
  value: unknown,
  context: string,
): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new BestBuyValidationError(`Unexpected ${context} payload from the Best Buy API`, {
      issues: issuesFrom(result.error),
    });
  }
  return result.data;
}

/** `{ locale, value }` pairs Mirakl attaches to every operator-configured label. */
const localizedLabelSchema = z.looseObject({
  locale: z.string(),
  value: z.string(),
});

/** A `code` / `type` / `value` triple — Mirakl's shape for every custom field. */
const additionalFieldSchema = z.looseObject({
  code: z.string(),
  type: z.string().optional(),
  value: z.string().nullish(),
});

/**
 * Discount as it comes back on a READ. Note the field is `discount_price` here while the
 * OF24 write payload spells the same idea `price` — that asymmetry is upstream's.
 */
const discountSchema = z.looseObject({
  // `null` when the discount is expressed through `ranges` (official OF21 example).
  discount_price: z.number().nullish(),
  start_date: z.string().nullish(),
  end_date: z.string().nullish(),
  origin_price: z.number().nullish(),
  ranges: z.array(z.looseObject({ price: z.number(), quantity_threshold: z.number() })).nullish(),
});

const volumePriceSchema = z.looseObject({
  price: z.number(),
  quantity_threshold: z.number(),
  unit_origin_price: z.number().nullish(),
  unit_discount_price: z.number().nullish(),
});

/** One entry of `all_prices`, and the shape of `applicable_pricing`. */
const pricingSchema = z.looseObject({
  price: z.number(),
  unit_origin_price: z.number().nullish(),
  unit_discount_price: z.number().nullish(),
  channel_code: z.string().nullish(),
  discount_start_date: z.string().nullish(),
  discount_end_date: z.string().nullish(),
  volume_prices: z.array(volumePriceSchema).nullish(),
  context: z
    .looseObject({
      channel_codes: z.array(z.string()).nullish(),
      customer_group_ids: z.array(z.string()).nullish(),
      customer_organization_ids: z.array(z.string()).nullish(),
      start_date: z.string().nullish(),
      end_date: z.string().nullish(),
    })
    .nullish(),
});

const productReferenceSchema = z.looseObject({
  reference: z.string(),
  reference_type: z.string(),
});

const accountShippingSchema = z.looseObject({
  shipping_type_code: z.string(),
  shipping_type_label: z.string().optional(),
  shipping_type_standard_code: z.string().nullish(),
  shipping_zone_code: z.string(),
  shipping_zone_label: z.string().optional(),
  shipping_free_amount: z.number().nullish(),
  additional_fields: z.array(additionalFieldSchema).nullish(),
});

export const accountSchema = z.looseObject({
  shop_id: z.number(),
  shop_name: z.string().optional(),
  shop_state: z.string().optional(),
  currency_iso_code: z.string().optional(),
  premium: z.boolean().optional(),
  date_created: z.string().optional(),
  last_updated_date: z.string().optional(),
  closed_from: z.string().nullish(),
  closed_to: z.string().nullish(),
  suspension_type: z.string().nullish(),
  model: z.string().optional(),
  description: z.string().nullish(),
  banner: z.string().nullish(),
  logo: z.string().nullish(),
  grade: z.number().nullish(),
  approval_delay: z.number().nullish(),
  approval_rate: z.number().nullish(),
  order_messages_response_delay: z.number().nullish(),
  evaluations_count: z.number().optional(),
  offers_count: z.number().optional(),
  orders_count: z.number().optional(),
  free_shipping: z.boolean().optional(),
  is_professional: z.boolean().optional(),
  payment_method_mandatory: z.boolean().optional(),
  return_policy: z.string().nullish(),
  channels: z.array(z.string()).optional(),
  domains: z.array(z.string()).optional(),
  shipping: z.looseObject({ lead_time_to_ship: z.number().nullish() }).optional(),
  shipping_country: z.string().nullish(),
  shipping_types: z.array(z.string()).optional(),
  shipping_zones: z.array(z.string()).optional(),
  shippings: z.array(accountShippingSchema).optional(),
  shop_additional_fields: z.array(additionalFieldSchema).optional(),
  payment_details: z
    .looseObject({
      paid_balance: z.number().optional(),
      payable_balance: z.number().optional(),
      pending_balance: z.number().optional(),
    })
    .optional(),
  applicable_taxes: z
    .array(
      z.looseObject({
        code: z.string(),
        label: z.string().optional(),
        fee_types: z.array(z.string()).optional(),
      }),
    )
    .optional(),
  contact_informations: z
    .looseObject({
      civility: z.string().nullish(),
      firstname: z.string().nullish(),
      lastname: z.string().nullish(),
      email: z.string().nullish(),
      phone: z.string().nullish(),
      phone_secondary: z.string().nullish(),
      fax: z.string().nullish(),
      street1: z.string().nullish(),
      street2: z.string().nullish(),
      city: z.string().nullish(),
      state: z.string().nullish(),
      country: z.string().nullish(),
      zip_code: z.string().nullish(),
      web_site: z.string().nullish(),
    })
    .optional(),
});

export const offerSchema = z.looseObject({
  offer_id: z.number(),
  shop_sku: z.string(),
  product_sku: z.string().optional(),
  product_title: z.string().optional(),
  product_brand: z.string().nullish(),
  product_description: z.string().nullish(),
  price: z.number(),
  total_price: z.number().optional(),
  msrp: z.number().nullish(),
  price_additional_info: z.string().nullish(),
  all_prices: z.array(pricingSchema).optional(),
  applicable_pricing: pricingSchema.nullish(),
  quantity: z.number(),
  min_quantity_alert: z.number().optional(),
  state_code: z.string().optional(),
  active: z.boolean().optional(),
  allow_quote_requests: z.boolean().optional(),
  inactivity_reasons: z.array(z.string()).optional(),
  description: z.string().nullish(),
  leadtime_to_ship: z.number().optional(),
  shipping_deadline: z.string().nullish(),
  discount: discountSchema.nullish(),
  available_start_date: z.string().nullish(),
  available_end_date: z.string().nullish(),
  category_code: z.string().optional(),
  category_label: z.string().optional(),
  channels: z.array(z.string()).optional(),
  currency_iso_code: z.string().optional(),
  // Object on reads (`{ code, label }`); a bare code string on OF24 writes.
  logistic_class: z.looseObject({ code: z.string(), label: z.string().optional() }).nullish(),
  fulfillment: z
    .looseObject({ center: z.looseObject({ code: z.string().optional() }).optional() })
    .nullish(),
  min_shipping_price: z.number().nullish(),
  min_shipping_price_additional: z.number().nullish(),
  min_shipping_type: z.string().nullish(),
  min_shipping_zone: z.string().nullish(),
  offer_additional_fields: z.array(additionalFieldSchema).optional(),
  warehouses: z
    .array(z.looseObject({ code: z.string(), quantity: z.number().optional() }))
    .nullish(),
  product_references: z.array(productReferenceSchema).optional(),
  // Documented by Mirakl, not returned by this operator (live 2026-10-10).
  internal_description: z.string().nullish(),
  min_order_quantity: z.number().nullish(),
  max_order_quantity: z.number().nullish(),
  package_quantity: z.number().nullish(),
  product_tax_code: z.string().nullish(),
});

export const offerListSchema = z.looseObject({
  offers: z.array(offerSchema),
  total_count: z.number(),
});

export const offerStateListSchema = z.looseObject({
  offer_states: z.array(z.looseObject({ code: z.string(), label: z.string().optional() })),
  total_count: z.number().optional(),
});

export const importTicketSchema = z.looseObject({
  import_id: z.number(),
});

// The live OF02 body spells the outcome `status` (VERIFIED 2026-09-16); `import_status`, the
// spelling Mirakl's docs use, has never been observed here but still parses.
export const offerImportStatusSchema = z.looseObject({
  import_id: z.number(),
  status: z.string().optional(),
  import_status: z.string().optional(),
  mode: z.string().optional(),
  type: z.string().optional(),
  has_error_report: z.boolean().optional(),
  lines_read: z.number().optional(),
  lines_in_success: z.number().optional(),
  lines_in_error: z.number().optional(),
  lines_in_pending: z.number().optional(),
  offer_inserted: z.number().optional(),
  offer_updated: z.number().optional(),
  offer_deleted: z.number().optional(),
  date_created: z.string().optional(),
  date_process_started: z.string().optional(),
  date_process_ended: z.string().optional(),
});

const productSchema = z.looseObject({
  product_sku: z.string().optional(),
  product_title: z.string().optional(),
  product_id: z.string().optional(),
  product_id_type: z.string().optional(),
  category_code: z.string().optional(),
  category_label: z.string().optional(),
  shop_sku: z.string().optional(),
  product_references: z.array(productReferenceSchema).optional(),
  active: z.boolean().optional(),
});

export const productListSchema = z.looseObject({
  products: z.array(productSchema),
  total_count: z.number(),
});

// Live P42 body (VERIFIED 2026-10-10). Unlike OF02 it spells the outcome `import_status`, and
// it counts `transform_lines_*` plus an `integration_details` breakdown rather than the
// `lines_in_*` / `offer_*` counters an offer import carries.
export const productImportStatusSchema = z.looseObject({
  import_id: z.number(),
  import_status: z.string().optional(),
  shop_id: z.number().optional(),
  date_created: z.string().optional(),
  has_error_report: z.boolean().optional(),
  has_new_product_report: z.boolean().optional(),
  has_transformation_error_report: z.boolean().optional(),
  has_transformed_file: z.boolean().optional(),
  transform_lines_read: z.number().optional(),
  transform_lines_in_success: z.number().optional(),
  transform_lines_in_error: z.number().optional(),
  transform_lines_with_warning: z.number().optional(),
  integration_details: z
    .looseObject({
      invalid_products: z.number().optional(),
      products_not_accepted_in_time: z.number().optional(),
      products_not_synchronized_in_time: z.number().optional(),
      products_successfully_synchronized: z.number().optional(),
      products_with_synchronization_issues: z.number().optional(),
      products_with_wrong_identifiers: z.number().optional(),
      rejected_products: z.number().optional(),
    })
    .nullish(),
  update_options: z
    .looseObject({
      allow_locked_values_override: z.boolean().optional(),
      lock_mode: z.string().optional(),
    })
    .nullish(),
});

export const hierarchyListSchema = z.looseObject({
  hierarchies: z.array(
    z.looseObject({
      code: z.string(),
      label: z.string().optional(),
      label_translations: z.array(localizedLabelSchema).optional(),
      level: z.number().optional(),
      // Live: a root node reports `""`, not null. Both are accepted.
      parent_code: z.string().nullish(),
      update_date: z.string().optional(),
    }),
  ),
});

const attributeRoleSchema = z.looseObject({
  type: z.string(),
  parameters: z.array(z.looseObject({ name: z.string(), value: z.string().nullish() })).optional(),
});

export const attributeListSchema = z.looseObject({
  attributes: z.array(
    z.looseObject({
      code: z.string(),
      label: z.string().optional(),
      label_translations: z.array(localizedLabelSchema).optional(),
      description: z.string().nullish(),
      description_translations: z.array(localizedLabelSchema).optional(),
      type: z.string().optional(),
      type_parameter: z.string().nullish(),
      type_parameters: z.array(z.looseObject({ name: z.string(), value: z.string() })).nullish(),
      required: z.boolean().optional(),
      requirement_level: z.string().optional(),
      variant: z.boolean().optional(),
      roles: z.array(attributeRoleSchema).optional(),
      hierarchy_code: z.string().nullish(),
      // Live spelling is `values_list`; stock Mirakl docs also mention `values_list_code`.
      values_list: z.string().nullish(),
      values_list_code: z.string().nullish(),
      values: z.array(z.looseObject({ code: z.string(), label: z.string().optional() })).nullish(),
      default_value: z.string().nullish(),
      example: z.string().nullish(),
      validations: z.string().nullish(),
      transformations: z.string().nullish(),
    }),
  ),
});

export const valueListsSchema = z.looseObject({
  values_lists: z.array(
    z.looseObject({
      code: z.string(),
      label: z.string().optional(),
      label_translations: z.array(localizedLabelSchema).optional(),
      values: z
        .array(
          z.looseObject({
            code: z.string(),
            label: z.string().optional(),
            label_translations: z.array(localizedLabelSchema).optional(),
          }),
        )
        .optional(),
    }),
  ),
});

export const additionalFieldListSchema = z.looseObject({
  additional_fields: z.array(
    z.looseObject({
      code: z.string(),
      label: z.string().optional(),
      description: z.string().optional(),
      entity: z.string().optional(),
      type: z.string().optional(),
      required: z.boolean().optional(),
      editable: z.boolean().optional(),
      regex: z.string().optional(),
    }),
  ),
  // Present live (VERIFIED 2026-10-10), equal to the array length: AF01 is not paged.
  total_count: z.number().optional(),
});

export const carrierListSchema = z.looseObject({
  carriers: z.array(
    z.looseObject({
      code: z.string(),
      label: z.string().optional(),
      standard_code: z.string().optional(),
      tracking_url: z.string().optional(),
    }),
  ),
});

// The envelope key is `shipping_zones`, not `zones` (live-verified 2026-09-11).
export const zoneListSchema = z.looseObject({
  shipping_zones: z.array(
    z.looseObject({
      code: z.string(),
      label: z.string().optional(),
      description: z.string().optional(),
    }),
  ),
});

export const shippingTypeListSchema = z.looseObject({
  shipping_types: z.array(
    z.looseObject({
      code: z.string(),
      label: z.string().optional(),
      description: z.string().optional(),
      standard_code: z.string().optional(),
      click_and_collect: z.boolean().optional(),
      delivery_by_operator: z.boolean().optional(),
      ignore_lead_time_to_ship: z.boolean().optional(),
      mandatory_tracking: z.boolean().optional(),
    }),
  ),
});

const orderTaxSchema = z.looseObject({
  code: z.string(),
  amount: z.number().optional(),
  rate: z.number().optional(),
  tax_calculation_rule: z.string().optional(),
});

const orderAddressSchema = z.looseObject({
  civility: z.string().nullish(),
  firstname: z.string().nullish(),
  lastname: z.string().nullish(),
  company: z.string().nullish(),
  company_2: z.string().nullish(),
  street_1: z.string().nullish(),
  street_2: z.string().nullish(),
  additional_info: z.string().nullish(),
  city: z.string().nullish(),
  state: z.string().nullish(),
  zip_code: z.string().nullish(),
  country: z.string().nullish(),
  country_iso_code: z.string().nullish(),
  phone: z.string().nullish(),
  phone_secondary: z.string().nullish(),
});

// Order lines, VERIFIED 2026-10-10 against six real orders. Dates are null until the
// matching transition happens (`shipped_date` before shipping, `debited_date` before the
// customer is debited, ...).
const orderLineRefundSchema = z.looseObject({
  id: z.string().nullish(),
  order_refund_id: z.string().nullish(),
  state: z.string().nullish(),
  refund_state: z.string().nullish(),
  quantity: z.number().nullish(),
  reason_code: z.string().nullish(),
  amount: z.number().nullish(),
  shipping_amount: z.number().nullish(),
  created_date: z.string().nullish(),
});

const orderLineSchema = z.looseObject({
  order_line_id: z.string(),
  order_line_index: z.number().optional(),
  order_line_state: z.string().optional(),
  order_line_state_reason_code: z.string().nullish(),
  order_line_state_reason_label: z.string().nullish(),
  offer_id: z.number().optional(),
  offer_sku: z.string().optional(),
  offer_state_code: z.string().optional(),
  product_sku: z.string().optional(),
  product_shop_sku: z.string().nullish(),
  product_title: z.string().optional(),
  category_code: z.string().optional(),
  category_label: z.string().optional(),
  description: z.string().nullish(),
  price_additional_info: z.string().nullish(),
  quantity: z.number(),
  price: z.number().optional(),
  price_unit: z.number().optional(),
  total_price: z.number().optional(),
  shipping_price: z.number().optional(),
  shipping_price_unit: z.number().nullish(),
  shipping_price_additional_unit: z.number().nullish(),
  commission_fee: z.number().optional(),
  commission_rate_vat: z.number().optional(),
  commission_vat: z.number().optional(),
  total_commission: z.number().optional(),
  commission_taxes: z.array(orderTaxSchema).optional(),
  taxes: z.array(orderTaxSchema).optional(),
  shipping_taxes: z.array(orderTaxSchema).optional(),
  can_refund: z.boolean().optional(),
  cancelations: z.array(z.unknown()).optional(),
  refunds: z.array(orderLineRefundSchema).optional(),
  fees: z.array(z.unknown()).optional(),
  promotions: z.array(z.unknown()).optional(),
  created_date: z.string().optional(),
  last_updated_date: z.string().optional(),
  debited_date: z.string().nullish(),
  shipped_date: z.string().nullish(),
  received_date: z.string().nullish(),
  order_line_additional_fields: z.array(additionalFieldSchema).optional(),
  product_medias: z
    .array(
      z.looseObject({
        media_url: z.string(),
        mime_type: z.string().nullish(),
        type: z.string().nullish(),
      }),
    )
    .optional(),
  shipping_from: z
    .looseObject({
      address: orderAddressSchema.nullish(),
      warehouse: z.unknown().nullish(),
    })
    .nullish(),
});

// Orders, VERIFIED 2026-10-10. OR11 (list) returns the full object; OR12 (get) returns a
// strict subset of it - no `delivery_date`, `shipping_deadline`, `shipping_carrier_code`,
// `references`, `fulfillment`, `can_cancel`, `currency_iso_code`, ... - so every field beyond
// the identifiers stays optional.
export const orderSchema = z.looseObject({
  order_id: z.string(),
  commercial_id: z.string().optional(),
  order_state: z.string().optional(),
  order_state_reason_code: z.string().nullish(),
  order_state_reason_label: z.string().nullish(),
  created_date: z.string().optional(),
  last_updated_date: z.string().optional(),
  acceptance_decision_date: z.string().nullish(),
  customer_debited_date: z.string().nullish(),
  can_cancel: z.boolean().optional(),
  can_shop_ship: z.boolean().optional(),
  currency_iso_code: z.string().optional(),
  price: z.number().optional(),
  total_price: z.number().optional(),
  total_commission: z.number().optional(),
  shipping_price: z.number().optional(),
  shipping_type_code: z.string().optional(),
  shipping_type_label: z.string().optional(),
  shipping_type_standard_code: z.string().optional(),
  shipping_zone_code: z.string().optional(),
  shipping_zone_label: z.string().optional(),
  shipping_company: z.string().nullish(),
  shipping_carrier_code: z.string().nullish(),
  shipping_carrier_standard_code: z.string().nullish(),
  shipping_tracking: z.string().nullish(),
  shipping_tracking_url: z.string().nullish(),
  shipping_deadline: z.string().nullish(),
  shipping_pudo_id: z.string().nullish(),
  leadtime_to_ship: z.number().optional(),
  delivery_date: z
    .looseObject({ earliest: z.string().nullish(), latest: z.string().nullish() })
    .nullish(),
  fulfillment: z
    .looseObject({ center: z.looseObject({ code: z.string().optional() }).optional() })
    .nullish(),
  references: z.looseObject({ order_reference_for_customer: z.string().nullish() }).nullish(),
  payment_type: z.string().nullish(),
  payment_workflow: z.string().optional(),
  order_tax_mode: z.string().optional(),
  customer_notification_email: z.string().nullish(),
  customer_directly_pays_seller: z.boolean().optional(),
  fully_refunded: z.boolean().optional(),
  has_customer_message: z.boolean().optional(),
  has_incident: z.boolean().optional(),
  has_invoice: z.boolean().optional(),
  channel: z.string().nullish(),
  quote_id: z.string().nullish(),
  order_additional_fields: z.array(additionalFieldSchema).optional(),
  customer: z
    .looseObject({
      customer_id: z.string().optional(),
      firstname: z.string().optional(),
      lastname: z.string().optional(),
      civility: z.string().optional(),
      locale: z.string().optional(),
      billing_address: orderAddressSchema.nullish(),
      shipping_address: orderAddressSchema.nullish(),
    })
    .optional(),
  order_lines: z.array(orderLineSchema),
});

export const orderListSchema = z.looseObject({
  orders: z.array(orderSchema),
  total_count: z.number(),
});

// ---------------------------------------------------------------------------
// Ops read coverage (P11, SH31, SH42, SH52, M11, V01, PC01, L01)
// ---------------------------------------------------------------------------

/**
 * One competing offer inside a P11 product. Public marketplace view: there is no `shop_sku`,
 * and `shop_id` / `shop_grade` / `logistic_class` / `msrp` are null on the Best Buy instance
 * (VERIFIED 2026-10-10, live).
 */
const productOfferSchema = z.looseObject({
  offer_id: z.number(),
  active: z.boolean().optional(),
  all_prices: z.array(pricingSchema).optional(),
  applicable_pricing: pricingSchema.nullish(),
  allow_quote_requests: z.boolean().optional(),
  channels: z.array(z.string()).optional(),
  currency_iso_code: z.string().optional(),
  description: z.string().nullish(),
  discount: discountSchema.nullish(),
  inactivity_reasons: z.array(z.string()).optional(),
  is_professional: z.boolean().optional(),
  leadtime_to_ship: z.number().nullish(),
  logistic_class: z.looseObject({ code: z.string(), label: z.string().optional() }).nullish(),
  min_quantity_alert: z.number().nullish(),
  min_shipping_price: z.number().nullish(),
  min_shipping_price_additional: z.number().nullish(),
  min_shipping_type: z.string().nullish(),
  min_shipping_zone: z.string().nullish(),
  msrp: z.number().nullish(),
  nb_evaluation: z.number().nullish(),
  offer_additional_fields: z.array(additionalFieldSchema).optional(),
  premium: z.boolean().optional(),
  price: z.number(),
  price_additional_info: z.string().nullish(),
  quantity: z.number().optional(),
  shipping_deadline: z.string().nullish(),
  shop_grade: z.number().nullish(),
  shop_id: z.number().nullish(),
  shop_name: z.string().optional(),
  state_code: z.string().optional(),
  total_price: z.number().optional(),
});

const productWithOffersSchema = z.looseObject({
  product_sku: z.string(),
  product_title: z.string(),
  product_brand: z.string().nullish(),
  product_description: z.string().nullish(),
  product_media: z.looseObject({ media_url: z.string(), type: z.string().optional() }).nullish(),
  product_references: z.array(productReferenceSchema),
  category_code: z.string(),
  category_label: z.string(),
  total_count: z.number(),
  offers: z.array(productOfferSchema),
});

// P11 has no top-level `total_count` (VERIFIED 2026-10-10): the envelope is just `products`.
export const productOffersListSchema = z.looseObject({
  products: z.array(productWithOffersSchema),
});

export const logisticClassListSchema = z.looseObject({
  logistic_classes: z.array(
    z.looseObject({
      code: z.string(),
      label: z.string().optional(),
      description: z.string().optional(),
    }),
  ),
});

export const shippingConfigurationSchema = z.looseObject({
  shop_id: z.string(),
  last_updated_date: z.string().optional(),
  lead_time_to_ship: z.looseObject({
    default_value: z.number().nullish(),
    shop_value: z.number().nullish(),
  }),
  delivery_times: z.array(
    z.looseObject({
      shipping_type_code: z.string(),
      shipping_zone_code: z.string(),
      set_by: z.string().optional(),
      delivery_time: z
        .looseObject({
          earliest_days: z.number().nullish(),
          latest_days: z.number().nullish(),
        })
        .nullish(),
    }),
  ),
  order_cut_off_times: z.array(
    z.looseObject({
      shipping_type_code: z.string(),
      cut_off_time: z.string().nullish(),
      is_required: z.boolean().optional(),
      set_by: z.string().optional(),
    }),
  ),
  order_free_shipping: z.boolean(),
  shipping_paid_by_operator: z.boolean(),
});

export const shippingChargesSchema = z.looseObject({
  shop_id: z.number(),
  currency_iso_code: z.string(),
  last_updated_date: z.string().optional(),
  configuration: z.array(
    z.looseObject({
      shipping_zone_code: z.string(),
      shipping_method_code: z.string(),
      logistic_class_code: z.string(),
      overridden_by_shop: z.boolean().optional(),
      prices: z.looseObject({
        type: z.string(),
        initial_price: z.number().nullish(),
        additional_price: z.number().nullish(),
        free_shipping_threshold: z.number().nullish(),
        ranges: z.array(z.looseObject({})).nullish(),
      }),
    }),
  ),
});

// `id` is absent on the OPERATOR participant (VERIFIED 2026-10-10, live).
const inboxParticipantSchema = z.looseObject({
  id: z.string().optional(),
  type: z.string(),
  display_name: z.string().optional(),
});

export const inboxThreadSchema = z.looseObject({
  id: z.string(),
  topic: z.looseObject({ type: z.string(), value: z.string().nullish() }).nullish(),
  entities: z
    .array(z.looseObject({ id: z.string(), type: z.string(), label: z.string().optional() }))
    .optional(),
  authorized_participants: z.array(inboxParticipantSchema).optional(),
  current_participants: z.array(inboxParticipantSchema).optional(),
  date_created: z.string().optional(),
  date_updated: z.string().optional(),
  metadata: z
    .looseObject({
      last_message_date: z.string().nullish(),
      shop_reply_needed_since: z.string().nullish(),
      total_count: z.number().optional(),
    })
    .nullish(),
  messages: z
    .array(
      z.looseObject({
        id: z.string(),
        body: z.string().nullish(),
        date_created: z.string().optional(),
        from: z
          .looseObject({
            type: z.string(),
            display_name: z.string().optional(),
            organization_details: z.looseObject({}).nullish(),
          })
          .nullish(),
        to: z.array(inboxParticipantSchema).optional(),
        attachments: z
          .array(
            z.looseObject({
              id: z.string(),
              name: z.string().nullish(),
              size: z.number().nullish(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

export const inboxThreadListSchema = z.looseObject({
  data: z.array(inboxThreadSchema),
  next_page_token: z.string().nullish(),
  previous_page_token: z.string().nullish(),
});

// M12 reply receipt: HTTP 201 live (2026-11-18) with a JSON body that carries the message id.
// Parsed leniently on purpose: the message is already delivered by the time this runs, so a
// surprising shape must not turn a successful send into a thrown error.
export const inboxReplyReceiptSchema = z.looseObject({
  message_id: z.string().nullish(),
  thread_id: z.string().nullish(),
});

// OR28 refund result (VERIFIED live 2026-11-20): ids are `refund_id` / `order_refund_id`, there
// is no `state`. Every key optional/nullish for the same reason as above.
const moneyValue = z.union([z.number(), z.string()]).nullish();
const refundTaxResultSchema = z.looseObject({ code: z.string().optional(), amount: moneyValue });
const orderRefundSchema = z.looseObject({
  refund_id: z.string().nullish(),
  order_refund_id: z.string().nullish(),
  amount: moneyValue,
  reason_code: z.string().nullish(),
  order_line_id: z.string().nullish(),
  quantity: z.number().nullish(),
  currency_iso_code: z.string().nullish(),
  shipping_amount: moneyValue,
  excluded_from_shipment: z.boolean().nullish(),
  fees: z.array(z.unknown()).nullish(),
  taxes: z.array(refundTaxResultSchema).nullish(),
  shipping_taxes: z.array(refundTaxResultSchema).nullish(),
});

export const orderRefundResultSchema = z.looseObject({
  order_tax_mode: z.string().nullish(),
  refunds: z.array(orderRefundSchema).default([]),
});

export const platformVersionSchema = z.looseObject({ version: z.string() });

export const platformConfigurationSchema = z.looseObject({
  platform_name: z.string(),
  tenant_name: z.string().optional(),
  timezone: z.string().optional(),
  features: z.looseObject({}).optional(),
  modules: z.looseObject({}).optional(),
  platform_configuration: z.looseObject({}).optional(),
});

export const localeListSchema = z.looseObject({
  locales: z.array(
    z.looseObject({
      code: z.string(),
      label: z.string().optional(),
      platform_default: z.boolean().optional(),
    }),
  ),
});
