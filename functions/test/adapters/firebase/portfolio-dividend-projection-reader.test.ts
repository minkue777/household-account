import type * as firestore from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";

import { FirebasePortfolioDividendProjectionReader } from "../../../src/adapters/firebase/portfolio/firebasePortfolioDividendProjectionReader";

describe("FirebasePortfolioDividendProjectionReader", () => {
  it("shares one household read while keeping old, missing and duplicate events separate by code", async () => {
    const get = vi.fn(async () => ({ docs: [
      { data: () => ({ events: {
        a: { eventId: "shared", stockCode: "000001", paymentDate: "2020-12-02", perShareAmount: 33 },
        b: { eventId: "shared", stockCode: "000002", paymentDate: "2025-12-02", perShareAmount: 55 },
      } }) },
      { data: () => ({ events: {
        c: { eventId: "shared", stockCode: "000002", paymentDate: "2025-12-02", perShareAmount: 55 },
        d: { stockCode: "000002", paymentDate: "2026-01-02", perShareAmount: 60 },
      } }) },
    ] }));
    const where = vi.fn(() => ({ select: () => ({ get }) }));
    const db = { collection: () => ({ where }) } as unknown as firestore.Firestore;
    const reader = new FirebasePortfolioDividendProjectionReader(db);
    await expect(reader.readMany({
      householdId: "house-1", instrumentCodes: ["000002", "000003", "000001"], asOfDate: "2026-02-01",
    })).resolves.toMatchObject([
      { code: "000002", recentDividend: 60, frequency: 2, annualDividendPerShare: 115 },
      { code: "000003", recentDividend: null, frequency: null, annualDividendPerShare: null },
      { code: "000001", recentDividend: 33, frequency: null, annualDividendPerShare: null },
    ]);
    expect(where).toHaveBeenCalledWith("householdId", "==", "house-1");
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("reads only the selected household projection and derives the trailing-year summary", async () => {
    const get = vi.fn(async () => ({
      docs: [
        {
          data: () => ({
            householdId: "house-1",
            events: {
              "event-1": {
                eventId: "event-1",
                stockCode: "005930",
                stockName: "삼성전자",
                paymentDate: "2025-09-01",
                perShareAmount: 360,
              },
              "event-2": {
                eventId: "event-2",
                instrumentCode: "005930",
                instrumentName: "삼성전자",
                paymentDate: "2026-06-01",
                perShareAmount: 365,
              },
              "other-stock": {
                eventId: "event-3",
                stockCode: "000660",
                stockName: "SK하이닉스",
                paymentDate: "2026-05-01",
                perShareAmount: 300,
              },
            },
          }),
        },
      ],
    }));
    const where = vi.fn(() => ({ select: () => ({ get }) }));
    const database = {
      collection: vi.fn(() => ({ where })),
    } as unknown as firestore.Firestore;
    const subject = new FirebasePortfolioDividendProjectionReader(database);

    await expect(
      subject.read({
        householdId: "house-1",
        instrumentCode: "005930",
        asOfDate: "2026-07-21",
      }),
    ).resolves.toEqual({
      code: "005930",
      name: "삼성전자",
      recentDividend: 365,
      paymentDate: "2026-06-01",
      frequency: 2,
      dividendYield: null,
      annualDividendPerShare: 725,
      isEstimated: false,
      paymentEvents: [
        { paymentDate: "2025-09-01", dividend: 360 },
        { paymentDate: "2026-06-01", dividend: 365 },
      ],
    });
    expect(where).toHaveBeenCalledWith("householdId", "==", "house-1");
  });

  it("returns an explicit empty projection instead of fabricating dividend data", async () => {
    const database = {
      collection: () => ({
        where: () => ({ select: () => ({ get: async () => ({ docs: [] }) }) }),
      }),
    } as unknown as firestore.Firestore;
    const subject = new FirebasePortfolioDividendProjectionReader(database);

    await expect(
      subject.read({
        householdId: "house-1",
        instrumentCode: "005930",
        asOfDate: "2026-07-21",
      }),
    ).resolves.toEqual({
      code: "005930",
      name: "005930",
      recentDividend: null,
      paymentDate: null,
      frequency: null,
      dividendYield: null,
      annualDividendPerShare: null,
      isEstimated: false,
      paymentEvents: [],
    });
  });
});
