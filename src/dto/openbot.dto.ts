import { IsString, IsNotEmpty, IsBoolean, ValidateIf, ValidateBy } from 'class-validator';

export class OpenBotDto {
    id?: string;
    @ValidateBy({
        name: 'IsBotHandle',
        validator: {
            validate: v => typeof v === 'string' && /^[a-zA-Z][a-zA-Z0-9-_]{2,62}[a-zA-Z0-9]$/.test(v),
            defaultMessage: () => 'Invalid bot handle format'
        }
    })
    handle: string;
    @IsString()
    @ValidateBy({
        name: 'HasEndpointUnlessDummy',
        validator: {
            validate: (v, args) =>
                typeof v === 'string' &&
                ((args?.object as OpenBotDto).useDummyEndpoint === true || v.trim().length > 0),
            defaultMessage: () => 'Endpoint is required unless the testing-only void endpoint is enabled'
        }
    })
    endpoint: string;
    @ValidateIf((_object, value) => value !== undefined)
    @IsBoolean()
    useDummyEndpoint?: boolean;
    schemaVersion: string;
    createdAt?: Date;
    updatedAt?: Date;
}

export class UpdateOpenBotDto {
    @ValidateIf((_object, value) => value !== undefined)
    @IsString()
    endpoint?: string;

    @ValidateIf((_object, value) => value !== undefined)
    @IsString()
    schemaVersion?: string;

    @ValidateIf((_object, value) => value !== undefined)
    @IsBoolean()
    useDummyEndpoint?: boolean;
}

export class OpenBotSecretDto {
    secretId?: string;
    @IsString()
    @IsNotEmpty()
    description: string;
    createdAt?: Date;
    expiresAt?: Date;
    secret?: string;
}
