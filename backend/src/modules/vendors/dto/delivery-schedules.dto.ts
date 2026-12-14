import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { Type } from 'class-transformer'
import {
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator'
import { EVERY_WEEKS_MAX } from '../../../costing/deliveries'

export class DeliveryScheduleDto {
  @ApiProperty({ type: [Number], example: [2, 5], description: '1 is Monday, 7 is Sunday' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(7, { each: true })
  weekdays!: number[]

  @ApiPropertyOptional({ minimum: 1, maximum: EVERY_WEEKS_MAX, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(EVERY_WEEKS_MAX)
  everyWeeks?: number

  @ApiPropertyOptional({
    example: '2026-12-07',
    description: 'Any day of a week with deliveries, for a vendor that does not come every week',
  })
  @IsOptional()
  @IsString()
  weekOf?: string
}
