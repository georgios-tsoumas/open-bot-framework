import { ElasticWorkers } from './elastic-workers';
it('grows for real HTTP occupancy, not pacing waits, and respects the ceiling', () => {
    const elastic = new ElasticWorkers(2, 4);
    expect(elastic.update(2, 50, 0, false)).toBe(2);
    expect(elastic.update(2, 50, 2, false)).toBe(3);
    expect(elastic.update(4, 50, 4, false)).toBe(4);
    expect(elastic.capacityLimited).toBe(true);
});
it('shrinks after sustained low occupancy and refuses growth under resource pressure', () => {
    const elastic = new ElasticWorkers(2, 8);
    let size = 8;
    for (let i = 0; i < 30; i++) size = elastic.update(size, 0, 0, false);
    expect(size).toBe(2);
    expect(elastic.update(8, 100, 8, true)).toBe(6);
});
