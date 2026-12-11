import { MigrationInterface, QueryRunner, Table } from 'typeorm';

export class AddAdaptiveSettings1797030000000 implements MigrationInterface {
    async up(runner: QueryRunner): Promise<void> {
        const postgres = runner.connection.options.type === 'postgres';
        if (postgres) await runner.query("SELECT pg_advisory_xact_lock(hashtext('obf:adaptive-settings:migration'))");
        await runner.createTable(
            new Table({
                name: 'adaptive_settings',
                columns: [
                    {
                        name: 'id',
                        type: postgres ? 'uuid' : 'varchar',
                        ...(postgres ? {} : { length: '36' }),
                        isPrimary: true,
                        isGenerated: true,
                        generationStrategy: 'uuid',
                        ...(postgres ? { default: 'uuid_generate_v4()' } : {})
                    },
                    {
                        name: 'botId',
                        type: postgres ? 'uuid' : 'varchar',
                        ...(postgres ? {} : { length: '36' }),
                        isNullable: false
                    },
                    { name: 'revision', type: 'int', default: 1 },
                    { name: 'overrides', type: 'text' },
                    { name: 'history', type: 'text' }
                ],
                uniques: [{ name: 'UQ_adaptive_settings_bot', columnNames: ['botId'] }],
                foreignKeys: [
                    {
                        name: 'FK_adaptive_settings_bot',
                        columnNames: ['botId'],
                        referencedTableName: 'open_bot',
                        referencedColumnNames: ['id'],
                        onDelete: 'CASCADE'
                    }
                ]
            }),
            true
        );
    }
    async down(runner: QueryRunner): Promise<void> {
        await runner.dropTable('adaptive_settings', true);
    }
}
