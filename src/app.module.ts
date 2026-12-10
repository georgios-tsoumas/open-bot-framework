import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm'; // added import
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { DataSourceOptions } from 'typeorm';
import { OpenBotModule } from './features/openbot/openbot.module';
import { OpenBotsecretModule } from './features/openbotsecret/openbotsecret.module';
import { WebChatModule } from './features/channels/webchat/webchat.module';
import { DirectlineModule } from './features/directline/directline.module';
import { AuthorizationModule } from './features/authorization/authorization.module';
import { HealthModule } from './features/health/health.module';
import { CacheModule } from '@nestjs/cache-manager';
import { JwtModule } from '@nestjs/jwt';
import { RedisModule } from './features/redis/redis.module';
import { LoggerModule } from 'nestjs-pino';
import { loggerParams } from './logging';
import { DashboardModule } from './features/dashboard/dashboard.module';

@Module({
    imports: [
        ServeStaticModule.forRoot({
            rootPath: join(process.cwd(), 'client', 'dist'),
            // Fastify's serve-static loader ignores `exclude` and only serves the
            // SPA index fallback ('*') when `fallthrough` is enabled; without it
            // `/` and client-side routes return 404.
            serveStaticOptions: { fallthrough: true }
        }),
        CacheModule.register({ isGlobal: true }),
        ConfigModule.forRoot({
            envFilePath: ['.env.local', '.env'],
            isGlobal: true
        }),
        LoggerModule.forRoot(loggerParams()),
        RedisModule,
        DirectlineModule,
        JwtModule.registerAsync({
            imports: [ConfigModule],
            useFactory: (configService: ConfigService) => ({
                secret: configService.get('JWT_SECRET')
            }),
            inject: [ConfigService],
            global: true
        }),
        TypeOrmModule.forRootAsync({
            imports: [ConfigModule],
            useFactory: (configService: ConfigService) =>
                ({
                    type: configService.get('TYPEORM_CONNECTION') as DataSourceOptions['type'],
                    host: configService.get('TYPEORM_HOST'),
                    port: Number(configService.get<number>('TYPEORM_PORT')),
                    username: configService.get('TYPEORM_USERNAME'),
                    password: configService.get('TYPEORM_PASSWORD'),
                    database: configService.get('TYPEORM_DATABASE'),
                    entities: [__dirname + '/**/*.entity{.ts,.js}'],
                    migrations: [__dirname + '/../migrations/*.js'],
                    // Schema changes only through migrations. TypeORM runs pending ones at startup, before
                    // listen. No lock across replicas, so a migration must be safe to run twice
                    migrationsRun: true,
                    synchronize: false,
                    autoLoadEntities: true,
                    dropSchema: false
                }) as DataSourceOptions,
            inject: [ConfigService]
        }),
        AuthorizationModule,
        OpenBotModule,
        OpenBotsecretModule,
        WebChatModule,
        HealthModule,
        DashboardModule
    ],
    controllers: [],
    providers: []
})
export class AppModule {}
