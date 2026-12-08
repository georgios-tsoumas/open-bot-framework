import { HttpException, HttpStatus, Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Activity } from 'botframework-schema';
import * as crypto from 'crypto';
import { UploadDto } from 'src/dto/upload.dto';

@Injectable()
export class StorageService implements OnModuleDestroy {
    private readonly bucket: string;
    private readonly endpoint: string;
    private readonly client: S3Client;

    constructor(private readonly configService: ConfigService) {
        this.endpoint = this.configService.get<string>('STORAGE_ENDPOINT') ?? '';
        this.bucket = this.configService.get<string>('STORAGE_BUCKET') ?? '';

        if (!this.endpoint) {
            throw new Error('STORAGE_ENDPOINT is required');
        }
        if (!this.bucket) {
            throw new Error('STORAGE_BUCKET is required');
        }

        const region = this.configService.get<string>('STORAGE_REGION_S3');
        const forcePathStyle = this.configService.get<string>('STORAGE_FORCE_S3_PATH_STYLE');

        this.client = new S3Client({
            endpoint: this.endpoint,
            region: region || 'us-east-1',
            credentials: {
                accessKeyId: this.configService.get<string>('STORAGE_ACCESS_KEY') ?? '',
                secretAccessKey: this.configService.get<string>('STORAGE_SECRET_KEY') ?? ''
            },
            forcePathStyle: forcePathStyle === undefined || forcePathStyle === 'true',
            // Preserve a raw PutObject body for S3-compatible endpoints.
            requestChecksumCalculation: 'WHEN_REQUIRED'
        });
    }

    onModuleDestroy(): void {
        this.client.destroy();
    }

    /**
     * Upload an array of incoming files and attach resulting URLs to the provided activity attachments.
     *
     * @param files Array of UploadDto containing filename, buffer, mimetype etc.
     * @param conversationId Conversation id used to generate object keys
     * @param activity Activity object whose attachments will be updated with contentUrl
     * @throws HttpException when any individual upload fails
     */
    async uploadToActivity(files: UploadDto[], conversationId: string, activity: Activity): Promise<void> {
        for (const file of files) {
            try {
                const { location, filename } = await this.save(file, conversationId);
                const attachment = activity.attachments?.find(a => a.name === filename);
                if (attachment) {
                    attachment.contentUrl = location;
                }
            } catch (e: unknown) {
                throw new HttpException(
                    `Could not upload an incoming file: ${file.filename}: ${String(e)}`,
                    HttpStatus.INTERNAL_SERVER_ERROR,
                    { cause: e }
                );
            }
        }
    }

    /**
     * Save a single file buffer to configured S3-compatible storage.
     *
     * @param file UploadDto containing filename, buffer and mimetype
     * @param conversationId Conversation identifier to include in object key path
     * @returns Promise resolving to { location, filename } after successful upload
     */
    async save(file: UploadDto, conversationId: string): Promise<{ location: string; filename: string }> {
        const { filename, buffer, mimetype } = file;
        const key = this.generateObjectKey(filename, conversationId);

        await this.client.send(
            new PutObjectCommand({
                Bucket: this.bucket,
                Key: key,
                Body: buffer,
                ContentLength: buffer.length,
                ContentType: mimetype
            })
        );

        const location = `${this.endpoint}/${this.bucket}/${key}`;
        return { location, filename };
    }

    /**
     * Generate an object key for storage using conversation id, sanitized filename and a random suffix.
     * Format: `{conversationId}/attachments/{name}-{random_id}.{ext}`
     */
    private generateObjectKey(filename: string, conversationId: string): string {
        const id = crypto.randomBytes(8).toString('hex');
        if (filename === '') {
            filename = id;
        } else {
            filename = filename.replaceAll(' ', '_');
            const splitFilename = filename.split(/\.([^.]*)$/);
            filename = `${splitFilename[0]}-${id}`;
            filename += splitFilename[1] ? `.${splitFilename[1]}` : '';
        }
        return `${conversationId}/attachments/${filename}`;
    }
}
