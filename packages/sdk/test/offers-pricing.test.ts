/**
 * Offer pricing round trip: `discount` and `all_prices` on `offers.update` (OF24), the typed
 * pricing fields on an OF21 read, and `offers.buildUpdateFromOffer` (a pure helper).
 *
 * Why the helper exists: OF24 is a FULL REPLACE. Mirakl's own description says "You must send
 * all offer fields. Offer fields that are not sent are reset to their default value", and each
 * field note adds "if not provided, existing data will be deleted". A price or quantity sync
 * that rebuilds the line without the live `discount` therefore wipes the promotion. The
 * helper copies everything from the OF21 read and changes only what the caller asks for.
 *
 * Source of the shapes: the official Mirakl seller OpenAPI (OF21 / OF24). The fixture
 * `offers-pricing.json` follows those documented shapes with invented ids and prices; the
 * live Best Buy shop returned `discount: null` on every offer when last read, so a live
 * discounted sample does not exist yet (see docs/research/bestbuy-api-contracts.md).
 */
import { describe, expect, it } from "vitest";
import { BestBuyValidationError } from "../src/errors/index.js";
import type { Offer, OfferUpdateEntry } from "../src/types.js";
import { harness, onlyCall, readFixture, route } from "./helpers.js";

const listPath = /^\/api\/offers(\?|$)/;

async function readOffers(): Promise<Offer[]> {
  const { client } = harness([route("GET", listPath, 200, readFixture("offers-pricing"))]);
  return (await client.offers.list()).items;
}

function pick(offers: readonly Offer[], index: number): Offer {
  const offer = offers[index];
  if (offer === undefined) throw new Error(`fixture has no offer at ${index}`);
  return offer;
}

const START = "2026-12-01T05:00:00Z";
const END = "2027-01-05T04:59:59Z";

describe("OF21 pricing fields on a read", () => {
  it("types discount, all_prices and applicable_pricing", async () => {
    const [discounted, volume, channels] = await readOffers();
    expect(discounted?.price).toBe(89);
    expect(discounted?.discount).toEqual({
      discount_price: 89,
      end_date: END,
      origin_price: 100,
      ranges: null,
      start_date: START,
    });
    expect(discounted?.all_prices?.[0]?.discount_start_date).toBe(START);
    expect(discounted?.applicable_pricing?.unit_origin_price).toBe(100);

    expect(volume?.discount?.ranges?.map((range) => range.quantity_threshold)).toEqual([1, 10, 50]);
    expect(volume?.all_prices?.[0]?.volume_prices?.[1]).toEqual({
      price: 44,
      quantity_threshold: 10,
      unit_discount_price: 44,
      unit_origin_price: 45,
    });

    expect(channels?.all_prices?.map((entry) => entry.channel_code)).toEqual([null, "CH-A"]);
    expect(channels?.all_prices?.[1]?.context?.channel_codes).toEqual(["CH-A"]);
  });

  it("types the order-quantity and tax-code fields Mirakl documents on an offer", async () => {
    const offer: Offer = {
      ...pick(await readOffers(), 3),
      min_order_quantity: 1,
      max_order_quantity: 3,
      package_quantity: 2,
      internal_description: "internal",
      product_tax_code: "TAXCODE",
    };
    const { client } = harness([route("GET", listPath, 200, { offers: [offer], total_count: 1 })]);
    const [read] = (await client.offers.list()).items;
    expect(read?.max_order_quantity).toBe(3);
    expect(read?.package_quantity).toBe(2);
    expect(read?.internal_description).toBe("internal");
    expect(read?.product_tax_code).toBe("TAXCODE");
  });
});

describe("offers.update carries discount and all_prices (WRITE)", () => {
  const entry: OfferUpdateEntry = {
    shop_sku: "SHOP-SKU-P2",
    product_id: "20000012",
    product_id_type: "SKU",
    price: 50,
    quantity: 7,
    state_code: "11",
    update_delete: "update",
    discount: { start_date: START, end_date: END, ranges: [{ price: 44, quantity_threshold: 10 }] },
    all_prices: [
      {
        channel_code: null,
        unit_origin_price: 50,
        unit_discount_price: 49,
        discount_start_date: START,
        discount_end_date: END,
        volume_prices: [
          { quantity_threshold: 1, unit_origin_price: 50, unit_discount_price: 49 },
          { quantity_threshold: 10, unit_origin_price: 45 },
        ],
      },
    ],
  };

  it("posts both objects verbatim", async () => {
    const { client, calls } = harness([route("POST", listPath, 201, { import_id: 91 })]);
    const ticket = await client.offers.update({ offers: [entry] });
    expect(ticket.import_id).toBe(91);
    expect(onlyCall(calls).bodyJson).toEqual({ offers: [entry] });
  });

  it("refuses a malformed volume tier before sending anything", async () => {
    const { client, calls } = harness([route("POST", listPath, 201, { import_id: 1 })]);
    const bad: OfferUpdateEntry = {
      ...entry,
      all_prices: [{ volume_prices: [{ quantity_threshold: 0, unit_origin_price: 50 }] }],
    };
    await expect(client.offers.update({ offers: [bad] })).rejects.toBeInstanceOf(
      BestBuyValidationError,
    );
    expect(calls).toHaveLength(0);
  });

  it("refuses a discount whose amounts are not finite numbers", async () => {
    const { client, calls } = harness([route("POST", listPath, 201, { import_id: 1 })]);
    const bad: OfferUpdateEntry = { ...entry, discount: { price: Number.NaN } };
    await expect(client.offers.update({ offers: [bad] })).rejects.toBeInstanceOf(
      BestBuyValidationError,
    );
    const badRange: OfferUpdateEntry = {
      ...entry,
      discount: { ranges: [{ price: 10, quantity_threshold: 1.5 }] },
    };
    await expect(client.offers.update({ offers: [badRange] })).rejects.toBeInstanceOf(
      BestBuyValidationError,
    );
    expect(calls).toHaveLength(0);
  });

  it("still adds no defaults: a line without discount goes out without discount", async () => {
    const { client, calls } = harness([route("POST", listPath, 201, { import_id: 3 })]);
    const bare: OfferUpdateEntry = {
      shop_sku: "SHOP-SKU-P4",
      product_id: "20000014",
      product_id_type: "SKU",
      price: 120,
      quantity: 9,
      state_code: "11",
    };
    await client.offers.update({ offers: [bare] });
    expect(onlyCall(calls).bodyJson).toEqual({ offers: [bare] });
  });
});

describe("offers.buildUpdateFromOffer", () => {
  it("makes no request", async () => {
    const offers = await readOffers();
    const { client, calls } = harness([]);
    client.offers.buildUpdateFromOffer(pick(offers, 0));
    expect(calls).toHaveLength(0);
  });

  it("carries an active discount and restates the ORIGIN price, not the discounted one", async () => {
    const offers = await readOffers();
    const { client } = harness([]);
    // The OF21 top-level `price` of a discounted offer is the effective (discounted) price, 89.
    // Writing that back as the base price would turn a promotion into the new list price.
    expect(client.offers.buildUpdateFromOffer(pick(offers, 0))).toEqual({
      shop_sku: "SHOP-SKU-P1",
      product_id: "20000011",
      product_id_type: "SKU",
      state_code: "11",
      update_delete: "update",
      price: 100,
      quantity: 6,
      logistic_class: "SMALL",
      leadtime_to_ship: 2,
      min_quantity_alert: 1,
      description: "Example description",
      price_additional_info: "Example price note",
      offer_additional_fields: [{ code: "manufacturer-warranty", value: "365" }],
      discount: { price: 89, start_date: START, end_date: END },
    });
  });

  it("changes only the field asked for: quantity sync keeps price, discount and the rest", async () => {
    const offers = await readOffers();
    const { client } = harness([]);
    const original = client.offers.buildUpdateFromOffer(pick(offers, 0));
    const synced = client.offers.buildUpdateFromOffer(pick(offers, 0), { quantity: 0 });
    expect(synced).toEqual({ ...original, quantity: 0 });
    expect(synced.discount).toEqual({ price: 89, start_date: START, end_date: END });
  });

  it("lets a price change through and still carries the discount", async () => {
    const offers = await readOffers();
    const { client } = harness([]);
    const next = client.offers.buildUpdateFromOffer(pick(offers, 0), { price: 110 });
    expect(next.price).toBe(110);
    expect(next.discount).toEqual({ price: 89, start_date: START, end_date: END });
  });

  it("sends discount ranges, not a price, when the discount has a volume tier", async () => {
    const offers = await readOffers();
    const { client } = harness([]);
    const entry = client.offers.buildUpdateFromOffer(pick(offers, 1));
    expect(entry.price).toBe(50);
    expect(entry.discount).toEqual({
      start_date: START,
      end_date: END,
      ranges: [
        { price: 49, quantity_threshold: 1 },
        { price: 44, quantity_threshold: 10 },
        { price: 39, quantity_threshold: 50 },
      ],
    });
    expect(entry.discount).not.toHaveProperty("price");
    // The volume tiers above quantity 1 also travel as all_prices.
    expect(entry.all_prices?.[0]?.volume_prices?.map((tier) => tier.quantity_threshold)).toEqual([
      1, 10, 50,
    ]);
    expect(entry.all_prices?.[0]?.unit_discount_price).toBe(49);
  });

  it("needs an identifier and its type together", async () => {
    const offers = await readOffers();
    const { client } = harness([]);
    let caught: unknown;
    try {
      client.offers.buildUpdateFromOffer(pick(offers, 0), { product_id: "000000000011" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BestBuyValidationError);
    expect((caught as BestBuyValidationError).issues[0]?.message).toMatch(/given together/);
  });

  it("carries channel and volume prices as all_prices, mapped to the write shape", async () => {
    const offers = await readOffers();
    const { client } = harness([]);
    const entry = client.offers.buildUpdateFromOffer(pick(offers, 2));
    expect(entry).not.toHaveProperty("discount");
    expect(entry.all_prices).toEqual([
      {
        channel_code: null,
        discount_start_date: null,
        discount_end_date: null,
        unit_origin_price: 30,
        volume_prices: [
          { quantity_threshold: 1, unit_origin_price: 30 },
          { quantity_threshold: 20, unit_origin_price: 20 },
        ],
      },
      {
        channel_code: "CH-A",
        discount_start_date: null,
        discount_end_date: null,
        unit_origin_price: 35,
        volume_prices: [
          { quantity_threshold: 1, unit_origin_price: 35 },
          { quantity_threshold: 20, unit_origin_price: 25 },
        ],
      },
    ]);
    // Read-only keys never leak into the write payload.
    expect(JSON.stringify(entry.all_prices)).not.toContain('"price"');
    expect(JSON.stringify(entry.all_prices)).not.toContain("context");
  });

  it("maps availability dates, drops empty custom fields and keeps the rest", async () => {
    const offers = await readOffers();
    const { client } = harness([]);
    const entry = client.offers.buildUpdateFromOffer(pick(offers, 2));
    expect(entry.available_started).toBe("2026-11-01T05:00:00Z");
    expect(entry.available_ended).toBe("2027-02-01T04:59:59Z");
    expect(entry.offer_additional_fields).toEqual([
      { code: "manufacturer-warranty", value: "365" },
    ]);
    expect(entry.logistic_class).toBe("SMALL");
  });

  it("leaves all_prices out when it only restates price and discount (the live shape)", async () => {
    const offers = await readOffers();
    const { client } = harness([]);
    const entry = client.offers.buildUpdateFromOffer(pick(offers, 3));
    expect(entry).not.toHaveProperty("all_prices");
    expect(entry).not.toHaveProperty("discount");
    expect(entry.price).toBe(120);
    // Absent optional fields stay absent: nothing is invented.
    expect(entry).not.toHaveProperty("description");
    expect(entry).not.toHaveProperty("allow_quote_requests");
    expect(entry).not.toHaveProperty("price_additional_info");
  });

  it("copies the order-quantity fields and quote flag when the read carries them", async () => {
    const offers = await readOffers();
    const { client } = harness([]);
    const entry = client.offers.buildUpdateFromOffer({
      ...pick(offers, 3),
      allow_quote_requests: true,
      min_order_quantity: 1,
      max_order_quantity: 3,
      package_quantity: 2,
      internal_description: "internal",
      product_tax_code: "TAXCODE",
    });
    expect(entry).toMatchObject({
      allow_quote_requests: true,
      min_order_quantity: 1,
      max_order_quantity: 3,
      package_quantity: 2,
      internal_description: "internal",
      product_tax_code: "TAXCODE",
    });
  });

  it("drops or replaces the discount only when the caller says so", async () => {
    const offers = await readOffers();
    const { client } = harness([]);
    const dropped = client.offers.buildUpdateFromOffer(pick(offers, 0), { discount: null });
    expect(dropped).not.toHaveProperty("discount");
    const replaced = client.offers.buildUpdateFromOffer(pick(offers, 0), {
      discount: { price: 79, start_date: START, end_date: END },
    });
    expect(replaced.discount).toEqual({ price: 79, start_date: START, end_date: END });
    const noPrices = client.offers.buildUpdateFromOffer(pick(offers, 2), { all_prices: null });
    expect(noPrices).not.toHaveProperty("all_prices");
  });

  it("never emits a delete and ignores undefined values in changes", async () => {
    const offers = await readOffers();
    const { client } = harness([]);
    const entry = client.offers.buildUpdateFromOffer(pick(offers, 0), { quantity: undefined });
    expect(entry.update_delete).toBe("update");
    expect(entry.quantity).toBe(6);
  });

  it("round-trips through offers.update without altering the payload", async () => {
    const offers = await readOffers();
    const { client, calls } = harness([route("POST", listPath, 201, { import_id: 5 })]);
    const entry = client.offers.buildUpdateFromOffer(pick(offers, 0), { quantity: 2 });
    await client.offers.update({ offers: [entry] });
    expect(onlyCall(calls).bodyJson).toEqual({ offers: [entry] });
  });

  it("refuses an offer it cannot restate completely", async () => {
    const offers = await readOffers();
    const { client } = harness([]);
    const withoutSku = { ...pick(offers, 0) } as Partial<Offer>;
    delete withoutSku.product_sku;
    expect(() => client.offers.buildUpdateFromOffer(withoutSku as Offer)).toThrow(
      /Invalid argument for offers\.buildUpdateFromOffer/,
    );
    const withoutState = { ...pick(offers, 0) } as Partial<Offer>;
    delete withoutState.state_code;
    expect(() => client.offers.buildUpdateFromOffer(withoutState as Offer)).toThrow(
      BestBuyValidationError,
    );
    // A caller-supplied identifier and state make the same offer usable.
    expect(
      client.offers.buildUpdateFromOffer(withoutSku as Offer, {
        product_id: "000000000011",
        product_id_type: "UPC-A",
      }).product_id_type,
    ).toBe("UPC-A");
    expect(
      client.offers.buildUpdateFromOffer(withoutState as Offer, { state_code: "11" }).state_code,
    ).toBe("11");
  });

  it("refuses a discount it cannot restate (dates or amounts missing a price)", async () => {
    const offers = await readOffers();
    const { client } = harness([]);
    const broken: Offer = {
      ...pick(offers, 0),
      discount: { discount_price: null, ranges: null, origin_price: 100 },
    };
    // No price and no ranges: there is no discount to carry, so none is invented.
    expect(client.offers.buildUpdateFromOffer(broken)).not.toHaveProperty("discount");
  });
});
