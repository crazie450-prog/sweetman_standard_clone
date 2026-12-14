import { Global, Module } from '@nestjs/common'
import { ErrorReporterService } from './error-reporter.service'

// Global: background work (the document worker, the daily forecast) reports its failures too.
@Global()
@Module({ providers: [ErrorReporterService], exports: [ErrorReporterService] })
export class ObservabilityModule {}
