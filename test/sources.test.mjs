import test from "node:test";
import assert from "node:assert/strict";
import { median, parseBinanceAds, parseBybitItems, usableAds, UpstreamError } from "../src/sources.mjs";

test("median con impar, par y vacío", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([]), null);
  assert.equal(median([Number.NaN, 5]), 5);
});

test("parseBinanceAds lee precio y liquidez", () => {
  const root = {
    code: "000000",
    data: [
      {
        adv: { price: "1088.000", surplusAmount: "18525.88", minSingleTransAmount: "4000000", maxSingleTransAmount: "36450000" },
        advertiser: { nickName: "BatsaikhanBDV", monthFinishRate: 0.998 },
      },
      {
        adv: { price: "1090", surplusAmount: "0.35" },
        advertiser: { nickName: "chico" },
      },
    ],
  };
  const ads = parseBinanceAds(root);
  assert.equal(ads.length, 2);
  assert.equal(ads[0].price, 1088);
  assert.equal(ads[0].surplus, 18525.88);
  assert.equal(ads[0].merchant, "BatsaikhanBDV");
});

test("parseBinanceAds rechaza una forma inesperada", () => {
  assert.throws(() => parseBinanceAds({ code: "1", data: [] }), UpstreamError);
  assert.throws(() => parseBinanceAds(null), UpstreamError);
});

test("usableAds descarta anuncios sin liquidez y ordena", () => {
  const ads = [
    { price: 1092, surplus: 5 },
    { price: 1090, surplus: 500 },
    { price: 1088, surplus: 20 },
    { price: 1088.5, surplus: 100 },
    { price: 1095, surplus: 300 },
  ];
  const asks = usableAds(ads, { minSurplus: 10, sampleSize: 5, descending: false });
  assert.deepEqual(asks.map((a) => a.price), [1088, 1088.5, 1090, 1095]);
  const bids = usableAds(ads, { minSurplus: 10, sampleSize: 3, descending: true });
  assert.deepEqual(bids.map((a) => a.price), [1095, 1090, 1088.5]);
});

test("parseBybitItems tolera priceStr y descarta inválidos", () => {
  const root = { result: { items: [{ price: "1087.759", quantity: "100" }, { priceStr: "1080" }, { price: "x" }] } };
  const items = parseBybitItems(root);
  assert.equal(items.length, 2);
  assert.equal(items[0].price, 1087.759);
  assert.equal(items[1].price, 1080);
  assert.throws(() => parseBybitItems({ result: {} }), UpstreamError);
});
