import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  StreamableFile,
} from '@nestjs/common'
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger'
import { Roles } from '../../common/decorators/roles.decorator'
import { PurchasingService } from './purchasing.service'
import {
  ApproveDto,
  ItemsDto,
  RecommendationsQuery,
  CreateDraftDto,
  DraftsQuery,
  UpdateDraftDto,
} from './dto/purchasing.dto'

@ApiTags('purchasing')
@ApiCookieAuth()
@Controller('api/purchasing')
export class PurchasingController {
  constructor(private readonly purchasing: PurchasingService) {}

  @Get('recommendations')
  @ApiOperation({
    summary:
      'What to order for the active location: forecasted demand until the next delivery + minimum stock − current stock − open orders, in whole packs',
  })
  recommendations(@Query() query: RecommendationsQuery) {
    return this.purchasing.recommendations(query)
  }

  @Post('forecast')
  @Roles('manager')
  @ApiOperation({
    summary:
      'Calculate the forecast of the active location now; it is calculated by itself once a day',
  })
  recalculate() {
    return this.purchasing.recalculate()
  }

  @Post('recommendations/approve')
  @Roles('manager')
  @ApiOperation({
    summary: 'Approve items at the stated quantities; each joins the draft order of its vendor',
  })
  approveItems(@Body() dto: ApproveDto) {
    return this.purchasing.approveItems(dto)
  }

  @Post('recommendations/reject')
  @Roles('manager')
  @ApiOperation({ summary: 'Reject items until the next delivery of their vendor' })
  reject(@Body() dto: ItemsDto) {
    return this.purchasing.reject(dto)
  }

  @Post('recommendations/restore')
  @Roles('manager')
  @ApiOperation({ summary: 'Put rejected items back among the pending ones' })
  restore(@Body() dto: ItemsDto) {
    return this.purchasing.restore(dto)
  }

  @Get('drafts')
  @ApiOperation({
    summary:
      'Orders of the active location, newest first, a page at a time; status narrows them: draft, approved, delivered or cancelled',
  })
  list(@Query() query: DraftsQuery) {
    return this.purchasing.list(query)
  }

  @Post('drafts')
  @Roles('staff')
  @ApiOperation({
    summary:
      'Turn chosen recommendations into draft orders, one per vendor; a draft moves no stock and is sent nowhere',
  })
  create(@Body() dto: CreateDraftDto) {
    return this.purchasing.createDrafts(dto)
  }

  @Get('drafts/:id')
  @ApiOperation({ summary: 'One draft order with its lines' })
  detail(@Param('id') id: string) {
    return this.purchasing.detail(id)
  }

  @Patch('drafts/:id')
  @Roles('staff')
  @ApiOperation({
    summary:
      'Adjust a draft: a quantity replaces the line, 0 removes it, a new ingredient adds one',
  })
  update(@Param('id') id: string, @Body() dto: UpdateDraftDto) {
    return this.purchasing.update(id, dto)
  }

  @Post('drafts/:id/approve')
  @Roles('manager')
  @ApiOperation({
    summary:
      'Approve a draft order; from now on it is open and held against new recommendations. Nothing is sent, and stock arrives through a confirmed invoice',
  })
  approve(@Param('id') id: string) {
    return this.purchasing.approve(id)
  }

  @Post('drafts/:id/deliver')
  @Roles('manager')
  @ApiOperation({
    summary:
      'Close an approved order as delivered; it moves no stock, and one whose goods all arrived on invoices closes by itself',
  })
  deliver(@Param('id') id: string) {
    return this.purchasing.deliver(id)
  }

  @Post('drafts/:id/cancel')
  @Roles('manager')
  @ApiOperation({ summary: 'Cancel an approved order; its items are recommended again' })
  cancel(@Param('id') id: string) {
    return this.purchasing.cancel(id)
  }

  @Get('drafts/:id/workbook')
  @ApiOperation({ summary: 'The order as an Excel file to send to the vendor by hand' })
  async workbook(@Param('id') id: string) {
    const { fileName, content } = await this.purchasing.workbook(id)
    return new StreamableFile(content, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="${fileName}"`,
      length: content.length,
    })
  }

  @Get('drafts/:id/message')
  @ApiOperation({ summary: 'The order as plain text, for an email or a messenger' })
  message(@Param('id') id: string) {
    return this.purchasing.message(id)
  }

  @Delete('drafts/:id')
  @Roles('manager')
  @ApiOperation({ summary: 'Delete a draft order; an approved one is refused' })
  remove(@Param('id') id: string) {
    return this.purchasing.remove(id)
  }
}
