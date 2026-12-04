import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { ServeStaticModule } from '@nestjs/serve-static';

describe('Fastify static UI compatibility', () => {
    let app: NestFastifyApplication;
    let directory: string;

    beforeAll(async () => {
        directory = await mkdtemp(join(tmpdir(), 'obf-static-test-'));
        await mkdir(join(directory, 'public'));
        await writeFile(join(directory, 'public/index.html'), '<html>OBF test UI</html>');
        await writeFile(join(directory, 'public/app.js'), 'window.obf = true;');
        await writeFile(join(directory, 'private.txt'), 'outside-static-root');
        @Module({
            imports: [
                ServeStaticModule.forRoot({
                    rootPath: join(directory, 'public'),
                    serveStaticOptions: { fallthrough: true }
                })
            ]
        })
        class StaticTestModule {}
        app = await NestFactory.create<NestFastifyApplication>(StaticTestModule, new FastifyAdapter(), {
            logger: false
        });
        await app.init();
        await app.getHttpAdapter().getInstance().ready();
    });

    afterAll(async () => {
        await app?.close();
        if (directory) await rm(directory, { recursive: true, force: true });
    });

    it('serves assets and preserves the SPA fallback for client routes', async () => {
        for (const url of ['/', '/bots/example']) {
            const response = await app.inject({ method: 'GET', url });
            expect(response.statusCode).toBe(200);
            expect(response.body).toContain('OBF test UI');
        }
        const response = await app.inject({ method: 'GET', url: '/app.js' });
        expect(response.statusCode).toBe(200);
        expect(response.body).toBe('window.obf = true;');
    });

    it('does not expose files outside the static root through encoded traversal', async () => {
        const response = await app.inject({ method: 'GET', url: '/..%2fprivate.txt' });
        expect(response.body).not.toContain('outside-static-root');
    });
});
