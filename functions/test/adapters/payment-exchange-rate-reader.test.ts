import { describe, expect, it, vi } from 'vitest';
import { PaymentExchangeRateReader } from '../../src/adapters/http/paymentExchangeRateReader';
import type { SafeExternalTextHttpInputPort } from '../../src/platform/external-operations/application/ports/in/safeExternalTextHttpInputPort';

function response(data: unknown) { return {kind:'success' as const, body:JSON.stringify(data), finalUrl:'https://api.frankfurter.dev',responseBytes:80,attempts:1}; }
describe('결제일의 ECB 고시 환율', () => {
  it('같은 결제일에도 달러와 엔화의 고시 환율을 따로 요청하고 캐시에 보관한다', async () => {
    const published = { quote: 'KRW', date: '2026-12-14' };
    const execute = vi.fn<SafeExternalTextHttpInputPort['execute']>()
      .mockResolvedValueOnce(response({ ...published, base: 'JPY', rate: 8.8 }))
      .mockResolvedValueOnce(response({ ...published, base: 'JPY', rate: 8.8 }))
      .mockResolvedValueOnce(response({ ...published, base: 'USD', rate: 1340.88 }));
    const reader = new PaymentExchangeRateReader({ execute });
    expect(await reader.getRateInWon('JPY', published.date)).toMatchObject({ rateInWon: 8.8 });
    expect(await reader.getRateInWon('USD', published.date)).toBeUndefined();
    expect(await reader.getRateInWon('USD', published.date)).toEqual({
      rateInWon: 1340.88, rateDate: published.date, provider: 'frankfurter-ecb',
    });
    expect(await reader.getRateInWon('USD', published.date)).toMatchObject({ rateInWon: 1340.88 });
    expect(await reader.getRateInWon('JPY', published.date)).toMatchObject({ rateInWon: 8.8 });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls[2][0].url).toBe('https://api.frankfurter.dev/v2/rate/USD/KRW?date=2026-12-14&providers=ECB');
  });
  it('현지 결제일이 잘못되면 다른 날짜로 바꾸거나 외부에 요청하지 않는다', async () => {
    const execute = vi.fn<SafeExternalTextHttpInputPort['execute']>();
    const reader = new PaymentExchangeRateReader({ execute });
    expect(await reader.getRateInWon('JPY', '2026-02-29')).toBeUndefined();
    expect(await reader.getRateInWon('JPY', '2026-11-02T00:00:00Z')).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });

  it('캐시 만료 후 통신 예외나 깨진 응답에는 이전 값을 쓰지 않고 복구된 고시 환율을 사용한다', async () => {
    vi.useFakeTimers();
    try {
      const published = { base: 'JPY', quote: 'KRW', date: '2026-10-30', rate: 8.5 };
      const execute = vi.fn<SafeExternalTextHttpInputPort['execute']>()
        .mockResolvedValueOnce(response(published))
        .mockRejectedValueOnce(new Error('connection reset'))
        .mockResolvedValueOnce({ ...response(published), body: '<html>unavailable</html>' })
        .mockResolvedValueOnce(response({ ...published, date: '2026-11-02', rate: 8.9 }));
      const reader = new PaymentExchangeRateReader({ execute });
      expect(await reader.getRateInWon('JPY', '2026-11-02')).toMatchObject({ rateInWon: 8.5, rateDate: '2026-10-30' });
      vi.advanceTimersByTime(5 * 60_000);
      expect(await reader.getRateInWon('JPY', '2026-11-02')).toBeUndefined();
      expect(await reader.getRateInWon('JPY', '2026-11-02')).toBeUndefined();
      expect(await reader.getRateInWon('JPY', '2026-11-02')).toMatchObject({ rateInWon: 8.9, rateDate: '2026-11-02' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('휴일의 직전 고시일을 보존하고 날짜별 캐시를 분리한다', async () => {
    const execute = vi.fn<SafeExternalTextHttpInputPort['execute']>().mockResolvedValue(response({base:'JPY',quote:'KRW',date:'2026-10-30',rate:8.5}));
    const reader = new PaymentExchangeRateReader({execute});
    expect(await reader.getRateInWon('JPY', '2026-11-01')).toEqual({rateInWon:8.5,rateDate:'2026-10-30',provider:'frankfurter-ecb'});
    await reader.getRateInWon('JPY', '2026-11-01');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0].url).toBe('https://api.frankfurter.dev/v2/rate/JPY/KRW?date=2026-11-01&providers=ECB');
    await reader.getRateInWon('JPY', '2026-10-30');
    expect(execute).toHaveBeenCalledTimes(2);
  });
  it.each([{base:'USD'}, {quote:'JPY'}, {date:'2026-11-03'}, {date:'2026-02-30'}, {rate:0}, {rate:-1}, {rate:'8.5'}])('잘못된 공급자 응답을 환율로 사용하지 않는다: %j', async override => {
    const execute = vi.fn<SafeExternalTextHttpInputPort['execute']>().mockResolvedValue(response({base:'JPY',quote:'KRW',date:'2026-10-30',rate:8.5,...override}));
    expect(await new PaymentExchangeRateReader({execute}).getRateInWon('JPY', '2026-11-01')).toBeUndefined();
  });
  it('시간 초과는 고정값으로 대체하거나 성공 캐시로 남기지 않는다', async () => {
    const execute = vi.fn<SafeExternalTextHttpInputPort['execute']>()
      .mockResolvedValueOnce({kind:'retryable-failure',code:'TIMEOUT',attempts:1})
      .mockResolvedValue(response({base:'JPY',quote:'KRW',date:'2026-10-30',rate:8.5}));
    const reader=new PaymentExchangeRateReader({execute});
    expect(await reader.getRateInWon('JPY', '2026-10-30')).toBeUndefined();
    expect(await reader.getRateInWon('JPY', '2026-10-30')).toMatchObject({rateInWon:8.5});
  });
});
