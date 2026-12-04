import { Module } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { RuntimeModule } from './runtime.module';
import { DirectLineGateway } from './features/directline/directline.gateway';
import { DirectlineTokenService } from './features/directline/dirtectline-token.service';
import { verifyStreamToken } from './features/directline/stream-token-verifier';
import { ActivityStoreService } from './features/directline/activity-store.service';

@Module({
    imports: [RuntimeModule],
    providers: [
        DirectLineGateway,
        ActivityStoreService,
        {
            provide: DirectlineTokenService,
            inject: [JwtService],
            useFactory: (jwt: JwtService) => ({
                verifyDirectLineToken: (token: string) => verifyStreamToken(jwt, token)
            })
        }
    ]
})
export class GatewayModule {}
