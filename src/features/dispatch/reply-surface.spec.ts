import { SurfaceCell } from './adaptive-policy';
import { surfaceRecommendation } from './reply-surface';
const point = (replyMs: number, failureFraction: number, recommendedRate: number): SurfaceCell => ({
    replyMs,
    failureFraction,
    recommendedRate,
    observations: 10,
    messages: 100,
    qualifiedMessages: 100,
    achievedRate: recommendedRate
});
it('learns different slopes for different connections rather than applying a universal curve', () => {
    const first = { a: point(500, 0, 30) },
        second = { a: point(500, 0, 60) };
    expect(surfaceRecommendation(first, 500, 0)).toBeCloseTo(30);
    expect(surfaceRecommendation(second, 500, 0)).toBeCloseTo(60);
});
it('interpolates delay and loss and steepens the recommendation as failures rise', () => {
    const cells = { a: point(300, 0.1, 25), b: point(700, 0.2, 10) };
    const nearFast = surfaceRecommendation(cells, 320, 0.1)!;
    const nearSlow = surfaceRecommendation(cells, 680, 0.2)!;
    expect(nearFast).toBeGreaterThan(nearSlow);
    expect(surfaceRecommendation(cells, 320, 0.5)).toBeLessThan(nearFast);
});
it('does not pretend untrained, underfed or unrelated regions establish a capacity', () => {
    expect(surfaceRecommendation({ a: { ...point(500, 0, 30), qualifiedMessages: 0 } }, 500, 0)).toBeUndefined();
    expect(surfaceRecommendation({ a: point(500, 0, 30) }, 500, 0.2)).toBeUndefined();
    expect(surfaceRecommendation({ a: point(500, 0, 30) }, 5000, 0)).toBeUndefined();
});
