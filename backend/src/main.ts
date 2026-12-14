import { NestFactory } from '@nestjs/core'
import { ConfigService } from '@nestjs/config'
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger'
import { Logger, LoggerErrorInterceptor } from 'nestjs-pino'
import { AppModule } from './app.module'
import { configureApp } from './app-setup'
import type { AppConfig } from './config/env.validation'
import { appEnv } from './config/integrations'

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bufferLogs: true, rawBody: true })
  const logger = app.get(Logger)
  const config = app.get<AppConfig>(ConfigService)
  app.useLogger(logger)
  app.useGlobalInterceptors(new LoggerErrorInterceptor())

  app.enableCors({
    origin: config.getOrThrow('FRONTEND_ORIGIN', { infer: true }),
    credentials: true,
    // A chosen location travels in X-Location-Id, so every read asks the browser's permission first.
    // Without a lifetime the browser forgets the answer after five seconds and asks again.
    maxAge: 600,
  })
  configureApp(app)
  app.enableShutdownHooks()

  const swaggerConfig = new DocumentBuilder()
    .setTitle('Nexus API')
    .setDescription(
      'Nexus Restaurant Management Platform: a multi-tenant REST API covering ' +
        'authentication, restaurant operations and recipe costing.',
    )
    .setVersion('0.1.0')
    .addCookieAuth('access_token')
    .build()
  // The full map of the API, the administration routes included, is for development and staging only.
  const published = appEnv(process.env) !== 'production'
  if (published) {
    const document = SwaggerModule.createDocument(app, swaggerConfig)
    SwaggerModule.setup('api/docs', app, document)
  }

  const port = config.getOrThrow('PORT', { infer: true })
  await app.listen(port)
  logger.log(`Nexus API on http://localhost:${port}${published ? ', Swagger at /api/docs' : ''}`)
}

void bootstrap()
