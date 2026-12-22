import { Controller, Get, Post } from '@nestjs/common';
import { HealthCheck, HealthCheckService, HttpHealthIndicator } from '@nestjs/terminus';
import { PrismaHealthIndicator } from './utils/prisma.health';
import { VaultHealthIndicator } from './utils/vault.health';
import { Public } from './auth/public.decorator';

@Controller()
export class AppController {
  constructor(
    private readonly healthCheckService: HealthCheckService,
    private readonly prismaIndicator: PrismaHealthIndicator,
    private readonly vaultIndicator: VaultHealthIndicator,
    private readonly http: HttpHealthIndicator
  ) {}
  // Public so the container healthcheck, which sends no token, passes when ENABLE_AUTH is on.
  @Public()
  @Get('/health')
  @HealthCheck()
  public async checkHealth() {
    const usesVault = ['vault-transit', 'vault-kv'].includes((process.env.KEY_PROVIDER || 'vault-kv').trim());
    return this.healthCheckService.check([
      async () => this.prismaIndicator.isHealthy('db'),
      ...(usesVault ? [async () => this.vaultIndicator.isHealthy('vault')] : []),
    ])
  }
}
