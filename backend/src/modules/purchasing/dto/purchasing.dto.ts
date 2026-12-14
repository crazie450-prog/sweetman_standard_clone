import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger'
import { Type } from 'class-transformer'
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator'
import { Quantity } from '../../../common/validation/numeric'
import { PageQuery } from '../../../common/dto/pagination.dto'
import { DAYS_MAX, DAYS_MIN, HORIZON_MAX, HORIZON_MIN } from '../../../costing/consumption'

/** Days to cover for a vendor whose delivery days are not set at the location. */
export const HORIZON_DEFAULT = 7

const STATUSES = ['draft', 'approved', 'delivered', 'cancelled'] as const

export class RecommendationsQuery {
  @ApiPropertyOptional({
    minimum: DAYS_MIN,
    maximum: DAYS_MAX,
    description:
      'Days of history to calculate on the spot; left out, the forecast kept for today is used, from the last 28 days',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(DAYS_MIN)
  @Max(DAYS_MAX)
  days?: number

  @ApiPropertyOptional({
    minimum: HORIZON_MIN,
    maximum: HORIZON_MAX,
    default: HORIZON_DEFAULT,
    description: 'Days to cover for a vendor with no delivery schedule at the location',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(HORIZON_MIN)
  @Max(HORIZON_MAX)
  horizon?: number
}

export class DraftLineDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  ingredientId!: string

  @ApiProperty({ minimum: 0, description: '0 removes the line from a draft' })
  @Quantity()
  quantity!: number
}

export class CreateDraftDto extends RecommendationsQuery {
  @ApiProperty({ type: [DraftLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique((l: DraftLineDto) => l.ingredientId, {
    message: 'lines must name each ingredient once',
  })
  @ValidateNested({ each: true })
  @Type(() => DraftLineDto)
  lines!: DraftLineDto[]

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string
}

export class ApproveDto extends OmitType(CreateDraftDto, ['note']) {}

export class ItemsDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  ingredientIds!: string[]
}

export class UpdateDraftDto {
  @ApiPropertyOptional({ type: [DraftLineDto] })
  @IsOptional()
  @IsArray()
  @ArrayUnique((l: DraftLineDto) => l.ingredientId, {
    message: 'lines must name each ingredient once',
  })
  @ValidateNested({ each: true })
  @Type(() => DraftLineDto)
  lines?: DraftLineDto[]

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string
}

export class DraftsQuery extends PageQuery {
  @ApiPropertyOptional({ enum: STATUSES, description: 'Only orders in this state' })
  @IsOptional()
  @IsIn(STATUSES)
  status?: (typeof STATUSES)[number]
}
