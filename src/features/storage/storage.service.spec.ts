import { createServer, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ConfigService } from '@nestjs/config';
import { StorageService } from './storage.service';
import type { Activity } from 'botframework-schema';

describe('S3-compatible storage uploads', () => {
    let server: Server;
    let service: StorageService;
    let endpoint: string;
    let received: { method?: string; url?: string; authorization?: string; contentType?: string; body: Buffer }[];
    let rejectUpload: boolean;

    beforeEach(async () => {
        received = [];
        rejectUpload = false;
        server = createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (chunk: Buffer) => chunks.push(chunk));
            req.once('end', () => {
                received.push({
                    method: req.method,
                    url: req.url,
                    authorization: req.headers.authorization,
                    contentType: req.headers['content-type'],
                    body: Buffer.concat(chunks)
                });
                if (rejectUpload) {
                    res.writeHead(403, { 'Content-Type': 'application/xml' });
                    res.end('<Error><Code>AccessDenied</Code><Message>Denied by test storage</Message></Error>');
                } else {
                    res.writeHead(200, { ETag: '"test-etag"' });
                    res.end();
                }
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        service = new StorageService(
            new ConfigService({
                STORAGE_ENDPOINT: endpoint,
                STORAGE_BUCKET: 'attachments',
                STORAGE_ACCESS_KEY: 'test-access-key',
                STORAGE_SECRET_KEY: 'test-secret-key'
            })
        );
    });

    afterEach(async () => {
        service.onModuleDestroy();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    });

    it('sends a signed path-style PUT and preserves attachment URLs and bytes', async () => {
        const body = Buffer.from([0, 1, 2, 128, 255]);
        const activity = { attachments: [{ name: 'hello world.bin' }] } as Activity;
        await service.uploadToActivity(
            [{ fieldname: 'file', filename: 'hello world.bin', buffer: body, mimetype: 'application/octet-stream' }],
            'conversation-123',
            activity
        );
        expect(received).toHaveLength(1);
        expect(received[0].method).toBe('PUT');
        expect(received[0].url?.split('?')[0]).toMatch(
            /^\/attachments\/conversation-123\/attachments\/hello_world-[a-f0-9]{16}\.bin$/
        );
        expect(received[0].authorization).toContain('AWS4-HMAC-SHA256 Credential=test-access-key/');
        expect(received[0].authorization).toContain('/us-east-1/s3/aws4_request');
        expect(received[0].contentType).toBe('application/octet-stream');
        expect(received[0].body).toEqual(body);
        expect(activity.attachments![0].contentUrl).toBe(endpoint + received[0].url!.split('?')[0]);
    });

    it('keeps storage failures visible and does not publish an attachment URL', async () => {
        rejectUpload = true;
        const activity = { attachments: [{ name: 'failed.txt' }] } as Activity;
        await expect(
            service.uploadToActivity(
                [{ fieldname: 'file', filename: 'failed.txt', buffer: Buffer.from('file'), mimetype: 'text/plain' }],
                'conversation-123',
                activity
            )
        ).rejects.toThrow('Could not upload an incoming file: failed.txt');
        expect(received).toHaveLength(1);
        expect(activity.attachments![0].contentUrl).toBeUndefined();
    });
});
