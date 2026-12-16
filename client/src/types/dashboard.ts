export type MetricPoint = { at: number; [key: string]: number | string | boolean | null };
export interface OperationsData {
    sampledAt: number;
    retentionMinutes: number;
    adaptiveEnabled: boolean;
    adaptiveController?: string;
    replyTracking?: boolean;
    deliveryMode?: 'adaptive' | 'fixed' | 'deployment' | 'dummy';
    fixedRate?: number | null;
    stackMode: boolean;
    bots: { id: string; handle: string; dummy: boolean }[];
    selectedBotId: string | null;
    connection: { latest: MetricPoint | null; history: MetricPoint[]; events: MetricPoint[] };
    fleet: { latest: MetricPoint; history: MetricPoint[]; pods: MetricPoint[] };
}
