import { MigrationInterface, QueryFailedError, QueryRunner, TableColumn } from 'typeorm';

export class AddDummyEndpoint1796299200000 implements MigrationInterface {
    name = 'AddDummyEndpoint1796299200000';

    async up(queryRunner: QueryRunner): Promise<void> {
        // PostgreSQL supports an atomic, replica-safe add. Retain the baseline migration's MySQL compatibility.
        if (queryRunner.connection.options.type === 'postgres') {
            await queryRunner.query(
                'ALTER TABLE "open_bot" ADD COLUMN IF NOT EXISTS "useDummyEndpoint" boolean NOT NULL DEFAULT false'
            );
        } else if (!(await queryRunner.hasColumn('open_bot', 'useDummyEndpoint'))) {
            try {
                await queryRunner.addColumn(
                    'open_bot',
                    new TableColumn({ name: 'useDummyEndpoint', type: 'boolean', default: false, isNullable: false })
                );
            } catch (error) {
                if (
                    !(error instanceof QueryFailedError) ||
                    (error.driverError as { code?: string }).code !== 'ER_DUP_FIELDNAME'
                )
                    throw error;
            }
        }
    }

    async down(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasColumn('open_bot', 'useDummyEndpoint')) {
            await queryRunner.dropColumn('open_bot', 'useDummyEndpoint');
        }
    }
}
