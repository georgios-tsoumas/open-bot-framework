import { SurfaceCell } from './adaptive-policy';

/** Interpolate nearby measured delay/loss points. An untrained region returns no
 * recommendation: a probe must discover it. Healthy and failed regions are not
 * substituted for each other. The output is a learned operating rate, not a cap
 * on the temporary probe that collects the next observation.
 */
export function surfaceRecommendation(
    cells: Record<string, SurfaceCell>,
    replyMs: number,
    failureFraction: number,
    minMessages = 8
): number | undefined {
    const nearby = Object.values(cells)
        .filter(
            cell =>
                (cell.qualifiedMessages || 0) >= minMessages &&
                (failureFraction === 0 ? cell.failureFraction === 0 : cell.failureFraction > 0) &&
                cell.recommendedRate > 0
        )
        .map(cell => {
            const delayDistance = Math.abs(Math.log2((replyMs + 10) / (cell.replyMs + 10)));
            const distance = delayDistance + 4 * Math.abs(failureFraction - cell.failureFraction);
            // Increasing loss steepens the learned recommendation even if surviving replies stay fast.
            const lossAdjustment =
                failureFraction > cell.failureFraction
                    ? Math.max(0.1, (1 - failureFraction) / Math.max(0.01, 1 - cell.failureFraction))
                    : 1;
            return {
                distance,
                delayDistance,
                rate: cell.recommendedRate * lossAdjustment,
                weight: Math.min(64, cell.qualifiedMessages!) / (0.05 + distance * distance)
            };
        })
        .filter(point => point.delayDistance <= 1)
        .sort((a, b) => a.distance - b.distance)
        .slice(0, 3);
    if (!nearby.length) return undefined;
    return (
        nearby.reduce((sum, point) => sum + point.rate * point.weight, 0) /
        nearby.reduce((sum, point) => sum + point.weight, 0)
    );
}
