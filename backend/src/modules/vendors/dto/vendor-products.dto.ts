import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger'
import { IsNotEmpty, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator'
import { StrictBoolean } from '../../../common/validation/boolean'
import { Quantity } from '../../../common/validation/numeric'
import { TrimmedName } from '../../../common/validation/trimmed'

export class CreateVendorProductDto {
  @ApiProperty({ example: 'DD BUTTER UNSALTED 1LB' })
  @TrimmedName(160)
  name!: string

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  vendorId!: string

  @ApiPropertyOptional({ description: 'The code this vendor prints on its paperwork' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  sku?: string

  @ApiPropertyOptional({ description: 'The ingredient this product is received as' })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  ingredientId?: string | null

  @ApiPropertyOptional({ description: 'How much one pack holds; null when it is sold loose' })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Quantity(0.001)
  packSize?: number | null

  @ApiPropertyOptional({ example: 'lb', description: 'The unit packSize is stated in' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  packUnit?: string | null

  @ApiPropertyOptional({ example: 'case', description: 'What the vendor calls the pack' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  packName?: string | null

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @StrictBoolean()
  isActive?: boolean
}
export class UpdateVendorProductDto extends PartialType(CreateVendorProductDto, {
  skipNullProperties: false,
}) {}
