import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { TokenExpiredError } from 'jsonwebtoken';
import { DirectLineTokenPayload } from '../../dto/directline.dto';

/** Socket authentication has no database dependency. Shared with the REST token service. */
export function verifyStreamToken(jwt: JwtService, token: string): DirectLineTokenPayload {
    let payload: DirectLineTokenPayload;
    try {
        payload = jwt.verify<DirectLineTokenPayload>(token);
    } catch (error) {
        if (error instanceof TokenExpiredError) throw new ForbiddenException('Token expired');
        throw new UnauthorizedException('Invalid token');
    }
    if (typeof payload.conv !== 'string' || typeof payload.site !== 'string' || payload.role)
        throw new UnauthorizedException('Not a DirectLine token');
    return payload;
}
