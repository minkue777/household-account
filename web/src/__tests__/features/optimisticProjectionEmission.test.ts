import { OptimisticEntityProjection } from '@/platform/read-model/optimisticEntityProjection';

type Row = { id: string; aggregateVersion: number; amount: number };
const first: Row = { id: 'a', aggregateVersion: 1, amount: 10 };
const second: Row = { id: 'b', aggregateVersion: 1, amount: 20 };
const createProjection = () => new OptimisticEntityProjection<Row>('test', (left, right) => left.id.localeCompare(right.id));

it('publishes and closes a read-only search without rerendering background sources, and restores only the new retained subscriber', () => {
  const projection = createProjection();
  const background = jest.fn();
  const monthly = projection.subscribe(background, () => true, 'month');
  const source = [second, first];
  monthly.publish(source, 'server');
  expect(background).toHaveBeenLastCalledWith([first, second]);
  background.mockClear();
  const searchResult = jest.fn();
  const search = projection.subscribe(searchResult, row => row.amount >= 20);
  search.publish(source, 'server');
  expect(searchResult).toHaveBeenLastCalledWith([second]);
  expect(background).not.toHaveBeenCalled();
  search.publish([first], 'server');
  expect(searchResult).toHaveBeenLastCalledWith([]);
  search.dispose();
  expect(background).not.toHaveBeenCalled();
  const restored = jest.fn();
  projection.subscribe(restored, () => true, 'month');
  expect(restored).toHaveBeenCalledWith([first, second]);
  expect(background).not.toHaveBeenCalled();
  expect(source).toEqual([second, first]);
});

it.each(['create', 'update', 'delete'] as const)('keeps cross-source reconciliation on publish/dispose while a %s is pending', kind => {
  const projection = createProjection();
  const background = jest.fn();
  const searchResult = jest.fn();
  const monthly = projection.subscribe(background);
  const search = projection.subscribe(searchResult);
  monthly.publish([first], 'server');
  search.publish([first], 'server');
  const mutation = kind === 'create' ? projection.beginCreate(second)
    : kind === 'update' ? projection.beginUpdate(first.id, { amount: 99 }) : projection.beginDelete(first.id);
  const expected = kind === 'create' ? [first, second] : kind === 'update' ? [{ ...first, aggregateVersion: 2, amount: 99 }] : [];
  background.mockClear();
  searchResult.mockClear();
  monthly.publish([first], 'server');
  expect(background).toHaveBeenLastCalledWith(expected);
  expect(searchResult).toHaveBeenLastCalledWith(expected);
  background.mockClear();
  search.dispose();
  expect(background).toHaveBeenLastCalledWith(expected);
  projection.rollback(mutation);
  expect(background).toHaveBeenLastCalledWith([first]);
});

it('still notifies all sources when a fresh publication clears the last confirmed overlay, then returns to independent reads', () => {
  const projection = createProjection();
  const background = jest.fn();
  const searchResult = jest.fn();
  const monthly = projection.subscribe(background);
  const search = projection.subscribe(searchResult);
  monthly.publish([first], 'server');
  search.publish([first], 'server');
  const mutation = projection.beginUpdate(first.id, { amount: 99 });
  const confirmed = { ...first, aggregateVersion: 2, amount: 99 };
  projection.commitUpdate(mutation, confirmed);
  monthly.publish([confirmed], 'server');
  expect(searchResult).toHaveBeenLastCalledWith([confirmed]);
  background.mockClear();
  search.publish([confirmed], 'server');
  expect(background).toHaveBeenLastCalledWith([confirmed]);
  background.mockClear();
  searchResult.mockClear();
  projection.subscribe(jest.fn()).publish([confirmed], 'server');
  expect(background).not.toHaveBeenCalled();
  expect(searchResult).not.toHaveBeenCalled();
});

it('삭제 대기 중인 거래를 조회하면 동시에 추가한 다른 거래를 반환하지 않는다', () => {
  const projection = createProjection();
  const monthly = projection.subscribe(jest.fn());
  monthly.publish([first], 'server');
  projection.beginCreate(second);
  const deletion = projection.beginDelete(first.id);
  expect(projection.current(first.id)).toBeUndefined();
  expect(projection.current(second.id)).toEqual(second);
  expect(projection.sourceCurrent(first.id)).toEqual(first);
  projection.rollback(deletion);
  expect(projection.current(first.id)).toEqual(first);
});

it('세션 초기화 이전의 늦은 발행과 해제가 새 구독과 그 캐시에 영향을 주지 않는다', () => {
  const projection = createProjection();
  const old = projection.subscribe(jest.fn(), () => true, 'month');
  projection.reset();
  const listener = jest.fn();
  const current = projection.subscribe(listener, () => true, 'month');
  current.publish([second], 'server');
  old.publish([first], 'server');
  old.dispose();
  expect(listener).toHaveBeenCalledTimes(1);
  const replay = jest.fn();
  projection.subscribe(replay, () => true, 'month');
  expect(replay).toHaveBeenLastCalledWith([second]);
  current.publish([], 'server');
  expect(listener).toHaveBeenLastCalledWith([]);
});

it('같은 거래를 여러 화면에서 읽을 때 최고 버전을 쓰고 외부 배열 변경과 정렬에서 구독을 격리한다', () => {
  const projection = createProjection();
  const fresh = { ...first, aggregateVersion: 3, amount: 70 };
  const source = [second, fresh];
  const monthly = projection.subscribe(rows => { rows.pop(); }, () => true, 'month');
  monthly.publish(source, 'server');
  source.length = 0;
  projection.subscribe(jest.fn()).publish([first], 'cache');
  expect(projection.sourceCurrent(first.id)).toEqual(fresh);
  expect(projection.current(first.id)).toEqual(fresh);
  const restored = jest.fn();
  projection.subscribe(restored, () => true, 'month');
  expect(restored).toHaveBeenCalledWith([fresh, second]);
});
