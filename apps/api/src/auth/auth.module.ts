import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ENV, type Env } from '../config/env.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';

@Global()
@Module({
  imports: [
    JwtModule.registerAsync({
      inject: [ENV],
      useFactory: (env: Env) => {
        const claims = { issuer: 'treasury', audience: `treasury-${env.APP_ENV}` };
        return { secret: env.JWT_SECRET, signOptions: { ...claims, algorithm: 'HS256', expiresIn: '15m' }, verifyOptions: { ...claims, algorithms: ['HS256'] } };
      },
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService],
  exports: [AuthService],
})
export class AuthModule {}
