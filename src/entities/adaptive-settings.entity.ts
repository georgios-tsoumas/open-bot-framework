import { Column, Entity, JoinColumn, OneToOne, PrimaryGeneratedColumn } from 'typeorm';
import { OpenBot } from './openbot.entity';
import { AdaptiveTuning } from '../features/dispatch/adaptive-tuning';

@Entity()
export class AdaptiveSettings {
    @PrimaryGeneratedColumn('uuid') id: string;
    @OneToOne(() => OpenBot, { onDelete: 'CASCADE' }) @JoinColumn() bot: OpenBot;
    @Column({ default: 1 }) revision: number;
    @Column('simple-json') overrides: Partial<AdaptiveTuning>;
    @Column('simple-json') history: Array<{
        revision: number;
        at: string;
        actor: string;
        overrides: Partial<AdaptiveTuning>;
        effective?: AdaptiveTuning;
    }>;
}
